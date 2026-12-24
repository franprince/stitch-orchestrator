import base64
import pathlib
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

    def get(self, path):
        if path.startswith("/actions/runs?"):
            return dict(total_count=len(self.runs), workflow_runs=self.runs)
        return self.data[path]

    def api(self, repo, path, data=None, method="GET"):
        self.assertEqual(repo, self.repo)
        if method == "GET":
            return self.get(path)
        self.writes.append((method, path, data))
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
