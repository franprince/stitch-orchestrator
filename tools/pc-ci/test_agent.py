import os
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch
import agent as a


class Fallback(unittest.TestCase):
    def test_managed_setup_requires_exactly_one_mode(self):
        repo = "example/sample"
        q = dict(repo=repo, branch=a.SETUP, setup=True, workflow=a.WORKFLOW,
                 head="a" * 40, base="b" * 40, jobs=a.VERIFY)
        with patch.object(a, "MANAGED", {repo}):
            self.assertEqual(a.target_base(q), "develop")
            for key in ("loop", "dependabot"):
                for value in (False, True):
                    self.assertIsNone(a.target_base({**q, key: value}))

    def setUp(self):
        self._saved_managed = set(a.MANAGED)
        self._saved_native = set(a.NATIVE)
        repo = {"full_name": "franprince/asaichi-coffee", "private": True}
        self.q = dict(repo=repo["full_name"], pr=9, head="abc", base="def",
                      workflow=".github/workflows/checks.yml", run=23, attempt=1,
                      checkIds=[50], jobs=["Verify"], branch="stitch/foo")
        self.pr = dict(number=9, auto_merge=None, state="open", draft=False, merged=False, mergeable=True,
                       head=dict(repo=repo, sha="abc", ref="stitch/foo"),
                       base=dict(repo=repo, sha="def", ref="develop"),
                       labels=[dict(name="stitch-ci")])
        self.run = dict(id=23, status="completed", conclusion="failure", head_repository=repo,
                        event="pull_request", path=self.q["workflow"], run_attempt=1,
                        head_sha="abc", head_branch="stitch/foo", pull_requests=[self.pr])
        self.job = dict(id=50, run_id=23, name="Verify", head_sha="abc", run_attempt=1,
                        conclusion="failure", runner_id=0, runner_name="", steps=[], labels=["ubuntu-latest"])
        self.notes = [dict(annotation_level="failure", message=a.BILLING)]
        self.runs = [self.run]
        self.queued = dict(name="Verify", head_sha="abc", status="queued", labels=["stitch-pc-24"])
        self.data = {"": repo, "/pulls/9": self.pr, "/branches/develop": {"commit": {"sha": "def"}},
                     "/actions/runs/23/attempts/1/jobs?per_page=100": dict(jobs=[self.job], total_count=1),
                     "/check-runs/50/annotations": self.notes,
                     "/actions/runs/24/jobs?per_page=100": dict(jobs=[self.queued])}

    def tearDown(self):
        actual_managed = set(a.MANAGED)
        actual_native = set(a.NATIVE)
        a.MANAGED.clear()
        a.MANAGED.update(self._saved_managed)
        a.NATIVE.clear()
        a.NATIVE.update(self._saved_native)
        self.assertEqual(
            (actual_managed, actual_native),
            (self._saved_managed, self._saved_native),
            "test leaked global a.MANAGED / a.NATIVE state",
        )

    def get(self, path):
        if path.startswith("/actions/runs?"):
            return dict(workflow_runs=self.runs, total_count=len(self.runs))
        return self.data[path]

    def test_owner_only_accepts_its_own_projects(self):
        script = """import agent, native, postmerge
name = "team-1/demo"
assert agent.projects({"projects": [name, "franprince/demo", "team-1/../demo"]}) == {name}
assert native.PROJECT.fullmatch(name) and postmerge.PROJECT.fullmatch(name)
assert not agent.production_step({})
"""
        subprocess.run([sys.executable, "-B", "-c", script], cwd=a.HOME,
                       env={**os.environ, "GITHUB_OWNER": "team-1"}, check=True)
        invalid = subprocess.run([sys.executable, "-B", "-c", "import enroll"], cwd=a.HOME,
                                 env={**os.environ, "GITHUB_OWNER": "team/other"}, capture_output=True)
        self.assertNotEqual(invalid.returncode, 0)
        self.assertIn(b"Invalid GITHUB_OWNER", invalid.stderr)

    def test_one_retry_only(self):
        self.assertEqual(a.decide(self.q, self.get), "label")
        self.pr["labels"].append(dict(name=a.LABEL))
        self.assertEqual(a.decide(self.q, self.get), "label")
        self.runs.append(dict(self.run, id=24, status="queued", actor=dict(login=a.OWNER)))
        self.assertEqual(a.decide(self.q, self.get), "stitch-pc-24")
        self.queued["labels"] = ["self-hosted"]
        self.assertIsNone(a.decide(self.q, self.get))
        self.queued["labels"] = ["stitch-pc-24"]
        self.runs[-1]["status"] = "completed"
        self.assertIsNone(a.decide(self.q, self.get))

    def release(self):
        self.q.update(branch="release/nightly-2026-12-18", head="a"*40,
                      base="b"*40, releaseDevelop="c"*40, jobs=sorted(a.STORE_JOBS),
                      checkIds=list(range(50,54)))
        self.pr["head"].update(ref=self.q["branch"], sha=self.q["head"])
        self.pr["base"].update(ref="main", sha=self.q["base"])
        self.pr["labels"] = []
        self.run.update(head_sha=self.q["head"], head_branch=self.q["branch"],
                        actor=dict(login=a.OWNER))
        for key, branch in [("base", "main"), ("releaseDevelop", "develop")]:
            self.data["/branches/"+branch] = {"commit": {"sha": self.q[key]}}
        for key in ("releaseDevelop", "head"):
            self.data["/contents/"+self.q["workflow"]+"?ref="+self.q[key]] = {
                "sha": "trusted",
                "content": a.base64.b64encode(b"github.base_ref == 'main' && startsWith(github.head_ref, 'release/')")}
        jobs = []
        for i, name in enumerate(self.q["jobs"]):
            jobs.append(dict(self.job, name=name, head_sha=self.q["head"], id=50+i))
            self.data["/check-runs/%d/annotations" % (50+i)] = [dict(self.notes[0])]
        self.data["/actions/runs/23/attempts/1/jobs?per_page=100"] = dict(total_count=4, jobs=jobs)

    def test_dependency_requires_bot_and_trusted_workflow(self):
        self.release()
        del self.q["releaseDevelop"]
        self.q.update(dependabot=True, branch="dependabot/bun/group")
        self.pr.update(user={"login":"dependabot[bot]", "id":49699333, "type":"Bot"})
        self.pr["head"]["ref"]=self.run["head_branch"]=self.q["branch"]
        self.pr["base"]["ref"]="develop"
        self.data["/branches/develop"]["commit"]["sha"]=self.q["base"]
        path="/contents/"+self.q["workflow"]+"?ref="
        for key in ("base","head"):
            self.data[path+self.q[key]]={"sha":"trusted","content":a.base64.b64encode(
                b"github.event.pull_request.user.id == 49699333")}
        self.assertEqual(a.decide(self.q,self.get),"label")
        for obj,key,value in [
                (self.pr["user"], "id", 1), (self.pr["user"], "login", "franprince"),
                (self.pr["base"], "ref", "main"),
                (self.q,"dependabot",False), (self.q,"jobs",["Verify"]),
                (self.data[path+self.q["head"]],"sha","different"),
                (self.data["/check-runs/50/annotations"][0],"message","Tests failed")]:
            with self.subTest(key=key, value=value):
                saved=obj[key]
                obj[key]=value
                self.assertIsNone(a.decide(self.q,self.get))
                obj[key]=saved
        self.pr["labels"].append(dict(name=a.LABEL))
        self.runs.append(dict(self.run,id=24,status="queued"))
        queued=[dict(self.queued, name=name,run_id=24,run_attempt=1,head_sha=self.q["head"])
                for name in self.q["jobs"]]
        self.data["/actions/runs/24/jobs?per_page=100"]=dict(total_count=4,jobs=queued)
        self.assertEqual(a.decide(self.q,self.get),"stitch-pc-24")
        queued[1]["labels"]=["self-hosted"]
        self.assertIsNone(a.decide(self.q,self.get))

    def test_release_checks_every_annotation_and_requires_pinned_workflow(self):
        self.release()
        self.assertEqual(a.decide(self.q,self.get),"label")
        for obj,key,value in [
                (self.data["/branches/develop"]["commit"], "sha", "d"*40),
                (self.data["/branches/main"]["commit"], "sha", "d"*40),
                (self.data["/contents/"+self.q["workflow"]+"?ref="+self.q["head"]],"sha","different"),
                (self.data["/check-runs/53/annotations"][0],"message","Tests failed"),
                (self.pr["base"],"ref","develop"), (self.pr["head"],"sha","d"*40),
                (self.run["actor"],"login","other"), (self.q,"branch","stitch/foo"),
                (self.q,"jobs",["Verify"]), (self.q,"repo","franprince/spoty-stats")]:
            with self.subTest(key=key, value=value):
                old = obj[key]
                obj[key] = value
                self.assertIsNone(a.decide(self.q,self.get))
                obj[key] = old

    def test_release_only_assigns_runners_to_the_four_matching_jobs(self):
        self.release()
        self.pr["labels"].append(dict(name=a.LABEL))
        self.runs.append(dict(self.run, id=24, status="queued"))
        queued = [dict(self.queued, name=name, run_id=24, run_attempt=1,
                       head_sha=self.q["head"]) for name in self.q["jobs"]]
        self.data["/actions/runs/24/jobs?per_page=100"] = dict(total_count=4, jobs=queued)
        self.assertEqual(a.decide(self.q,self.get),"stitch-pc-24")
        queued[0]["labels"]=["stitch-pc-25"]
        self.assertIsNone(a.decide(self.q,self.get))
        queued.pop(0)
        self.assertIsNone(a.decide(self.q,self.get))

    def test_no_duplicate_write_after_lost_receipt(self):
        import tempfile
        import pathlib
        writes = []
        def request(repo, path, data=None, method="GET"):
            if method == "POST":
                writes.append(path)
                raise TimeoutError("lost response")
            if path.startswith("/contents/"):
                return {"content": a.base64.b64encode(b"format('stitch-pc-{0}', github.run_id)")}
            if path.startswith("/labels?"):
                return [{"name": a.LABEL}]
            return self.get(path)
        with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(a, "api", request), patch.object(a,"queue",lambda:[self.q]):
            with self.assertRaises(TimeoutError):
                a.process(self.q)
            self.assertFalse(a.process(self.q))
            self.assertEqual(writes, ["/issues/9/labels"])

    def test_no_test_failure_or_other_infrastructure_error(self):
        for patch in [dict(steps=["lint"]), dict(runner_id=10), dict(labels=["stitch-pc-23"]),
                      dict(conclusion="cancelled"), dict(run_attempt=2), dict(name="Other")]:
            with self.subTest(patch=patch):
                saved = self.job.copy()
                self.job.update(patch)
                self.assertIsNone(a.decide(self.q, self.get))
                self.job.update(saved)
        self.notes[0]["message"] = "Tests failed"
        self.assertIsNone(a.decide(self.q, self.get))

    def test_no_public_repo_fork_or_stale_retry(self):
        for obj, field, value in [(self.data[""],"private",False),
                                  (self.pr["head"],"repo",dict(full_name="fork/repo",private=True)),
                                  (self.pr["head"],"sha","different"),
                                  (self.pr["base"],"sha","stale"),
                                  (self.run,"event","push"),
                                  (self.run,"path","release.yml"),
                                  (self.pr,"draft",True)]:
            with self.subTest(field=field):
                original=obj[field]
                obj[field]=value
                self.assertIsNone(a.decide(self.q,self.get))
                obj[field]=original

    def test_process_prewrite_freshness_rejects_mutated_pr_and_revoked_eligibility(self):
        import pathlib
        import tempfile
        from unittest.mock import patch

        writes = []
        pr_calls = 0
        mutate_pr = True

        def request(repo, path, data=None, method="GET"):
            nonlocal pr_calls
            if method != "GET":
                writes.append((method, path))
                return {}
            if path == "/pulls/9":
                pr_calls += 1
                if mutate_pr and pr_calls >= 2:
                    mutated = dict(self.pr, head=dict(self.pr["head"], sha="mutated"))
                    return mutated
                return self.pr
            if path.startswith("/contents/"):
                return {"content": a.base64.b64encode(b"format('stitch-pc-{0}', github.run_id)")}
            if path.startswith("/labels?"):
                return [{"name": a.LABEL}]
            return self.get(path)

        with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(
            a, "api", request
        ), patch.object(a, "queue", lambda: [self.q]):
            self.assertFalse(a.process(self.q))
            self.assertEqual(writes, [])
            self.assertFalse((pathlib.Path(d) / "dispatched" / "23-1").exists())

        # Revoked queue eligibility also blocks writes.
        pr_calls = 0
        mutate_pr = False
        with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(
            a, "api", request
        ), patch.object(a, "queue", lambda: []):
            self.assertFalse(a.process(self.q))
            self.assertEqual(writes, [])

    def test_poll_and_managed_pr_call_count_budgets(self):
        import pathlib
        import tempfile
        from unittest.mock import patch
        import enroll

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            # 1. Idle poll: 1 SSH snapshot call, 0 gh api subprocesses.
            ssh_calls = []

            def idle_queue(managed=False, completion=None, ack=None, snapshot=False):
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                return {"projects": [], "fallback": [], "requests": [], "loopChecks": []}

            class StopLoop(BaseException):
                pass

            with patch.object(a, "queue", idle_queue), patch.object(
                a.time, "sleep", side_effect=StopLoop()
            ), patch.object(a.subprocess, "run", side_effect=AssertionError("unexpected subprocess")):
                with self.assertRaises(StopLoop):
                    a.main()
            self.assertEqual(ssh_calls, [dict(managed=False, snapshot=True)])

            # 2. Active standard managed PR tick: 1 main() snapshot call + develop process() checks.
            repo_name = "franprince/managed-demo"
            base_sha, head_sha = "b" * 40, "a" * 40
            repo_info = {"full_name": repo_name, "private": True}
            pr = dict(
                number=7, auto_merge=None, state="open", draft=False, merged=False, mergeable=True,
                requested_reviewers=[], requested_teams=[],
                head=dict(repo=repo_info, sha=head_sha, ref="stitch/feat"),
                base=dict(repo=repo_info, sha=base_sha, ref="develop"),
                labels=[dict(name="stitch-ci")],
            )
            run = dict(
                id=100, status="completed", conclusion="failure", head_repository=repo_info,
                event="pull_request", path=enroll.WORKFLOW, run_attempt=1,
                head_sha=head_sha, head_branch="stitch/feat", pull_requests=[pr],
                actor=dict(login=a.OWNER),
            )
            job = dict(
                id=200, run_id=100, name=enroll.VERIFY[0], head_sha=head_sha, run_attempt=1,
                conclusion="failure", runner_id=0, runner_name="", steps=[], labels=["ubuntu-24.04"],
            )
            q = dict(
                repo=repo_name, pr=7, head=head_sha, base=base_sha, branch="stitch/feat",
                workflow=enroll.WORKFLOW, jobs=enroll.VERIFY, run=100, attempt=1,
                checkIds=[200], loop=True,
            )
            wf_obj = {"sha": "wf-sha", "content": a.base64.b64encode(enroll.TEMPLATE).decode()}
            api_paths = []

            def fake_api(repo, path="", data=None, method="GET"):
                api_paths.append((method, path))
                if method == "POST":
                    return {}
                if path == "":
                    return repo_info
                if path == "/pulls/7":
                    return pr
                if path == "/branches/develop":
                    return {"commit": {"sha": base_sha}}
                if path.startswith("/actions/runs?"):
                    return {"total_count": 1, "workflow_runs": [run]}
                if path.startswith("/contents/" + enroll.WORKFLOW + "?ref="):
                    return wf_obj
                if path == "/actions/runs/100/attempts/1/jobs?per_page=100":
                    return {"total_count": 1, "jobs": [job]}
                if path == "/check-runs/200/annotations":
                    return [{"annotation_level": "failure", "message": a.BILLING}]
                if path == "/labels?per_page=100":
                    return [{"name": a.LABEL}]
                raise AssertionError("unexpected path: " + path)

            ssh_calls.clear()

            def active_queue(managed=False, completion=None, ack=None, snapshot=False):
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                if not managed and not snapshot:
                    return [q]
                return {
                    "projects": [repo_name],
                    "fallback": [repo_name],
                    "requests": [q],
                    "loopChecks": [],
                }

            with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(
                a, "queue", active_queue
            ), patch.object(a, "api", fake_api), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()), patch.object(
                a.subprocess, "run", side_effect=AssertionError("unexpected subprocess")
            ):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(
                ssh_calls,
                [
                    dict(managed=False, snapshot=True),
                    dict(managed=False, snapshot=False),
                    dict(managed=True, snapshot=False),
                ],
            )
            self.assertIn(("POST", "/issues/7/labels"), api_paths)
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

    def test_legacy_worker_list_snapshot_falls_back_to_managed_and_preserves_state(self):
        import pathlib
        from unittest.mock import patch

        managed_repo = "franprince/managed-demo"
        native_repo = "franprince/native-demo"
        prod_release = {"repo": "franprince/asaichi-coffee", "pr": 42, "merge": "c" * 40}
        loop_req = {"repo": managed_repo, "pr": 8, "id": "d" * 64}
        queued_req = dict(self.q, repo=managed_repo)
        group_offer_req = dict(
            self.q,
            repo=managed_repo,
            pr=72,
            run=702,
            branch="stitch/integration-grp",
            loop=True,
            groupOffer="e" * 64,
        )
        ssh_calls = []

        def legacy_queue(managed=False, completion=None, ack=None, snapshot=False):
            ssh_calls.append(dict(managed=managed, snapshot=snapshot))
            if managed:
                return {
                    "projects": [managed_repo],
                    "fallback": [managed_repo, native_repo],
                    "production": prod_release,
                    "loopChecks": [loop_req],
                }
            if snapshot:
                # Older worker ignores "snapshot" arg and returns default requests without groupOffer.
                return [queued_req]
            # Explicit offers query returns both ordinary requests and group offers.
            return [queued_req, group_offer_req]

        class StopLoop(BaseException):
            pass

        prod_calls = []
        loop_calls = []
        proc_calls = []
        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            with patch.object(a, "queue", legacy_queue), patch.object(
                a, "production_step", side_effect=lambda rel: prod_calls.append(rel) or "waiting"
            ), patch.object(
                a, "process_loop", side_effect=lambda chk: loop_calls.append(chk) or True
            ), patch.object(
                a, "process", side_effect=lambda req: (proc_calls.append(req), bool(req.get("groupOffer")))[1]
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(a.MANAGED, {managed_repo})
            self.assertEqual(a.NATIVE, {managed_repo, native_repo})
            self.assertEqual(prod_calls, [prod_release])
            self.assertEqual(loop_calls, [loop_req])
            self.assertEqual(proc_calls, [queued_req, group_offer_req])
            self.assertEqual(
                ssh_calls,
                [
                    dict(managed=False, snapshot=True),
                    dict(managed=True, snapshot=False),
                    dict(managed=False, snapshot=False),
                ],
            )

            # Without production/loop work, a legacy worker list still falls back to managed + offers.
            idle_ssh_calls = []
            idle_proc_calls = []

            def idle_legacy_queue(managed=False, completion=None, ack=None, snapshot=False):
                idle_ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                if managed:
                    return {"projects": [managed_repo], "fallback": [managed_repo], "loopChecks": []}
                if snapshot:
                    return [queued_req]
                return [queued_req, group_offer_req]

            with patch.object(a, "queue", idle_legacy_queue), patch.object(
                a, "process", side_effect=lambda req: (idle_proc_calls.append(req), bool(req.get("groupOffer")))[1]
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(idle_proc_calls, [queued_req, group_offer_req])
            self.assertEqual(
                idle_ssh_calls,
                [
                    dict(managed=False, snapshot=True),
                    dict(managed=True, snapshot=False),
                    dict(managed=False, snapshot=False),
                ],
            )

            # Non-dict snapshot response fails closed so main() uses managed + offers.
            with patch.object(a, "queue", lambda managed=False, snapshot=False: []):
                with self.assertRaises(ValueError):
                    a._read_snapshot()
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

    def test_main_refreshes_snapshot_after_production_or_loop_before_requests(self):
        from unittest.mock import patch

        managed_repo = "franprince/managed-demo"
        prod_release = {"repo": "franprince/asaichi-coffee", "pr": 42, "merge": "c" * 40}
        loop_req = {"repo": managed_repo, "pr": 8, "id": "d" * 64}
        arrived_req = dict(self.q, repo=managed_repo, pr=99, run=777)

        class StopLoop(BaseException):
            pass

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            # 1. Request arrives during production work: must be processed before postmerge and skip setup.
            events = []
            ssh_calls = []
            requests = []

            def prod_queue(managed=False, completion=None, ack=None, snapshot=False):
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                return {
                    "projects": [managed_repo],
                    "fallback": [managed_repo],
                    "production": prod_release,
                    "loopChecks": [],
                    "requests": list(requests),
                }

            def fake_production(rel):
                events.append("production")
                requests.append(arrived_req)
                return "done"

            with patch.object(a, "queue", prod_queue), patch.object(
                a, "production_step", side_effect=fake_production
            ), patch.object(
                a, "process", side_effect=lambda req: events.append(("process", req["pr"])) or True
            ), patch.object(
                a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
            ), patch.object(
                a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(events, ["production", ("process", 99), "postmerge"])
            self.assertEqual(
                ssh_calls,
                [dict(managed=False, snapshot=True), dict(managed=False, snapshot=True)],
            )

            # 2. Request arrives during a failing production VM run: still refreshed and processed first.
            events.clear()
            ssh_calls.clear()
            requests.clear()

            def failing_production(rel):
                events.append("production_error")
                requests.append(arrived_req)
                raise RuntimeError("vm timeout")

            with patch.object(a, "queue", prod_queue), patch.object(
                a, "production_step", side_effect=failing_production
            ), patch.object(
                a, "process", side_effect=lambda req: events.append(("process", req["pr"])) or True
            ), patch.object(
                a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
            ), patch.object(
                a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(events, ["production_error", ("process", 99), "postmerge"])
            self.assertEqual(len(ssh_calls), 2)

            # 3. Request arrives while a Loop check does work: refreshed before requests.
            events.clear()
            ssh_calls.clear()
            requests.clear()

            def loop_queue(managed=False, completion=None, ack=None, snapshot=False):
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                return {
                    "projects": [managed_repo],
                    "fallback": [managed_repo],
                    "production": None,
                    "loopChecks": [loop_req],
                    "requests": list(requests),
                }

            def fake_loop(chk):
                events.append("loop")
                requests.append(arrived_req)
                return True

            with patch.object(a, "queue", loop_queue), patch.object(
                a, "process_loop", side_effect=fake_loop
            ), patch.object(
                a, "process", side_effect=lambda req: events.append(("process", req["pr"])) or True
            ), patch.object(
                a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
            ), patch.object(
                a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(events, ["loop", ("process", 99), "postmerge"])
            self.assertEqual(len(ssh_calls), 2)

            # 4. Request arrives during a failing Loop check: still refreshed and processed first.
            events.clear()
            ssh_calls.clear()
            requests.clear()

            def failing_loop(chk):
                events.append("loop_error")
                requests.append(arrived_req)
                raise RuntimeError("loop api timeout")

            with patch.object(a, "queue", loop_queue), patch.object(
                a, "process_loop", side_effect=failing_loop
            ), patch.object(
                a, "process", side_effect=lambda req: events.append(("process", req["pr"])) or True
            ), patch.object(
                a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
            ), patch.object(
                a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(events, ["loop_error", ("process", 99), "postmerge"])
            self.assertEqual(len(ssh_calls), 2)

            # 5. Request arrives during a no-op Loop check: snapshot is still refreshed before setup.
            events.clear()
            ssh_calls.clear()
            requests.clear()

            def noop_loop(chk):
                events.append("loop_noop")
                requests.append(arrived_req)
                return False

            with patch.object(a, "queue", loop_queue), patch.object(
                a, "process_loop", side_effect=noop_loop
            ), patch.object(
                a, "process", side_effect=lambda req: events.append(("process", req["pr"])) or True
            ), patch.object(
                a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
            ), patch.object(
                a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(events, ["loop_noop", ("process", 99), "postmerge"])
            self.assertEqual(
                ssh_calls,
                [dict(managed=False, snapshot=True), dict(managed=False, snapshot=True)],
            )
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

    def test_process_rejects_pr_mutation_during_queue_check_with_zero_vms_and_writes(self):
        import pathlib
        import tempfile
        from unittest.mock import patch
        import enroll

        for mode in ("vm", "label"):
            for mutation in ("head_sha", "closed", "draft"):
                with self.subTest(mode=mode, mutation=mutation):
                    pr = dict(
                        self.pr,
                        head=dict(self.pr["head"]),
                        base=dict(self.pr["base"]),
                        labels=[dict(x) for x in self.pr["labels"]],
                    )
                    runs = [dict(self.run)]
                    if mode == "vm":
                        pr["labels"].append(dict(name=a.LABEL))
                        runs.append(dict(self.run, id=24, status="queued", actor=dict(login=a.OWNER)))
                    writes = []
                    vms = []
                    queue_checked = False

                    def fake_queue(managed=False, completion=None, ack=None, snapshot=False):
                        nonlocal queue_checked
                        queue_checked = True
                        if mutation == "head_sha":
                            pr["head"] = dict(pr["head"], sha="mutated")
                        elif mutation == "closed":
                            pr["state"] = "closed"
                        elif mutation == "draft":
                            pr["draft"] = True
                        if snapshot or managed:
                            return {"projects": [], "fallback": [], "requests": [self.q], "loopChecks": []}
                        return [self.q]

                    def fake_api(repo, path="", data=None, method="GET"):
                        if method != "GET":
                            writes.append((method, path))
                            return {}
                        if path == "/pulls/9":
                            return pr
                        if path.startswith("/actions/runs?"):
                            return dict(workflow_runs=runs, total_count=len(runs))
                        if path.startswith("/contents/"):
                            return {"content": a.base64.b64encode(b"format('stitch-pc-{0}', github.run_id)")}
                        if path.startswith("/labels?"):
                            return [{"name": a.LABEL}]
                        return self.get(path)

                    with tempfile.TemporaryDirectory() as d, patch.object(
                        a, "HOME", pathlib.Path(d)
                    ), patch.object(a, "queue", fake_queue), patch.object(
                        a, "api", fake_api
                    ), patch.object(
                        a, "run_vm", side_effect=lambda repo, target: vms.append((repo, target))
                    ):
                        self.assertFalse(a.process(self.q))
                        self.assertTrue(queue_checked)
                        self.assertEqual(vms, [])
                        self.assertEqual(writes, [])
                        self.assertFalse((pathlib.Path(d) / "dispatched" / "23-1").exists())

        # Also verify a hold label added to a managed PR during the queue check blocks VM and writes.
        repo_name = "franprince/managed-hold"
        base_sha, head_sha = "b" * 40, "a" * 40
        repo_info = {"full_name": repo_name, "private": True}
        saved_managed = set(a.MANAGED)
        try:
            a.MANAGED.add(repo_name)
            for mode in ("vm", "label"):
                with self.subTest(mode=mode, mutation="hold"):
                    pr = dict(
                        number=12, auto_merge=None, state="open", draft=False, merged=False, mergeable=True,
                        requested_reviewers=[], requested_teams=[],
                        head=dict(repo=repo_info, sha=head_sha, ref="stitch/feat"),
                        base=dict(repo=repo_info, sha=base_sha, ref="develop"),
                        labels=[dict(name="stitch-ci")],
                    )
                    run = dict(
                        id=300, status="completed", conclusion="failure", head_repository=repo_info,
                        event="pull_request", path=enroll.WORKFLOW, run_attempt=1,
                        head_sha=head_sha, head_branch="stitch/feat", pull_requests=[pr],
                        actor=dict(login=a.OWNER),
                    )
                    runs = [run]
                    if mode == "vm":
                        pr["labels"].append(dict(name=a.LABEL))
                        runs.append(dict(run, id=301, status="queued", actor=dict(login=a.OWNER)))
                    job = dict(
                        id=400, run_id=300, name=enroll.VERIFY[0], head_sha=head_sha, run_attempt=1,
                        conclusion="failure", runner_id=0, runner_name="", steps=[], labels=["ubuntu-24.04"],
                    )
                    queued_job = dict(
                        name=enroll.VERIFY[0], run_id=301, run_attempt=1,
                        head_sha=head_sha, status="queued", labels=["stitch-pc-301"],
                    )
                    q = dict(
                        repo=repo_name, pr=12, head=head_sha, base=base_sha, branch="stitch/feat",
                        workflow=enroll.WORKFLOW, jobs=enroll.VERIFY, run=300, attempt=1,
                        checkIds=[400], loop=True,
                    )
                    wf_obj = {"sha": "wf-sha", "content": a.base64.b64encode(enroll.TEMPLATE).decode()}
                    writes = []
                    vms = []
                    queue_checked = False

                    def managed_queue(managed=False, completion=None, ack=None, snapshot=False):
                        nonlocal queue_checked
                        queue_checked = True
                        if not any(lbl["name"] == "hold" for lbl in pr["labels"]):
                            pr["labels"] = pr["labels"] + [dict(name="hold")]
                        if snapshot or managed:
                            return {"projects": [repo_name], "fallback": [], "requests": [q], "loopChecks": []}
                        return [q]

                    def managed_api(repo, path="", data=None, method="GET"):
                        if method != "GET":
                            writes.append((method, path))
                            return {}
                        if path == "":
                            return repo_info
                        if path == "/pulls/12":
                            return pr
                        if path == "/branches/develop":
                            return {"commit": {"sha": base_sha}}
                        if path.startswith("/actions/runs?"):
                            return {"total_count": len(runs), "workflow_runs": runs}
                        if path.startswith("/contents/" + enroll.WORKFLOW + "?ref="):
                            return wf_obj
                        if path == "/actions/runs/300/attempts/1/jobs?per_page=100":
                            return {"total_count": 1, "jobs": [job]}
                        if path == "/actions/runs/301/jobs?per_page=100":
                            return {"total_count": 1, "jobs": [queued_job]}
                        if path == "/check-runs/400/annotations":
                            return [{"annotation_level": "failure", "message": a.BILLING}]
                        if path == "/labels?per_page=100":
                            return [{"name": a.LABEL}]
                        raise AssertionError("unexpected path: " + path)

                    with tempfile.TemporaryDirectory() as d, patch.object(
                        a, "HOME", pathlib.Path(d)
                    ), patch.object(a, "queue", managed_queue), patch.object(
                        a, "api", managed_api
                    ), patch.object(
                        a, "run_vm", side_effect=lambda repo, target: vms.append((repo, target))
                    ):
                        self.assertFalse(a.process(q))
                        self.assertTrue(queue_checked)
                        self.assertEqual(vms, [])
                        self.assertEqual(writes, [])
                        self.assertFalse((pathlib.Path(d) / "dispatched" / "300-1").exists())
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)

        with patch.object(a, "queue", lambda: []):
            with self.assertRaises(TypeError):
                a._read_snapshot()

    def test_main_falls_back_to_managed_and_separate_requests_on_snapshot_failure(self):
        import subprocess
        from unittest.mock import patch

        managed_repo = "franprince/managed-demo"
        native_repo = "franprince/native-demo"
        prod_release = {"repo": "franprince/asaichi-coffee", "pr": 42, "merge": "c" * 40}
        loop_req = {"repo": managed_repo, "pr": 8, "id": "d" * 64}
        queued_req = dict(self.q, repo=managed_repo, pr=99, run=777)

        class StopLoop(BaseException):
            pass

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            # 1. Snapshot and separate requests both fail while managed responds:
            # production and Loop must still execute, with zero request dispatches.
            events = []
            ssh_calls = []
            prod_calls = []
            loop_calls = []
            proc_calls = []

            def failing_requests_queue(managed=False, completion=None, ack=None, snapshot=False):
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                if snapshot:
                    events.append("snapshot_error")
                    raise subprocess.CalledProcessError(1, ["ssh"])
                if managed:
                    events.append("managed")
                    return {
                        "projects": [managed_repo],
                        "fallback": [managed_repo, native_repo],
                        "production": prod_release,
                        "loopChecks": [loop_req],
                    }
                events.append("requests_error")
                raise subprocess.CalledProcessError(1, ["ssh"])

            with patch.object(a, "queue", failing_requests_queue), patch.object(
                a, "production_step", side_effect=lambda rel: (events.append("production"), prod_calls.append(rel), "waiting")[2]
            ), patch.object(
                a, "process_loop", side_effect=lambda chk: (events.append("loop"), loop_calls.append(chk), True)[2]
            ), patch.object(
                a, "process", side_effect=lambda req: (events.append("process"), proc_calls.append(req), True)[2]
            ), patch.object(
                a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
            ), patch.object(
                a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(a.MANAGED, {managed_repo})
            self.assertEqual(a.NATIVE, {managed_repo, native_repo})
            self.assertEqual(prod_calls, [prod_release])
            self.assertEqual(loop_calls, [loop_req])
            self.assertEqual(proc_calls, [])
            self.assertEqual(
                events,
                ["snapshot_error", "managed", "production", "loop", "requests_error"],
            )
            self.assertEqual(
                ssh_calls,
                [
                    dict(managed=False, snapshot=True),
                    dict(managed=True, snapshot=False),
                    dict(managed=False, snapshot=False),
                ],
            )

            # 2. Snapshot fails while managed and separate requests succeed:
            # production, Loop, and requests all run in order.
            events.clear()
            ssh_calls.clear()
            prod_calls.clear()
            loop_calls.clear()
            proc_calls.clear()

            def split_ok_queue(managed=False, completion=None, ack=None, snapshot=False):
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                if snapshot:
                    events.append("snapshot_error")
                    raise subprocess.CalledProcessError(1, ["ssh"])
                if managed:
                    events.append("managed")
                    return {
                        "projects": [managed_repo],
                        "fallback": [managed_repo, native_repo],
                        "production": prod_release,
                        "loopChecks": [loop_req],
                    }
                events.append("requests")
                return [queued_req]

            with patch.object(a, "queue", split_ok_queue), patch.object(
                a, "production_step", side_effect=lambda rel: (events.append("production"), prod_calls.append(rel), "waiting")[2]
            ), patch.object(
                a, "process_loop", side_effect=lambda chk: (events.append("loop"), loop_calls.append(chk), True)[2]
            ), patch.object(
                a, "process", side_effect=lambda req: (events.append("process"), proc_calls.append(req), True)[2]
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(prod_calls, [prod_release])
            self.assertEqual(loop_calls, [loop_req])
            self.assertEqual(proc_calls, [queued_req])
            self.assertEqual(
                events,
                ["snapshot_error", "managed", "production", "loop", "requests", "process"],
            )
            self.assertEqual(
                ssh_calls,
                [
                    dict(managed=False, snapshot=True),
                    dict(managed=True, snapshot=False),
                    dict(managed=False, snapshot=False),
                ],
            )

            # 3. Non-dict managed fallback response fails closed with zero dispatches.
            events.clear()
            prod_calls.clear()
            loop_calls.clear()
            proc_calls.clear()

            def bad_managed_queue(managed=False, completion=None, ack=None, snapshot=False):
                if snapshot:
                    raise subprocess.CalledProcessError(1, ["ssh"])
                if managed:
                    return []
                return [queued_req]

            with patch.object(a, "queue", bad_managed_queue), patch.object(
                a, "production_step", side_effect=lambda rel: prod_calls.append(rel) or "waiting"
            ), patch.object(
                a, "process_loop", side_effect=lambda chk: loop_calls.append(chk) or True
            ), patch.object(
                a, "process", side_effect=lambda req: proc_calls.append(req) or True
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(prod_calls, [])
            self.assertEqual(loop_calls, [])
            self.assertEqual(proc_calls, [])
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

    def test_readme_documents_main_snapshot_query_and_fallbacks(self):
        import json
        import os
        import pathlib
        import re
        import subprocess
        from unittest.mock import patch

        readme = (pathlib.Path(__file__).resolve().parent / "README.md").read_text(encoding="utf-8")
        commands = []
        legacy_commands = []
        failure_commands = []
        legacy_processed = []
        failure_processed = []
        legacy_req = dict(self.q, repo="franprince/managed-demo", pr=71, run=701)
        legacy_offer = dict(
            self.q,
            repo="franprince/managed-demo",
            pr=73,
            run=703,
            branch="stitch/integration-grp",
            loop=True,
            groupOffer="d" * 64,
        )
        failure_req = dict(self.q, repo="franprince/managed-demo", pr=72, run=702)

        def extract_remote(cmd):
            remote = cmd[-1]
            marker = 'docker exec "$id" '
            self.assertIn(marker, remote)
            return remote.split(marker, 1)[1]

        def fake_check_output(cmd, timeout=None):
            remote_cmd = extract_remote(cmd)
            commands.append(remote_cmd)
            if remote_cmd == "bun src/pc-queue.ts offers":
                return b"[]"
            return b'{"projects":[],"fallback":[],"requests":[],"loopChecks":[]}'

        def fake_legacy_check_output(cmd, timeout=None):
            remote_cmd = extract_remote(cmd)
            legacy_commands.append(remote_cmd)
            if remote_cmd == "bun src/pc-queue.ts snapshot":
                return json.dumps([legacy_req]).encode()
            if remote_cmd == "bun src/pc-queue.ts managed":
                return b'{"projects":["franprince/managed-demo"],"fallback":["franprince/managed-demo"],"loopChecks":[]}'
            if remote_cmd == "bun src/pc-queue.ts offers":
                return json.dumps([legacy_req, legacy_offer]).encode()
            raise AssertionError(f"Unexpected remote command on legacy list response: {remote_cmd}")

        def fake_failure_check_output(cmd, timeout=None):
            remote_cmd = extract_remote(cmd)
            failure_commands.append(remote_cmd)
            if remote_cmd == "bun src/pc-queue.ts snapshot":
                raise subprocess.CalledProcessError(1, cmd)
            if remote_cmd == "bun src/pc-queue.ts managed":
                return b'{"projects":["franprince/managed-demo"],"fallback":["franprince/managed-demo"],"loopChecks":[]}'
            if remote_cmd == "bun src/pc-queue.ts offers":
                return json.dumps([failure_req]).encode()
            raise AssertionError(f"Unexpected remote command: {remote_cmd}")

        class StopLoop(BaseException):
            pass

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            with patch.dict(os.environ, {"STITCH_SSH": "ops@example.test"}, clear=False), patch.object(
                a.subprocess, "check_output", fake_check_output
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()
                main_query = commands[0]
                a.queue(managed=True)
                a.queue()

            with patch.dict(os.environ, {"STITCH_SSH": "ops@example.test"}, clear=False), patch.object(
                a.subprocess, "check_output", fake_legacy_check_output
            ), patch.object(
                a, "process", side_effect=lambda req: (legacy_processed.append(req), bool(req.get("groupOffer")))[1]
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            with patch.dict(os.environ, {"STITCH_SSH": "ops@example.test"}, clear=False), patch.object(
                a.subprocess, "check_output", fake_failure_check_output
            ), patch.object(
                a, "process", side_effect=lambda req: failure_processed.append(req) or True
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

        self.assertEqual(commands, ["bun src/pc-queue.ts snapshot", "bun src/pc-queue.ts managed", "bun src/pc-queue.ts offers"])
        self.assertEqual(legacy_commands, ["bun src/pc-queue.ts snapshot", "bun src/pc-queue.ts managed", "bun src/pc-queue.ts offers"])
        self.assertEqual(legacy_processed, [legacy_req, legacy_offer])
        self.assertEqual(failure_commands, ["bun src/pc-queue.ts snapshot", "bun src/pc-queue.ts managed", "bun src/pc-queue.ts offers"])
        self.assertEqual(failure_processed, [failure_req])
        self.assertIn(f"`{main_query}`", readme, f"tools/pc-ci/README.md must document `{main_query}`")
        self.assertIn("`bun src/pc-queue.ts managed`", readme, "tools/pc-ci/README.md must document `bun src/pc-queue.ts managed`")
        self.assertIn("`bun src/pc-queue.ts offers`", readme, "tools/pc-ci/README.md must document `bun src/pc-queue.ts offers`")

        sentences = re.split(r"(?<=[.!?])\s+", readme)
        fallback_sentences = [s for s in sentences if "Si la instantánea falla" in s]
        self.assertEqual(len(fallback_sentences), 1, "tools/pc-ci/README.md must describe the snapshot fallback")
        self.assertIn("worker anterior devuelve una lista", fallback_sentences[0], "fallback sentence must cover legacy list responses")
        self.assertIn("`bun src/pc-queue.ts managed`", fallback_sentences[0], "fallback sentence must mention managed fallback")
        self.assertIn("`bun src/pc-queue.ts offers` por separado", fallback_sentences[0], "fallback sentence must mention separate offers fallback")
        self.assertIn("ofertas conjuntas", fallback_sentences[0], "fallback sentence must explain group offers recovery")
        self.assertNotIn("reutiliza esa lista", readme, "README must not claim the filtered legacy list is reused without offers")

        for marker in ("<<<<<<<", "=======", ">>>>>>>"):
            self.assertNotIn(marker, readme, f"tools/pc-ci/README.md must not contain merge conflict marker {marker}")
        joint_paragraphs = [
            p for p in readme.split("\n\n") if "Para las integraciones conjuntas," in p
        ]
        self.assertEqual(len(joint_paragraphs), 1, "tools/pc-ci/README.md must contain one joint-integration paragraph")
        joint_paragraph = joint_paragraphs[0]
        self.assertIn(
            "(en sus modos `snapshot`, `managed`, `offers` y por defecto)",
            joint_paragraph,
            "joint-integration paragraph must document all read-only pc-queue.ts modes",
        )
        self.assertIn(
            "el agente consulta `snapshot` (u `offers` en el respaldo y al revalidar)",
            joint_paragraph,
            "joint-integration paragraph must document consolidated snapshot query and offers fallback/revalidation",
        )
        self.assertIn(
            "Si se retira el proyecto mientras la VM sigue en ejecución, la reserva se conserva hasta su devolución o vencimiento.",
            joint_paragraph,
            "joint-integration paragraph must document claim retention when a project is removed during VM execution",
        )
        self.assertIn(
            "El worker vuelve a evaluar los proyectos en espera al recibir la devolución válida.",
            joint_paragraph,
            "joint-integration paragraph must document waiting-project re-evaluation upon valid release",
        )

    def test_main_falls_back_to_separate_requests_when_stale_snapshot_refresh_fails(self):
        import subprocess
        from unittest.mock import patch

        managed_repo = "franprince/managed-demo"
        prod_release = {"repo": "franprince/asaichi-coffee", "pr": 42, "merge": "c" * 40}
        loop_req = {"repo": managed_repo, "pr": 8, "id": "d" * 64}
        old_req = dict(self.q, repo=managed_repo, pr=91, run=701)
        new_req = dict(self.q, repo=managed_repo, pr=99, run=777)

        class StopLoop(BaseException):
            pass

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            # 1. Initial snapshot succeeds, production or Loop runs, post-work snapshot refresh fails:
            # must query separate queue() and process the new request, not the stale one.
            for trigger in ("production", "loop"):
                with self.subTest(trigger=trigger):
                    events = []
                    ssh_calls = []
                    proc_calls = []
                    snapshot_reads = 0

                    def refresh_fail_queue(managed=False, completion=None, ack=None, snapshot=False):
                        nonlocal snapshot_reads
                        ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                        if snapshot:
                            snapshot_reads += 1
                            if snapshot_reads == 1:
                                events.append("snapshot_ok")
                                return {
                                    "projects": [managed_repo],
                                    "fallback": [managed_repo],
                                    "production": prod_release if trigger == "production" else None,
                                    "loopChecks": [loop_req] if trigger == "loop" else [],
                                    "requests": [old_req],
                                }
                            events.append("snapshot_refresh_error")
                            raise subprocess.CalledProcessError(1, ["ssh"])
                        if managed:
                            raise AssertionError("unexpected managed fallback after initial snapshot succeeded")
                        events.append("requests_fallback")
                        return [new_req]

                    with patch.object(a, "queue", refresh_fail_queue), patch.object(
                        a, "production_step", side_effect=lambda rel: (events.append("production"), "done")[1]
                    ), patch.object(
                        a, "process_loop", side_effect=lambda chk: (events.append("loop"), True)[1]
                    ), patch.object(
                        a, "process", side_effect=lambda req: (events.append(("process", req["pr"])), proc_calls.append(req), True)[2]
                    ), patch.object(
                        a, "reconcile", side_effect=lambda *args, **kw: events.append("reconcile") or "pending"
                    ), patch.object(
                        a.native, "reconcile", side_effect=lambda *args, **kw: events.append("native_reconcile") or "pending"
                    ), patch.object(
                        a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
                    ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                        with self.assertRaises(StopLoop):
                            a.main()

                    self.assertEqual(proc_calls, [new_req])
                    self.assertEqual(
                        events,
                        ["snapshot_ok", trigger, "snapshot_refresh_error", "requests_fallback", ("process", 99), "postmerge"],
                    )
                    self.assertEqual(
                        ssh_calls,
                        [
                            dict(managed=False, snapshot=True),
                            dict(managed=False, snapshot=True),
                            dict(managed=False, snapshot=False),
                        ],
                    )

            # 2. If both the stale snapshot refresh and separate queue() fail, fail closed
            # without replaying the stale request from the initial snapshot.
            events = []
            ssh_calls = []
            proc_calls = []
            snapshot_reads = 0

            def both_fail_queue(managed=False, completion=None, ack=None, snapshot=False):
                nonlocal snapshot_reads
                ssh_calls.append(dict(managed=managed, snapshot=snapshot))
                if snapshot:
                    snapshot_reads += 1
                    if snapshot_reads == 1:
                        events.append("snapshot_ok")
                        return {
                            "projects": [managed_repo],
                            "fallback": [managed_repo],
                            "production": prod_release,
                            "loopChecks": [],
                            "requests": [old_req],
                        }
                    events.append("snapshot_refresh_error")
                    raise subprocess.CalledProcessError(1, ["ssh"])
                events.append("requests_error")
                raise subprocess.CalledProcessError(1, ["ssh"])

            with patch.object(a, "queue", both_fail_queue), patch.object(
                a, "production_step", side_effect=lambda rel: (events.append("production"), "done")[1]
            ), patch.object(
                a, "process", side_effect=lambda req: (events.append(("process", req["pr"])), proc_calls.append(req), True)[2]
            ), patch.object(
                a, "postmerge_step", side_effect=lambda sched: events.append("postmerge") or False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(proc_calls, [])
            self.assertEqual(
                events,
                ["snapshot_ok", "production", "snapshot_refresh_error", "requests_error"],
            )
            self.assertEqual(
                ssh_calls,
                [
                    dict(managed=False, snapshot=True),
                    dict(managed=False, snapshot=True),
                    dict(managed=False, snapshot=False),
                ],
            )
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

    def test_pc_ci_python_files_have_clean_whitespace_and_eof(self):
        import pathlib

        pc_ci_dir = pathlib.Path(__file__).resolve().parent
        for path in (pc_ci_dir / "agent.py", pc_ci_dir / "test_agent.py"):
            source = path.read_text(encoding="utf-8")
            trailing_ws = [i for i, line in enumerate(source.splitlines(), 1) if line != line.rstrip(" \t")]
            self.assertTrue(source.endswith("\n"), f"{path.name} must end with a single newline")
            self.assertFalse(source.endswith("\n\n"), f"{path.name} must not have trailing blank lines at EOF")
            self.assertEqual(trailing_ws, [], f"{path.name} must not have trailing whitespace on lines {trailing_ws}")

    def test_rejected_label_lists_and_short_circuit_annotation_reads(self):
        job = dict(self.job, labels=["ubuntu-24.04"])
        get = Mock(return_value=[{"annotation_level": "failure", "message": a.BILLING + " today."}])

        self.assertTrue(a.rejected(self.q, self.run, [job], get))
        get.assert_called_once_with("/check-runs/50/annotations")

        for changes in (
            {"conclusion": "cancelled"},
            {"runner_id": 1},
            {"runner_name": "stitch-1234"},
            {"steps": [{"name": "checkout"}]},
            {"labels": ["self-hosted"]},
        ):
            with self.subTest(changes=changes):
                get.reset_mock()
                self.assertFalse(a.rejected(self.q, self.run, [dict(job, **changes)], get))
                get.assert_not_called()

        for bad_notes in (
            [],
            [{"annotation_level": "warning", "message": a.BILLING}],
            [{"annotation_level": "failure", "message": "Tests failed"}],
            [
                {"annotation_level": "failure", "message": a.BILLING},
                {"annotation_level": "failure", "message": a.BILLING},
            ],
        ):
            with self.subTest(bad_notes=bad_notes):
                get = Mock(return_value=bad_notes)
                self.assertFalse(a.rejected(self.q, self.run, [job], get))
                get.assert_called_once_with("/check-runs/50/annotations")

    def test_queue_supports_snapshot_and_decline_parameters_with_validation(self):
        valid_id = "a" * 64
        with patch.dict(os.environ, {"STITCH_SSH": "worker-host"}), patch.object(a.subprocess, "check_output") as run:
            run.return_value = b'{"requests": [], "projects": []}'
            snap = a.queue(snapshot=True)
            self.assertEqual(snap, {"requests": [], "projects": []})
            self.assertTrue(run.call_args.args[0][-1].endswith("pc-queue.ts snapshot"))

            run.reset_mock()
            run.return_value = b""
            self.assertIsNone(a.queue(decline=valid_id))
            self.assertTrue(run.call_args.args[0][-1].endswith("pc-queue.ts decline-thermal " + valid_id))

            run.reset_mock()
            with self.assertRaisesRegex(ValueError, "Invalid thermal inspection"):
                a.queue(decline="not-a-valid-hex-id")
            run.assert_not_called()

    def test_legacy_worker_recovers_group_offers_without_duplicating_requests(self):
        import json

        managed_repo = "franprince/managed-demo"
        ordinary_req = dict(self.q, repo=managed_repo, pr=71, run=701)
        group_offer_req = dict(
            self.q,
            repo=managed_repo,
            pr=72,
            run=702,
            branch="stitch/integration-grp",
            loop=True,
            groupOffer="f" * 64,
        )

        class StopLoop(BaseException):
            pass

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            for default_list, offers_list in (
                ([ordinary_req], [ordinary_req, group_offer_req]),
                ([], [group_offer_req]),
            ):
                with self.subTest(default_count=len(default_list)):
                    commands = []
                    processed = []

                    def fake_check_output(cmd, timeout=None):
                        remote = cmd[-1]
                        remote_cmd = remote.split('docker exec "$id" ', 1)[1]
                        commands.append(remote_cmd)
                        if remote_cmd == "bun src/pc-queue.ts snapshot":
                            return json.dumps(default_list).encode()
                        if remote_cmd == "bun src/pc-queue.ts managed":
                            return json.dumps(
                                {"projects": [managed_repo], "fallback": [managed_repo], "loopChecks": []}
                            ).encode()
                        if remote_cmd == "bun src/pc-queue.ts offers":
                            return json.dumps(offers_list).encode()
                        raise AssertionError(f"Unexpected remote command: {remote_cmd}")

                    def fake_process(req):
                        processed.append(req)
                        return bool(req.get("groupOffer"))

                    with patch.dict(os.environ, {"STITCH_SSH": "ops@example.test"}, clear=False), patch.object(
                        a.subprocess, "check_output", fake_check_output
                    ), patch.object(
                        a, "process", side_effect=fake_process
                    ), patch.object(
                        a, "reconcile", return_value=None
                    ), patch.object(
                        a.native, "reconcile", return_value=None
                    ), patch.object(
                        a, "postmerge_step", return_value=False
                    ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                        with self.assertRaises(StopLoop):
                            a.main()

                    self.assertEqual(processed, offers_list)
                    self.assertEqual(commands, ["bun src/pc-queue.ts snapshot", "bun src/pc-queue.ts managed", "bun src/pc-queue.ts offers"])
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)


class GroupPickup(unittest.TestCase):
    def test_offer_claim_and_release_commands_are_scoped_to_one_receipt(self):
        offer, token = "a" * 64, "b" * 64
        with patch.dict(os.environ, {"STITCH_SSH": "test-host"}), patch.object(
                subprocess, "check_output", side_effect=[b"[]", ('"' + token + '"').encode(), b"true"]) as ssh:
            self.assertEqual(a.queue(), [])
            self.assertEqual(a.queue(group=("claim-group", offer)), token)
            self.assertTrue(a.queue(group=("release-group", token)))
            for invocation, suffix in zip(ssh.call_args_list, [
                    "offers", "claim-group " + offer, "release-group " + token]):
                self.assertTrue(invocation.args[0][-1].endswith("pc-queue.ts " + suffix))
            for operation, key in [("claim-group", "bad"), ("other", offer)]:
                with self.assertRaises(ValueError):
                    a.queue(group=(operation, key))
            self.assertEqual(ssh.call_count, 3)
