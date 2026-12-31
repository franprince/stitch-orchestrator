import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, call, patch

import agent
import ui_release as source
import ui_rollout as ui
import worker_rollout as worker

LIVE = "a" * 40
HEAD = "b" * 40
TIP = "c" * 40
BEFORE = "d" * 64
OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64


class Evidence(unittest.TestCase):
    @patch("agent.loop_check", return_value="refresh")
    @patch("agent.current", return_value=True)
    def test_reservation_during_loop_refresh_prevents_label_dispatch(self, current, check):
        repo = agent.OWNER + "/garden"
        q = dict(repo=repo, pr=12, id=HEAD)
        directory = dict(projects=[repo], loopChecks=[q])
        with tempfile.TemporaryDirectory() as root, patch("agent.HOME", Path(root)), \
                patch("agent.queue", side_effect=[directory, dict(unavailable=True)]), \
                patch("agent.api", side_effect=[[dict(name="stitch-ci")], dict(mergeable=True, labels=[])]) as api:
            self.assertFalse(agent.process_loop(q))
            self.assertEqual(api.call_count, 2)
            self.assertFalse((Path(root) / "dispatched" / ("refresh-" + HEAD)).exists())

    @patch("agent.MANAGED", set())
    @patch("agent.NATIVE", set())
    @patch.dict(os.environ, STITCH_SPLIT_WORKERS="1")
    @patch("agent.postmerge_step", return_value=False)
    @patch("agent.worker_queue")
    def test_busy_projects_do_not_starve_the_maintainer_or_block_on_an_idle_offer(self, read, post):
        control = agent.OWNER + "/" + agent.CONTROL
        garden = agent.OWNER + "/garden"
        processed = []

        def offers(managed=False, maintainer=False, snapshot=False):
            repo = control if maintainer else garden
            self.assertTrue(snapshot)
            return dict(fallback=[repo], requests=[dict(repo=repo, pr=1, run=1)])

        def take(q):
            if len(processed) == 3 and q["repo"] == control:
                return False
            processed.append(q["repo"])
            return True

        read.side_effect = offers
        with patch("agent.process", side_effect=take), \
                patch("agent.time.sleep", side_effect=[None] * 4 + [KeyboardInterrupt]), \
                self.assertRaises(KeyboardInterrupt):
            agent.main()
        self.assertEqual(processed, [garden, control, garden, garden, control])
        self.assertEqual(read.call_count, 10)

    @patch.dict(os.environ, STITCH_SPLIT_WORKERS="1")
    @patch("agent.worker_queue")
    def test_split_snapshot_keeps_only_maintainer_offers_while_projects_are_reserved(self, read):
        control = agent.OWNER + "/" + agent.CONTROL
        own = dict(repo=control, pr=5)
        garden = dict(repo=agent.OWNER + "/garden", pr=6)
        other = dict(fallback=[control, garden["repo"]], requests=[own, garden, dict(own, groupOffer="x")],
                     production=dict(pr=1), loopChecks=[dict(pr=1)])
        read.side_effect = [dict(unavailable=True, fallback=[], requests=[]), other]
        self.assertEqual(agent.queue(snapshot=True), dict(unavailable=True, fallback=[control], requests=[own]))
        read.side_effect = [dict(fallback=[garden["repo"]], requests=[garden, own]), other]
        self.assertEqual(agent.queue(snapshot=True),
                         dict(fallback=[garden["repo"], control], requests=[garden, own]))

    @patch("agent.MANAGED", set())
    @patch("agent.NATIVE", set())
    @patch.dict(os.environ, STITCH_SPLIT_WORKERS="1")
    @patch("agent.postmerge_step", return_value=False)
    @patch("agent.worker_queue")
    def test_split_snapshot_fallback_serves_legacy_maintainer_during_projects_outage(self, read, post):
        control = agent.OWNER + "/" + agent.CONTROL
        own = dict(repo=control, pr=5, run=42)
        read.side_effect = [[], OSError(), dict(fallback=[control]), OSError(), [own]]
        with patch("agent.process", return_value=True) as process, \
                patch("agent.time.sleep", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            agent.main()
        process.assert_called_once_with(own)
        self.assertEqual(agent.NATIVE, {control})

    @patch.dict(os.environ, STITCH_SPLIT_WORKERS="1")
    @patch("agent.worker_queue")
    def test_partition_even_if_a_volume_returns_a_foreign_offer(self, read):
        control = agent.OWNER + "/" + agent.CONTROL
        main = dict(repo="test/garden")
        own = dict(repo=control, pr=5)
        read.side_effect = [[main, dict(repo=control, pr=6)], [own, main]]
        self.assertEqual(agent.queue(), [main, own])
        read.side_effect = [dict(fallback=["test/garden"]), dict(fallback=[control, "test/other"])]
        self.assertEqual(agent.queue(managed=True), dict(fallback=["test/garden", control]))
        read.side_effect = [[main], [dict(pr=12)]]
        self.assertEqual(agent.queue(), [main])
        read.side_effect = [[main], OSError()]
        self.assertEqual(agent.queue(), [main])

    @patch.dict(os.environ, STITCH_SPLIT_WORKERS="1")
    @patch("agent.worker_queue")
    def test_projects_outage_keeps_the_maintainer_queue(self, read):
        control = agent.OWNER + "/" + agent.CONTROL
        own = dict(repo=control, pr=5)
        read.side_effect = [None, [own]]
        self.assertEqual(agent.queue(), [own])
        read.side_effect = [OSError(), [own, dict(repo="test/garden")]]
        self.assertEqual(agent.queue(), [own])
        read.side_effect = [OSError(), dict(fallback=[control, "test/other"], production=dict(pr=1))]
        self.assertEqual(agent.queue(managed=True), dict(fallback=[control], unavailable=True))
        read.side_effect = [OSError(), dict(fallback=["test/other"])]
        self.assertEqual(agent.queue(managed=True), dict(fallback=[], unavailable=True))
        read.side_effect = [OSError("projects"), OSError("maintainer")]
        with self.assertRaisesRegex(OSError, "projects"):
            agent.queue()
        read.side_effect = [OSError("projects"), OSError("maintainer")]
        with self.assertRaisesRegex(OSError, "projects"):
            agent.queue(managed=True)

    @patch("agent.queue", return_value=dict(fallback=[], unavailable=True))
    def test_projects_outage_delays_production_without_withdrawing_it(self, read):
        with self.assertRaises(OSError):
            agent.production_request()
        read.return_value = dict(production=dict(pr=1))
        self.assertEqual(agent.production_request(), dict(pr=1))
        read.return_value = dict()
        self.assertIsNone(agent.production_request())

    def test_worker_identity_is_distinct_from_ui_and_bound_to_attempt(self):
        image = source.IMAGE
        text = (f"image={image}\ndigest={NEW}\nimmutable_ref={image}@{NEW}\n"
                f"tags={image}:develop,{image}:{HEAD}\nui_immutable_ref={image}@{OLD}\n"
                f"ui_tag={image}:ui-{HEAD}\ncommit={HEAD}\nrun_id=12\nrun_attempt=2")
        self.assertEqual(source.checksum(text, HEAD, (12, 2), worker=True), NEW)
        for rejected in [text.replace(NEW, OLD), text.replace("attempt=2", "attempt=1"),
                         text.replace("digest=" + NEW, "digest=" + OLD), text.replace(HEAD, LIVE)]:
            with self.assertRaises(ValueError):
                source.checksum(rejected, HEAD, (12, 2), worker=True)

    @patch("ui_release.merged", return_value=True)
    def test_only_packaged_worker_inputs_schedule_a_restart(self, merged):
        def change(path):
            history = Mock()
            history.git.return_value = f"\x1e{TIP}\x1f{LIVE} {'2' * 40}\x1f\x00\n{path}\0"
            result = worker.candidate(history, LIVE, TIP)
            history.git.assert_called_once_with(
                "log", "--first-parent", "-m", "--no-renames", "--name-only", "-z",
                "--format=%x1e%H%x1f%P%x1f", f"{LIVE}..{TIP}")
            return result
        for path in ("src/review/pc/stitch-codex.service", "src/review/tools/fallback.ts",
                     "src/review/preview.ts", "src/review/ui/panel.js", "src/fixtures/project.ts",
                     "src/worker.test.ts", "src/review/nested/example.test.ts", "src/notes.md"):
            self.assertIsNone(change(path), path)
        for path in ("src/worker.ts", "src/review/manual.ts", "src/project-profiles.json",
                     "src/integration-template.md", "src/release-template.md", "Dockerfile",
                     "bun.lock", "package.json"):
            self.assertEqual(change(path), worker.Candidate((TIP,), 1), path)

    @patch("ui_release.merged", return_value=True)
    def test_merge_history_rejects_mixed_intermediates_and_unrelated_tips(self, merged):
        history = Mock()
        paths = {TIP: "src/worker.ts", HEAD: "src/review/manual.ts"}

        def git(command, *args):
            self.assertEqual(command, "log")
            rev_range = args[-1]
            if rev_range.startswith("foreign.."):
                raise subprocess.CalledProcessError(128, ["git", "log"])
            if rev_range.startswith("side.."):
                return f"\x1e{TIP}\x1f{HEAD} {'2' * 40}\x1f\x00\n{paths[TIP]}\0"
            return (f"\x1e{TIP}\x1f{HEAD} {'2' * 40}\x1f\x00\n{paths[TIP]}\0"
                    f"\x1e{HEAD}\x1f{LIVE} {'3' * 40}\x1f\x00\n{paths[HEAD]}\0")
        history.git = git
        self.assertEqual(worker.candidate(history, LIVE, TIP), worker.Candidate((TIP,), 2))
        paths[TIP] = "src/ui/panel.js"
        self.assertEqual(worker.candidate(history, LIVE, TIP), worker.Candidate((HEAD, TIP), 1))
        paths[HEAD] += "\0src/page.ts"
        self.assertIsNone(worker.candidate(history, LIVE, TIP))
        with self.assertRaisesRegex(ValueError, "Worker outside develop history"):
            worker.candidate(history, "foreign", TIP)
        with self.assertRaisesRegex(ValueError, "Worker outside develop history"):
            worker.candidate(history, "side", TIP)
        merged.return_value = False
        with self.assertRaises(ValueError):
            worker.candidate(history, LIVE, TIP)

    @patch("ui_release.merged", return_value=True)
    def test_candidate_uses_single_bounded_git_log_on_real_history(self, merged):
        with tempfile.TemporaryDirectory() as root:
            def git(*args):
                return subprocess.check_output(
                    ["git", "-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.org",
                     "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                    text=True).strip()

            def commit(name, text):
                path = Path(root) / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)
                git("add", ".")
                git("commit", "-qm", text)
                return git("rev-parse", "HEAD")

            git("init", "-q", "-b", "develop")
            live = commit("src/worker.ts", "base")
            git("switch", "-qc", "feat-1")
            side = commit("src/worker.ts", "v1")
            git("switch", "-q", "develop")
            git("merge", "--no-ff", "-qm", "merge 1", "feat-1")
            first = git("rev-parse", "HEAD")
            git("switch", "-qc", "feat-2")
            commit("src/ui/panel.js", "ui only")
            git("switch", "-q", "develop")
            git("merge", "--no-ff", "-qm", "merge 2", "feat-2")
            tip = git("rev-parse", "HEAD")

            history = object.__new__(source.History)
            history.path = str(Path(root) / ".git")
            calls = []
            orig = history.git

            def spy(*args):
                calls.append(args)
                return orig(*args)
            history.git = spy

            self.assertEqual(worker.candidate(history, live, tip), worker.Candidate((first, tip), 1))
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], "log")
            with self.assertRaisesRegex(ValueError, "Worker outside develop history"):
                worker.candidate(history, side, tip)
            with self.assertRaisesRegex(ValueError, "Worker outside develop history"):
                worker.candidate(history, "0" * 40, tip)
            self.assertIsNone(worker.candidate(history, tip, tip))


class Site:
    def __init__(self):
        self.digest = OLD
        self.rows = [dict(status="done", deploymentId="initial")]
        self.calls = []
        self.busy = False
        self.failure = False
        self.timeout = False
        self.revision = HEAD

    def history(self):
        return self.rows

    def config(self):
        return self.digest

    def check(self, digest, previous):
        if self.digest != digest or previous != self.rows[0]["deploymentId"]:
            raise ValueError("manual change")

    def control(self, container, action, *args):
        if action == "check":
            return "confirmed"
        self.calls.append(action)
        if action == "lock":
            return "busy" if self.busy else "locked"
        return "staged" if action == "stage" else action

    def replica(self, digest):
        container, revision = self.inspect(digest)
        return container, revision, "healthy"

    def inspect(self, digest):
        if digest == NEW and self.failure:
            raise worker.UnhealthyWorker("unhealthy")
        return (BEFORE, LIVE) if digest == OLD else ("after", self.revision)

    def select(self, old, new, previous):
        self.check(old, previous)
        self.digest = new
        self.calls.append("select")

    def deploy(self, title):
        self.calls.append("deploy")
        self.rows.insert(0, dict(title=title, deploymentId=title, status="done"))
        if self.timeout:
            raise TimeoutError()


class Rollout(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "worker-attempt.json"
        self.site = Site()
        self.state = dict(old=OLD, new=NEW, previous="initial", container=BEFORE,
                          live=LIVE, sha=HEAD)

    @patch("ui_release.tip", return_value=LIVE)
    def test_current_manual_release_clears_old_notice_only_when_applying(self, tip):
        worker.run(self.site, self.root, False)
        self.assertEqual(self.site.calls, [])
        with patch.object(self.site, "control", wraps=self.site.control) as control:
            worker.run(self.site, self.root, True)
            control.assert_called_once_with(BEFORE, "clear", LIVE)

    def test_intervening_changes_between_reads_prevent_clearing(self):
        cleared = self.root / "worker-cleared.json"

        with self.subTest("config changes before check"):
            site = Site()
            history = site.history

            def config_changed_during_history():
                site.digest = NEW
                return history()

            with patch.object(site, "history", side_effect=config_changed_during_history), \
                    patch("ui_release.tip", return_value=LIVE), \
                    self.assertRaisesRegex(ValueError, "manual change"):
                worker.run(site, self.root, True)
            self.assertEqual(site.calls, [])
            self.assertFalse(cleared.exists())

        with self.subTest("deployment changes before check"):
            site = Site()
            first_read = True

            def history_changed_between_reads():
                nonlocal first_read
                rows = list(site.rows)
                if first_read:
                    first_read = False
                    site.rows.insert(0, dict(status="done", deploymentId="manual"))
                return rows

            with patch.object(site, "history", side_effect=history_changed_between_reads), \
                    patch("ui_release.tip", return_value=LIVE), \
                    self.assertRaisesRegex(ValueError, "manual change"):
                worker.run(site, self.root, True)
            self.assertEqual(site.calls, [])
            self.assertFalse(cleared.exists())

        with self.subTest("develop tip advances when first tip matches live"):
            site = Site()
            with patch("ui_release.tip", side_effect=[LIVE, TIP]) as tip:
                worker.run(site, self.root, True)
            self.assertEqual(tip.call_count, 2)
            self.assertEqual(site.calls, [])
            self.assertFalse(cleared.exists())

        with self.subTest("waiting attempt does not clear when develop tip advances"):
            site = Site()
            self.path.write_text(json.dumps(dict(self.state, phase="waiting", token="f" * 32)))
            with patch("ui_release.tip", side_effect=[LIVE, TIP]) as tip:
                worker.run(site, self.root, True)
            self.assertEqual(tip.call_count, 2)
            self.assertEqual(site.calls, [])
            self.assertFalse(cleared.exists())
            self.path.unlink()

    def test_steady_state_deduplicates_polling_and_caches_cleared_baseline(self):
        with patch("ui_release.tip", return_value=LIVE) as tip, \
                patch.object(self.site, "config", wraps=self.site.config) as config, \
                patch.object(self.site, "history", wraps=self.site.history) as history, \
                patch.object(self.site, "check", wraps=self.site.check) as check, \
                patch.object(self.site, "inspect", wraps=self.site.inspect) as inspect, \
                patch.object(self.site, "control", wraps=self.site.control) as control:
            # First tick verifies site.check and second tip before clearing and writing receipt.
            worker.run(self.site, self.root, True)
            self.assertEqual((config.call_count, history.call_count, check.call_count,
                              inspect.call_count, tip.call_count, control.call_count),
                             (1, 1, 1, 1, 2, 1))
            control.assert_called_once_with(BEFORE, "clear", LIVE)
            # Second steady-state tick skips clear and the extra tip read while keeping site.check.
            for m in (config, history, check, inspect, tip, control):
                m.reset_mock()
            worker.run(self.site, self.root, True)
            self.assertEqual((config.call_count, history.call_count, check.call_count,
                              inspect.call_count, tip.call_count, control.call_count),
                             (1, 1, 1, 1, 1, 0))
            # A manual container replacement invalidates the receipt and clears once.
            inspect.side_effect = lambda digest: ("e" * 64, LIVE)
            worker.run(self.site, self.root, True)
            control.assert_called_once_with("e" * 64, "clear", LIVE)
            control.reset_mock()
            worker.run(self.site, self.root, True)
            control.assert_not_called()
            # A waiting or aborted attempt still clears even if the receipt matches.
            for phase in ("waiting", "aborted"):
                self.path.write_text(json.dumps(dict(self.state, phase=phase, token="f" * 32)))
                worker.run(self.site, self.root, True)
                control.assert_called_once_with("e" * 64, "clear", LIVE)
                control.reset_mock()
            # A non-terminal history entry stops before inspecting.
            self.site.rows.append(dict(status="running", deploymentId="other"))
            with self.assertRaisesRegex(ValueError, "not settled"):
                worker.run(self.site, self.root, True)

    @patch("worker_rollout.prefetch")
    @patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD,), 1))
    @patch("ui_release.History")
    @patch("ui_release.release", return_value=(NEW, (1, 1)))
    @patch("ui_release.verified_run", return_value=(1, 1))
    def test_stage_invalidates_cleared_baseline_receipt(self, verify, release, history, candidate, pull):
        with patch("ui_release.tip", return_value=LIVE):
            worker.run(self.site, self.root, True)
        cleared = self.root / "worker-cleared.json"
        self.assertTrue(cleared.exists())
        self.site.busy = True
        with patch("ui_release.tip", return_value=TIP):
            worker.run(self.site, self.root, True)
        self.assertFalse(cleared.exists())

    def read(self):
        return json.loads(self.path.read_text())

    @patch("worker_rollout.prefetch")
    @patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD,), 3))
    @patch("ui_release.History")
    @patch("ui_release.tip", return_value=TIP)
    @patch("ui_release.release", return_value=(NEW, (1, 1)))
    @patch("ui_release.verified_run", return_value=(1, 1))
    def test_preview_busy_and_single_deploy(self, verify, release, tip, history, candidate, pull):
        worker.run(self.site, self.root, False)
        self.assertEqual(self.site.calls, [])
        self.site.busy = True
        worker.run(self.site, self.root, True)
        self.assertEqual(self.site.calls, ["stage", "lock"])
        self.site.busy = False
        worker.run(self.site, self.root, True)
        self.assertEqual(self.site.calls, ["stage", "lock", "stage", "lock", "select", "deploy", "done"])
        self.assertEqual(pull.call_args_list, [call(NEW, HEAD, cached=False), call(NEW, HEAD, cached=True)])
        self.assertEqual(self.read()["phase"], "done")

    @patch("worker_rollout.prefetch")
    @patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD, "d" * 40, TIP), 1))
    @patch("ui_release.History")
    @patch("ui_release.tip", return_value=TIP)
    @patch("ui_release.verified_run", return_value=(1, 1))
    def test_cancelled_candidate_checks_use_the_next_equivalent_build(self, verify, tip, history, candidate, pull):
        tried = []

        def release(sha, worker=False):
            tried.append(sha)
            if sha != TIP:
                raise source.Cancelled(sha)
            return NEW, (1, 1)
        self.site.revision = TIP

        def checks(sha):
            if sha != TIP:
                raise source.Cancelled(sha)
            return (1, 1)

        verify.side_effect = checks
        with patch("ui_release.release", side_effect=release):
            worker.run(self.site, self.root, True)
            self.assertEqual(tried, [HEAD, "d" * 40, TIP])
            self.assertEqual(self.site.calls, ["stage", "lock", "select", "deploy", "done"])
            pull.assert_called_once_with(NEW, TIP, cached=False)
            self.assertEqual((self.read()["sha"], self.read()["candidate"]), (TIP, HEAD))
            self.path.write_text(json.dumps(dict(self.read(), phase="reverted")))
            self.site.digest = OLD
            self.site.rows = [dict(status="done", deploymentId="initial")]
            tried.clear()
            worker.run(self.site, self.root, True)
            self.assertEqual(tried, [])
        with patch("ui_release.release", side_effect=source.Cancelled(TIP)), \
                self.assertRaisesRegex(ValueError, "No completed push checks"):
            self.path.unlink()
            worker.run(self.site, self.root, True)

    @patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD, TIP), 1))
    @patch("ui_release.History")
    @patch("ui_release.tip", return_value=TIP)
    def test_rerun_of_cancelled_merge_invalidates_fallback_even_when_tip_is_unchanged(self, tip, history, candidate):
        for when in ("download", "selection"):
            for outcome in (ValueError("failed"), source.PendingChecks("queued"), (2, 2)):
                with self.subTest(when=when, outcome=outcome):
                    self.site = Site()
                    self.site.revision = TIP
                    if self.path.exists():
                        self.path.unlink()
                    downloaded = False

                    def prefetch(*args, **kwargs):
                        nonlocal downloaded
                        downloaded = True

                    def checks(sha):
                        if sha == TIP:
                            return 1, 1
                        if downloaded and (when == "download" or self.site.digest == NEW):
                            if isinstance(outcome, Exception):
                                raise outcome
                            return outcome
                        raise source.Cancelled("displaced")

                    with patch("ui_release.release", side_effect=lambda sha, worker: (NEW, checks(sha))), \
                            patch("worker_rollout.prefetch", prefetch), patch("ui_release.verified_run", checks), \
                            self.assertRaises(ValueError):
                        worker.run(self.site, self.root, True)
                    self.assertEqual(self.site.digest, OLD)
                    expected = [] if when == "download" else ["stage", "lock", "select", "select", "abort"]
                    self.assertEqual(self.site.calls, expected)

    @patch("worker_rollout.time.sleep")
    def test_unhealthy_reverts_and_verified_rollback_releases_gate(self, sleep):
        self.site.failure = True
        with self.assertRaisesRegex(RuntimeError, "Restored"):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.site.digest, OLD)
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "select", "deploy", "reverted"])
        self.assertEqual(self.read()["phase"], "reverted")

    @patch("worker_rollout.prefetch", side_effect=ValueError("Unexpected image revision"))
    @patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD,), 1))
    @patch("ui_release.History")
    @patch("ui_release.tip", return_value=TIP)
    @patch("ui_release.release", return_value=(NEW, (1, 1)))
    def test_failed_download_never_stages_or_renews_a_candidate(self, release, tip, history, candidate, pull):
        for _ in range(2):
            with self.assertRaisesRegex(ValueError, "revision"):
                worker.run(self.site, self.root, True)
        self.assertEqual(self.site.calls, [])
        self.assertFalse(self.path.exists())
        self.path.write_text(json.dumps(dict(self.state, phase="waiting", token="f" * 32)))
        with self.assertRaisesRegex(ValueError, "revision"):
            worker.run(self.site, self.root, True)
        pull.assert_called_with(NEW, HEAD, cached=True)
        self.assertEqual(self.site.calls, [])
        self.assertEqual(self.read()["phase"], "waiting")

    def test_only_one_container_may_mount_the_worker_volume_and_it_must_own_the_service(self):
        site = object.__new__(worker.WorkerSite)
        site.service = "worker"
        container = "1" * 64
        second = "2" * 64
        # Run the actual remote shell against a fake Docker CLI. Filtering
        # by service in docker ps would conceal the other volume user.
        script = """
        sudo() {
            case "$3" in
              ps) echo "$FIRST"
                  case "$*" in *--filter*label=*) ;; *) if [ -n "$SECOND" ]; then echo "$SECOND"; fi ;; esac ;;
              inspect) case "$*" in
                   *com.docker.swarm.service.name*) echo "$FIRST $IMAGE healthy $REVISION $SERVICE" ;;
                   *) echo "$FIRST $IMAGE healthy $REVISION" ;;
                 esac ;;
              *) exit 2 ;;
            esac
        }
        """

        def remote(cmd):
            return subprocess.check_output(["sh", "-ec", script + cmd], text=True, env=env).strip()

        env = dict(FIRST=container, SECOND="", IMAGE=source.IMAGE + "@" + OLD,
                   REVISION=LIVE, SERVICE="worker")
        with patch("worker_rollout.remote", remote):
            self.assertEqual(site.replica(OLD), (container, LIVE, "healthy"))
            env["SECOND"] = second
            with self.assertRaises(subprocess.CalledProcessError):
                site.replica(OLD)
            env.update(SECOND="", SERVICE="other")
            with self.assertRaisesRegex(ValueError, "Unexpected"):
                site.replica(OLD)
            env.update(FIRST="", SERVICE="worker")
            with self.assertRaises(worker.NotStarted):
                site.replica(OLD)

    @patch("worker_rollout.time.sleep")
    @patch("worker_rollout.remote")
    @patch("worker_rollout.public_health")
    def test_only_explicit_failure_confirms_a_bad_replica(self, public, remote, sleep):
        site = object.__new__(worker.WorkerSite)
        site.service = "worker"
        container = "1" * 64
        for health in ("starting", "unhealthy", "healthy"):
            remote.return_value = f"{container} {source.IMAGE}@{NEW} {health} {HEAD} worker"
            if health == "starting":
                with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                    worker.healthy(site, NEW, HEAD, dict(sha=HEAD, token="2" * 32))
            elif health == "unhealthy":
                self.assertIsNone(worker.healthy(site, NEW, HEAD, dict(sha=HEAD, token="2" * 32)))
            else:
                self.assertEqual(site.inspect(NEW), (container, HEAD))
        public.assert_called_once()

    @patch("worker_rollout.time.sleep")
    def test_replica_that_never_starts_reverts_after_a_second_window(self, sleep):
        inspect = self.site.inspect
        for reason in ("No running worker", "Worker still starting"):
            self.setUp()
            inspect = self.site.inspect

            def crashing(digest, reason=reason, inspect=inspect):
                if digest == NEW:
                    raise worker.NotStarted(reason)
                return inspect(digest)
            with patch.object(self.site, "inspect", crashing):
                with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                    worker.rollout(self.site, self.path, self.state, lambda: True)
                self.assertEqual(self.read()["phase"], "deploy")
                self.assertTrue(self.read()["stalled"])
                self.assertEqual(self.site.digest, NEW)
                self.assertEqual(self.site.calls, ["lock", "select", "deploy"])
                with self.assertRaisesRegex(RuntimeError, "Restored"):
                    worker.recover(self.site, self.path, worker.load_attempt(self.path))
            self.assertEqual(self.site.digest, OLD)
            self.assertEqual(self.site.calls, ["lock", "select", "deploy", "select", "deploy", "reverted"])
            self.assertEqual(self.read()["phase"], "reverted")

    @patch("worker_rollout.time.sleep")
    def test_slow_start_and_lost_ssh_never_count_as_a_failed_start(self, sleep):
        inspect = self.site.inspect
        answers = []

        def probe(digest):
            if digest == NEW and answers:
                raise answers[0]
            return inspect(digest)
        with patch.object(self.site, "inspect", probe):
            answers.append(worker.NotStarted("Worker still starting"))
            with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                worker.rollout(self.site, self.path, self.state, lambda: True)
            self.assertTrue(self.read()["stalled"])
            for _ in range(3):
                answers[0] = TimeoutError("SSH unavailable")
                with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                    worker.recover(self.site, self.path, worker.load_attempt(self.path))
                self.assertNotIn("stalled", self.read())
                answers[0] = worker.NotStarted("No running worker")
                with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                    worker.recover(self.site, self.path, worker.load_attempt(self.path))
                self.assertEqual((self.read()["phase"], self.site.digest), ("deploy", NEW))
            with patch.object(self.site, "history", side_effect=OSError("Dokploy unavailable")), \
                    self.assertRaises(OSError):
                worker.recover(self.site, self.path, worker.load_attempt(self.path))
            self.assertNotIn("stalled", self.read())
            with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
                worker.recover(self.site, self.path, worker.load_attempt(self.path))
            self.assertEqual((self.read()["phase"], self.site.digest), ("deploy", NEW))
            for forged in ("false", "true", 1, False, None):
                self.path.write_text(json.dumps(dict(self.read(), stalled=forged)))
                with self.assertRaisesRegex(ValueError, "Invalid worker attempt"):
                    worker.load_attempt(self.path)
            self.path.write_text(json.dumps({k: v for k, v in self.read().items() if k != "stalled"}))
            self.assertEqual(self.site.calls, ["lock", "select", "deploy"])
            answers.clear()
            worker.recover(self.site, self.path, worker.load_attempt(self.path))
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "done"])

    @patch("worker_rollout.time.sleep")
    @patch("worker_rollout.public_health")
    def test_only_docker_reports_distinguish_a_failed_start_from_an_outage(self, public, sleep):
        site = object.__new__(worker.WorkerSite)
        site.service = "worker"
        state = dict(sha=HEAD, token="2" * 32)
        starting = f"{'1' * 64} {source.IMAGE}@{NEW} starting {HEAD} worker"
        down = subprocess.CalledProcessError(255, "ssh")
        quarter = ui.PROBES // 4
        for answers, verdict in (
                (["absent"] * ui.PROBES, worker.Stalled),
                ([starting] * ui.PROBES, worker.Stalled),
                ([down] * quarter + ["absent", starting] * ui.PROBES, worker.Stalled),
                ([down] * ui.PROBES, RuntimeError),
                (["absent"] * (ui.PROBES - 1) + [down], RuntimeError),
                ([down] * (quarter + 1) + ["absent"] * ui.PROBES, RuntimeError),
                ([f"{'1' * 64} {source.IMAGE}@{OLD} healthy {LIVE} worker"] * ui.PROBES, RuntimeError)):
            with patch("worker_rollout.remote", side_effect=answers[:ui.PROBES]), \
                    self.assertRaisesRegex(RuntimeError, "unconfirmed") as raised:
                worker.healthy(site, NEW, HEAD, state)
            self.assertIs(type(raised.exception), verdict)

    @patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD, TIP), 2))
    @patch("ui_release.History")
    @patch("ui_release.tip", return_value=TIP)
    @patch("worker_rollout.prefetch")
    def test_pending_checks_renew_the_waiting_candidate_without_restaging(self, pull, tip, history, candidate):
        pending = source.PendingChecks("ci.yml")
        waiting = dict(self.state, phase="waiting", token="f" * 32, candidate=HEAD)
        with patch("ui_release.release", side_effect=pending):
            with self.assertRaises(source.PendingChecks):
                worker.run(self.site, self.root, True)
            self.assertEqual(self.site.calls, [])
            self.path.write_text(json.dumps(waiting))
            with self.assertRaises(source.PendingChecks):
                worker.run(self.site, self.root, False)
            self.assertEqual(self.site.calls, [])
            pull.assert_not_called()
            for _ in range(6):
                with self.assertRaises(source.PendingChecks):
                    worker.run(self.site, self.root, True)
            self.assertEqual(pull.call_args_list, [call(NEW, HEAD, cached=True)] * 6)
            self.assertEqual(self.site.calls, ["seen"] * 6)
            for error in (ConnectionError("pull failed"), ValueError("wrong revision")):
                with patch("worker_rollout.prefetch", side_effect=error) as missing, self.assertRaises(type(error)):
                    worker.run(self.site, self.root, True)
                missing.assert_called_once_with(NEW, HEAD, cached=True)
                self.assertEqual(self.site.calls, ["seen"] * 6)
            self.assertEqual(self.read(), waiting)
            with patch.object(self.site, "control", side_effect=ValueError("Invalid command")), \
                    self.assertRaises(source.PendingChecks):
                worker.run(self.site, self.root, True)
            self.path.write_text(json.dumps(dict(waiting, live=TIP, sha=HEAD, candidate=HEAD)))
            self.site.calls.clear()
            with self.assertRaises(source.PendingChecks):
                worker.run(self.site, self.root, True)
            self.assertEqual(self.site.calls, [])
        with patch("ui_release.release", side_effect=ValueError("failed")), self.assertRaises(ValueError):
            self.path.write_text(json.dumps(waiting))
            worker.run(self.site, self.root, True)
        self.assertEqual(self.site.calls, [])

    @patch("worker_rollout.time.sleep")
    def test_ssh_outage_reconciles_the_same_deployment_without_rollback(self, sleep):
        inspect = self.site.inspect

        def offline(digest):
            if digest == NEW:
                raise TimeoutError("SSH unavailable")
            return inspect(digest)
        with patch.object(self.site, "inspect", offline), self.assertRaisesRegex(RuntimeError, "unconfirmed"):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.read()["phase"], "deploy")
        self.assertEqual(self.site.digest, NEW)
        with patch.object(self.site, "control", side_effect=OSError()), self.assertRaisesRegex(
                RuntimeError, "unconfirmed"):
            worker.recover(self.site, self.path, self.read())
        worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "done"])

    @patch("sys.argv", ["rollout", "--apply"])
    def test_interrupted_ui_finishes_verification_before_worker_can_start(self):
        # A completed UI deploy still needs to verify the original worker.
        from test_ui_rollout import Fixture, OLD as UI_OLD, NEW as UI_NEW, LIVE as UI_LIVE, SHA, WORKER
        panel = Fixture()
        path = self.root / "attempt.json"
        baseline = dict(old=UI_OLD, live=UI_LIVE, previous="base", worker=WORKER, tip=SHA)
        with patch("ui_rollout.wait_for", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            ui.rollout(panel, path, baseline, SHA, UI_NEW, lambda: True)
        with patch.dict(os.environ, UI_STATE=str(self.root)), patch("ui_rollout.Production", return_value=panel), \
                patch("worker_rollout.WorkerSite", return_value=self.site), patch("ui_release.tip", return_value=HEAD), \
                patch("ui_release.History"), patch("worker_rollout.candidate", return_value=worker.Candidate((HEAD,), 1)), \
                patch("ui_release.release", return_value=(NEW, (1, 1))), patch("worker_rollout.prefetch"), \
                patch("ui_release.verified_run", return_value=(1, 1)):
            worker.main()
            self.assertEqual(self.site.calls, [])
            ui.main()
            self.assertEqual(json.loads(path.read_text())["phase"], "done")
            self.assertEqual(panel.writes, [UI_NEW])
            worker.main()
            self.assertEqual(self.site.calls, ["stage", "lock", "select", "deploy", "done"])

    @patch("sys.argv", ["rollout", "--apply"])
    def test_ui_yields_to_interrupted_worker_but_not_a_busy_queue(self):
        self.site.timeout = True
        with self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        with patch.dict(os.environ, UI_STATE=str(self.root)), patch("ui_rollout.Production"), \
                patch("ui_release.tip", return_value=HEAD) as tip, patch("ui_release.History") as history:
            history.return_value.dashboard.return_value = False
            history.return_value.latest_ui.return_value = HEAD
            ui.main()
            tip.assert_not_called()
            worker.run(self.site, self.root, True)
            self.assertEqual(self.read()["phase"], "done")
            self.assertEqual(self.site.calls, ["lock", "select", "deploy", "done"])
            self.path.write_text(json.dumps(dict(self.read(), phase="waiting")))
            ui.main()
            tip.assert_called_once()
            self.assertEqual(json.loads((self.root / "attempt.json").read_text())["phase"], "manual")

    @patch("sys.argv", ["rollout", "--apply"])
    def test_both_timers_reject_invalid_journals_before_any_deployment(self):
        panel = self.root / "attempt.json"
        waiting = dict(self.state, phase="waiting", token="f" * 32)
        from test_ui_rollout import WORKER
        restore = dict(self.state, phase="restore", token="a" * 16, worker=WORKER, tip=TIP)
        with patch.dict(os.environ, UI_STATE=str(self.root)), patch("ui_rollout.Production") as production, \
                patch("ui_release.tip", side_effect=AssertionError("unexpected GitHub read")) as tip:
            for path, invalid in (
                    (self.path, dict(phase="waiting")),
                    (self.path, dict(waiting, stalled="false")),
                    (self.path, dict(waiting, stalled=True)),
                    (panel, dict(phase="done")),
                    (panel, dict(phase="manual", sha="invalid", tip=TIP)),
                    (panel, dict(restore, token="bad")),
                    (panel, dict(restore, new=OLD)),
                    (panel, dict(restore, worker="")),
                    (panel, dict(restore, sha="bad"))):
                with self.subTest(path=path.name, invalid=invalid):
                    path.write_text(json.dumps(invalid))
                    with self.assertRaisesRegex(ValueError, "Invalid"):
                        ui.main()
                    with self.assertRaisesRegex(ValueError, "Invalid"):
                        worker.run(self.site, self.root, True)
                    self.assertEqual(json.loads(path.read_text()), invalid)
                    path.unlink()
            tip.assert_not_called()
            production.return_value.select.assert_not_called()
            production.return_value.deploy.assert_not_called()
            self.assertEqual(self.site.calls, [])

    @patch("sys.argv", ["rollout", "--apply"])
    @patch("ui_release.tip", return_value=LIVE)
    @patch("ui_rollout.Production")
    def test_both_timers_accept_short_ui_receipts_and_legacy_worker_candidate(self, production, tip):
        self.path.write_text(json.dumps(dict(self.state, phase="waiting", token="f" * 32)))
        with patch.dict(os.environ, UI_STATE=str(self.root)):
            for phase in ("manual", "done"):
                (self.root / "attempt.json").write_text(json.dumps(dict(phase=phase, sha=HEAD, tip=LIVE)))
                ui.main()
                worker.run(self.site, self.root, True)
        self.assertEqual(self.site.calls, ["clear", "clear"])

    def test_pre_dispatch_abort_follows_the_volume_but_checks_the_live_revision(self):
        with patch.object(self.site, "inspect", return_value=("replacement", LIVE)), \
                patch.object(self.site, "control", wraps=self.site.control) as control, \
                self.assertRaisesRegex(RuntimeError, "Stale worker"):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        control.assert_called_with("replacement", "abort", HEAD, self.state["token"])
        self.assertEqual(self.read()["phase"], "aborted")
        with patch.object(self.site, "replica", return_value=("manual", TIP, "healthy")), \
                self.assertRaisesRegex(ValueError, "changed before abort"):
            worker.recover(self.site, self.path, dict(self.state, phase="reserve"))
        self.assertEqual(self.site.calls, ["lock", "abort"])

    def test_changed_tip_before_post_undoes_selection(self):
        fresh = Mock(side_effect=[True, False])
        with self.assertRaisesRegex(ValueError, "Superseded"):
            worker.rollout(self.site, self.path, self.state, fresh)
        self.assertEqual(self.site.calls, ["lock", "select", "select", "abort"])
        self.assertEqual(self.site.digest, OLD)

    @patch("worker_rollout.time.sleep")
    def test_replica_replaced_during_final_freshness_read_aborts_on_its_successor(self, sleep):
        def fresh():
            if self.site.digest == NEW:
                self.site.inspect = Mock(return_value=("replacement", LIVE))
            return True
        with patch.object(self.site, "control", wraps=self.site.control) as control, \
                self.assertRaisesRegex(ValueError, "replica"):
            worker.rollout(self.site, self.path, self.state, fresh)
        control.assert_called_with("replacement", "abort", HEAD, self.state["token"])
        self.assertEqual(self.site.calls, ["lock", "select", "select", "abort"])
        self.assertEqual(self.read()["phase"], "aborted")

    def test_manual_image_change_during_final_token_probe_never_dispatches(self):
        control = self.site.control
        manual = "sha256:" + "3" * 64

        def changed(container, action, *args):
            if action == "check" and container == BEFORE:
                self.site.digest = manual
            return control(container, action, *args)

        with patch.object(self.site, "control", changed), self.assertRaisesRegex(ValueError, "manual"):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.site.digest, manual)
        self.assertEqual(self.site.calls, ["lock", "select"])
        self.assertEqual(self.read()["phase"], "select")
        # Only the operator can resolve a conflicting target.
        self.site.digest = OLD
        worker.run(self.site, self.root, True)
        self.assertEqual(self.site.calls, ["lock", "select", "abort"])

    def test_lost_token_after_selection_prevents_dispatch(self):
        control = self.site.control

        def lost(container, action, *args):
            if action == "check" and container == BEFORE:
                return "lost"
            return control(container, action, *args)
        with patch.object(self.site, "control", lost), self.assertRaisesRegex(ValueError, "reservation"):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.site.calls, ["lock", "select", "select", "abort"])
        self.assertEqual(self.site.digest, OLD)

    def test_failed_read_before_dispatch_releases_the_worker(self):
        check = self.site.check
        failed = []

        def flaky(digest, previous):
            if digest == NEW and not failed:
                failed.append(digest)
                raise TimeoutError()
            return check(digest, previous)
        with patch.object(self.site, "check", flaky), self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.site.calls, ["lock", "select", "select", "abort"])
        self.assertEqual(self.site.digest, OLD)
        self.assertEqual(self.read()["phase"], "aborted")

    @patch("worker_rollout.time.sleep")
    def test_failed_read_before_rollback_retries_the_restore(self, sleep):
        self.site.failure = True
        check = self.site.check
        restored = []

        def flaky(digest, previous):
            if digest == OLD:
                restored.append(digest)
                if len(restored) == 2:
                    raise TimeoutError()
            return check(digest, previous)
        with patch.object(self.site, "check", flaky), self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "select"])
        self.assertEqual(self.read()["phase"], "restore")
        with self.assertRaisesRegex(RuntimeError, "Restored"):
            worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "select", "deploy", "reverted"])
        self.assertEqual(self.read()["phase"], "reverted")

    def test_recovery_rechecks_dokploy_after_probes_before_resuming_work(self):
        for phase in ("reserve", "select", "accept", "accept_rollback"):
            with self.subTest(phase=phase):
                site = Site()
                site.digest = NEW if phase == "accept" else OLD
                attempt = dict(self.state, phase=phase, token="e" * 32)
                self.path.write_text(json.dumps(attempt))
                inspect = site.inspect

                def changed(digest):
                    site.rows.insert(0, dict(deploymentId="manual", status="running"))
                    return inspect(digest)

                with patch.object(site, "inspect", changed), self.assertRaisesRegex(ValueError, "manual"):
                    worker.run(site, self.root, True)
                self.assertEqual(site.calls, [])
                self.assertEqual(self.read(), attempt)

    def test_invalid_journal_cannot_restore_or_release_a_worker(self):
        attempt = dict(self.state, phase="restore", token="f" * 32, candidate=HEAD)
        for invalid in (dict(phase="unknown"), dict(token="foreign"), dict(sha="not-a-revision"),
                        dict(new=OLD), dict(previous=""), dict(live=HEAD), dict(candidate=None), dict(container="invalid")):
            with self.subTest(invalid=invalid):
                contents = json.dumps(dict(attempt, **invalid))
                self.path.write_text(contents)
                with self.assertRaisesRegex(ValueError, "Invalid worker attempt"):
                    worker.run(self.site, self.root, True)
                self.assertEqual(self.path.read_text(), contents)
                self.assertEqual(self.site.calls, [])

    def test_lost_reply_reconciles_the_exact_deploy_once(self):
        self.site.timeout = True
        with self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "done"])

    @patch("worker_rollout.time.sleep")
    def test_lost_rollback_unlock_replays_only_the_verified_acknowledgement(self, sleep):
        self.site.failure = True
        control = self.site.control
        released = False

        def lost(container, action, *args):
            nonlocal released
            if released and action == "check":
                raise ValueError("Reservation lost")
            result = control(container, action, *args)
            if action == "reverted" and not released:
                released = True
                raise TimeoutError()
            return result

        with patch.object(self.site, "control", lost):
            with self.assertRaises(TimeoutError):
                worker.rollout(self.site, self.path, self.state, lambda: True)
            self.assertEqual(self.read()["previous"], self.site.rows[0]["deploymentId"])
            with patch.object(self.site, "inspect", return_value=("after", TIP)), \
                    self.assertRaisesRegex(ValueError, "changed"):
                worker.run(self.site, self.root, True)
            with patch.object(self.site, "rows", [dict(deploymentId="operator")]), \
                    self.assertRaisesRegex(ValueError, "manual change"):
                worker.run(self.site, self.root, True)
            worker.run(self.site, self.root, True)
        self.assertEqual(self.read()["phase"], "reverted")
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "select", "deploy",
                                           "reverted", "reverted"])

    def test_lost_unlock_cannot_roll_back_a_resumed_worker(self):
        control = self.site.control

        def lost(container, action, *args):
            if action == "done":
                raise TimeoutError()
            return control(container, action, *args)
        with patch.object(self.site, "control", lost), self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.read()["phase"], "accept")
        self.site.failure = True
        with self.assertRaisesRegex(ValueError, "unhealthy"):
            worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.digest, NEW)
        self.site.failure = False
        worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "done"])

    def test_unconfirmed_or_intervening_write_is_never_overwritten(self):
        self.site.timeout = True
        with self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.site.rows[0]["title"] = "manual"
        with self.assertRaisesRegex(ValueError, "superseded"):
            worker.recover(self.site, self.path, self.read())
        self.site.rows.pop(0)
        with patch("ui_rollout.time.sleep"), self.assertRaisesRegex(ValueError, "Unconfirmed"):
            worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.calls, ["lock", "select", "deploy"])

    @patch.dict(os.environ, ENV_ID="prod")
    def test_pinned_application_and_digest_only_update(self):
        site = object.__new__(worker.WorkerSite)
        site.api = Mock()
        site.service = "worker"
        site.target = {"applicationId": "id"}
        app = dict(**site.target, name="stitch-worker", appName="worker", environmentId="prod",
                   replicas=1, sourceType="docker", autoDeploy=False, branch="develop",
                   dockerImage=source.IMAGE + "@" + OLD)

        def call(method, body=None, **kwargs):
            if method == "application.one":
                return app
            if method == "deployment.all":
                return self.site.rows
            self.assertEqual(method, "application.update")
            self.assertEqual(set(body), {"dockerImage", "applicationId"})
            app.update(body)
        site.api.call.side_effect = call
        for wrong in [dict(autoDeploy=True), dict(replicas=2), dict(name="stitch-maintainer"),
                      dict(sourceType="github"), dict(dockerImage=source.IMAGE + ":develop")]:
            with patch.dict(app, wrong), self.assertRaises(ValueError):
                site.select(OLD, NEW, "initial")
        site.select(OLD, NEW, "initial")
        self.assertEqual(site.config(), NEW)
