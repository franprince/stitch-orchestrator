import base64
import pathlib
import tempfile
import unittest
from unittest.mock import patch

import agent
import native

SOURCE = b"""name: Unit
on:
  pull_request:
    branches: [develop]
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  checks:
    name: Custom lint
    runs-on: ubuntu-latest
    steps:
      - run: make lint
  publish:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - run: make publish
"""


class Native(unittest.TestCase):
    def test_rewrite_preserves_checks_filters_and_publication(self):
        for source in (
            SOURCE,
            SOURCE.replace(
                b"on:\n  pull_request:\n    branches: [develop]\n  push:\n    branches: [main]",
                b"on: [pull_request, push]",
            ),
            SOURCE.replace(
                b"name: Custom lint", b"name: Custom lint\n    if: github.event_name == 'pull_request'"
            ),
        ):
            result = native.adapt(source)
            text, names, ignored = result
            self.assertEqual(names, ["Custom lint"])
            self.assertEqual(ignored, ["publish"])
            self.assertEqual(native.adapt(text), result)
            self.assertEqual(text.split(b"  publish:")[1], source.split(b"  publish:")[1])
            self.assertEqual(text.count(b"make lint"), 1)
            self.assertIn(b"github.event.repository.private == true", text)
            self.assertIn(b"github.actor == github.repository_owner", text)
            self.assertIn(b"github.event.pull_request.user.id == 49699333", text)
            self.assertIn(b"format('stitch-pc-{0}', github.run_id)", text)
            self.assertIn(b"github.event.action != 'labeled'", text)
        self.assertIsNone(native.adapt(b"on: push\njobs: {}\n"))

    def test_matrix_and_both_orchestrator_definitions(self):
        src = SOURCE.replace(b"name: Custom lint", b"strategy:\n      matrix:\n        node: [20, 22]")
        self.assertEqual(native.adapt(src)[1], ["checks (20)", "checks (22)"])
        for name in ("ci.yml", "container-release.yml"):
            raw = (pathlib.Path(__file__).resolve().parents[2] / ".github/workflows" / name).read_bytes()
            self.assertEqual(native.adapt(raw)[0], raw)

    def test_no_unknown_runner_ambiguous_or_privileged_config(self):
        for old, new in [
            (b"pull_request:", b"pull_request_target:"),
            (b"ubuntu-latest", b"self-hosted"),
            (b"ubuntu-latest", b"windows-latest"),
            (b"ubuntu-latest", b"ubuntu-latest\n    runs-on: ubuntu-latest"),
            (b"contents: read", b"contents: write"),
            (b"name: Custom lint", b"environment: production"),
            (b"make lint", b"echo $" + b"{{ secrets.TOKEN }}"),
            (b"branches: [develop]", b"paths: [src]"),
            (b"checks:", b"checks: &x"),
        ]:
            with self.subTest(case=new), self.assertRaises(ValueError):
                native.adapt(SOURCE.replace(old, new))

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.root = pathlib.Path(self.home.name)
        self.repo = "franprince/future"
        self.base, self.head = "b" * 40, "a" * 40
        self.info = dict(
            full_name=self.repo,
            private=True,
            fork=False,
            archived=False,
            disabled=False,
            default_branch="develop",
        )
        self.pr = dict(
            number=16,
            state="open",
            draft=False,
            merged=False,
            mergeable=True,
            mergeable_state="clean",
            auto_merge=None,
            requested_reviewers=[],
            requested_teams=[],
            labels=[],
            commits=1,
            changed_files=2,
            user=dict(login="franprince"),
            base=dict(ref="develop", repo=self.info, sha=self.base),
            head=dict(ref=native.BRANCH, repo=self.info, sha=self.head),
        )
        self.paths = [".github/workflows/client.yml", ".github/workflows/server.yaml"]
        self.files = [
            dict(path=p, type="blob", mode="100644", size=len(SOURCE), sha="blob") for p in self.paths
        ]
        self.active = True
        self.writes = []
        self.rows = []
        self.data = {
            "": self.info,
            "/branches/develop": dict(commit=dict(sha=self.base)),
            "/branches/" + native.BRANCH: dict(commit=dict(sha=self.head)),
            "/git/trees/" + self.base + "?recursive=1": dict(tree=self.files, truncated=False),
            "/git/commits/" + self.base: dict(sha=self.base, tree=dict(sha="parent")),
            "/git/matching-refs/heads/" + native.BRANCH: [],
            "/pulls?state=all&head=franprince:" + native.BRANCH: [],
            "/pulls/16": self.pr,
            "/pulls/16/files": [dict(filename=p, status="modified") for p in self.paths],
            "/pulls/16/reviews": [],
            "/pulls/16/comments": [],
            "/issues/16/comments": [],
            "/contents/.github/workflows?ref=" + self.base: self.files,
            "/contents/.github/workflows?ref=" + self.head: self.files,
        }
        self.flows = []
        for i, p in enumerate(self.paths):
            self.data["/contents/" + p + "?ref=" + self.base] = self.file(SOURCE)
            self.data["/contents/" + p + "?ref=" + self.head] = self.file(native.adapt(SOURCE)[0])
            r = dict(
                path=p,
                event="pull_request",
                head_sha=self.head,
                head_branch=native.BRANCH,
                head_repository=self.info,
                id=41 + i,
                run_attempt=1,
                status="completed",
                conclusion="failure",
                pull_requests=[self.pr],
                actor=dict(login=native.OWNER),
            )
            self.rows.append(r)
            job = dict(
                name="Custom lint",
                id=61 + i,
                run_id=r["id"],
                run_attempt=1,
                head_sha=self.head,
                runner_id=0,
                runner_name="",
                labels=["ubuntu-latest"],
                steps=[],
                status="completed",
                conclusion="failure",
            )
            self.data["/actions/runs/%d/attempts/1/jobs?per_page=100" % r["id"]] = dict(
                total_count=1, jobs=[job]
            )
            self.data["/check-runs/%d/annotations" % job["id"]] = [
                dict(annotation_level="failure", message=agent.BILLING)
            ]
            self.flows.append(
                dict(workflow=p, run=r["id"], attempt=1, checkIds=[job["id"]], jobs=[job["name"]])
            )
        self.q = dict(
            repo=self.repo,
            branch=native.BRANCH,
            head=self.head,
            base=self.base,
            pr=16,
            setup=True,
            custom=self.flows,
            **self.flows[0],
        )
        ctx = patch.object(agent, "NATIVE", {self.repo})
        ctx.start()
        self.addCleanup(ctx.stop)

    def file(self, raw):
        return dict(type="file", sha="blob", encoding="base64", content=base64.b64encode(raw).decode())

    def get(self, path):
        if path.startswith("/actions/runs?"):
            return dict(total_count=len(self.rows), workflow_runs=self.rows)
        return self.data[path]

    def api(self, repo, path, data=None, method="GET"):
        self.assertEqual(repo, self.repo)
        if method == "GET":
            return self.get(path)
        self.writes.append(path)
        if path == "/git/trees":
            self.assertEqual(data["base_tree"], "parent")
            self.assertEqual([x["path"] for x in data["tree"]], self.paths)
            for e in data["tree"]:
                self.assertEqual(e["content"].encode(), native.adapt(SOURCE)[0])
            return dict(sha="tree")
        if path == "/git/commits":
            self.assertEqual(data["parents"], [self.base])
            return dict(sha=self.head)
        if path == "/git/refs":
            self.assertEqual(data["ref"], "refs/heads/" + native.BRANCH)
            return {}
        if path == "/pulls":
            return self.pr
        if path == "/pulls/16/merge":
            self.assertEqual(data["sha"], self.head)
            return dict(merged=True)
        self.fail(path)

    def retry(self):
        self.pr["labels"] = [dict(name=agent.LABEL)]
        for r in self.rows[:2]:
            new = dict(r, id=r["id"] + 10, status="queued", conclusion=None)
            self.rows.append(new)
            j = dict(
                self.get("/actions/runs/%d/attempts/1/jobs?per_page=100" % r["id"])["jobs"][0],
                labels=["stitch-pc-%d" % new["id"]],
                run_id=new["id"],
                status="queued",
                conclusion=None,
            )
            for suffix in ("/jobs?per_page=100", "/attempts/1/jobs?per_page=100"):
                self.data["/actions/runs/%d" % new["id"] + suffix] = dict(total_count=1, jobs=[j])

    def test_enroll_two_workflows_and_merge_only_after_both_real_jobs(self):
        def exercise(q, current):
            self.assertTrue(current())
            self.assertEqual(agent.decide(q, self.get), "label")
            return True

        def sync():
            return native.reconcile(self.repo, self.root, self.api, lambda _: self.active, exercise)

        self.assertEqual(sync(), "pending")
        self.assertEqual(sync(), "pending")
        self.assertEqual(len(self.writes), 4)
        self.retry()
        for i, r in enumerate(self.rows[2:]):
            self.assertEqual(agent.decide(self.q, self.get), "stitch-pc-%d" % r["id"])
            j = self.get("/actions/runs/%d/jobs?per_page=100" % r["id"])["jobs"][0]
            r.update(status="completed", conclusion="success")
            j.update(
                status="completed",
                conclusion="success",
                runner_id=i + 1,
                steps=[dict(name="Lint", conclusion="success")],
            )
        self.active = False
        self.assertIsNone(sync())
        self.active = True
        j["steps"][0]["conclusion"] = "skipped"
        with self.assertRaises(ValueError):
            sync()
        j["steps"][0]["conclusion"] = "success"
        self.pr["changed_files"] = 3
        self.assertIsNone(sync())
        self.pr["changed_files"] = 2
        self.assertEqual(sync(), "merged")
        self.assertIsNone(sync())
        self.assertEqual(self.writes.count("/pulls/16/merge"), 1)

    def test_approved_custom_dependency_rechecks_all_billing_and_job_bindings(self):
        del self.q["setup"]
        self.q.update(dependabot=True, branch="dependabot/npm_and_yarn/web-1")
        self.pr["head"]["ref"] = self.q["branch"]
        self.pr["user"] = dict(login="dependabot[bot]", type="Bot", id=49699333)
        for r in self.rows:
            r["head_branch"] = self.q["branch"]
            self.data["/contents/" + r["path"] + "?ref=" + self.base] = self.file(native.adapt(SOURCE)[0])
        self.assertEqual(agent.decide(self.q, self.get), "label")
        for obj, key, value in [
            (self.data["/check-runs/62/annotations"][0], "message", "Other infrastructure error"),
            (self.flows[1], "attempt", 2),
            (self.flows[1], "jobs", ["Fake"]),
            (self.pr["user"], "id", 1),
            (self.info, "private", False),
            (self.rows[0], "head_sha", "c" * 40),
            (self.pr["base"], "sha", "c" * 40),
            (self.pr, "requested_reviewers", [1]),
            (self.pr, "labels", [dict(name="hold")]),
            (self.data, "/contents/.github/workflows?ref=" + self.head, []),
            (self.data, "/contents/" + self.paths[1] + "?ref=" + self.head, self.file(SOURCE)),
        ]:
            old = obj[key]
            obj[key] = value
            self.assertIsNone(agent.decide(self.q, self.get))
            obj[key] = old
        self.retry()
        self.assertEqual(agent.decide(self.q, self.get), "stitch-pc-51")
        self.get("/actions/runs/52/jobs?per_page=100")["jobs"][0]["labels"] = ["stitch-pc-51"]
        self.assertIsNone(agent.decide(self.q, self.get))
        agent.NATIVE.clear()
        self.assertIsNone(agent.decide(self.q, self.get))

    def test_six_workflow_twelve_job_call_counts_no_duplicate_base_reads(self):
        # Regression test: W=6 workflows, J=12 failed jobs (2 per workflow).
        # Assert 0 redundant base workflow reads, 0 /contents/.github/workflows?ref=base reads,
        # 0 duplicate workflow reads in process(), and <= 1 SSH snapshot in process().
        multi_job_source = native.adapt(
            SOURCE.replace(
                b"  publish:",
                b"  unit:\n    name: Custom unit\n    runs-on: ubuntu-latest\n    steps:\n      - run: make unit\n  publish:",
            )
        )[0]
        paths = [".github/workflows/wf%d.yml" % i for i in range(6)]
        tree_files = [
            dict(path=p, type="blob", mode="100644", size=len(multi_job_source), sha="sha-%d" % i)
            for i, p in enumerate(paths)
        ]
        head_dir = [
            dict(path=p, type="file", sha="sha-%d" % i)
            for i, p in enumerate(paths)
        ]
        branch = "stitch/six-workflows"
        pr = dict(
            self.pr,
            labels=[dict(name="stitch-ci")],
            head=dict(ref=branch, repo=self.info, sha=self.head),
        )
        rows = []
        flows = []
        data = {
            "": self.info,
            "/branches/develop": dict(commit=dict(sha=self.base)),
            "/git/trees/" + self.base + "?recursive=1": dict(tree=tree_files, truncated=False),
            "/pulls/16": pr,
            "/contents/.github/workflows?ref=" + self.head: head_dir,
            "/labels?per_page=100": [dict(name=agent.LABEL)],
        }
        job_id = 100
        for i, p in enumerate(paths):
            file_obj = dict(
                type="file",
                sha="sha-%d" % i,
                encoding="base64",
                content=base64.b64encode(multi_job_source).decode(),
            )
            data["/contents/" + p + "?ref=" + self.base] = file_obj
            data["/contents/" + p + "?ref=" + self.head] = file_obj
            run = dict(
                path=p,
                event="pull_request",
                head_sha=self.head,
                head_branch=branch,
                head_repository=self.info,
                id=200 + i,
                run_attempt=1,
                status="completed",
                conclusion="failure",
                pull_requests=[pr],
                actor=dict(login=native.OWNER),
            )
            rows.append(run)
            wf_jobs = []
            check_ids = []
            for name in ("Custom lint", "Custom unit"):
                job_id += 1
                check_ids.append(job_id)
                wf_jobs.append(
                    dict(
                        name=name,
                        id=job_id,
                        run_id=run["id"],
                        run_attempt=1,
                        head_sha=self.head,
                        runner_id=0,
                        runner_name="",
                        labels=["ubuntu-latest"],
                        steps=[],
                        status="completed",
                        conclusion="failure",
                    )
                )
                data["/check-runs/%d/annotations" % job_id] = [
                    dict(annotation_level="failure", message=agent.BILLING)
                ]
            data["/actions/runs/%d/attempts/1/jobs?per_page=100" % run["id"]] = dict(
                total_count=2, jobs=wf_jobs
            )
            flows.append(
                dict(
                    workflow=p,
                    run=run["id"],
                    attempt=1,
                    checkIds=check_ids,
                    jobs=["Custom lint", "Custom unit"],
                )
            )
        q = dict(
            repo=self.repo,
            branch=branch,
            head=self.head,
            base=self.base,
            pr=16,
            loop=True,
            custom=flows,
            **flows[0],
        )

        api_calls = []
        ssh_calls = []

        def fake_api(repo, path="", data_body=None, method="GET"):
            api_calls.append((method, path))
            if method == "POST":
                return {}
            if path.startswith("/actions/runs?"):
                return dict(total_count=len(rows), workflow_runs=rows)
            return data[path]

        def fake_queue(**kw):
            ssh_calls.append(kw)
            return dict(projects=[], fallback=[self.repo], requests=[q], loopChecks=[])

        with patch.object(agent, "HOME", self.root), patch.object(agent, "api", fake_api), patch.object(
            agent, "queue", fake_queue
        ), patch.object(agent.subprocess, "run", side_effect=AssertionError("unexpected subprocess")):
            self.assertTrue(agent.process(q))

        self.assertEqual(len(ssh_calls), 1)
        self.assertEqual(ssh_calls[0], {"snapshot": True})
        get_paths = [p for m, p in api_calls if m == "GET"]
        self.assertNotIn("/contents/.github/workflows?ref=" + self.base, get_paths)
        for p in paths:
            self.assertEqual(get_paths.count("/contents/" + p + "?ref=" + self.base), 1)
            self.assertEqual(get_paths.count("/contents/" + p + "?ref=" + self.head), 1)
        self.assertIn(("POST", "/issues/16/labels"), api_calls)

    def test_custom_revocation_during_pr_query_aborts_all_writes(self):
        # Revoking a custom request (via queue snapshot or eligible callback)
        # while fetching the pre-write /pulls/{pr} must abort all writes and receipts.
        del self.q["setup"]
        self.q.update(loop=True, branch="stitch/custom-revoke")
        self.pr["head"]["ref"] = self.q["branch"]
        self.pr["labels"] = [dict(name="stitch-ci"), dict(name=agent.LABEL)]
        for r in self.rows:
            r["head_branch"] = self.q["branch"]
            self.data["/contents/" + r["path"] + "?ref=" + self.base] = self.file(native.adapt(SOURCE)[0])
        self.data["/labels?per_page=100"] = [dict(name=agent.LABEL)]

        for mode in ("queue_request", "queue_fallback", "eligible_callback"):
            with self.subTest(mode=mode):
                writes = []
                pr_calls = 0
                revoked = False

                def fake_api(repo, path="", data_body=None, method="GET"):
                    nonlocal pr_calls, revoked
                    if method != "GET":
                        writes.append((method, path))
                        return {}
                    if path == "/pulls/16":
                        pr_calls += 1
                        if pr_calls == 2:
                            revoked = True
                    return self.get(path)

                def fake_queue(**kw):
                    if mode == "queue_request":
                        reqs = [] if revoked else [self.q]
                        fb = [self.repo]
                    elif mode == "queue_fallback":
                        reqs = [self.q]
                        fb = [] if revoked else [self.repo]
                    else:
                        reqs = [self.q]
                        fb = [self.repo]
                    return dict(projects=[], fallback=fb, requests=reqs, loopChecks=[])

                eligible_cb = (lambda: not revoked) if mode == "eligible_callback" else None
                with tempfile.TemporaryDirectory() as d, patch.object(
                    agent, "HOME", pathlib.Path(d)
                ), patch.object(agent, "api", fake_api), patch.object(
                    agent, "queue", fake_queue
                ), patch.object(agent, "active", lambda _: True):
                    self.assertFalse(agent.process(self.q, eligible=eligible_cb))
                    self.assertEqual(pr_calls, 2)
                    self.assertTrue(revoked)
                    self.assertEqual(writes, [])
                    self.assertFalse(
                        (pathlib.Path(d) / "dispatched" / ("%d-%d" % (self.q["run"], self.q["attempt"]))).exists()
                    )

    def test_six_workflows_six_jobs_bounds_peak_concurrency_to_six(self):
        # Regression test: 6 workflows x 6 failed jobs must not nest ThreadPoolExecutors
        # into 36 simultaneous get()/gh api calls; peak concurrency must stay <= 6
        # while preserving internal concurrency (> 1).
        import threading
        import time

        job_names = ["Job %d" % j for j in range(6)]
        extra_jobs = "".join(
            "  job%d:\n    name: %s\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo %d\n"
            % (j, name, j)
            for j, name in enumerate(job_names)
        )
        six_job_source = native.adapt(
            (
                "name: Six\n"
                "on:\n"
                "  pull_request:\n"
                "    branches: [develop]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n" + extra_jobs
            ).encode()
        )[0]
        paths = [".github/workflows/wf%d.yml" % i for i in range(6)]
        tree_files = [
            dict(path=p, type="blob", mode="100644", size=len(six_job_source), sha="sha6-%d" % i)
            for i, p in enumerate(paths)
        ]
        head_dir = [dict(path=p, type="file", sha="sha6-%d" % i) for i, p in enumerate(paths)]
        branch = "stitch/six-by-six"
        pr = dict(
            self.pr,
            labels=[dict(name="stitch-ci")],
            head=dict(ref=branch, repo=self.info, sha=self.head),
        )
        rows = []
        flows = []
        data = {
            "": self.info,
            "/branches/develop": dict(commit=dict(sha=self.base)),
            "/git/trees/" + self.base + "?recursive=1": dict(tree=tree_files, truncated=False),
            "/pulls/16": pr,
            "/contents/.github/workflows?ref=" + self.head: head_dir,
        }
        job_id = 500
        for i, p in enumerate(paths):
            file_obj = dict(
                type="file",
                sha="sha6-%d" % i,
                encoding="base64",
                content=base64.b64encode(six_job_source).decode(),
            )
            data["/contents/" + p + "?ref=" + self.base] = file_obj
            data["/contents/" + p + "?ref=" + self.head] = file_obj
            run = dict(
                path=p,
                event="pull_request",
                head_sha=self.head,
                head_branch=branch,
                head_repository=self.info,
                id=300 + i,
                run_attempt=1,
                status="completed",
                conclusion="failure",
                pull_requests=[pr],
                actor=dict(login=native.OWNER),
            )
            rows.append(run)
            wf_jobs = []
            check_ids = []
            for name in job_names:
                job_id += 1
                check_ids.append(job_id)
                wf_jobs.append(
                    dict(
                        name=name,
                        id=job_id,
                        run_id=run["id"],
                        run_attempt=1,
                        head_sha=self.head,
                        runner_id=0,
                        runner_name="",
                        labels=["ubuntu-latest"],
                        steps=[],
                        status="completed",
                        conclusion="failure",
                    )
                )
                data["/check-runs/%d/annotations" % job_id] = [
                    dict(annotation_level="failure", message=agent.BILLING)
                ]
            data["/actions/runs/%d/attempts/1/jobs?per_page=100" % run["id"]] = dict(
                total_count=len(wf_jobs), jobs=wf_jobs
            )
            flows.append(
                dict(
                    workflow=p,
                    run=run["id"],
                    attempt=1,
                    checkIds=check_ids,
                    jobs=list(job_names),
                )
            )
        q = dict(
            repo=self.repo,
            branch=branch,
            head=self.head,
            base=self.base,
            pr=16,
            loop=True,
            custom=flows,
            **flows[0],
        )

        lock = threading.Lock()
        active = 0
        max_active = 0
        annotation_calls = 0

        def tracked_get(path):
            nonlocal active, max_active, annotation_calls
            with lock:
                active += 1
                if active > max_active:
                    max_active = active
                if path.startswith("/check-runs/"):
                    annotation_calls += 1
            try:
                if path.startswith("/check-runs/"):
                    time.sleep(0.03)
                if path.startswith("/actions/runs?"):
                    return dict(total_count=len(rows), workflow_runs=rows)
                return data[path]
            finally:
                with lock:
                    active -= 1

        self.assertEqual(agent.decide(q, tracked_get), "label")
        self.assertEqual(annotation_calls, 36)
        self.assertGreater(max_active, 1)
        self.assertLessEqual(max_active, 6)



