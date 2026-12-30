import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import agent
import ui_release as source
import worker_rollout as worker

LIVE = "a" * 40
HEAD = "b" * 40
TIP = "c" * 40
OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64


class Evidence(unittest.TestCase):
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
        read.side_effect = [[main], OSError()]
        self.assertEqual(agent.queue(), [main])

    @patch.dict(os.environ, STITCH_SPLIT_WORKERS="1")
    @patch("agent.worker_queue")
    def test_projects_outage_keeps_the_maintainer_queue(self, read):
        control = agent.OWNER + "/" + agent.CONTROL
        own = dict(repo=control, pr=5)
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
    def test_merge_history_rejects_mixed_intermediates_and_unrelated_tips(self, merged):
        history = Mock()
        paths = {TIP: "src/worker.ts", HEAD: "src/review/manual.ts"}

        def git(command, *args):
            if command == "rev-list":
                return "\n".join([TIP, HEAD, LIVE])
            if command == "show":
                return "one two"
            return paths[args[-1]] + "\0"
        history.git = git
        self.assertEqual(worker.candidate(history, LIVE, TIP), (TIP, 2))
        paths[TIP] = "src/ui/panel.js"
        self.assertEqual(worker.candidate(history, LIVE, TIP), (HEAD, 1))
        paths[HEAD] += "\0src/page.ts"
        self.assertIsNone(worker.candidate(history, LIVE, TIP))
        with self.assertRaises(ValueError):
            worker.candidate(history, "foreign", TIP)
        merged.return_value = False
        with self.assertRaises(ValueError):
            worker.candidate(history, LIVE, TIP)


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

    def inspect(self, digest):
        if digest == NEW and self.failure:
            raise ValueError("unhealthy")
        return ("before", LIVE) if digest == OLD else ("after", self.revision)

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
        self.state = dict(old=OLD, new=NEW, previous="initial", container="before",
                          live=LIVE, sha=HEAD)

    def read(self):
        return json.loads(self.path.read_text())

    @patch("worker_rollout.prefetch")
    @patch("worker_rollout.candidate", return_value=(HEAD, 3))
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
        pull.assert_called_once_with(NEW, HEAD)
        self.assertEqual(self.read()["phase"], "done")

    @patch("worker_rollout.prefetch")
    @patch("worker_rollout.candidate", return_value=(HEAD, 1))
    @patch("ui_release.History")
    @patch("ui_release.tip", return_value=TIP)
    @patch("ui_release.verified_run", return_value=(1, 1))
    def test_cancelled_candidate_checks_use_the_next_equivalent_build(self, verify, tip, history, candidate, pull):
        history.return_value.git.return_value = "\n".join([TIP, "d" * 40, HEAD, LIVE])
        tried = []

        def release(sha, worker=False):
            tried.append(sha)
            if sha != TIP:
                raise source.Cancelled(sha)
            return NEW, (1, 1)
        self.site.revision = TIP
        with patch("ui_release.release", side_effect=release):
            worker.run(self.site, self.root, True)
            self.assertEqual(tried, [HEAD, "d" * 40, TIP])
            self.assertEqual(self.site.calls, ["stage", "lock", "select", "deploy", "done"])
            pull.assert_called_once_with(NEW, TIP)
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

    @patch("worker_rollout.time.sleep")
    def test_unhealthy_reverts_and_verified_rollback_releases_gate(self, sleep):
        self.site.failure = True
        with self.assertRaisesRegex(RuntimeError, "Restored"):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        self.assertEqual(self.site.digest, OLD)
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "select", "deploy", "reverted"])
        self.assertEqual(self.read()["phase"], "reverted")

    def test_changed_tip_before_post_undoes_selection(self):
        fresh = Mock(side_effect=[True, False])
        with self.assertRaisesRegex(ValueError, "Superseded"):
            worker.rollout(self.site, self.path, self.state, fresh)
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

    def test_lost_reply_reconciles_the_exact_deploy_once(self):
        self.site.timeout = True
        with self.assertRaises(TimeoutError):
            worker.rollout(self.site, self.path, self.state, lambda: True)
        worker.recover(self.site, self.path, self.read())
        self.assertEqual(self.site.calls, ["lock", "select", "deploy", "done"])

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
