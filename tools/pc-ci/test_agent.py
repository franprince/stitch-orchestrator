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

    def test_queue_uses_independent_ssh_connections_without_control_socket(self):
        import os
        import pathlib
        import subprocess
        import tempfile
        from unittest.mock import patch

        self.assertFalse(hasattr(a, "ssh_control_path"))
        self.assertFalse(hasattr(a, "_discard_ssh_master"))

        calls = []

        def fake_check_output(cmd, timeout=None):
            calls.append((cmd, timeout))
            return b'{"projects":[],"fallback":[],"requests":[],"loopChecks":[]}'

        with tempfile.TemporaryDirectory() as rt, tempfile.TemporaryDirectory() as tmp:
            long_rt = os.path.join(rt, "x" * 90)
            os.makedirs(long_rt, exist_ok=True)
            with patch.dict(
                os.environ,
                {"STITCH_SSH": "ops@example.test", "XDG_RUNTIME_DIR": long_rt, "TMPDIR": tmp},
                clear=False,
            ), patch.object(a.subprocess, "check_output", fake_check_output), patch.object(
                a.subprocess, "run", side_effect=AssertionError("unexpected subprocess.run")
            ):
                res1 = a.queue(snapshot=True)
                res2 = a.queue(snapshot=True)
                self.assertEqual(res1["requests"], [])
                self.assertEqual(res2["requests"], [])
                self.assertEqual(len(calls), 2)
                for cmd, timeout in calls:
                    self.assertEqual(
                        cmd[:-1],
                        [
                            "ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                            "-oConnectTimeout=8", "-oForwardAgent=no", "--", "ops@example.test",
                        ],
                    )
                    self.assertEqual(timeout, 25)
                    self.assertIn("pc-queue.ts snapshot", cmd[-1])
                    for arg in cmd:
                        self.assertNotIn("ControlMaster", arg)
                        self.assertNotIn("ControlPath", arg)
                        self.assertNotIn("ControlPersist", arg)
                self.assertEqual(list(pathlib.Path(long_rt).iterdir()), [])
                self.assertEqual(list(pathlib.Path(tmp).iterdir()), [])

            # Timeout propagates directly without invoking control-socket cleanup.
            with patch.dict(
                os.environ,
                {"STITCH_SSH": "ops@example.test", "XDG_RUNTIME_DIR": rt, "TMPDIR": tmp},
                clear=False,
            ), patch.object(
                a.subprocess, "check_output", side_effect=subprocess.TimeoutExpired(["ssh"], 25)
            ), patch.object(
                a.subprocess, "run", side_effect=AssertionError("control socket cleanup must not run")
            ):
                with self.assertRaises(subprocess.TimeoutExpired):
                    a.queue(snapshot=True)

    def test_api_uses_gh_api_per_request_without_persistent_connections(self):
        import http.client
        import json
        import subprocess
        from unittest.mock import patch

        self.assertFalse(hasattr(a, "_HTTP_LOCAL"))
        self.assertFalse(hasattr(a, "_TOKEN"))
        self.assertFalse(hasattr(a, "_make_connection"))

        calls = []
        outputs = [
            subprocess.CompletedProcess([], 0, stdout=b'{"ok":1}', stderr=b""),
            subprocess.CompletedProcess([], 0, stdout=b'{"ok":2}', stderr=b""),
            subprocess.CompletedProcess([], 0, stdout=b'{"created":true}', stderr=b""),
            subprocess.CompletedProcess([], 0, stdout=b"", stderr=b""),
            subprocess.CompletedProcess([], 1, stdout=b"encoded_jit_config_secret", stderr=b"secret body"),
        ]

        def fake_run(cmd, **kwargs):
            calls.append((cmd, kwargs))
            return outputs.pop(0)

        with patch.object(a.subprocess, "run", fake_run), patch.object(
            http.client, "HTTPSConnection", side_effect=AssertionError("persistent HTTPS must not be used")
        ):
            self.assertEqual(a.api("franprince/asaichi-coffee", "/pulls/9"), {"ok": 1})
            self.assertEqual(a.api("franprince/asaichi-coffee", "/pulls/10"), {"ok": 2})
            self.assertEqual(
                a.api("franprince/asaichi-coffee", "/issues/9/labels", {"labels": [a.LABEL]}, "POST"),
                {"created": True},
            )
            self.assertIsNone(
                a.api("franprince/asaichi-coffee", "/actions/runners/77", method="DELETE")
            )
            with self.assertRaises(RuntimeError) as ctx:
                a.api("franprince/asaichi-coffee", "/pulls/9?token=ignored")
            self.assertEqual(str(ctx.exception), "GitHub request failed: GET /pulls/9")
            self.assertNotIn("secret", str(ctx.exception))
            with self.assertRaises(ValueError):
                a.api("other/repo", "/pulls/1")

        self.assertEqual(len(calls), 5)
        expected_cmds = [
            ["gh", "api", "--hostname", "github.com", "-X", "GET", "repos/franprince/asaichi-coffee/pulls/9"],
            ["gh", "api", "--hostname", "github.com", "-X", "GET", "repos/franprince/asaichi-coffee/pulls/10"],
            [
                "gh", "api", "--hostname", "github.com", "-X", "POST",
                "repos/franprince/asaichi-coffee/issues/9/labels", "--input", "-",
            ],
            [
                "gh", "api", "--hostname", "github.com", "-X", "DELETE",
                "repos/franprince/asaichi-coffee/actions/runners/77",
            ],
            [
                "gh", "api", "--hostname", "github.com", "-X", "GET",
                "repos/franprince/asaichi-coffee/pulls/9?token=ignored",
            ],
        ]
        for (cmd, kwargs), expected in zip(calls, expected_cmds):
            self.assertEqual(cmd, expected)
            self.assertTrue(kwargs.get("capture_output"))
            self.assertEqual(kwargs.get("timeout"), 35)
            self.assertIs(kwargs.get("check"), False)
        self.assertIsNone(calls[0][1]["input"])
        self.assertIsNone(calls[1][1]["input"])
        self.assertEqual(json.loads(calls[2][1]["input"].decode()), {"labels": [a.LABEL]})
        self.assertIsNone(calls[3][1]["input"])

    def test_run_vm_deletes_idle_runner_via_gh_api_after_vm_failure(self):
        import http.client
        import json
        import os
        import subprocess
        import tempfile
        from unittest.mock import patch

        calls = []
        created_name = None

        def fake_run(cmd, **kwargs):
            nonlocal created_name
            calls.append((cmd, kwargs))
            if cmd[0] == "gh":
                self.assertEqual(cmd[:4], ["gh", "api", "--hostname", "github.com"])
                method = cmd[5]
                endpoint = cmd[6]
                if method == "POST" and endpoint.endswith("/actions/runners/generate-jitconfig"):
                    payload = json.loads(kwargs["input"].decode())
                    created_name = payload["name"]
                    body = json.dumps({
                        "runner": {"id": 77},
                        "encoded_jit_config": "ENCODED_JIT",
                    }).encode()
                    return subprocess.CompletedProcess(cmd, 0, stdout=body, stderr=b"")
                if method == "GET" and endpoint.endswith("/actions/runners?per_page=100"):
                    body = json.dumps({
                        "runners": [{"id": 77, "name": created_name, "busy": False}],
                    }).encode()
                    return subprocess.CompletedProcess(cmd, 0, stdout=body, stderr=b"")
                if method == "DELETE" and endpoint.endswith("/actions/runners/77"):
                    return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
                raise AssertionError("unexpected gh call: " + repr(cmd))
            if cmd[0].endswith("vm.sh"):
                raise subprocess.CalledProcessError(1, cmd)
            raise AssertionError("unexpected subprocess: " + repr(cmd))

        with tempfile.TemporaryDirectory() as rt, patch.dict(
            os.environ, {"XDG_RUNTIME_DIR": rt}, clear=False
        ), patch.object(a.subprocess, "run", fake_run), patch.object(
            http.client, "HTTPSConnection", side_effect=AssertionError("persistent HTTPS must not be used")
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                a.run_vm("franprince/asaichi-coffee", "stitch-pc-24")

        gh_calls = [cmd for cmd, _ in calls if cmd[0] == "gh"]
        self.assertEqual(
            gh_calls,
            [
                [
                    "gh", "api", "--hostname", "github.com", "-X", "POST",
                    "repos/franprince/asaichi-coffee/actions/runners/generate-jitconfig", "--input", "-",
                ],
                [
                    "gh", "api", "--hostname", "github.com", "-X", "GET",
                    "repos/franprince/asaichi-coffee/actions/runners?per_page=100",
                ],
                [
                    "gh", "api", "--hostname", "github.com", "-X", "DELETE",
                    "repos/franprince/asaichi-coffee/actions/runners/77",
                ],
            ],
        )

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

    def test_legacy_worker_list_snapshot_falls_back_to_managed_and_preserves_state(self):
        import pathlib
        from unittest.mock import patch

        managed_repo = "franprince/managed-demo"
        native_repo = "franprince/native-demo"
        prod_release = {"repo": "franprince/asaichi-coffee", "pr": 42, "merge": "c" * 40}
        loop_req = {"repo": managed_repo, "pr": 8, "id": "d" * 64}
        queued_req = dict(self.q, repo=managed_repo)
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
            # Older worker ignores "snapshot" arg and returns the default requests list.
            return [queued_req]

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
                a, "process", side_effect=lambda req: proc_calls.append(req) or True
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertEqual(a.MANAGED, {managed_repo})
            self.assertEqual(a.NATIVE, {managed_repo, native_repo})
            self.assertEqual(prod_calls, [prod_release])
            self.assertEqual(loop_calls, [loop_req])
            self.assertEqual(proc_calls, [queued_req])
            self.assertEqual(
                ssh_calls,
                [
                    dict(managed=False, snapshot=True), dict(managed=True, snapshot=False),
                    dict(managed=False, snapshot=True), dict(managed=True, snapshot=False),
                ],
            )

            # Non-dict managed response fails closed rather than silently emptying projects.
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
                return "vm"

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

    def test_main_cycle_calls_unchanged_production_and_native_without_new_parameters(self):
        import base64
        import inspect
        import pathlib
        import tempfile
        from unittest.mock import patch
        import native
        import production

        # Verify sensitive CI control modules retain their base signatures without new parameters.
        self.assertEqual(
            list(inspect.signature(production.process).parameters),
            ["q", "home", "api", "billing", "live", "run_vm", "finish"],
        )
        self.assertEqual(
            list(inspect.signature(native.decision).parameters),
            ["q", "get", "labeled", "rejected"],
        )

        # Production release fixture (unchanged production.process -> "submitted").
        prod_q = dict(
            repo=production.REPO,
            pr=353,
            branch="release/nightly",
            merge="a" * 40,
            sha="b" * 40,
            main="c" * 40,
            version="nightly",
        )
        prod_repo_info = dict(full_name=production.REPO, private=True)
        prod_pr = dict(
            number=353,
            state="closed",
            merged=True,
            merge_commit_sha="a" * 40,
            base=dict(repo=prod_repo_info, ref="main"),
            head=dict(repo=prod_repo_info, sha="b" * 40, ref="release/nightly"),
        )
        prod_main = dict(sha="a" * 40, parents=[dict(sha="c" * 40), dict(sha="b" * 40)])
        prod_data = {
            "/pulls/353": prod_pr,
            "/branches/main": {"commit": prod_main},
        }
        prod_runs = []
        prod_job_id = 0
        for n, path in enumerate(production.JOBS, 1):
            actor = {"login": "franprince"}
            prod_runs.append(
                dict(
                    id=n,
                    run_attempt=2,
                    status="completed",
                    conclusion="failure",
                    actor=actor,
                    triggering_actor=actor,
                    head_repository=prod_repo_info,
                    path=path,
                    head_branch="main",
                    head_sha="a" * 40,
                    event="push",
                )
            )
            wf_jobs = []
            for name in production.JOBS[path]:
                prod_job_id += 1
                wf_jobs.append(
                    dict(
                        id=prod_job_id,
                        run_id=n,
                        run_attempt=2,
                        head_sha="a" * 40,
                        name=name,
                        runner_id=0,
                        runner_name="",
                        labels=["ubuntu-latest"],
                        steps=[],
                        conclusion="failure",
                    )
                )
                prod_data["/check-runs/%d/annotations" % prod_job_id] = [
                    dict(annotation_level="failure", message=a.BILLING)
                ]
            prod_data["/actions/runs/%d/attempts/2/jobs?per_page=100" % n] = dict(
                total_count=len(wf_jobs), jobs=wf_jobs
            )
        prod_data["/actions/runs?event=push&head_sha=" + "a" * 40 + "&per_page=100"] = dict(
            total_count=2, workflow_runs=prod_runs
        )

        # Native custom fallback fixture (unchanged native.decision -> "label").
        native_repo = "franprince/native-demo"
        native_base, native_head = "1" * 40, "2" * 40
        native_source = (
            b"name: Unit\non:\n  pull_request:\n    branches: [develop]\n"
            b"permissions:\n  contents: read\njobs:\n  checks:\n"
            b"    name: Custom lint\n    runs-on: ubuntu-latest\n    steps:\n      - run: make lint\n"
        )
        adapted_wf = native.adapt(native_source)[0]
        wf_path = ".github/workflows/unit.yml"
        native_repo_info = dict(
            full_name=native_repo,
            private=True,
            fork=False,
            archived=False,
            disabled=False,
            default_branch="develop",
        )
        native_pr = dict(
            number=16,
            state="open",
            draft=False,
            merged=False,
            mergeable=True,
            mergeable_state="clean",
            auto_merge=None,
            requested_reviewers=[],
            requested_teams=[],
            labels=[dict(name="stitch-ci")],
            user=dict(login=a.OWNER),
            base=dict(ref="develop", repo=native_repo_info, sha=native_base),
            head=dict(ref="stitch/native-check", repo=native_repo_info, sha=native_head),
        )
        native_run = dict(
            id=500,
            run_attempt=1,
            status="completed",
            conclusion="failure",
            event="pull_request",
            path=wf_path,
            head_sha=native_head,
            head_branch="stitch/native-check",
            head_repository=native_repo_info,
            pull_requests=[native_pr],
            actor=dict(login=a.OWNER),
        )
        native_job = dict(
            id=600,
            run_id=500,
            run_attempt=1,
            head_sha=native_head,
            name="Custom lint",
            runner_id=0,
            runner_name="",
            labels=["ubuntu-latest"],
            steps=[],
            status="completed",
            conclusion="failure",
        )
        native_flow = dict(
            workflow=wf_path,
            run=500,
            attempt=1,
            checkIds=[600],
            jobs=["Custom lint"],
        )
        native_q = dict(
            repo=native_repo,
            pr=16,
            branch="stitch/native-check",
            base=native_base,
            head=native_head,
            loop=True,
            custom=[native_flow],
            **native_flow,
        )
        wf_blob = dict(
            type="file",
            sha="wf-blob-sha",
            encoding="base64",
            content=base64.b64encode(adapted_wf).decode(),
        )
        native_data = {
            "": native_repo_info,
            "/pulls/16": native_pr,
            "/branches/develop": dict(commit=dict(sha=native_base)),
            "/git/trees/" + native_base + "?recursive=1": dict(
                tree=[dict(path=wf_path, type="blob", mode="100644", size=len(adapted_wf), sha="wf-blob-sha")],
                truncated=False,
            ),
            "/contents/.github/workflows?ref=" + native_base: [dict(path=wf_path, type="file", sha="wf-blob-sha")],
            "/contents/.github/workflows?ref=" + native_head: [dict(path=wf_path, type="file", sha="wf-blob-sha")],
            "/contents/" + wf_path + "?ref=" + native_base: wf_blob,
            "/contents/" + wf_path + "?ref=" + native_head: wf_blob,
            "/actions/runs?event=pull_request&head_sha=" + native_head + "&per_page=100": dict(
                total_count=1, workflow_runs=[native_run]
            ),
            "/actions/runs/500/attempts/1/jobs?per_page=100": dict(total_count=1, jobs=[native_job]),
            "/check-runs/600/annotations": [dict(annotation_level="failure", message=a.BILLING)],
            "/labels?per_page=100": [dict(name=a.LABEL)],
        }

        writes = []
        ssh_calls = []

        def fake_api(repo, path="", data=None, method="GET"):
            if method != "GET":
                writes.append((repo, method, path))
                return {}
            if repo == production.REPO:
                if path.startswith("/git/matching-refs/"):
                    return []
                return prod_data[path]
            if repo == native_repo:
                return native_data[path]
            raise AssertionError("unexpected repo: " + repo)

        def fake_queue(managed=False, completion=None, ack=None, snapshot=False):
            ssh_calls.append(dict(managed=managed, snapshot=snapshot))
            if not managed and not snapshot:
                return [native_q]
            return {
                "projects": [],
                "fallback": [native_repo],
                "production": prod_q,
                "loopChecks": [],
                "requests": [native_q],
            }

        class StopLoop(BaseException):
            pass

        saved_managed = set(a.MANAGED)
        saved_native = set(a.NATIVE)
        try:
            with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(
                a, "queue", fake_queue
            ), patch.object(a, "api", fake_api), patch.object(
                production, "prepare", return_value="d" * 40
            ), patch.object(
                a, "postmerge_step", return_value=False
            ), patch.object(a.time, "sleep", side_effect=StopLoop()):
                with self.assertRaises(StopLoop):
                    a.main()

            self.assertIn((production.REPO, "POST", "/git/refs"), writes)
            self.assertIn((native_repo, "POST", "/issues/16/labels"), writes)
            snapshot_calls = [c for c in ssh_calls if c["snapshot"]]
            self.assertEqual(len(snapshot_calls), 2)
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

        self.assertFalse(hasattr(a, "_still_eligible"))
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
        import os
        import pathlib
        from unittest.mock import patch

        readme = (pathlib.Path(__file__).resolve().parent / "README.md").read_text(encoding="utf-8")
        commands = []

        def fake_check_output(cmd, timeout=None):
            remote = cmd[-1]
            marker = 'docker exec "$id" '
            self.assertIn(marker, remote)
            commands.append(remote.split(marker, 1)[1])
            if remote.endswith("pc-queue.ts"):
                return b"[]"
            return b'{"projects":[],"fallback":[],"requests":[],"loopChecks":[]}'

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
        finally:
            a.MANAGED.clear()
            a.MANAGED.update(saved_managed)
            a.NATIVE.clear()
            a.NATIVE.update(saved_native)

        self.assertEqual(main_query, "bun src/pc-queue.ts snapshot")
        self.assertIn(f"`{main_query}`", readme, f"tools/pc-ci/README.md must document `{main_query}`")
        self.assertIn("`bun src/pc-queue.ts managed`", readme, "tools/pc-ci/README.md must document `bun src/pc-queue.ts managed`")
        self.assertIn("`bun src/pc-queue.ts`", readme, "tools/pc-ci/README.md must document `bun src/pc-queue.ts`")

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
                        a, "production_step", side_effect=lambda rel: (events.append("production"), "vm")[1]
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
                a, "production_step", side_effect=lambda rel: (events.append("production"), "vm")[1]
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






