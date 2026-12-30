import ast
import base64
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import Mock, call, patch

import agent
import production as p


class Production(unittest.TestCase):
    def setUp(self):
        self.q = dict(repo=p.REPO, pr=353, branch="release/nightly", merge="a"*40,
                      sha="b"*40, main="c"*40, version="nightly")
        repo = dict(full_name=p.REPO, private=True)
        self.pr = dict(number=353, state="closed", merged=True, merge_commit_sha="a"*40,
                       base=dict(repo=repo, ref="main"), head=dict(repo=repo, sha="b"*40, ref="release/nightly"))
        self.main = dict(sha="a"*40, parents=[dict(sha="c"*40), dict(sha="b"*40)])
        self.data = {"/pulls/353": self.pr, "/branches/main": {"commit": self.main}}
        self.runs = []
        self.jobs = []
        self.notes = []
        for n, path in enumerate(p.JOBS, 1):
            actor = {"login": "franprince"}
            self.runs.append(dict(id=n, run_attempt=2, status="completed", conclusion="failure",
                                  actor=actor, triggering_actor=actor, head_repository=repo,
                                  path=path, head_branch="main", head_sha="a"*40, event="push"))
            jobs = []
            for name in p.JOBS[path]:
                i = len(self.jobs)+1
                job = dict(id=i, run_id=n, run_attempt=2, head_sha="a"*40, name=name,
                           runner_id=0, runner_name="", labels=["ubuntu-latest"],
                           steps=[], conclusion="failure")
                note = dict(annotation_level="failure", message=agent.BILLING)
                self.notes.append(note)
                self.data["/check-runs/%d/annotations" % i] = [note]
                jobs.append(job)
                self.jobs.append(job)
            self.data["/actions/runs/%d/attempts/2/jobs?per_page=100" % n] = dict(
                total_count=len(jobs), jobs=jobs)
        self.data["/actions/runs?event=push&head_sha="+"a"*40+"&per_page=100"] = dict(
            total_count=2, workflow_runs=self.runs)

    def check(self):
        return p.evidence(self.q, self.data.__getitem__, agent.BILLING)

    def test_two_full_attempts_and_every_annotation(self):
        self.assertEqual(self.check(), "stitch-pc/production-1-2-2-2")
        for note in self.notes:
            with patch.dict(note, message="Test failure"), self.assertRaises(ValueError):
                self.check()
        for job in self.jobs:
            for field, value in (("runner_id", 1), ("steps", [1]), ("run_attempt", 1),
                                 ("conclusion", "skipped"), ("head_sha", "d"*40)):
                with patch.dict(job, {field: value}), self.assertRaises(ValueError):
                    self.check()

    def test_release_identity(self):
        for row, field, value in [(self.pr, "merged", False), (self.pr["head"], "ref", "main"),
                                  (self.pr["base"]["repo"], "private", False),
                                  (self.main, "sha", "f"*40), (self.main, "parents", []),
                                  (self.runs[0], "event", "pull_request"),
                                  (self.runs[1], "head_branch", "develop"),
                                  (self.runs[0], "path", p.SMOKE)]:
            with patch.dict(row, {field:value}), self.assertRaises(ValueError):
                self.check()

    def test_unknown_source_and_lost_write(self):
        with self.assertRaises(ValueError):
            p.definition(self.q, self.check(), lambda _: {"content": "bm8="})
        writes = []
        def api(repo, path, data=None, method="GET"):
            if path.startswith("/git/matching-refs/"):
                return []
            if method == "POST":
                writes.append(path)
                raise TimeoutError()
            return self.data[path]
        with tempfile.TemporaryDirectory() as home, patch.object(p, "prepare", return_value="d"*40):
            def call(live):
                return p.process(self.q, pathlib.Path(home), api, agent.BILLING, live,
                                 self.fail, self.fail)
            with self.assertRaises(ValueError):
                call(lambda: None)
            with self.assertRaises(TimeoutError):
                call(lambda: self.q)
            with patch.object(p, "inspect_run", return_value=("vm", "stitch-pc-3")):
                with self.assertRaises(ValueError):
                    call(lambda: None)
            self.assertEqual(writes, ["/git/refs"])

    def test_foreign_runner_input_rejected(self):
        with self.assertRaises(ValueError):
            agent.queue(completion=("a"*40, "x;bad", 1))
        with self.assertRaises(ValueError):
            p.jobs(dict(id=1, run_attempt=1, head_sha="a"*40), p.ALL,
                   Mock(return_value=dict(total_count=2, jobs=[])), partial=True)

    def verification_run(self):
        branch, head = self.check(), "d"*40
        run = dict(self.runs[0], id=3, run_attempt=1, head_sha=head, head_branch=branch,
                   status="in_progress", conclusion=None)
        self.data["/git/commits/" + head] = dict(parents=[dict(sha=self.q["merge"])])
        self.data["/git/ref/heads/" + branch] = {"object": {"sha": head}}
        self.data["/contents/" + p.STORE + "?ref=" + head] = dict(content=base64.b64encode(b"workflow"))
        self.data["/actions/runs?event=push&head_sha=" + head + "&per_page=100"] = dict(
            total_count=1, workflow_runs=[run])
        return run, branch, head

    def test_reservation_during_final_identity_check_prevents_production_vm(self):
        _, branch, head = self.verification_run()
        vm = Mock()
        received = []

        def api(repo, path):
            if path == "/branches/main":
                received.append(path)
            return self.data[path]

        with tempfile.TemporaryDirectory() as home, patch.object(p, "inspect_run", return_value=("vm", "stitch-pc-3")):
            receipt = pathlib.Path(home) / "production" / branch.split("/")[1]
            receipt.parent.mkdir()
            receipt.write_text(head)

            def live():
                if len(received) > 1:
                    raise OSError("Projects queue unavailable")
                return self.q

            with self.assertRaisesRegex(OSError, "unavailable"):
                p.process(self.q, pathlib.Path(home), api, agent.BILLING, live, vm, self.fail)
            vm.assert_not_called()

    def test_resume_existing_production_receipt_and_retry_lost_completion(self):
        run, branch, head = self.verification_run()

        def queued(name):
            return dict(name=name, run_id=3, run_attempt=1, head_sha=head, labels=["stitch-pc-3"],
                        status="queued", conclusion=None, steps=[], runner_id=0, runner_name="")

        def passed(job, runner):
            job.update(status="completed", conclusion="success", steps=[dict(conclusion="success")],
                       runner_id=runner, runner_name="stitch-%016x" % runner)

        rows = [queued(name) for name in sorted(p.JOBS[p.STORE])]
        passed(rows[0], 1)
        pending = dict(total_count=4, jobs=rows)
        self.data["/actions/runs/3/attempts/1/jobs?per_page=100"] = pending
        vm = Mock()
        finish = Mock(side_effect=[TimeoutError("lost SSH response"), None])

        def api(repo, path, data=None, method="GET"):
            self.assertEqual((repo, method, data), (p.REPO, "GET", None))
            return self.data[path]

        with tempfile.TemporaryDirectory() as home, patch.object(p, "definition", return_value="workflow"):
            receipt = pathlib.Path(home) / "production" / branch.split("/")[1]
            receipt.parent.mkdir()
            receipt.write_text(head)

            def poll(live=True):
                return p.process(self.q, pathlib.Path(home), api, agent.BILLING,
                                 lambda: self.q if live else None, vm, finish)

            with self.assertRaises(ValueError):
                poll(live=False)
            with patch.dict(rows[1], status="in_progress"):
                self.assertEqual(poll(), "waiting")
            vm.assert_not_called()
            for runner, job in enumerate(rows[1:], 2):
                self.assertEqual(poll(), "vm")
                passed(job, runner)
            self.assertEqual(poll(), "waiting")
            rows.append(queued(p.SMOKE_JOB))
            pending["total_count"] = 5
            self.assertEqual(poll(), "vm")
            finish.assert_not_called()
            passed(rows[-1], 5)
            run.update(status="completed", conclusion="success")
            with self.assertRaises(TimeoutError):
                poll()
            with self.assertRaises(ValueError):
                poll(live=False)
            with patch.dict(rows[-1], conclusion="skipped"), self.assertRaises(ValueError):
                poll()
            self.assertEqual(poll(), "done")
            self.assertEqual(finish.call_args_list, [call(self.q, head, 3)] * 2)
            self.assertEqual(vm.call_args_list, [call(p.REPO, "stitch-pc-3")] * 4)
            self.assertEqual(receipt.read_text(), head)

    def failed_verification(self):
        run, branch, head = self.verification_run()
        self.q["recheckRun"] = run["id"]
        run.update(status="completed", conclusion="failure")
        self.data["/actions/runs/3"] = dict(run)
        first = {}
        for i, name in enumerate(sorted(p.ALL), 1):
            job = dict(name=name, run_id=3, run_attempt=1, head_sha=head, labels=["stitch-pc-3"],
                       status="completed", conclusion="success", runner_id=i, runner_name="stitch-%016x" % i,
                       steps=[dict(name="Run actions/checkout@pin", status="completed", conclusion="success")])
            if name == "Verify":
                job["conclusion"] = "failure"
                job["steps"].append(dict(name="Run bun run verify", status="completed", conclusion="failure"))
            elif name == p.SMOKE_JOB:
                job.update(conclusion="skipped", runner_id=None, runner_name=None, steps=[])
            first[name] = job
        self.data["/actions/runs/3/attempts/1/jobs?per_page=100"] = dict(total_count=5, jobs=list(first.values()))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = pathlib.Path(tmp.name)
        receipt = home / "production" / branch.split("/")[1]
        receipt.parent.mkdir()
        receipt.write_text(head)
        self.recheck = receipt.parent / "recheck-3"
        self.vm = Mock()
        self.finish = Mock()
        self.post = Mock()

        def api(repo, path, data=None, method="GET"):
            self.assertEqual(repo, p.REPO)
            if method == "POST":
                return self.post(path, data)
            self.assertEqual((method, data), ("GET", None))
            return self.data[path]

        def poll(live=lambda: self.q):
            with patch.object(p, "definition", return_value="workflow"):
                return p.process(self.q, home, api, agent.BILLING, live, self.vm, self.finish)

        return run, first, poll

    def test_full_recheck_once_restarts_after_lost_post_and_requires_five_fresh_jobs(self):
        run, first, poll = self.failed_verification()
        self.post.side_effect = TimeoutError("lost POST response")
        with self.assertRaises(TimeoutError):
            poll()
        self.assertEqual(poll(), "waiting")
        self.post.assert_called_once_with("/actions/runs/3/rerun", None)
        self.vm.assert_not_called()

        run.update(run_attempt=2, status="in_progress", conclusion=None)
        rows = [dict(job, run_attempt=2, status="queued", conclusion=None, runner_id=0, runner_name="", steps=[])
                for name, job in first.items() if name != p.SMOKE_JOB]
        jobs = dict(total_count=4, jobs=rows)
        self.data["/actions/runs/3/attempts/2/jobs?per_page=100"] = jobs
        with patch.dict(rows[0], run_attempt=1), self.assertRaises(ValueError):
            poll()
        with self.assertRaises(ValueError):
            poll(lambda: None)
        self.vm.assert_not_called()
        for runner in range(5):
            if runner == 4:
                self.assertEqual(poll(), "waiting")
                rows.append(dict(first[p.SMOKE_JOB], run_attempt=2, status="queued", conclusion=None))
                jobs["total_count"] = 5
            self.assertEqual(poll(), "vm")
            rows[runner].update(status="completed", conclusion="success", steps=[dict(conclusion="success")],
                                runner_id=runner+10, runner_name="stitch-%016x" % (runner+10))
        run.update(status="completed", conclusion="success")
        for changed in (dict(run_attempt=1), dict(conclusion="skipped"), dict(head_sha=self.q["merge"])):
            with patch.dict(rows[-1], changed), self.assertRaises(ValueError):
                poll()
        with patch.dict(run, run_attempt=3), self.assertRaises(ValueError):
            poll()
        with patch.dict(run, conclusion="failure"), self.assertRaises(ValueError):
            poll()
        with patch.dict(self.q, recheckRun=4), self.assertRaises(ValueError):
            poll()
        self.finish.assert_not_called()
        self.assertEqual(poll(), "done")
        self.assertEqual(self.vm.call_args_list, [call(p.REPO, "stitch-pc-3")] * 5)
        self.finish.assert_called_once_with(self.q, run["head_sha"], 3)
        self.post.assert_called_once()

    def test_verify_failure_allows_only_unfinished_store_jobs_on_the_reserved_recheck(self):
        run, first, poll = self.failed_verification()
        self.assertEqual(poll(), "submitted")
        run.update(run_attempt=2, status="queued", conclusion=None)
        rows = {name: dict(job, run_attempt=2) for name, job in first.items()}
        smoke = rows.pop(p.SMOKE_JOB)
        integration = rows["Integration tests"]
        queued = dict(status="queued", conclusion=None, runner_id=0, runner_name="", steps=[])
        data = dict(total_count=4, jobs=list(rows.values()))
        self.data["/actions/runs/3/attempts/2/jobs?per_page=100"] = data

        with patch.dict(integration, queued):
            with self.assertRaises(ValueError):
                poll(lambda: None)
            for job, change in (
                (rows["Verify"], dict(run_attempt=1)),
                (integration, dict(labels=["wrong"])),
                (rows["Verify"], dict(runner_id=0)),
                (self.q, dict(recheckRun=None)),
            ):
                with self.subTest(change=change), patch.dict(job, change), self.assertRaises(ValueError):
                    poll()
            with patch.dict(integration, status="in_progress"):
                self.assertEqual(poll(), "waiting")
            data["jobs"].append(smoke)
            data["total_count"] = 5
            with patch.dict(smoke, queued), self.assertRaises(ValueError):
                poll()
            data["jobs"].pop()
            data["total_count"] = 4
            self.vm.assert_not_called()
            self.assertEqual(poll(), "vm")
        self.assertEqual(poll(), "waiting")
        data["jobs"].append(smoke)
        data["total_count"] = 5
        self.assertEqual(poll(), "waiting")
        run.update(status="completed", conclusion="failure")
        with self.assertRaises(ValueError):
            poll()
        self.vm.assert_called_once_with(p.REPO, "stitch-pc-3")
        self.post.assert_called_once_with("/actions/runs/3/rerun", None)
        self.finish.assert_not_called()

    def test_recheck_requires_specific_failure_authority_and_last_minute_identity(self):
        run, first, poll = self.failed_verification()
        verify = first["Verify"]
        smoke = first[p.SMOKE_JOB]
        for entry, changed in (
            (self.q, dict(recheckRun=None)), (self.q, dict(recheckRun=4)), (self.q, dict(recheckRun="3")),
            (self.data["/actions/runs/3"], dict(run_attempt=2)),
            (self.data["/actions/runs/3"], dict(head_sha="f"*40)),
            (first["Security audit"], dict(conclusion="failure")),
            (first["Container image"], dict(status="in_progress")),
            (smoke, dict(runner_id=8)), (smoke, dict(steps=[{}])),
            (verify, dict(labels=["ubuntu-latest"])), (verify, dict(run_attempt=2)),
            (verify["steps"][-1], dict(name="Set up job")),
            (verify["steps"][0], dict(conclusion="failure")),
            (run, dict(run_attempt=2)), (run, dict(conclusion="cancelled")),
        ):
            with self.subTest(changed=changed), patch.dict(entry, changed), self.assertRaises(ValueError):
                poll()
        with self.assertRaises(ValueError):
            poll(lambda: None)
        self.vm.assert_not_called()
        self.post.assert_not_called()
        self.finish.assert_not_called()
        self.assertEqual(poll(), "submitted")
        self.post.assert_called_once_with("/actions/runs/3/rerun", None)

    def test_recheck_exclusive_claim_and_foreign_receipt(self):
        run, first, poll = self.failed_verification()

        def competing_poll():
            self.assertEqual(poll(), "submitted")
            return self.q

        self.assertEqual(poll(competing_poll), "waiting")
        self.post.assert_called_once_with("/actions/runs/3/rerun", None)
        self.assertEqual(self.recheck.read_text(), run["head_sha"])
        self.recheck.write_text("e"*40)
        run.update(run_attempt=2, status="in_progress", conclusion=None)
        with self.assertRaises(ValueError):
            poll()
        self.vm.assert_not_called()
        self.finish.assert_not_called()

    def test_production_module_imports_only_stdlib(self):
        path = pathlib.Path(p.__file__)
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertIn(alias.name.split(".", 1)[0], sys.stdlib_module_names)
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(node.level, 0)
                self.assertIsNotNone(node.module)
                self.assertIn(node.module.split(".", 1)[0], sys.stdlib_module_names)

    def test_private_runs_matches_and_billing_short_circuit(self):
        self.assertTrue(p.private({"full_name": p.REPO, "private": True}))
        self.assertFalse(p.private({"full_name": p.REPO, "private": False}))
        self.assertFalse(p.private({"full_name": "other/demo", "private": True}))

        sha = "a" * 40
        runs_get = Mock(return_value={"total_count": 1, "workflow_runs": [{"id": 10}]})
        self.assertEqual(p.runs(sha, runs_get), [{"id": 10}])
        runs_get.assert_called_once_with("/actions/runs?event=push&head_sha=" + sha + "&per_page=100")
        with self.assertRaises(ValueError):
            p.runs(sha, Mock(return_value={"total_count": 2, "workflow_runs": [{"id": 10}]}))

        self.assertTrue(p.matches(self.runs[0], "main", sha))
        self.assertFalse(p.matches(dict(self.runs[0], actor={"login": "other"}), "main", sha))
        self.assertFalse(p.matches(dict(self.runs[0], triggering_actor={"login": "other"}), "main", sha))

        for bad_run in ({"id": True}, {"run_attempt": True}):
            with self.subTest(bad_run=bad_run), patch.dict(self.runs[0], bad_run), self.assertRaises(ValueError):
                self.check()

        ann_path = "/check-runs/1/annotations"
        for changes in (
            {"labels": ["ubuntu-24.04"]},
            {"labels": ["self-hosted"]},
            {"conclusion": "cancelled"},
            {"runner_id": 1},
            {"runner_name": "stitch-1234"},
            {"steps": [{"name": "checkout"}]},
        ):
            get = Mock(side_effect=self.data.__getitem__)
            with (
                self.subTest(changes=changes),
                patch.dict(self.jobs[0], changes),
                self.assertRaises(ValueError),
            ):
                p.evidence(self.q, get, agent.BILLING)
            self.assertNotIn(ann_path, [c.args[0] for c in get.call_args_list])

        for bad_notes in (
            [],
            [{"annotation_level": "warning", "message": agent.BILLING}],
            [{"annotation_level": "failure", "message": "Tests failed"}],
            [
                {"annotation_level": "failure", "message": agent.BILLING},
                {"annotation_level": "failure", "message": agent.BILLING},
            ],
        ):
            get = Mock(side_effect=self.data.__getitem__)
            with (
                self.subTest(bad_notes=bad_notes),
                patch.dict(self.data, {ann_path: bad_notes}),
                self.assertRaises(ValueError),
            ):
                p.evidence(self.q, get, agent.BILLING)
            self.assertIn(ann_path, [c.args[0] for c in get.call_args_list])

    def test_jobs_pending_prepare_process_order_and_parent_check(self):
        sha = "b" * 40
        run = {"id": 5, "run_attempt": 2, "head_sha": sha}
        job_a = {"name": "Verify", "run_id": 5, "run_attempt": 2, "head_sha": sha}
        jobs_get = Mock(return_value={"total_count": 1, "jobs": [job_a]})
        self.assertEqual(p.jobs(run, {"Verify"}, jobs_get), [job_a])
        jobs_get.assert_called_once_with("/actions/runs/5/attempts/2/jobs?per_page=100")
        with self.assertRaises(ValueError):
            p.jobs(run, {"Verify", "Security audit"}, jobs_get)

        pending_job = {"name": "Verify", "run_id": 5, "run_attempt": 1, "head_sha": sha}
        pending_get = Mock(return_value={"total_count": 1, "jobs": [pending_job]})
        pending_run = dict(run, run_attempt=1)
        self.assertEqual(p.jobs(pending_run, p.ALL, pending_get, partial=True), [pending_job])
        pending_get.assert_called_once_with("/actions/runs/5/attempts/1/jobs?per_page=100")
        for bad_job in (dict(pending_job, name="Unknown"), dict(pending_job, run_attempt=2)):
            with self.subTest(bad_job=bad_job), self.assertRaises(ValueError):
                p.jobs(pending_run, p.ALL, Mock(return_value={"total_count": 1, "jobs": [bad_job]}), partial=True)

        base = self.q["merge"]
        head = "d" * 40
        branch = "stitch-pc/production-1-2-2-2"
        events = []

        def api(repo, path, data=None, method="GET"):
            if method == "POST":
                events.append(("POST", path))
                if path == "/git/trees":
                    return {"sha": "e" * 40}
                if path == "/git/commits":
                    return {"sha": head}
                if path == "/git/refs":
                    return {"ref": data["ref"]}
                raise KeyError(path)
            if path == "/git/matching-refs/heads/" + branch:
                events.append(("GET", path))
                return []
            if path == "/git/commits/" + base:
                events.append(("GET", path))
                return {"sha": base, "tree": {"sha": "f" * 40}}
            return self.data[path]

        with (
            tempfile.TemporaryDirectory() as home,
            patch.object(p, "definition", return_value="workflow-yaml"),
        ):
            receipt = pathlib.Path(home) / "production" / branch.split("/")[1]
            def live():
                events.append(("LIVE", receipt.exists()))
                return self.q

            self.assertEqual(
                p.process(self.q, pathlib.Path(home), api, agent.BILLING, live, self.fail, self.fail),
                "submitted",
            )
            self.assertEqual(receipt.read_text(), head)
            self.assertEqual(
                events,
                [
                    ("GET", "/git/matching-refs/heads/" + branch),
                    ("GET", "/git/commits/" + base),
                    ("POST", "/git/trees"),
                    ("POST", "/git/commits"),
                    ("LIVE", False),
                    ("POST", "/git/refs"),
                ],
            )

        with self.assertRaises(ValueError):
            p.inspect_run(self.q, branch, "not-a-sha", self.fail)
        with self.assertRaises(ValueError):
            p.inspect_run(
                self.q,
                branch,
                head,
                Mock(return_value={"sha": head, "parents": [{"sha": "f" * 40}]}),
            )
