import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import ui_release as source
import ui_rollout as ui

WORKER = "f" * 64 + ":2026-12-30T01:02:03.000000000Z:0"
SHA = "a" * 40
LIVE = "b" * 40
NEW = "sha256:" + "1" * 64
OLD = "sha256:" + "2" * 64


class Release(unittest.TestCase):
    def test_allowlist(self):
        visual = {"src/page.ts", "src/ui/panel.css", "src/ui/icons.ts", "src/ui/batch-map.js"}
        extra = {"README.md", "docs/example.md", "specs/a/tasks.md", "src/dashboard.test.ts", "biome.json"}
        self.assertTrue(source.eligible(visual | extra, lambda: True))
        self.assertFalse(source.eligible(extra, lambda: True))
        self.assertFalse(source.eligible(visual | extra, lambda: False))
        for path in ("src/worker.ts", "src/dashboard.ts", "src/dashboard-http.ts", "src/ui/frame.ts",
                     "src/ui/classification.js", "src/ui/reasons.js", ".github/workflows/ci.yml",
                     "Dockerfile.ui", "src/ui/new.js", "src/ui/common.css", "bun.lock", "tools/a.py"):
            self.assertFalse(source.eligible(visual | {path}, lambda: True), path)

    def test_allowlist_paths_exist(self):
        root = Path(__file__).resolve().parents[2]
        known_deleted = {
            "src/ui/resolution.js",
            "src/ui/selector.js",
            "src/ui/unblock.js",
        }
        allowlist = source.VISUAL | source.EXTRA | source.BUILD
        missing = {path for path in allowlist if not (root / path).is_file()}
        self.assertEqual(missing, known_deleted)
        for path in sorted(allowlist - known_deleted):
            self.assertTrue((root / path).is_file(), path)
        for path in sorted(known_deleted):
            self.assertFalse((root / path).is_file(), path)

    def test_only_browser_globals(self):
        def config(name, rule=True):
            return dict(overrides=[dict(includes=["src/ui/batch-map.js"], javascript=dict(globals=[name]))],
                        linter=rule)
        self.assertTrue(source.browser_globals(config("a"), config("b")))
        self.assertFalse(source.browser_globals(config("a"), config("b", False)))

    @patch("ui_release.api")
    def test_requires_actual_merge(self, api):
        self.assertFalse(source.merged(SHA, [LIVE]))
        pr = dict(merged_at=None, merge_commit_sha=SHA, head=dict(sha=LIVE),
                  base=dict(ref="develop", repo=dict(full_name=source.REPO)))
        api.return_value = [pr]
        self.assertFalse(source.merged(SHA, [SHA, LIVE]))
        pr["merged_at"] = "today"
        self.assertTrue(source.merged(SHA, [SHA, LIVE]))
        pr["base"]["ref"] = "main"
        self.assertFalse(source.merged(SHA, [SHA, LIVE]))

    def test_mixed_pending(self):
        history = object.__new__(source.History)
        history.git = lambda *args: SHA + "\nother\n" + LIVE if args[0] == "rev-list" else (
            "src/worker.ts\0src/page.ts\0" if args[0] == "diff" else "one two")
        self.assertFalse(history.compatible(LIVE, SHA))
        with self.assertRaises(ValueError):
            history.compatible("other-branch", SHA)

    def push_attempts(self, api):
        runs, responses = [], {}
        for index, (path, names) in enumerate(source.JOBS.items(), 1):
            runs.append(dict(path=path, head_sha=SHA, head_branch="develop", event="push",
                             status="completed", conclusion="success", id=index, run_attempt=2,
                             head_repository=dict(full_name=source.REPO)))
            jobs = [dict(name=n, head_sha=SHA, run_id=index, run_attempt=2, steps=[1],
                         conclusion="success") for n in names]
            responses[f"/actions/runs/{index}/attempts/2/jobs?per_page=100"] = dict(
                jobs=jobs, total_count=len(jobs))
        api.side_effect = lambda path: responses.get(path, dict(total_count=len(runs), workflow_runs=runs))
        return runs, responses["/actions/runs/2/attempts/2/jobs?per_page=100"]

    @patch("ui_release.api")
    def test_checks_match_real_attempt_and_sha(self, api):
        runs, release = self.push_attempts(api)
        jobs = release["jobs"]
        self.assertEqual(source.verified_run(SHA), (2, 2))
        for key, wrong in (("run_attempt", 1), ("conclusion", "skipped"), ("head_sha", LIVE), ("steps", [])):
            with patch.dict(jobs[0], {key: wrong}), self.assertRaises(ValueError):
                source.verified_run(SHA)
        with patch.dict(runs[1], status="in_progress", conclusion=None), self.assertRaises(source.PendingChecks):
            source.verified_run(SHA)
        with patch.dict(runs[1], conclusion="failure"), self.assertRaisesRegex(ValueError, "Unsuccessful"):
            source.verified_run(SHA)
        for index in range(len(runs)):
            with patch.dict(runs[index], conclusion="cancelled"), \
                    self.assertRaisesRegex(source.Cancelled, "Cancelled push checks .+ " + SHA):
                source.verified_run(SHA)
        # A cancelled workflow cannot hide failed or incomplete evidence.
        for index in range(len(runs)):
            with patch.dict(runs[index], conclusion="cancelled"):
                sibling = runs[1-index]
                with patch.dict(sibling, conclusion="failure"), self.assertRaisesRegex(ValueError, "Unsuccessful"):
                    source.verified_run(SHA)
                with patch.dict(sibling, status="queued", conclusion=None), self.assertRaises(source.PendingChecks):
                    source.verified_run(SHA)
                with patch.dict(sibling, path="other"), self.assertRaisesRegex(ValueError, "Waiting for CI"):
                    source.verified_run(SHA)
        with patch.dict(runs[0], conclusion="cancelled"), patch.dict(jobs[0], conclusion="skipped"), \
                self.assertRaisesRegex(ValueError, "unsuccessful push job"):
            source.verified_run(SHA)
        runs.pop()
        with self.assertRaises(ValueError):
            source.verified_run(SHA)

    @patch("ui_release.api")
    def test_cancelled_push_must_not_hide_a_failed_skipped_or_incomplete_job(self, api):
        runs, release = self.push_attempts(api)
        runs[1]["conclusion"] = "cancelled"
        first, second = release["jobs"]
        second.update(conclusion="cancelled", steps=[])
        with self.assertRaises(source.Cancelled):
            source.verified_run(SHA)
        for invalid in (dict(conclusion="failure"), dict(conclusion="skipped"), dict(steps=[]),
                        dict(head_sha=LIVE), dict(run_attempt=1), dict(conclusion=None)):
            with patch.dict(first, invalid), self.assertRaisesRegex(ValueError, "unsuccessful push job"):
                source.verified_run(SHA)
        with patch.dict(release, jobs=[first], total_count=1), self.assertRaisesRegex(ValueError, "push job"):
            source.verified_run(SHA)
        with patch.dict(release, jobs=[], total_count=0), self.assertRaises(source.Cancelled):
            source.verified_run(SHA)

    def test_checksum(self):
        image = source.IMAGE
        text = (f"ui_tag={image}:ui-{SHA}\nui_immutable_ref={image}@{NEW}\nimmutable_ref={image}@{OLD}\n"
                f"run_id=7\nrun_attempt=1\ncommit={SHA}")
        self.assertEqual(source.checksum(text, SHA, (7, 1)), NEW)
        for wrong in (text.replace(NEW, OLD), text.replace(SHA, LIVE), text + "\nrun_id=7",
                      text.replace("attempt=1", "attempt=2")):
            with self.assertRaises(ValueError):
                source.checksum(wrong, SHA, (7, 1))

    @patch("ui_release.run")
    @patch("ui_release.verified_run", return_value=(7, 1))
    @patch("ui_release.checksum", return_value=NEW)
    @patch("pathlib.Path.read_text", return_value="")
    def test_provenance_required(self, read, checksum, checks, run):
        run.side_effect = ["", RuntimeError("bad provenance")]
        with self.assertRaisesRegex(RuntimeError, "bad provenance"):
            source.release(SHA)
        args = run.call_args.args
        self.assertIn("oci://" + source.IMAGE + "@" + NEW, args)
        self.assertIn(SHA, args)
        self.assertIn("refs/heads/develop", args)


class Fixture:
    def __init__(self):
        self.digest = OLD
        self.writes = []
        self.rows = [dict(deploymentId="base", status="done")]
        self.fail = None

    def config(self):
        return self.digest, ""

    def history(self):
        return self.rows

    def select(self, old, new, previous):
        assert self.digest == old and previous == self.rows[0]["deploymentId"]
        self.digest = new
        self.writes.append(new)

    def deploy(self, digest, title, previous):
        assert self.digest == digest and previous == self.rows[0]["deploymentId"]
        if self.fail == "missing":
            raise TimeoutError()
        status = "error" if self.fail == "deploy" and digest == NEW else "done"
        self.rows.insert(0, dict(deploymentId=title, title=title, status=status))
        if self.fail == "lost":
            raise TimeoutError()

    def inspect(self, digest):
        assert self.digest == digest
        if digest == OLD:
            return WORKER, LIVE
        if self.fail == "health":
            raise ConnectionError()
        return ("different" if self.fail == "worker" else WORKER), SHA


@patch("ui_rollout.time.sleep", lambda _: None)
class Rollout(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "attempt.json"
        self.site = Fixture()

    def start(self, fresh=lambda: True):
        ui.rollout(self.site, self.path, dict(old=OLD, live=LIVE, previous="base", worker=WORKER, tip=SHA),
                   SHA, NEW, fresh)

    def state(self):
        return json.loads(self.path.read_text())

    def test_success_and_lost_response(self):
        for self.site.fail in (None, "lost"):
            self.start()
            self.assertEqual(self.state()["phase"], "done")
            self.assertEqual(self.site.writes, [NEW])
            self.site = Fixture()

    def test_failed_deploy_health_and_identity(self):
        for self.site.fail in ("deploy", "health", "worker"):
            with self.assertRaisesRegex(RuntimeError, "Restored and verified"):
                self.start()
            self.assertEqual(self.state()["phase"], "reverted")
            self.assertEqual(self.site.writes, [NEW, OLD])
            self.site = Fixture()

    def test_stale_before_and_after_selection(self):
        with self.assertRaisesRegex(ValueError, "Stale"):
            self.start(lambda: False)
        self.assertEqual(self.site.writes, [])
        with self.assertRaisesRegex(RuntimeError, "before dispatch"):
            self.start(iter([True, False]).__next__)
        self.assertEqual(self.site.writes, [NEW, OLD])
        self.assertEqual(len(self.site.rows), 1)

    def test_interruption_reconciles_without_redeployment(self):
        with patch("ui_rollout.wait_for", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.start()
        ui.advance(self.site, self.path, self.state(), lambda: False)
        self.assertEqual(self.state()["phase"], "done")
        self.assertEqual(len(self.site.rows), 2)

    def test_superseded_and_unconfirmed_are_never_replayed(self):
        self.site.fail = "missing"
        with self.assertRaisesRegex(RuntimeError, "Unconfirmed"):
            self.start()
        self.assertEqual(self.site.writes, [NEW, OLD])
        self.site.rows.insert(0, dict(deploymentId="manual", title="other"))
        with self.assertRaisesRegex(ValueError, "superseded"):
            ui.advance(self.site, self.path, self.state(), lambda: False)
        self.assertEqual(self.site.writes, [NEW, OLD])


class ProductionBoundary(unittest.TestCase):
    def setUp(self):
        self.site = object.__new__(ui.Production)
        self.site.target = {"composeId": "ui"}
        self.site.project = "project"
        self.site.compose = "reviewed"
        self.site.origin = "STITCH_WORKER_ORIGIN=http://worker:3180"
        self.service = dict(composeId="ui", name="stitch-ui", appName="project", environmentId="env",
                            autoDeploy=False, sourceType="raw", composeFile="reviewed",
                            env=self.site.origin + "\nSTITCH_UI_DIGEST=" + OLD + "\n")
        self.row = dict(status="done", deploymentId="base")
        self.writes = []
        self.site.api = self
        env = patch.dict("os.environ", ENV_ID="env")
        env.start()
        self.addCleanup(env.stop)

    def call(self, route, body=None, **query):
        if body is not None:
            self.writes.append((route, body))
            if route == "compose.update":
                self.service["env"] = body["env"]
            return
        self.assertEqual(query, self.site.target)
        return {"compose.one": self.service, "deployment.allByCompose": [self.row]}[route]

    def test_only_ui_digest_and_title(self):
        expected = self.service["env"].replace(OLD, NEW)
        self.site.select(OLD, NEW, "base")
        self.site.deploy(NEW, "rollout", "base")
        self.assertEqual(self.writes, [
            ("compose.update", dict(composeId="ui", env=expected)),
            ("compose.deploy", dict(composeId="ui", title="rollout")),
        ])

    def test_drift_or_active_deployment_stops_writes(self):
        for key, wrong in (("name", "stitch-worker"), ("autoDeploy", True), ("composeFile", "other"),
                           ("env", self.service["env"] + "OTHER=variable"), ("environmentId", "other")):
            with patch.dict(self.service, {key: wrong}), self.assertRaises(ValueError):
                self.site.select(OLD, NEW, "base")
        for key, wrong in (("status", "running"), ("deploymentId", "manual")):
            with patch.dict(self.row, {key: wrong}), self.assertRaises(ValueError):
                self.site.select(OLD, NEW, "base")
        self.assertFalse(self.writes)


class Prefetch(unittest.TestCase):
    @patch.dict("os.environ", STITCH_SSH="target")
    @patch("ui_release.run")
    def test_waiting_worker_rechecks_cache_and_pulls_only_if_missing(self, run):
        # Exercise the remote script with fake Docker and no network.
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "image"
            pulls = Path(directory) / "pulls"

            def simulate(*args):
                docker = """
                sudo() {
                    case "$3" in
                      pull) echo pulled >>pulls; echo "$revision" >image ;;
                      image) cat image ;;
                      *) exit 1 ;;
                    esac
                }
                """
                return subprocess.check_output(["sh", "-c", docker + args[-1]], cwd=directory,
                                               env=dict(revision=SHA), text=True)

            run.side_effect = simulate
            cache.write_text(SHA)
            ui.prefetch(NEW, SHA, cached=True)
            self.assertFalse(pulls.exists())
            cache.unlink()
            ui.prefetch(NEW, SHA, cached=True)
            self.assertEqual(pulls.read_text(), "pulled\n")
            cache.write_text(LIVE)
            with self.assertRaisesRegex(ValueError, "revision"):
                ui.prefetch(NEW, SHA, cached=True)

    @patch.dict("os.environ", STITCH_SSH="target")
    @patch("ui_release.run", return_value=SHA + "\n")
    def test_pinned_vps_pull_and_revision(self, run):
        for invalid in ("latest", NEW + " extra", NEW + "\n"):
            with self.assertRaises(ValueError):
                ui.prefetch(invalid, SHA)
        run.assert_not_called()
        ui.prefetch(NEW, SHA)
        args = run.call_args.args
        self.assertEqual(args[-2], "target")
        self.assertIn("sudo -n docker pull " + source.IMAGE + "@" + NEW, args[-1])
        self.assertIn("org.opencontainers.image.revision", args[-1])
        run.return_value = LIVE
        with self.assertRaisesRegex(ValueError, "revision"):
            ui.prefetch(NEW, SHA)

    @patch("sys.argv", ["ui_rollout.py", "--apply"])
    @patch("ui_release.tip", return_value=SHA)
    @patch("ui_release.History")
    @patch("ui_release.release")
    @patch("ui_rollout.Production")
    @patch("ui_rollout.prefetch")
    def test_pending_pull_failure_and_stale_tip_do_not_select(self, pull, production, release, history, tip):
        history.return_value.latest_ui.return_value = SHA
        site = production.return_value
        site.baseline.return_value = dict(old=OLD, live=LIVE)
        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ", UI_STATE=root):
            release.side_effect = source.PendingChecks("Container release")
            ui.main()
            pull.assert_not_called()
            site.baseline.assert_not_called()
            release.side_effect = None
            release.return_value = NEW, (7, 1)
            pull.side_effect = ConnectionError()
            with self.assertRaises(ConnectionError):
                ui.main()
            pull.assert_called_once_with(NEW, SHA)
            pull.side_effect = None
            tip.side_effect = [SHA, SHA, LIVE]
            with patch("ui_release.verified_run", return_value=(7, 1)), self.assertRaisesRegex(ValueError, "Stale"):
                ui.main()
            self.assertFalse((Path(root) / "attempt.json").exists())
        site.select.assert_not_called()
        site.deploy.assert_not_called()


class LatestUI(unittest.TestCase):
    def test_unrelated_followup_preserves_exact_merge_but_mixed_ui_blocks(self):
        with tempfile.TemporaryDirectory() as root:
            def git(*args):
                return subprocess.check_output(
                    ["git", "-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.org",
                     "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                    text=True).strip()

            def commit(name, text):
                (Path(root) / name).write_text(text)
                git("add", ".")
                git("commit", "-qm", text)
                return git("rev-parse", "HEAD")

            git("init", "-q", "-b", "develop")
            history = object.__new__(source.History)
            history.path = str(Path(root) / ".git")
            (Path(root) / "src").mkdir()
            commit("src/page.ts", "base")
            git("switch", "-qc", "help")
            commit("src/page.ts", "help")
            git("switch", "-q", "develop")
            git("merge", "--no-ff", "-qm", "merge help", "help")
            merge = git("rev-parse", "HEAD")
            tip = commit("src/worker.ts", "worker only")
            self.assertEqual(history.latest_ui(tip), merge)
            (Path(root) / "src/page.ts").write_text("new page")
            mixed = commit("src/worker.ts", "mixed")
            self.assertEqual(history.latest_ui(mixed), mixed)
            self.assertFalse(history.dashboard(mixed))
            build = commit("Dockerfile.ui", "new image")
            self.assertEqual(history.latest_ui(build), build)
            self.assertFalse(history.dashboard(build))

    @patch("sys.argv", ["ui_rollout.py", "--apply"])
    @patch("ui_release.tip", return_value=LIVE)
    @patch("ui_release.History")
    @patch("ui_release.release", return_value=(NEW, (7, 1)))
    @patch("ui_release.verified_run", return_value=(7, 1))
    @patch("ui_rollout.Production")
    @patch("ui_rollout.prefetch")
    def test_use_only_ui_digest_once_across_non_ui_merges(self, pull, production, checks, release, history, tip):
        history.return_value.latest_ui.return_value = SHA
        site = Fixture()
        site.baseline = lambda: dict(old=OLD, live=LIVE, previous="base", worker=WORKER)
        production.return_value = site
        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ", UI_STATE=root):
            ui.main()
            tip.return_value = "c" * 40
            ui.main()
            state = json.loads((Path(root) / "attempt.json").read_text())
            self.assertEqual((state["phase"], state["sha"], state["tip"]), ("done", SHA, tip.return_value))
        pull.assert_called_once_with(NEW, SHA)
        release.assert_called_once_with(SHA)
        self.assertEqual(site.writes, [NEW])


class PublicHealth(unittest.TestCase):
    def _response(self, status, body=b"", headers=None):
        class FakeResponse:
            def __init__(self):
                self.status = status
                self.drained = False
                self._headers = headers or {}

            def read(self):
                self.drained = True
                return body

            def getheader(self, name):
                return self._headers.get(name)

        return FakeResponse()

    def test_reuses_single_https_connection_and_drains_all_responses(self):
        connections = []
        responses = []

        class FakeConnection:
            def __init__(self, host, timeout=6):
                self.host = host
                self.timeout = timeout
                self.requests = []
                self.closed = 0
                connections.append(self)

            def request(self, method, path):
                self.requests.append((method, path))

            def getresponse(self):
                path = self.requests[-1][1]
                if path == "/dashboard":
                    resp = outer._response(200, b"<html>", {"X-Stitch-UI": "standalone"})
                elif path == "/dashboard/data":
                    resp = outer._response(401, b"unauthorized")
                else:
                    resp = outer._response(200, json.dumps({"healthy": True}).encode())
                responses.append(resp)
                return resp

            def close(self):
                self.closed += 1

        outer = self
        with patch("ui_rollout.http.client.HTTPSConnection", FakeConnection):
            ui.public_health()
        self.assertEqual(len(connections), 1)
        self.assertEqual(connections[0].closed, 1)
        self.assertEqual(connections[0].requests, [
            ("GET", "/dashboard"),
            ("GET", "/dashboard/data"),
            ("GET", "/health"),
        ])
        self.assertTrue(all(r.drained for r in responses))

        connections.clear()
        with patch("ui_rollout.http.client.HTTPSConnection", FakeConnection):
            for _ in range(ui.PROBES):
                ui.public_health()
        self.assertEqual(len(connections), ui.PROBES)

    def test_reconnects_once_when_server_closes_socket_between_requests(self):
        connections = []

        class ReconnectingConnection:
            def __init__(self, host, timeout=6):
                self.requests = []
                self.closed = 0
                connections.append(self)

            def request(self, method, path):
                self.requests.append(path)

            def getresponse(self):
                path = self.requests[-1]
                if path == "/dashboard/data" and len(connections) == 1:
                    raise ui.http.client.RemoteDisconnected("closed")
                if path == "/dashboard":
                    return outer._response(200, b"<html>", {"X-Stitch-UI": "standalone"})
                if path == "/dashboard/data":
                    return outer._response(401, b"unauthorized")
                return outer._response(200, json.dumps({"healthy": True}).encode())

            def close(self):
                self.closed += 1

        outer = self
        with patch("ui_rollout.http.client.HTTPSConnection", ReconnectingConnection):
            ui.public_health()
        self.assertEqual(len(connections), 2)
        self.assertEqual(connections[0].closed, 1)
        self.assertEqual(connections[1].closed, 1)
        self.assertEqual(connections[1].requests, ["/dashboard/data", "/health"])

    def test_unhealthy_and_fallback_errors_still_raise(self):
        class UnhealthyConnection:
            def __init__(self, host, timeout=6):
                self.path = None

            def request(self, method, path):
                self.path = path

            def getresponse(self):
                if self.path == "/dashboard":
                    return outer._response(200, b"<html>", {"X-Stitch-UI": "standalone"})
                if self.path == "/dashboard/data":
                    return outer._response(401, b"")
                return outer._response(503, json.dumps({"healthy": False}).encode())

            def close(self):
                pass

        outer = self
        with patch("ui_rollout.http.client.HTTPSConnection", UnhealthyConnection), \
                self.assertRaises(ui.UnhealthyWorker):
            ui.public_health()
