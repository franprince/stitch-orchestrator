import unittest
import agent as a


class Fallback(unittest.TestCase):
    def setUp(self):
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

    def get(self, path):
        if path.startswith("/actions/runs?"):
            return dict(workflow_runs=self.runs, total_count=len(self.runs))
        return self.data[path]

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
        from unittest.mock import patch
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

    def test_queue_uses_controlmaster_and_0700_socket_dir(self):
        import os
        import stat
        import tempfile
        from unittest.mock import patch

        calls = []

        def fake_check_output(cmd, timeout=None):
            calls.append((cmd, timeout))
            return b'{"projects":[],"fallback":[],"requests":[],"loopChecks":[]}'

        with tempfile.TemporaryDirectory() as rt, patch.dict(
            os.environ, {"STITCH_SSH": "ops@example.test", "XDG_RUNTIME_DIR": rt}, clear=False
        ), patch.object(a.subprocess, "check_output", fake_check_output):
            res = a.queue(snapshot=True)
            self.assertEqual(res["requests"], [])
            self.assertEqual(len(calls), 1)
            cmd, _ = calls[0]
            self.assertIn("-oBatchMode=yes", cmd)
            self.assertIn("-oStrictHostKeyChecking=yes", cmd)
            self.assertIn("-oForwardAgent=no", cmd)
            self.assertIn("-oControlMaster=auto", cmd)
            self.assertIn("-oControlPersist=90s", cmd)
            alive_interval = int(
                next(arg for arg in cmd if arg.startswith("-oServerAliveInterval=")).split("=", 1)[1]
            )
            alive_count = int(
                next(arg for arg in cmd if arg.startswith("-oServerAliveCountMax=")).split("=", 1)[1]
            )
            self.assertGreater(alive_interval, 0)
            self.assertLessEqual(alive_interval, 15)
            self.assertGreaterEqual(alive_count, 1)
            self.assertLessEqual(alive_count, 3)
            self.assertLess(alive_interval * alive_count, 25)
            ctl = next(arg for arg in cmd if arg.startswith("-oControlPath=")).split("=", 1)[1]
            self.assertTrue(ctl.endswith("/%C"))
            ctl_dir = os.path.dirname(ctl)
            self.assertEqual(stat.S_IMODE(os.stat(ctl_dir).st_mode), 0o700)
            self.assertIn("pc-queue.ts snapshot", cmd[-1])

    def test_queue_discards_controlmaster_on_timeout_and_recovers(self):
        import os
        import subprocess
        import tempfile
        from unittest.mock import patch

        attempts = 0
        cleanup_calls = []

        def fake_check_output(cmd, timeout=None):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise subprocess.TimeoutExpired(cmd, timeout)
            return b'{"projects":[],"fallback":[],"requests":[],"loopChecks":[]}'

        def fake_run(cmd, **kwargs):
            cleanup_calls.append((cmd, kwargs))
            return subprocess.CompletedProcess(cmd, 0)

        with tempfile.TemporaryDirectory() as rt, patch.dict(
            os.environ, {"STITCH_SSH": "ops@example.test", "XDG_RUNTIME_DIR": rt}, clear=False
        ), patch.object(a.subprocess, "check_output", fake_check_output), patch.object(
            a.subprocess, "run", fake_run
        ):
            with self.assertRaises(subprocess.TimeoutExpired):
                a.queue(snapshot=True)
            self.assertEqual(len(cleanup_calls), 1)
            exit_cmd, exit_kwargs = cleanup_calls[0]
            self.assertEqual(exit_cmd[0], "ssh")
            self.assertIn("-oBatchMode=yes", exit_cmd)
            self.assertIn("-oStrictHostKeyChecking=yes", exit_cmd)
            self.assertIn("-oForwardAgent=no", exit_cmd)
            self.assertIn("-O", exit_cmd)
            self.assertEqual(exit_cmd[exit_cmd.index("-O") + 1], "exit")
            self.assertEqual(exit_cmd[-2:], ["--", "ops@example.test"])
            ctl = next(arg for arg in exit_cmd if arg.startswith("-oControlPath=")).split("=", 1)[1]
            self.assertEqual(ctl, a.ssh_control_path())
            self.assertLessEqual(exit_kwargs.get("timeout", 999), 10)
            # Subsequent poll recovers on a fresh connection.
            res = a.queue(snapshot=True)
            self.assertEqual(res["requests"], [])
            self.assertEqual(attempts, 2)

        # Cleanup errors never mask the original TimeoutExpired.
        attempts = 0
        with tempfile.TemporaryDirectory() as rt, patch.dict(
            os.environ, {"STITCH_SSH": "ops@example.test", "XDG_RUNTIME_DIR": rt}, clear=False
        ), patch.object(a.subprocess, "check_output", fake_check_output), patch.object(
            a.subprocess, "run", side_effect=OSError("ssh exit failed")
        ):
            with self.assertRaises(subprocess.TimeoutExpired):
                a.queue(snapshot=True)

    def test_api_reuses_persistent_https_and_refreshes_once_on_401(self):
        import http.client
        from unittest.mock import patch

        tokens = iter(["tok-old-secret", "tok-fresh-secret", "tok-third-secret"])
        token_calls = []

        def fake_run(cmd, **kwargs):
            self.assertEqual(cmd[:3], ["gh", "auth", "token"])
            token_calls.append(cmd)
            class Res:
                returncode = 0
                stdout = next(tokens) + "\n"
            return Res()

        class FakeResp:
            def __init__(self, status, body, will_close=False):
                self.status = status
                self._body = body
                self.will_close = will_close

            def read(self):
                return self._body

        created = []
        responses = []

        class FakeConn:
            def __init__(self):
                self.requests = []
                self.closed = False
                created.append(self)

            def request(self, method, url, body=None, headers=None):
                self.requests.append((method, url, body, dict(headers or {})))
                nxt = responses.pop(0)
                if isinstance(nxt, Exception):
                    raise nxt
                self._next = nxt

            def getresponse(self):
                return self._next

            def close(self):
                self.closed = True

        a._close_connection()
        with patch.object(a, "_TOKEN", None), patch.object(a.subprocess, "run", fake_run), patch.object(
            a, "_make_connection", FakeConn
        ):
            # Two GETs reuse one connection and fetch token once.
            responses.extend([FakeResp(200, b'{"ok":1}'), FakeResp(200, b'{"ok":2}')])
            self.assertEqual(a.api("franprince/asaichi-coffee", "/pulls/9"), {"ok": 1})
            self.assertEqual(a.api("franprince/asaichi-coffee", "/pulls/10"), {"ok": 2})
            self.assertEqual(len(created), 1)
            self.assertEqual(len(token_calls), 1)

            # HTTP 401 triggers exactly one token refresh and succeeds on retry.
            responses.extend([FakeResp(401, b'{"message":"Bad credentials"}'), FakeResp(200, b'{"ok":3}')])
            self.assertEqual(a.api("franprince/asaichi-coffee", "/pulls/11"), {"ok": 3})
            self.assertEqual(len(token_calls), 2)
            self.assertEqual(created[0].requests[-1][3]["Authorization"], "Bearer tok-fresh-secret")

            # Two consecutive 401s fail closed with redacted error (no token or body leaked).
            responses.extend([
                FakeResp(401, b'{"secret_body":"leak1"}'),
                FakeResp(401, b'{"secret_body":"leak2"}'),
            ])
            with self.assertRaises(RuntimeError) as ctx:
                a.api("franprince/asaichi-coffee", "/pulls/9?token=ignored")
            self.assertEqual(str(ctx.exception), "GitHub request failed: GET /pulls/9")
            self.assertNotIn("secret", str(ctx.exception))
            self.assertEqual(len(token_calls), 3)

            # Stale keep-alive disconnect on reused GET reconnects once; POST does not auto-retry.
            responses.extend([http.client.RemoteDisconnected("closed"), FakeResp(200, b'{"ok":4}')])
            self.assertEqual(a.api("franprince/asaichi-coffee", "/pulls/12"), {"ok": 4})
            self.assertEqual(len(created), 2)
            responses.append(http.client.RemoteDisconnected("closed"))
            with self.assertRaises(RuntimeError):
                a.api("franprince/asaichi-coffee", "/issues/9/labels", {"labels": [a.LABEL]}, "POST")
            self.assertEqual(len(created), 2)
        a._close_connection()

    def test_process_prewrite_freshness_rejects_mutated_pr_and_revoked_eligibility(self):
        import pathlib
        import tempfile
        from unittest.mock import patch

        writes = []
        pr_calls = 0

        def request(repo, path, data=None, method="GET"):
            nonlocal pr_calls
            if method != "GET":
                writes.append((method, path))
                return {}
            if path == "/pulls/9":
                pr_calls += 1
                if pr_calls >= 2:
                    mutated = dict(self.pr, head=dict(self.pr["head"], sha="mutated"))
                    return mutated
                return self.pr
            if path.startswith("/contents/"):
                return {"content": a.base64.b64encode(b"format('stitch-pc-{0}', github.run_id)")}
            if path.startswith("/labels?"):
                return [{"name": a.LABEL}]
            return self.get(path)

        snap = {"projects": [], "fallback": [], "requests": [self.q], "loopChecks": []}
        with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(
            a, "api", request
        ), patch.object(a, "queue", lambda **kw: snap):
            self.assertFalse(a.process(self.q))
            self.assertEqual(writes, [])
            self.assertFalse((pathlib.Path(d) / "dispatched" / "23-1").exists())

        # Revoked queue eligibility in pre-write snapshot also blocks writes.
        pr_calls = 0
        empty_snap = {"projects": [], "fallback": [], "requests": [], "loopChecks": []}
        with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(
            a, "api", request
        ), patch.object(a, "queue", lambda **kw: empty_snap):
            self.assertFalse(a.process(self.q))
            self.assertEqual(writes, [])

    def test_poll_and_managed_pr_call_count_budgets(self):
        import pathlib
        import tempfile
        from unittest.mock import patch
        import enroll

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

        # 2. Active standard managed PR tick: <= 2 SSH snapshot calls, 0 duplicate workflow reads, 0 gh api forks.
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

        self.assertLessEqual(len(ssh_calls), 2)
        self.assertTrue(all(c["snapshot"] for c in ssh_calls))
        # Workflow blob fetched once at head and once at base in decide(), never re-fetched in process().
        wf_reads = [p for m, p in api_paths if m == "GET" and p.startswith("/contents/")]
        self.assertEqual(len(wf_reads), 2)
        self.assertIn(("POST", "/issues/7/labels"), api_paths)

