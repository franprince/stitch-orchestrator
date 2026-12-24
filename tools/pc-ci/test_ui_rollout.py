import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import ui_release as source
import ui_rollout as ui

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

    @patch("ui_release.api")
    def test_checks_match_real_attempt_and_sha(self, api):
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
        self.assertEqual(source.verified_run(SHA), (2, 2))
        for key, wrong in (("run_attempt", 1), ("conclusion", "skipped"), ("head_sha", LIVE), ("steps", [])):
            with patch.dict(jobs[0], {key: wrong}), self.assertRaises(ValueError):
                source.verified_run(SHA)
        runs.pop()
        with self.assertRaises(ValueError):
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
            return "worker", LIVE
        if self.fail == "health":
            raise ConnectionError()
        return ("different" if self.fail == "worker" else "worker"), SHA


@patch("ui_rollout.time.sleep", lambda _: None)
class Rollout(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "attempt.json"
        self.site = Fixture()

    def start(self, fresh=lambda: True):
        ui.rollout(self.site, self.path, dict(old=OLD, live=LIVE, previous="base", worker="worker"),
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
