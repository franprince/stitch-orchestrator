import os
import pathlib
import tempfile
import unittest
from unittest.mock import Mock, patch

import agent as a
import test_agent


class ReleaseDisconnect(unittest.TestCase):
    def setUp(self):
        source = test_agent.Fallback()
        source.setUp()
        source.release()
        source.pr["labels"].append(dict(name=a.LABEL))
        source.run["triggering_actor"] = dict(login=a.OWNER)
        self.pc = dict(source.run, id=24, triggering_actor=dict(login=a.OWNER))
        source.runs.append(self.pc)
        self.source = source
        self.q = dict(source.q, disconnectRun=24)
        self.retry = dict(source.q, recoveryRun=24)
        self.jobs = [dict(id=60+i, name=name, run_id=24, run_attempt=1, head_sha=self.q["head"],
                          labels=["stitch-pc-24"], status="completed", conclusion="success",
                          runner_id=45+i, runner_name="stitch-"+"a"*16, steps=[dict(conclusion="success")])
                     for i, name in enumerate(self.q["jobs"])]
        self.jobs[0].update(conclusion="failure")
        self.jobs[0]["steps"].extend([dict(conclusion="cancelled"), dict(conclusion="skipped")])
        source.data["/actions/runs/24/attempts/1/jobs?per_page=100"] = dict(total_count=4, jobs=self.jobs)
        self.note = dict(annotation_level="failure", message=a.DISCONNECT+" Verify the machine is running.")
        source.data["/check-runs/60/annotations"] = [self.note]
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.enterContext(patch.object(a, "HOME", pathlib.Path(folder.name)))
        self.receipt = a.HOME / "dispatched" / "23-1"
        self.receipt.parent.mkdir()
        self.receipt.touch()
        self.posts = Mock()

        def api(repo, path, data=None, method="GET"):
            self.assertEqual(repo, self.q["repo"])
            if method != "GET":
                return self.posts(method, path, data)
            return source.get(path)

        def queue(managed=False, recover=None):
            if recover:
                return True
            return {"releaseRecovery": self.q} if managed else [self.retry]

        self.enterContext(patch.object(a, "api", api))
        self.queue = self.enterContext(patch.object(a, "queue", side_effect=queue))
        self.vm = self.enterContext(patch.object(a, "run_vm"))

    def pending(self, attempt=1):
        self.pc.update(run_attempt=attempt, status="in_progress", conclusion=None)
        job = dict(status="queued", conclusion=None, runner_name="", runner_id=0, steps=[])
        if attempt == 1:
            self.jobs[1].update(job)
        else:
            rows = [dict(j, **job, id=70+i, run_attempt=attempt) for i, j in enumerate(self.jobs)]
            self.source.data["/actions/runs/24/attempts/2/jobs?per_page=100"] = dict(total_count=4, jobs=rows)
            return rows

    def test_completed_disconnect_only_requests_worker_recovery(self):
        self.assertFalse(a.process(self.q))
        self.assertTrue(a.process_release(self.q))
        self.queue.assert_called_with(recover=(23, 24))
        self.posts.assert_not_called()
        self.vm.assert_not_called()

    def test_finish_queued_siblings_but_wait_for_running_job(self):
        self.pending()
        self.assertTrue(a.process_release(self.q))
        self.vm.assert_called_once_with(self.q["repo"], "stitch-pc-24")
        self.jobs[2].update(status="in_progress", conclusion=None)
        self.assertFalse(a.process_release(self.q))
        self.vm.assert_called_once()
        self.queue.assert_called_once_with(managed=True)
        self.posts.assert_not_called()

    def test_worker_reservation_during_final_run_read_prevents_vm(self):
        self.pending()
        read = a.release_runs
        calls = 0

        def reserve(*args):
            nonlocal calls
            runs = read(*args)
            calls += 1
            if calls == 2:
                self.queue.side_effect = lambda managed: {"unavailable": True, "fallback": []}
            return runs

        with patch.object(a, "release_runs", reserve):
            self.assertFalse(a.process_release(self.q))
        self.assertEqual(calls, 2)
        self.vm.assert_not_called()
        self.posts.assert_not_called()

    def timeout_sibling(self):
        self.jobs[3].update(conclusion="cancelled", steps=[
            dict(status="completed", conclusion="success"),
            dict(status="in_progress", conclusion=None),
            dict(status="pending", conclusion=None)])
        note = dict(annotation_level="failure",
                    message="The job has exceeded the maximum execution time of 10m0s")
        self.source.data["/check-runs/63/annotations"] = [note]
        return note

    def test_disconnect_with_confirmed_timeout_finishes_sibling_and_retries_full_workflow(self):
        note = self.timeout_sibling()
        with patch.dict(self.jobs[1]):
            self.pending()
            self.assertTrue(a.process_release(self.q))
        self.jobs[3]["steps"][1].update(status="completed", conclusion="cancelled")
        self.pc.update(status="completed", conclusion="cancelled")
        self.assertTrue(a.process_release(self.q))
        self.queue.assert_called_with(recover=(23, 24))
        self.assertTrue(a.process(self.retry))
        rows = self.pending(2)
        self.assertTrue(a.process(self.retry))
        rows[3].update(self.jobs[3], run_attempt=2, id=73)
        self.source.data["/check-runs/73/annotations"] = [note]
        self.assertFalse(a.process(self.retry))
        self.assertEqual(self.vm.call_count, 2)
        self.posts.assert_called_once_with("POST", "/actions/runs/24/rerun", None)

    def test_only_explicit_timeout_with_a_separate_disconnect_is_recoverable(self):
        self.pc["conclusion"] = "cancelled"
        self.assertFalse(a.process_release(self.q))
        self.assertFalse(a.process(self.retry))
        note = self.timeout_sibling()
        for row, key, value in [
                (self.jobs[0], "conclusion", "success"),
                (self.jobs[3], "runner_name", "other"),
                (self.jobs[3], "runner_id", 0),
                (self.jobs[3]["steps"][0], "conclusion", "skipped"),
                (self.jobs[3]["steps"][1], "conclusion", "failure"),
                (self.jobs[3]["steps"][1], "status", "completed"),
                (note, "annotation_level", "warning"),
                (note, "message", "The operation was canceled."),
                (note, "message", note["message"].replace("10m0s", "15m0s")),
                (note, "message", note["message"] + " and tests failed"),
                (self.source.data, "/check-runs/63/annotations", [note, note])]:
            with self.subTest(key=key, value=value), patch.dict(row, {key: value}):
                self.assertFalse(a.process_release(self.q))
                self.assertFalse(a.process(self.retry))
        self.queue.assert_not_called()
        self.vm.assert_not_called()
        self.posts.assert_not_called()

    def test_timeout_annotation_must_still_match_before_rerun(self):
        note = self.timeout_sibling()
        def revoke():
            note["message"] = "Canceled by a user"
            return [self.retry]
        self.queue.side_effect = revoke
        self.assertFalse(a.process(self.retry))
        self.queue.assert_called_once_with()
        self.posts.assert_not_called()

    def test_moved_develop_only_offers_guarded_refresh(self):
        self.source.data["/branches/develop"]["commit"]["sha"] = "d"*40
        self.assertFalse(a.process(self.retry))
        self.pending()
        self.assertTrue(a.process_release(self.q))
        self.queue.assert_called_with(recover=(23, 24))
        self.vm.assert_not_called()
        self.posts.assert_not_called()

    def test_reject_incomplete_unrelated_or_untrusted_evidence(self):
        src = self.source
        for row, key, value in [
                (self.note, "message", "Tests failed"),
                (self.note, "annotation_level", "warning"),
                (self.jobs[0]["steps"][0], "conclusion", "failure"),
                (self.jobs[0], "runner_name", "unrelated"),
                (self.jobs[1], "conclusion", "failure"),
                (self.jobs[1], "labels", ["stitch-pc-25"]),
                (self.jobs[1], "run_attempt", 2),
                (self.jobs[1], "name", "unexpected job"),
                (self.pc, "run_attempt", 3),
                (self.pc["triggering_actor"], "login", "other"),
                (src.run["actor"], "login", "other"),
                (src.pr["head"], "sha", "d"*40),
                (src.pr, "labels", []),
                (src.data["/branches/main"]["commit"], "sha", "d"*40),
                (src.data["/contents/"+self.q["workflow"]+"?ref="+self.q["head"]], "sha", "edited"),
                (src.data["/check-runs/53/annotations"][0], "message", "Build failed")]:
            with self.subTest(key=key, value=value), patch.dict(row, {key: value}):
                self.assertFalse(a.process_release(self.q))
                self.assertFalse(a.process(self.retry))
        src.runs.append(dict(self.pc, id=25))
        self.assertFalse(a.process_release(self.q))
        src.runs.pop()
        self.receipt.unlink()
        self.assertFalse(a.process_release(self.q))
        self.assertFalse(a.process(self.retry))
        self.queue.assert_not_called()
        self.vm.assert_not_called()
        self.posts.assert_not_called()

    def test_request_withdrawn_before_dispatch(self):
        self.queue.side_effect = [{}, []]
        self.assertFalse(a.process_release(self.q))
        self.assertFalse(a.process(self.retry))
        self.vm.assert_not_called()
        self.posts.assert_not_called()

    def test_newer_attempt_during_authorization_blocks_rerun(self):
        def advance():
            self.pc.update(run_attempt=2)
            return [self.retry]
        self.queue.side_effect = advance
        self.assertFalse(a.process(self.retry))
        self.vm.assert_not_called()
        self.posts.assert_not_called()

    def test_rerun_reserved_once_even_when_response_lost(self):
        self.posts.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            a.process(self.retry)
        self.assertFalse(a.process(self.retry))
        self.posts.assert_called_once_with("POST", "/actions/runs/24/rerun", None)
        self.vm.assert_not_called()

    def test_second_attempt_requires_local_dispatch_and_original_evidence(self):
        self.assertTrue(a.process(self.retry))
        rows = self.pending(2)
        self.assertTrue(a.process(self.retry))
        self.assertFalse(a.process_release(self.q))
        with patch.dict(rows[2], run_attempt=1):
            self.assertFalse(a.process(self.retry))
        with patch.dict(self.note, message="Tests failed"):
            self.assertFalse(a.process(self.retry))
        (self.receipt.parent / "recovery-24").unlink()
        self.assertFalse(a.process(self.retry))
        self.vm.assert_called_once_with(self.q["repo"], "stitch-pc-24")
        self.posts.assert_called_once_with("POST", "/actions/runs/24/rerun", None)


class RecoverySSH(unittest.TestCase):
    @patch.dict(os.environ, STITCH_SSH="test")
    @patch("subprocess.check_output", side_effect=[b"true", b"1"])
    def test_only_numeric_ids_and_explicit_worker_acceptance(self, ssh):
        self.assertTrue(a.queue(recover=(23, 24)))
        self.assertTrue(ssh.call_args.args[0][-1].endswith("bun src/release-runner.ts 23 24"))
        self.assertFalse(a.queue(recover=(23, 24)))
        with self.assertRaises(ValueError):
            a.queue(recover=(23, "24"))
        self.assertEqual(ssh.call_count, 2)
