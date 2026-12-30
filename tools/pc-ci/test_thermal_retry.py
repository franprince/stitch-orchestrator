from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import call, patch

import agent
import test_enroll
import thermal
import thermal_retry


class ThermalRetry(unittest.TestCase):
    def setUp(self):
        self.s = test_enroll.Managed()
        self.s.setUp()
        self.addCleanup(self.s.doCleanups)
        s = self.s
        self.home = Path(s.home.name)
        self.enterContext(patch.object(agent, "HOME", self.home))
        self.enterContext(patch.object(agent, "api", s.api))
        self.enterContext(patch.object(agent, "member", return_value=True))
        self.enterContext(patch("agent.time.time", return_value=125))
        self.ready = self.enterContext(patch("thermal.retry_ready", return_value=True))
        self.enterContext(patch("thermal.capacity", return_value=(1, 2560)))
        branch = "stitch/integration-abc"
        s.info["full_name"] = s.repo = "franprince/bookmark-save"
        agent.MANAGED.add(s.repo)
        s.pr["head"]["ref"] = s.run["head_branch"] = branch
        s.run.update(conclusion="failure", triggering_actor={"login": agent.OWNER})
        s.job.update(runner_name="stitch-" + "1"*16, labels=["stitch-direct-76"],
                     conclusion="failure", completed_at="1970-01-01T00:02:00Z",
                     steps=[dict(name="Run project checks", status="completed", conclusion="failure",
                                 started_at="1970-01-01T00:01:00Z", completed_at="1970-01-01T00:01:59Z")])
        self.notes = [dict(annotation_level="failure", path=".github",
                           message="Process completed with exit code 1."),
                      dict(annotation_level="failure", path="test.tsx",
                           message="Error: Test timed out in 5000ms.\nIf this is a long-running test, ...")]
        s.data["/check-runs/88/annotations?per_page=100"] = self.notes
        self.q = dict(repo=s.repo, pr=13, head=s.head, base=s.base, branch=branch, jobs=agent.VERIFY,
                      workflow=agent.WORKFLOW, run=76, attempt=1, checkIds=[88], loop=True, direct=True,
                      thermal=dict(run=76, job=88, until=720000))
        self.queue = self.enterContext(patch.object(agent, "queue", return_value=[self.q]))

    def trace(self, stops=((70, 81),)):
        job = self.s.job
        thermal_retry.record(self.home, self.s.repo, job["labels"][0],
                             job["runner_id"], job["runner_name"], stops)

    def labeled(self):
        s = self.s
        s.job["labels"] = ["stitch-pc-76"]
        s.pr["labels"] = [dict(name=agent.LABEL)]
        s.runs.append(dict(s.run, id=70))
        refused = dict(s.job, id=77, run_id=70, labels=["ubuntu-24.04"],
                       steps=[], runner_id=0, runner_name="")
        s.data["/actions/runs/70/attempts/1/jobs?per_page=100"] = dict(total_count=1, jobs=[refused])
        s.data["/check-runs/77/annotations"] = [dict(annotation_level="failure", message=agent.BILLING)]
        self.q.pop("direct")
        self.q.update(run=70, checkIds=[77])
        return refused

    def test_no_unrelated_evidence_and_no_mixed_failures(self):
        s = self.s
        self.assertIsNone(agent.decide(self.q, s.get))
        self.trace(((23, 60), (62, 66), (116, 180)))
        self.assertIsNone(agent.decide(self.q, s.get))
        s.job["runner_name"] = "stitch-" + "2"*16
        self.trace()
        self.assertEqual(agent.decide(self.q, s.get), "thermal-retry")
        for obj, key, value in [(s.job, "runner_id", 33), (s.job, "head_sha", "bad"),
                                (s.job, "run_attempt", 3), (s.job, "id", 99),
                                (s.job, "labels", ["ubuntu-24.04"]), (s.pr, "state", "closed"),
                                (s.pr["base"], "sha", "new"), (s.run, "id", 78),
                                (s.job["steps"][0], "name", "Set up job")]:
            with patch.dict(obj, {key:value}):
                self.assertIsNone(agent.decide(self.q, s.get))
        self.notes.append(dict(annotation_level="failure", message="AssertionError", path="test.ts"))
        self.assertIsNone(agent.decide(self.q, s.get))
        self.assertIsNone(thermal_retry.timeout_only(self.notes[:1]))
        self.assertIsNone(thermal_retry.timeout_only([self.notes[1]] * 100))

    def test_pause_expiry_and_uncertain_post(self):
        self.trace()
        self.ready.return_value = False
        self.assertFalse(agent.process(self.q))
        self.ready.return_value = True
        self.queue.side_effect = [[self.q], []]
        self.assertFalse(agent.process(self.q))
        self.queue.side_effect = None
        with patch("agent.time.time", return_value=721):
            self.assertFalse(agent.process(self.q))
        self.assertFalse(self.s.writes)
        def lost(repo, path, data=None, method="GET"):
            if method == "POST":
                raise TimeoutError()
            return self.s.get(path)
        with patch.object(agent, "api", lost), self.assertRaises(TimeoutError):
            agent.process(self.q)
        self.assertFalse(agent.process(self.q))
        self.assertFalse(self.s.writes)

    def test_failure_during_a_stop_is_not_necessarily_a_timeout(self):
        self.trace()
        self.q["thermalId"] = "d"*64
        self.notes[1] = dict(annotation_level="warning", path="app.ts", message="unused import")
        with patch.object(agent, "run_vm") as vm:
            self.assertTrue(agent.process(self.q))
            self.queue.assert_called_with(decline=self.q["thermalId"])
            vm.assert_not_called()
        self.assertFalse(self.s.writes)

    def test_only_a_current_and_conclusive_negative_can_release_the_wait(self):
        self.q["thermalId"] = "a"*64
        self.assertIsNone(agent.decide(self.q, self.s.get))
        self.trace()
        self.assertEqual(agent.decide(self.q, self.s.get), "thermal-retry")
        self.notes.clear()
        self.assertIsNone(agent.decide(self.q, self.s.get))
        self.notes.extend([dict(annotation_level="failure", path="test.ts", message="assertion")] * 100)
        self.assertIsNone(agent.decide(self.q, self.s.get))
        self.notes[1:] = []
        with patch.dict(self.s.job, {"id": 99}):
            self.assertIsNone(agent.decide(self.q, self.s.get))
        with patch("agent.time.time", return_value=721):
            self.assertIsNone(agent.decide(self.q, self.s.get))
        self.queue.return_value = []
        self.assertFalse(agent.process(self.q))
        self.queue.assert_called_once_with()
        self.assertFalse(self.s.writes)

    def test_direct(self):
        self.exercise([])

    def test_refusal(self):
        self.exercise([self.labeled()])

    def exercise(self, earlier):
        s = self.s
        self.trace()
        def api(repo, path, data=None, method="GET"):
            if method == "POST":
                s.writes.append(path)
                return
            return s.get(path)
        with patch.object(agent, "api", api):
            self.assertTrue(agent.process(self.q))
            self.assertFalse(agent.process(self.q))
        self.assertEqual(s.writes, ["/actions/runs/76/rerun"])
        s.run.update(run_attempt=2, status="queued", conclusion=None)
        job = dict(s.job, id=99, run_attempt=2, status="queued", runner_id=0,
                   runner_name=None, conclusion=None, steps=[])
        payload = dict(total_count=1, jobs=[job])
        s.data["/actions/runs/76/attempts/2/jobs?per_page=100"] = payload
        s.data["/actions/runs/76/jobs?per_page=100"] = payload
        self.q["groupOffer"] = "a" * 64
        token = "b" * 64
        with patch.object(agent, "run_vm") as vm:
            self.queue.side_effect = [[self.q], None]
            self.assertFalse(agent.process(self.q))
            vm.assert_not_called()
            self.queue.side_effect = [[self.q], token, True]
            self.assertTrue(agent.process(self.q))
            vm.assert_called_once_with(s.repo, s.job["labels"][0])
            self.assertEqual(self.queue.call_args_list[-2:], [
                call(group=("claim-group", self.q["groupOffer"])),
                call(group=("release-group", token)),
            ])
            vm.side_effect = RuntimeError("guest failed")
            self.queue.side_effect = [[self.q], token, True]
            with self.assertRaises(RuntimeError):
                agent.process(self.q)
            self.queue.assert_called_with(group=("release-group", token))
            self.queue.side_effect = None
        s.run.update(status="completed", conclusion="success")
        job.update(status="completed", conclusion="success", runner_id=42,
                   steps=[dict(name="Run project checks", conclusion="success")])
        path = "/commits/" + s.head
        checks = [*earlier, s.job, job]
        s.data[path + "/check-runs?filter=all&per_page=100"] = dict(total_count=len(checks), check_runs=checks)
        s.data[path + "/status?per_page=100"] = dict(total_count=0, statuses=[])
        q = self.q
        request = dict(repo=q["repo"], pr=q["pr"], branch=q["branch"], base=q["base"], head=q["head"],
                       run=76, job=99, id="a"*64, original={k:q[k] for k in
                       ("run", "attempt", "checkIds", "direct", "thermal") if k in q})
        self.assertEqual(agent.loop_check(request, s.get), "confirm")
        with patch.dict(job, {"steps":[]}):
            self.assertIsNone(agent.loop_check(request, s.get))
        with patch.dict(s.run["triggering_actor"], {"login":"other"}):
            self.assertIsNone(agent.loop_check(request, s.get))
        agent.thermal_receipt(q).unlink()
        self.assertIsNone(agent.loop_check(request, s.get))
        self.assertFalse(agent.process(q))


class ThermalTelemetry(unittest.TestCase):
    @patch("thermal.launch")
    @patch("thermal.os.killpg")
    def test_records_only_continuous_stops_and_requires_cool_minute(self, send, launch):
        with tempfile.TemporaryFile() as file, patch.dict(os.environ, {"STITCH_CAPACITY_FD": str(file.fileno())}):
            guard = thermal.Supervisor(file.fileno(), limited=True)
            def tick(now, temp):
                with patch("thermal.time.time", return_value=now+100):
                    guard.tick(now, None if temp is None else (temp, 1, 8))
            for t in range(0, 62, 2):
                tick(t, 70)
            self.assertTrue(thermal.retry_ready())
            trace = thermal.trace_offset()
            for t, temp in [(62, 77), (64, 80), (66, None), (68, 82), (74, 70),
                            (76, 80), (78, 84), (80, 81), (82, 79)]:
                tick(t, temp)
            self.assertFalse(thermal.retry_ready())
            self.assertEqual(thermal.stops_since(trace), [(176, 182)])
