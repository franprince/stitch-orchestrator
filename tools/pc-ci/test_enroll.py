import base64
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import agent
import enroll


class Managed(unittest.TestCase):
    def setUp(self):
        self.repo = "franprince/new-project"
        self.base = "b" * 40
        self.head = "a" * 40
        self.info = dict(
            full_name=self.repo,
            fork=False,
            archived=False,
            disabled=False,
            default_branch="develop",
            private=True,
        )
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.writes = []
        self.active = True
        self.pr = dict(
            state="open",
            draft=False,
            merged=False,
            auto_merge=None,
            number=13,
            user=dict(login="franprince"),
            labels=[],
            mergeable=True,
            commits=1,
            changed_files=1,
            requested_reviewers=[],
            requested_teams=[],
            head=dict(sha=self.head, repo=self.info, ref=enroll.SETUP),
            base=dict(sha=self.base, repo=self.info, ref="develop"),
            mergeable_state="clean",
        )
        self.run = dict(
            event="pull_request",
            id=76,
            run_attempt=1,
            actor=dict(login="franprince"),
            status="completed",
            conclusion="success",
            head_sha=self.head,
            head_branch=enroll.SETUP,
            head_repository=self.info,
            path=enroll.WORKFLOW,
            pull_requests=[self.pr],
        )
        self.job = dict(
            name="Stitch verify",
            run_id=76,
            run_attempt=1,
            id=88,
            head_sha=self.head,
            runner_id=2,
            status="completed",
            conclusion="success",
            labels=["ubuntu-24.04"],
            steps=[dict(name="Run project checks", conclusion="success")],
        )
        self.files = [dict(path="uv.lock", type="blob")]
        self.source = dict(content=base64.b64encode(enroll.TEMPLATE).decode(), sha="reviewed")
        self.data = {
            "": self.info,
            "/branches/develop": dict(commit=dict(sha=self.base)),
            "/git/trees/" + self.base + "?recursive=1": dict(truncated=False, tree=self.files),
            "/git/matching-refs/heads/" + enroll.SETUP: [],
            "/pulls?state=all&head=franprince:" + enroll.SETUP: [],
            "/branches/" + enroll.SETUP: dict(commit=dict(sha=self.head)),
            "/pulls/13": self.pr,
            "/pulls/13/reviews": [],
            "/pulls/13/comments": [],
            "/pulls/13/files": [dict(filename=enroll.WORKFLOW, status="added")],
            "/contents/" + enroll.WORKFLOW + "?ref=" + self.head: self.source,
            "/contents/" + enroll.WORKFLOW + "?ref=" + self.base: dict(self.source),
            "/actions/runs/76/jobs?per_page=100": dict(total_count=1, jobs=[self.job]),
            "/actions/runs/76/attempts/1/jobs?per_page=100": dict(total_count=1, jobs=[self.job]),
            "/check-runs/88/annotations": [dict(annotation_level="failure", message=agent.BILLING)],
        }
        self.runs = [self.run]
        patcher = patch.object(agent, "MANAGED", {self.repo})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_loop_refresh_accepts_only_the_latest_runs_old_base_once(self):
        self.pr["head"]["ref"] = self.run["head_branch"] = "stitch/import"
        self.pr["base"]["sha"] = "d" * 40
        self.run["pull_requests"] = [dict(self.pr, base=dict(self.pr["base"]))]
        q = dict(repo=self.repo, pr=13, head=self.head, base=self.base, branch="stitch/import",
                 refresh=76, id="c" * 64)
        self.assertFalse(agent.current(q, self.pr))
        self.assertEqual(agent.loop_check(q, self.get), "refresh")
        for obj, key, value in [
            (self.pr["base"], "sha", "e" * 40), (self.pr["head"], "sha", "f" * 40),
            (self.pr, "labels", [{"name": "hold"}]), (q, "refresh", 75),
            (self.run, "status", "in_progress"), (self.run, "head_branch", "stitch/other"),
            (self.data["/branches/develop"]["commit"], "sha", "f" * 40),
            (self.data["/contents/" + enroll.WORKFLOW + "?ref=" + self.base], "sha", "changed"),
        ]:
            with self.subTest(key=key, value=value), patch.dict(obj, {key: value}):
                self.assertIsNone(agent.loop_check(q, self.get))

        directory = dict(projects=[self.repo], loopChecks=[q])
        self.data["/labels?per_page=100"] = [dict(name="stitch-ci")]

        def moved(repo, path):
            if path == "/labels?per_page=100":
                self.data["/branches/develop"]["commit"]["sha"] = "f" * 40
            return self.api(repo, path)

        with patch.object(agent, "HOME", pathlib.Path(self.home.name)), patch.object(
                agent, "queue", return_value=directory):
            with patch.object(agent, "api", side_effect=moved):
                self.assertFalse(agent.process_loop(q))
            self.data["/branches/develop"]["commit"]["sha"] = self.base
            with patch.object(agent, "api", side_effect=self.api):
                self.assertTrue(agent.process_loop(q))
            with patch.object(agent, "api") as api:
                self.assertFalse(agent.process_loop(q))
                api.assert_not_called()
        self.assertEqual(self.writes, [("POST", "/issues/13/labels", {"labels": ["stitch-ci"]})])

    def test_hosted_confirmation_is_read_only_and_requires_all_independent_checks(self):
        branch = "stitch/integration-" + "a" * 32
        self.pr["head"]["ref"] = self.run["head_branch"] = branch
        path = "/commits/" + self.head
        checks = dict(total_count=1, check_runs=[self.job])
        self.data[path + "/check-runs?filter=all&per_page=100"] = checks
        status = dict(total_count=0, statuses=[], sha=self.head, state="pending")
        self.data[path + "/status?per_page=100"] = status
        q = dict(repo=self.repo, pr=13, head=self.head, base=self.base, branch=branch,
                 hosted=True, run=76, attempt=1, job=88, id="c"*64)
        self.assertEqual(agent.loop_check(q, self.get), "confirm")
        with patch.object(agent, "api", side_effect=self.api), patch.object(
                agent, "queue", return_value=dict(projects=[self.repo], loopChecks=[q])) as queue:
            self.assertTrue(agent.process_loop(q))
            queue.assert_called_with(ack=q["id"])
        self.assertFalse(self.writes)
        for obj, key, value in [
            (q, "attempt", 2), (q, "run", 77), (q, "job", 89), (q, "refresh", 76),
            (q, "original", {}), (self.run, "run_attempt", 2), (self.job, "runner_id", 0),
            (self.job, "labels", ["stitch-pc-76"]), (self.job, "steps", []),
            (self.job, "conclusion", "skipped"), (self.pr, "mergeable_state", "unstable"),
            (checks, "total_count", 2), (status, "total_count", 1),
            (self.data["/branches/develop"]["commit"], "sha", "c"*40),
            (self.pr["head"], "sha", "f"*40),
        ]:
            with self.subTest(key=key, value=value), patch.dict(obj, {key: value}):
                self.assertIsNone(agent.loop_check(q, self.get))
        for conclusion in ["skipped", "failure", "neutral", None]:
            with patch.dict(checks, total_count=2, check_runs=[self.job, dict(self.job, id=89, conclusion=conclusion)]):
                self.assertIsNone(agent.loop_check(q, self.get))
        for field, value in [("state", "failure"), ("sha", "f"*40)]:
            with patch.dict(status, {field: value}):
                self.assertIsNone(agent.loop_check(q, self.get))
        with patch.dict(status, total_count=1, state="success", statuses=[dict(state="success")]):
            self.assertEqual(agent.loop_check(q, self.get), "confirm")
            for state in ["failure", "pending", None]:
                with patch.dict(status, state=state):
                    self.assertIsNone(agent.loop_check(q, self.get))
            with patch.dict(status, statuses=[dict(state="failure")]):
                self.assertIsNone(agent.loop_check(q, self.get))

    def test_loop_confirmation_requires_exact_refusal_and_full_clean_replacement(self):
        branch = "stitch/import"
        self.pr["head"]["ref"] = self.run["head_branch"] = branch
        self.run["conclusion"] = "failure"
        self.job.update(conclusion="failure", runner_id=0, runner_name="", steps=[])
        self.runs.append(dict(self.run, id=77, conclusion="success"))
        retry = dict(self.job, id=89, run_id=77, runner_id=1, labels=["stitch-pc-77"],
                     steps=[dict(name="Run project checks", conclusion="success")], conclusion="success")
        self.data["/actions/runs/77/jobs?per_page=100"] = dict(total_count=1, jobs=[retry])
        path = "/commits/" + self.head
        checks = dict(total_count=2, check_runs=[self.job, retry])
        self.data[path + "/check-runs?filter=all&per_page=100"] = checks
        status = dict(total_count=0, statuses=[])
        self.data[path + "/status?per_page=100"] = status
        q = dict(repo=self.repo, pr=13, head=self.head, base=self.base, branch=branch, run=77, job=89,
                 original=dict(run=76, attempt=1, checkIds=[88]), id="c"*64)
        self.assertEqual(agent.loop_check(q, self.get), "confirm")
        for obj, key, value in [
            (self.pr, "mergeable_state", "unstable"), (self.pr, "draft", True),
            (q, "base", "f"*40), (q, "head", "f"*40), (self.pr, "number", 14),
            (q["original"], "checkIds", [90]), (self.job, "runner_id", 1),
            (self.data["/check-runs/88/annotations"][0], "message", "Tests failed"),
            (retry, "steps", []), (retry, "labels", ["ubuntu-24.04"]),
            (self.runs[-1], "run_attempt", 2), (checks, "total_count", 3),
            (status, "total_count", 1), (q, "job", 90)
        ]:
            with self.subTest(key=key, value=value), patch.dict(obj, {key: value}):
                self.assertIsNone(agent.loop_check(q, self.get))
        checks["total_count"] += 1
        checks["check_runs"].append(dict(self.job, id=90))
        self.assertIsNone(agent.loop_check(q, self.get))
        refresh = dict(q, refresh=77)
        self.assertIsNone(agent.loop_check(refresh, self.get))
        self.runs[-1]["pull_requests"] = [dict(self.pr, base=dict(ref="develop", sha="d"*40))]
        self.assertEqual(agent.loop_check(refresh, self.get), "refresh")
        self.assertIsNone(agent.loop_check(q, self.get))

    def get(self, path):
        if path.startswith("/actions/runs?"):
            return dict(total_count=len(self.runs), workflow_runs=self.runs)
        return self.data[path]

    def api(self, repo, path, data=None, method="GET"):
        self.assertEqual(repo, self.repo)
        if method == "GET":
            return self.get(path)
        self.writes.append((method, path, data))
        if path == "/issues/13/labels":
            return {}
        if path == "/git/refs":
            self.assertEqual(data, dict(ref="refs/heads/" + enroll.SETUP, sha=self.base))
            return {}
        if path == "/contents/" + enroll.WORKFLOW:
            self.assertEqual(data["branch"], enroll.SETUP)
            self.assertEqual(base64.b64decode(data["content"]), enroll.TEMPLATE)
            return {"commit": {"sha": self.head}}
        if path == "/pulls":
            self.assertEqual(data["base"], "develop")
            return self.pr
        if path == "/pulls/13/merge":
            self.assertEqual(data["sha"], self.head)
            return dict(merged=True)
        self.fail(path)

    def reconcile(self, dispatch=None):
        return enroll.reconcile(
            self.repo,
            pathlib.Path(self.home.name),
            self.api,
            lambda repo: self.active and repo == self.repo,
            dispatch,
        )

    def test_install_one_file_and_merge_only_the_verified_pr(self):
        self.assertEqual(self.reconcile(), "pending")
        self.assertEqual(len(self.writes), 3)
        self.assertEqual(self.reconcile(), "merged")
        self.assertEqual(self.writes[-1][1], "/pulls/13/merge")

    def test_existing_ci_unregistered_and_unsupported_projects_unchanged(self):
        self.active = False
        self.reconcile()
        self.active = True
        self.files.append(dict(type="blob", path=".github/workflows/native.yml"))
        self.reconcile()
        self.files.clear()
        self.reconcile()
        self.assertEqual(self.writes, [])

    def test_push_only_deploy_does_not_prevent_install_or_get_replaced(self):
        try:
            __import__("yaml")
        except ImportError:
            self.skipTest("The optional host workflow reader is not installed")
        path = ".github/workflows/deploy.yml"
        self.files.append(dict(path=path, type="blob", size=24, mode="100644", sha="trusted"))
        file = dict(content=base64.b64encode(b"on: [pull_request]"), type="file", sha="trusted")
        self.data["/contents/" + path + "?ref=" + self.base] = file
        self.reconcile()
        self.assertEqual(self.writes, [])
        file["content"] = base64.b64encode(b"on: [push]")
        self.assertEqual(self.reconcile(), "pending")
        self.assertEqual(len(self.writes), 3)

    def test_template_installs_only_missing_native_build_tools(self):
        source = enroll.TEMPLATE.decode().split("      - name: Install native test dependencies\n")[1]
        script = source.split("        run: |\n")[1].split("      - name: Run project checks")[0]
        root = pathlib.Path(self.home.name)

        def packages(*files):
            with tempfile.TemporaryDirectory(dir=root) as project:
                for name in files:
                    (pathlib.Path(project) / name).touch()
                # No system programs on PATH. Capture package requests without
                # touching the host, contacting a registry or using real sudo.
                result = subprocess.run(
                    ["/bin/bash", "--noprofile", "--norc", "-c",
                     'PATH="$TOOLS"\nsudo() { printf "%s\\n" "$*"; }\n' + script],
                    env={"PATH": "/usr/bin:/bin", "TOOLS": str(root)},
                    cwd=project,
                    timeout=5,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                return result.stdout

        self.assertEqual(packages("Cargo.lock"), "")
        self.assertEqual(packages("package.json"), "")
        self.assertTrue(packages("go.mod").endswith("golang-go build-essential\n"))
        self.assertTrue(packages("Cargo.toml", "Cargo.lock").endswith("cargo rustc build-essential\n"))
        self.assertTrue(packages("Makefile").endswith(" build-essential\n"))
        for tool in ("cc", "make", "go", "rustc", "cargo"):
            (root / tool).touch(mode=0o700)
        self.assertNotIn("apt-get", packages("Makefile", "Cargo.toml", "Cargo.lock", "go.mod"))

    def test_reject_stale_or_skipped_setup(self):
        self.reconcile()
        for obj, key, value in [
            (self.pr, "changed_files", 2),
            (self.pr, "requested_reviewers", [1]),
            (self.pr["base"], "sha", "c" * 40),
            (self.run, "head_branch", "other"),
            (self.job, "run_attempt", 2),
            (self.job, "runner_id", 0),
            (self.job["steps"][0], "conclusion", "skipped"),
            (self.source, "content", "ZmFrZQ=="),
        ]:
            old = obj[key]
            obj[key] = value
            self.reconcile()
            obj[key] = old
            self.assertEqual(len(self.writes), 3)
        self.data["/pulls/13/reviews"].append({"state": "CHANGES_REQUESTED"})
        self.reconcile()
        self.assertEqual(len(self.writes), 3)

    def test_imported_bot_requires_exact_workflow_and_billing_annotation(self):
        branch = "dependabot/npm_and_yarn/frontend/pkg-1.0.1"
        self.pr["head"]["ref"] = self.run["head_branch"] = branch
        self.pr["user"] = dict(login="dependabot[bot]", id=49699333, type="Bot")
        self.run["conclusion"] = "failure"
        self.job.update(runner_id=0, runner_name="", steps=[], conclusion="failure")
        q = dict(
            repo=self.repo,
            branch=branch,
            pr=13,
            base=self.base,
            head=self.head,
            dependabot=True,
            run=76,
            attempt=1,
            checkIds=[88],
            workflow=enroll.WORKFLOW,
            jobs=enroll.VERIFY,
        )
        self.assertEqual(agent.decide(q, self.get), "label")
        for obj, key, value in [
            (self.pr["user"], "id", 1),
            (self.source, "sha", "replaced"),
            (self.source, "content", "ZmFrZQ=="),
            (q, "jobs", ["Fake"]),
            (self.data["/check-runs/88/annotations"][0], "message", "Test failed"),
            (self.info, "private", False),
            (self.pr, "labels", [dict(name="hold")]),
        ]:
            old = obj[key]
            obj[key] = value
            self.assertIsNone(agent.decide(q, self.get))
            obj[key] = old
        self.pr["labels"] = [dict(name=agent.LABEL)]
        self.runs.append(dict(self.run, id=77, status="queued"))
        job = dict(self.job, run_id=77, status="queued", labels=["stitch-pc-77"])
        self.data["/actions/runs/77/jobs?per_page=100"] = dict(total_count=1, jobs=[job])
        self.assertEqual(agent.decide(q, self.get), "stitch-pc-77")
        agent.MANAGED.clear()
        self.assertIsNone(agent.decide(q, self.get))

    def test_setup_uses_the_same_billing_gate(self):
        self.reconcile()
        self.run["conclusion"] = "failure"
        self.job.update(runner_id=0, runner_name="", steps=[], conclusion="failure")

        def dispatch(q, current):
            self.assertTrue(current())
            self.assertEqual(agent.decide(q, self.get), "label")
            self.data["/check-runs/88/annotations"][0]["message"] = "Test failed"
            self.assertIsNone(agent.decide(q, self.get))
            return True

        self.assertEqual(self.reconcile(dispatch), "pending")
        self.assertEqual(len(self.writes), 3)

    def test_directory_only_accepts_managed_owner_repos(self):
        with patch.object(
            agent,
            "queue",
            return_value=dict(
                projects=[
                    self.repo,
                    "franprince/../other",
                    "external/project",
                    "franprince/asaichi-coffee",
                    "franprince/stitch-orchestrator",
                ]
            ),
        ):
            self.assertEqual(agent.projects(), {self.repo})

    def test_shared_helpers_preserve_enroll_guards_and_errors(self):
        with patch.dict(self.data, {"/branches/develop": dict(commit=dict(sha="not-a-sha"))}):
            self.assertIsNone(self.reconcile())
        self.assertEqual(self.writes, [])

        for path in (
            "/git/matching-refs/heads/" + enroll.SETUP,
            "/pulls?state=all&head=franprince:" + enroll.SETUP,
        ):
            with self.subTest(collision=path), patch.dict(self.data, {path: [dict(id=1)]}):
                self.assertIsNone(self.reconcile())
        self.assertEqual(self.writes, [])

        runs = dict(total_count=1, workflow_runs=[self.run])
        self.assertIsNotNone(
            enroll.pr_runs(runs, 13, self.repo, self.base, self.head, enroll.SETUP, (enroll.WORKFLOW,))
        )
        self.assertIsNone(
            enroll.pr_runs(
                runs, 13, self.repo, self.base, self.head, enroll.SETUP, (enroll.WORKFLOW,), actor="other"
            )
        )
        with patch.dict(self.info, {"private": False}):
            self.assertIsNone(
                enroll.pr_runs(
                    runs,
                    13,
                    self.repo,
                    self.base,
                    self.head,
                    enroll.SETUP,
                    (enroll.WORKFLOW,),
                    require_private=True,
                )
            )
        with patch.dict(self.run, {"run_attempt": 0}):
            self.assertIsNone(
                enroll.pr_runs(
                    runs,
                    13,
                    self.repo,
                    self.base,
                    self.head,
                    enroll.SETUP,
                    (enroll.WORKFLOW,),
                    min_attempt=1,
                )
            )

        self.assertTrue(enroll.pr_current(self.get, lambda r: r == self.repo, self.repo, 13, self.base, self.head))
        with patch.dict(self.data, {"/issues/13/comments": [dict(id=1)]}):
            self.assertFalse(
                enroll.pr_current(
                    self.get,
                    lambda r: r == self.repo,
                    self.repo,
                    13,
                    self.base,
                    self.head,
                    check_issue_comments=True,
                )
            )

        self.assertEqual(self.reconcile(), "pending")
        orig_api = self.api

        def unconfirmed(repo, path, data=None, method="GET"):
            if method == "PUT" and path == "/pulls/13/merge":
                self.writes.append((method, path, data))
                return dict(merged=False)
            return orig_api(repo, path, data, method)

        with self.assertRaises(RuntimeError):
            enroll.reconcile(
                self.repo, pathlib.Path(self.home.name), unconfirmed, lambda r: r == self.repo, None
            )
        lock = pathlib.Path(self.home.name) / "enrollment" / "new-project.merge"
        self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
        self.assertIsNone(self.reconcile())

    def test_merge_aborts_if_base_or_membership_changes_during_comment_read(self):
        self.assertEqual(self.reconcile(), "pending")
        lock = pathlib.Path(self.home.name) / "enrollment" / "new-project.merge"
        for case in ("base", "membership"):
            with self.subTest(case=case):
                self.data["/branches/develop"] = dict(commit=dict(sha=self.base))
                self.active = True
                reads = 0

                def racing_api(repo, path, data=None, method="GET"):
                    nonlocal reads
                    res = self.api(repo, path, data, method)
                    if method == "GET" and path == "/pulls/13/comments":
                        reads += 1
                        if reads == 2:
                            if case == "base":
                                self.data["/branches/develop"] = dict(commit=dict(sha="c" * 40))
                            else:
                                self.active = False
                    return res

                result = enroll.reconcile(
                    self.repo,
                    pathlib.Path(self.home.name),
                    racing_api,
                    lambda repo: self.active and repo == self.repo,
                    None,
                )
                self.assertEqual(reads, 2)
                self.assertEqual(result, "pending")
                self.assertFalse(lock.exists())
                self.assertEqual(len(self.writes), 3)

    def test_real_refusal_only_and_no_sliding_expiry(self):
        import billing
        self.pr["head"]["ref"] = self.run["head_branch"] = "stitch/feature"
        self.run.update(conclusion="failure", created_at="2026-12-28T16:00:00Z")
        self.job.update(conclusion="failure", runner_id=0, runner_name="", steps=[])
        now = billing.timestamp(self.run["created_at"])
        self.assertEqual(billing.refusal(self.repo, self.run, self.get, now + 1), now + 3600)
        self.assertFalse(billing.refusal(self.repo, self.run, self.get, now + 3600))
        for obj, key, value in [
            (self.job, "runner_id", 2), (self.job, "steps", [{"name": "Tests"}]),
            (self.job, "labels", ["stitch-direct-76"]), (self.run, "conclusion", "success"),
            (self.info, "private", False), (self.run, "event", "push"),
            (self.data["/check-runs/88/annotations"][0], "message", "Tests failed"),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: value}):
                self.assertFalse(billing.refusal(self.repo, self.run, self.get, now + 1))

    def test_direct_job_is_scoped_and_confirmation_requires_real_success(self):
        branch = self.pr["head"]["ref"] = self.run["head_branch"] = "stitch/feature"
        self.run.update(status="queued", conclusion=None)
        self.job.update(status="queued", conclusion=None, runner_id=None, labels=["stitch-direct-76"], steps=[])
        pc = dict(run=76, attempt=1, checkIds=[88], direct=True)
        target = dict(repo=self.repo, branch=branch, pr=13, base=self.base, head=self.head)
        q = dict(target, **pc, workflow=enroll.WORKFLOW, jobs=enroll.VERIFY, loop=True)
        self.assertEqual(agent.decide(q, self.get), "stitch-direct-76")
        self.run["status"] = "pending"
        self.assertEqual(agent.decide(q, self.get), "stitch-direct-76")
        with patch.dict(self.job, status="pending"):
            self.assertIsNone(agent.decide(q, self.get))
        for obj, key, value in [
            (self.job, "id", 89), (self.job, "status", "in_progress"),
            (self.job, "labels", ["stitch-direct-77"]), (self.job, "runner_id", 5),
            (self.run, "actor", dict(login="other")), (self.run, "run_attempt", 2),
            (self.source, "content", "YmFk"), (q, "head", "d"*40), (self.pr, "number", 14),
            (self.pr, "draft", True), (self.pr, "labels", [dict(name="hold")]),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: value}):
                self.assertIsNone(agent.decide(q, self.get))
        self.run.update(status="completed", conclusion="success")
        self.job.update(status="completed", conclusion="success", runner_id=2,
                        steps=[dict(name="Run project checks", conclusion="success")])
        request = dict(target, run=76, job=88, original=pc, id="c"*64)
        path = "/commits/" + self.head
        self.data[path+"/status?per_page=100"] = dict(total_count=0, statuses=[])
        self.data[path+"/check-runs?filter=all&per_page=100"] = dict(total_count=1, check_runs=[self.job])
        self.assertEqual(agent.loop_check(request, self.get), "confirm")
        for obj, key, value in [
            (self.job, "steps", []), (self.job, "labels", ["stitch-pc-76"]),
            (pc, "direct", False), (pc, "checkIds", [89]), (self.job, "conclusion", "failure"),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: value}):
                self.assertIsNone(agent.loop_check(request, self.get))

    def test_routing_is_independent_and_cleanup_cannot_enable_a_removed_import(self):
        import billing
        peer = "franprince/another-project"
        removed = "franprince/removed"
        foreign = "another-owner/foreign"
        directory = dict(projects=[peer, self.repo, foreign],
                         billingRouting=[peer, self.repo, removed, foreign],
                         billingManaged=[peer, self.repo, removed, foreign],
                         pcOnly=[self.repo, removed])
        self.assertEqual(billing.routes(directory), {
            self.repo: (True, True), peer: (True, False), removed: (False, False),
        })

    def test_always_pc_is_scoped_durable_and_reversible(self):
        import billing
        directory = dict(projects=[self.repo], billingRouting=[self.repo], pcOnly=[self.repo])
        self.assertEqual(billing.routes(directory)[self.repo], (True, True))
        self.assertEqual(billing.routes(dict(pcOnly=[self.repo])), {})
        self.assertEqual(billing.routes(dict(directory, pcOnly=[]))[self.repo], (True, False))
        variables = []
        writes = []

        def api(repo, path, data=None, method="GET"):
            self.assertEqual(repo, self.repo)
            if path.startswith("/actions/variables?"):
                return dict(total_count=len(variables), variables=variables)
            if method == "GET":
                return self.get(path)
            self.assertEqual(path, "/actions/variables" + ("/" + billing.NAME if variables else ""))
            writes.append(method)
            variables[:] = [] if method == "DELETE" else [data]

        self.info["private"] = False
        self.assertIsNone(billing.reconcile(self.repo, True, api, 1, True))
        self.info["private"] = True
        self.assertIsNone(billing.reconcile(self.repo, True, api, 2, True, lambda: (True, False)))
        with patch.object(billing, "TEMPLATE", b"other"):
            self.assertIsNone(billing.reconcile(self.repo, True, api, 3, True))
        self.assertFalse(writes)
        self.assertEqual(billing.reconcile(self.repo, True, api, 4, True), "pc")
        self.assertEqual(variables, [dict(name=billing.NAME, value="pc:manual")])
        self.assertIn(b"startsWith(vars.STITCH_PC_BILLING, 'pc:')", billing.TEMPLATE)
        self.assertIsNone(billing.reconcile(self.repo, True, api, 8000, True))
        self.assertEqual(billing.reconcile(self.repo, True, api, 8001), "github")
        variables.append(dict(name=billing.NAME, value="pc:12:8600"))
        self.assertEqual(billing.reconcile(self.repo, True, api, 8002, True), "pc")
        self.assertEqual(billing.reconcile(self.repo, False, api, 8003), "github")
        self.assertEqual(writes, ["POST", "DELETE", "PATCH", "DELETE"])
        variables.append(dict(name=billing.NAME, value="unexpected"))
        with self.assertRaises(ValueError):
            billing.reconcile(self.repo, True, api, 8004, True)
        self.assertEqual(variables[0]["value"], "unexpected")

    def test_cleanup_cannot_follow_a_repository_transfer(self):
        import billing

        def api(repo, path, data=None, method="GET"):
            self.assertEqual(method, "GET")
            if path.startswith("/actions/variables?"):
                return dict(total_count=1, variables=[dict(name=billing.NAME, value=billing.MANUAL)])
            return self.get(path)

        self.info["full_name"] = "different-owner/new-project"
        self.assertIsNone(billing.reconcile(self.repo, False, api, 1))

    def test_billing_route_expires_and_probes_hosted_without_replaying_old_refusal(self):
        import billing
        self.pr["head"]["ref"] = self.run["head_branch"] = "stitch/feature"
        self.run.update(conclusion="failure", created_at="2026-12-28T16:00:00Z")
        self.job.update(conclusion="failure", runner_id=0, runner_name="", steps=[])
        now = billing.timestamp(self.run["created_at"])
        variables = []

        def api(repo, path, data=None, method="GET"):
            self.assertEqual(repo, self.repo)
            if method == "POST":
                self.assertEqual(path, "/actions/variables")
                self.assertEqual(variables, [])
                variables.append(data)
            elif method == "DELETE":
                self.assertEqual(path, "/actions/variables/" + billing.NAME)
                variables.clear()
            elif path.startswith("/actions/variables?"):
                return dict(total_count=len(variables), variables=variables)
            elif path.startswith("/actions/workflows/"):
                return dict(workflow_runs=self.runs)
            else:
                return self.get(path)

        self.assertIsNone(billing.reconcile(self.repo, False, api, now))
        self.assertEqual(billing.reconcile(self.repo, True, api, now+1), "pc")
        self.assertIsNone(billing.reconcile(self.repo, True, api, now+3599))
        self.assertEqual(billing.reconcile(self.repo, True, api, now+3600), "github")
        self.assertIsNone(billing.reconcile(self.repo, True, api, now+3601))
        self.run.update(created_at="2026-12-28T17:00:01Z", conclusion="success")
        self.assertIsNone(billing.reconcile(self.repo, True, api, now+3602))
        self.assertEqual(variables, [])
        self.run.update(conclusion="failure")
        self.assertEqual(billing.reconcile(self.repo, True, api, now+3603), "pc")
        self.assertEqual(billing.reconcile(self.repo, False, api, now+3604), "github")
