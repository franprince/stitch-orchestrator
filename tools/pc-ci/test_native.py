import base64
import hashlib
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

    def test_worker_pins_every_exact_runner_expression(self):
        policy = (pathlib.Path(__file__).resolve().parents[2] / "src/native-ci.ts").read_text()
        for runner in native.SELECTORS:
            self.assertIn(hashlib.sha256(runner.encode()).hexdigest(), policy)

    def test_matrix_and_both_orchestrator_definitions(self):
        src = SOURCE.replace(b"name: Custom lint", b"strategy:\n      matrix:\n        node: [20, 22]")
        self.assertEqual(native.adapt(src)[1], ["checks (20)", "checks (22)"])
        expected_checks = {
            "ci.yml": (["Verify"], []),
            "container-release.yml": (["Build and smoke test container"], ["Publish attested GHCR image"]),
        }
        for name, (required, ignored) in expected_checks.items():
            raw = (pathlib.Path(__file__).resolve().parents[2] / ".github/workflows" / name).read_bytes()
            adapted, got_required, got_ignored = native.adapt(raw)
            self.assertEqual(adapted, raw)
            self.assertEqual(got_required, required)
            self.assertEqual(got_ignored, ignored)
            self.assertIn(native.selector("ubuntu-latest", False).encode(), raw)
            with self.assertRaises(ValueError):
                native.adapt(raw.replace(b"github.actor == github.repository_owner", b"true"))

    def test_unrelated_label_dynamic_job_names(self):
        for expr in (
            b'"$'
            + b"{{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && 'Ignore unrelated label' || 'Custom lint' }}\"",
            b'"$'
            + b"{{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc' && 'Ignore unrelated label' || 'Custom lint' }}\"",
        ):
            with self.subTest(expr=expr):
                _, required, ignored = native.adapt(SOURCE.replace(b"name: Custom lint", b"name: " + expr))
                self.assertEqual(required, ["Custom lint"])
                self.assertEqual(ignored, ["publish"])

        for bad_expr in (
            b"Ignore unrelated label",
            b'"$'
            + b"{{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && 'Ignore unrelated label' || 'Ignore unrelated label' }}\"",
            b'"$'
            + b"{{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && 'Ignore unrelated label' || '   ' }}\"",
            b'"$'
            + b"{{ github.event.action == 'labeled' && 'Ignore unrelated label' || 'Custom lint' }}\"",
            b'"$' + b"{{ github.event.label.name || 'Custom lint' }}\"",
        ):
            with self.subTest(bad_expr=bad_expr), self.assertRaises(ValueError):
                native.adapt(SOURCE.replace(b"name: Custom lint", b"name: " + bad_expr))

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
