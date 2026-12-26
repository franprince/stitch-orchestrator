import pathlib
import tempfile
import unittest
from unittest.mock import Mock, patch

import agent
import native
import postmerge as p


class PostMerge(unittest.TestCase):
    def setUp(self):
        self.merge = p.Merge("franprince/private-demo", "develop", "a" * 40, "b" * 40, "c" * 40, 42)
        self.repo = {
            "full_name": self.merge.repo,
            "private": True,
            "fork": False,
            "disabled": False,
            "archived": False,
        }
        self.pr = {
            "number": 42,
            "merge_commit_sha": self.merge.sha,
            "state": "closed",
            "merged": True,
            "merged_by": {"login": p.OWNER},
            "base": {"repo": self.repo, "ref": "develop", "sha": self.merge.base},
            "head": {"repo": self.repo, "ref": "stitch/topic", "sha": self.merge.head},
        }
        self.responses = {
            "": self.repo,
            "/pulls/42": self.pr,
            "/git/matching-refs/heads/develop": [
                {"ref": "refs/heads/develop", "object": {"sha": self.merge.sha}}
            ],
            "/git/commits/" + self.merge.sha: {
                "sha": self.merge.sha,
                "parents": [{"sha": self.merge.base}, {"sha": self.merge.head}],
                "tree": {"sha": "d" * 40},
            },
            "/commits/" + self.merge.sha + "/pulls?per_page=100": [self.pr],
        }
        actor = {"login": p.OWNER}
        self.run = {
            "id": 19,
            "run_attempt": 1,
            "head_sha": self.merge.sha,
            "head_branch": "develop",
            "event": "push",
            "head_repository": self.repo,
            "actor": actor,
            "triggering_actor": actor,
            "status": "completed",
            "conclusion": "failure",
            "path": p.WORKFLOW,
        }
        self.job = {
            "id": 78,
            "run_id": 19,
            "run_attempt": 1,
            "head_sha": self.merge.sha,
            "status": "completed",
            "name": "Stitch verify",
            "steps": [],
            "runner_id": 0,
            "runner_name": "",
            "labels": ["ubuntu-24.04"],
            "conclusion": "failure",
        }
        self.note = {"message": agent.BILLING, "annotation_level": "failure"}
        self.responses["/check-runs/78/annotations"] = [self.note]
        self.responses["/actions/runs/19/attempts/1/jobs?per_page=100"] = {
            "total_count": 1,
            "jobs": [self.job],
        }
        self.responses["/actions/runs/19/attempts/2/jobs?per_page=100"] = {
            "total_count": 1,
            "jobs": [self.job],
        }
        self.files = {p.WORKFLOW: ("content", ["Stitch verify"])}

    def inspect(self, pc=False):
        with patch.object(p, "runs", return_value=[self.run]):
            return p.inspect(
                self.merge,
                self.files,
                self.merge.sha,
                "develop",
                self.responses.__getitem__,
                agent.BILLING,
                pc,
            )

    def test_owner_merge_and_current_branch_only(self):
        def read():
            return p.current(self.merge.repo, "develop", self.responses.__getitem__)

        self.assertEqual(read(), self.merge)
        for key in ("fork", "archived", "disabled", "private"):
            with patch.dict(self.repo, {key: key != "private"}):
                self.assertIsNone(read())
        for obj, change in [
            (self.pr["merged_by"], {"login": "other"}),
            (self.pr["head"], {"sha": "0" * 40}),
            (self.pr["base"], {"sha": "1" * 40}),
            (self.pr, {"merged": False}),
        ]:
            with patch.dict(obj, change), self.assertRaises(ValueError):
                read()
        for name in ("other/public", p.SEPARATE, "franprince/../other"):
            with self.assertRaises(ValueError):
                p.current(name, "develop", self.fail)

    def test_preserve_commands_and_pin_checkout(self):
        source = native.parse(p.TEMPLATE.decode())[0]["jobs"]["verify"]["steps"]
        for pc in (False, True):
            text, names = p.workflow(p.TEMPLATE, True, self.merge, "stitch-pc/post-1", pc)
            cfg = native.parse(text)[0]
            self.assertEqual(names, ["Stitch verify"])
            self.assertEqual(cfg["on"], {"push": {"branches": ["stitch-pc/post-1"]}})
            job = cfg["jobs"]["verify"]
            self.assertEqual(job["steps"][1:], source[1:])
            self.assertEqual(job["steps"][0]["with"], {"ref": self.merge.sha, "persist-credentials": "false"})
            self.assertEqual(job["runs-on"], p.RUNNER if pc else "ubuntu-24.04")
        with self.assertRaises(ValueError):
            p.workflow(p.TEMPLATE + b"\n", True, self.merge, "ref", True)

    def test_native_read_only_push_and_exclusions(self):
        source = """name: Verify
on:
  push:
    branches: [develop]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@1111111111111111111111111111111111111111
      - run: make test
"""
        self.assertTrue(p.applicable(native.parse(source)[0], "develop"))
        text, names = p.workflow(source.encode(), False, self.merge, "stitch-pc/post", True)
        self.assertEqual(names, ["test"])
        self.assertIn(self.merge.sha, text)
        for unsafe in (
            "contents: write",
            "environment: prod",
            "make deploy",
            "echo ${{ secrets.KEY }}",
            "actions/checkout@main",
        ):
            old = (
                "contents: read"
                if unsafe.startswith("contents")
                else "runs-on: ubuntu-latest"
                if unsafe.startswith("environment")
                else "actions/checkout@" + "1" * 40
                if unsafe.startswith("actions/")
                else "make test"
            )
            with self.assertRaises((KeyError, ValueError)):
                p.workflow(source.replace(old, unsafe).encode(), False, self.merge, "ref", True)
        self.assertTrue(p.applicable({"on": "push"}, "main"))
        for events in ({"push": {"branches": ["**"]}}, {"workflow_run": {}}):
            with self.assertRaises(ValueError):
                p.applicable({"on": events}, "develop")

    def test_billing_only_and_exact_run(self):
        self.assertEqual(self.inspect()[0], "blocked")
        for obj, changes in [
            (self.run, {"head_sha": "d" * 40}),
            (self.run, {"run_attempt": 2}),
            (self.run, {"event": "pull_request"}),
            (self.run, {"head_branch": "main"}),
            (self.job, {"runner_id": 9}),
            (self.job, {"steps": [{}]}),
            (self.job, {"name": "Other"}),
            (self.job, {"conclusion": "skipped"}),
            (self.note, {"message": "Compilation failed"}),
        ]:
            with patch.dict(obj, changes), self.assertRaises(ValueError):
                self.inspect()

    def test_pc_run_cannot_skip_checks(self):
        self.run.update(status="queued", conclusion=None)
        self.job.update(status="queued", conclusion=None, labels=["stitch-pc-19"])
        self.assertEqual(self.inspect(True), ("vm", "stitch-pc-19"))
        with patch.dict(self.job, labels=["stitch-pc-13"]), self.assertRaises(ValueError):
            self.inspect(True)
        self.run.update(status="completed", conclusion="success")
        self.job.update(
            status="completed",
            conclusion="success",
            runner_name="stitch-" + "1" * 16,
            runner_id=7,
            steps=[{"name": "Run actions/checkout@123", "conclusion": "success"}],
        )
        with self.assertRaises(ValueError):
            self.inspect(True)
        self.job["steps"].append({"name": "Run project checks", "conclusion": "success"})
        self.assertEqual(self.inspect(True), ("success", [19]))

    def test_ref_reservation_and_pause(self):
        writes = []

        def post(path, data):
            writes.append(path)
            if path == "/git/refs":
                raise TimeoutError()
            return {"sha": "e" * 40}

        self.responses["/git/matching-refs/heads/ref"] = []
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "reservation"

            def submit(fresh):
                return p.create(self.merge, self.files, "ref", path, self.responses.__getitem__, post, fresh)

            with self.assertRaises(ValueError):
                submit(Mock(side_effect=ValueError()))
            self.assertFalse(writes)
            with self.assertRaises(TimeoutError):
                submit(Mock())
            with self.assertRaises(KeyError):
                submit(Mock())
            self.assertEqual(writes.count("/git/refs"), 1)

    def test_report_once_only_on_original_commit(self):
        old = self.merge

        def api(repo, path, data=None, method="GET"):
            if method == "POST":
                self.assertEqual(path, "/statuses/" + old.sha)
                reports.append(data)
                return data
            if path.startswith("/commits/"):
                return []
            self.fail(path)

        reports = []
        with (
            tempfile.TemporaryDirectory() as home,
            patch.object(p, "current", return_value=old) as current,
            patch.object(p, "sources", return_value=({p.WORKFLOW: p.TEMPLATE}, False)),
            patch.object(p, "runs", return_value=[]),
            patch.object(p, "create", return_value="f" * 40),
            patch.object(p, "inspect", return_value=("success", [31])),
        ):

            def call():
                return p.reconcile(
                    old.repo, old.branch, pathlib.Path(home), api, lambda _: True, agent.BILLING, self.fail
                )

            current.side_effect = [old, None]
            with self.assertRaises(ValueError):
                call()
            self.assertFalse(reports)
            current.side_effect = None
            self.assertEqual(call(), "verified")
            self.assertIsNone(call())
            self.assertEqual(len(reports), 1)
            self.assertTrue(reports[0]["target_url"].endswith("/31"))

    def test_native_push_requires_live_refusal_before_vm_and_before_reporting(self):
        merge = self.merge
        template = p.TEMPLATE
        vm = Mock()
        history = []

        def api(repo, path, data=None, method="GET"):
            if path.startswith("/git/ref/heads/"):
                return {"object": {"sha": "f" * 40}}
            if path.startswith("/commits/"):
                return []
            self.assertEqual(path, "/statuses/" + merge.sha)
            history.append(data)
            return data

        blocked = ("blocked", "attempt-a")
        ready = ("vm", "stitch-pc-7")
        with (
            tempfile.TemporaryDirectory() as home,
            patch.object(p, "current", return_value=merge),
            patch.object(p, "sources", return_value=({p.WORKFLOW: template}, True)),
            patch.object(p, "create", return_value="f" * 40),
            patch.object(p, "inspect") as inspect,
        ):

            def call():
                return p.reconcile(
                    merge.repo, merge.branch, pathlib.Path(home), api, lambda _: True, agent.BILLING, vm
                )

            inspect.side_effect = [blocked, ready, ("blocked", "other-attempt")]
            with self.assertRaises(ValueError):
                call()
            vm.assert_not_called()
            inspect.side_effect = [blocked, ready, blocked, ("success", [7]), ("blocked", "other-attempt")]
            with self.assertRaises(ValueError):
                call()
            self.assertFalse(history)
            vm.assert_called_once_with(merge.repo, "stitch-pc-7")
            inspect.side_effect = [blocked, ("success", [7]), blocked]
            self.assertEqual(call(), "verified")
            self.assertEqual(len(history), 1)
            self.assertTrue(history[0]["target_url"].endswith("/7"))

    def test_schedule_only_current_registry_and_never_asaichi(self):
        with (
            patch.object(agent, "NATIVE", {p.SEPARATE, self.merge.repo}),
            patch.object(p, "reconcile", return_value="submitted") as dispatch,
        ):
            schedule = {}
            self.assertTrue(agent.postmerge_step(schedule))
            self.assertTrue(agent.postmerge_step(schedule))
            self.assertFalse(agent.postmerge_step(schedule))
            self.assertEqual(
                [c.args[:2] for c in dispatch.call_args_list],
                [(self.merge.repo, "develop"), (self.merge.repo, "main")],
            )
            agent.NATIVE.clear()
            self.assertFalse(agent.postmerge_step({}))
            self.assertEqual(dispatch.call_count, 2)

    def test_real_push_source_inventory_and_enrolled_pr_only(self):
        import base64

        text = """name: CI
on:
  pull_request:
    branches: [develop]
permissions:
  contents: read
jobs:
  lint:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@1111111111111111111111111111111111111111
      - run: make lint
"""
        raw = native.adapt(text.encode())[0]
        path = ".github/workflows/ci.yml"
        item = {"path": path, "sha": "1" * 40, "mode": "100644", "size": len(raw)}

        def get(url):
            if url.startswith("/git/trees/"):
                return {"truncated": False, "tree": [item]}
            self.assertIn(path, url)
            return {
                "sha": item["sha"],
                "type": "file",
                "encoding": "base64",
                "content": base64.b64encode(raw),
            }

        files, existing = p.sources(self.merge, get)
        self.assertFalse(existing)
        self.assertEqual(list(files), [path])
        self.assertEqual(p.workflow(files[path], False, self.merge, "ref", True)[1], ["lint"])
        raw = text.replace("pull_request:", "push:").encode()
        self.assertTrue(p.sources(self.merge, get)[1])
        raw = text.replace("pull_request:", "workflow_run:").encode()
        with self.assertRaises(ValueError):
            p.sources(self.merge, get)

    def test_private_requires_fork_flag_and_rejects_forks(self):
        repo = self.merge.repo
        self.assertTrue(p.private(repo, {"full_name": repo, "private": True, "fork": False}))
        self.assertFalse(p.private(repo, {"full_name": repo, "private": True, "fork": True}))
        self.assertFalse(p.private(repo, {"full_name": repo, "private": False, "fork": False}))
        self.assertFalse(p.private(repo, {"full_name": "other/demo", "private": True, "fork": False}))
        with self.assertRaises(KeyError):
            p.private(repo, {"full_name": repo, "private": True})

    def test_runs_and_inspect_short_circuit_and_partial_jobs(self):
        sha = self.merge.sha
        runs_get = Mock(return_value={"total_count": 1, "workflow_runs": [{"id": 10}]})
        self.assertEqual(p.runs(runs_get, sha), [{"id": 10}])
        runs_get.assert_called_once_with("/actions/runs?event=push&head_sha=" + sha + "&per_page=100")
        with self.assertRaises(ValueError):
            p.runs(Mock(return_value={"total_count": 2, "workflow_runs": [{"id": 10}]}), sha)

        ann_path = "/check-runs/78/annotations"
        for labels in (["ubuntu-latest"], ["ubuntu-24.04"]):
            get = Mock(side_effect=self.responses.__getitem__)
            with (
                patch.dict(self.job, labels=labels),
                patch.dict(self.note, message=agent.BILLING + " today."),
                patch.object(p, "runs", return_value=[self.run]),
            ):
                self.assertEqual(
                    p.inspect(self.merge, self.files, sha, "develop", get, agent.BILLING)[0],
                    "blocked",
                )
            self.assertIn(ann_path, [c.args[0] for c in get.call_args_list])

        for changes in (
            {"conclusion": "cancelled"},
            {"runner_id": 1},
            {"runner_name": "stitch-1234"},
            {"steps": [{"name": "checkout"}]},
            {"labels": ["self-hosted"]},
        ):
            get = Mock(side_effect=self.responses.__getitem__)
            with (
                self.subTest(changes=changes),
                patch.dict(self.job, changes),
                patch.object(p, "runs", return_value=[self.run]),
                self.assertRaises(ValueError),
            ):
                p.inspect(self.merge, self.files, sha, "develop", get, agent.BILLING)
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
            get = Mock(side_effect=self.responses.__getitem__)
            with (
                self.subTest(bad_notes=bad_notes),
                patch.dict(self.responses, {ann_path: bad_notes}),
                patch.object(p, "runs", return_value=[self.run]),
                self.assertRaises(ValueError),
            ):
                p.inspect(self.merge, self.files, sha, "develop", get, agent.BILLING)
            self.assertIn(ann_path, [c.args[0] for c in get.call_args_list])

        for changes, pc in (
            ({"id": True}, False),
            ({"run_attempt": True}, False),
            ({"head_repository": dict(self.repo, fork=True)}, False),
            ({"run_attempt": 2}, True),
        ):
            with (
                self.subTest(run_changes=changes, pc=pc),
                patch.dict(self.run, changes),
                self.assertRaises(ValueError),
            ):
                self.inspect(pc)

        two_jobs = {p.WORKFLOW: ("content", ["Stitch verify", "Extra"])}
        with patch.object(p, "runs", return_value=[self.run]), self.assertRaises(ValueError):
            p.inspect(self.merge, two_jobs, sha, "develop", self.responses.__getitem__, agent.BILLING)

        with (
            patch.dict(self.run, status="in_progress", conclusion=None),
            patch.dict(self.job, status="in_progress", conclusion=None, labels=["stitch-pc-19"]),
            patch.object(p, "runs", return_value=[self.run]),
        ):
            self.assertEqual(
                p.inspect(self.merge, two_jobs, sha, "develop", self.responses.__getitem__, agent.BILLING, True),
                ("waiting", None),
            )
            with patch.dict(self.job, name="Other"), self.assertRaises(ValueError):
                p.inspect(self.merge, two_jobs, sha, "develop", self.responses.__getitem__, agent.BILLING, True)

    def test_create_reservation_order_and_parent_check(self):
        import base64

        base = self.merge.sha
        head = "c" * 40
        branch = "stitch-pc/test"
        events = []
        parents = [{"sha": base}]

        def get(path):
            events.append(("GET", path))
            if path == "/git/matching-refs/heads/" + branch:
                return []
            if path == "/git/commits/" + base:
                return {"sha": base, "tree": {"sha": "d" * 40}}
            if path == "/git/ref/heads/" + branch:
                return {"object": {"sha": head}}
            if path == "/git/commits/" + head:
                return {"sha": head, "parents": parents}
            if path == "/contents/" + p.WORKFLOW + "?ref=" + head:
                return {
                    "sha": "1" * 40,
                    "type": "file",
                    "encoding": "base64",
                    "content": base64.b64encode(b"content"),
                }
            raise KeyError(path)

        def post(path, data):
            events.append(("POST", path))
            if path == "/git/trees":
                return {"sha": "e" * 40}
            if path == "/git/commits":
                return {"sha": head}
            if path == "/git/refs":
                return {"ref": data["ref"]}
            raise KeyError(path)

        with tempfile.TemporaryDirectory() as folder:
            receipt = pathlib.Path(folder) / "lock"
            created = p.create(
                self.merge,
                self.files,
                branch,
                receipt,
                get,
                post,
                lambda: events.append(("FRESH", receipt.exists())),
            )
            self.assertIsNone(created)
            self.assertEqual(receipt.read_text(), head)
            self.assertEqual(
                events,
                [
                    ("GET", "/git/matching-refs/heads/" + branch),
                    ("FRESH", False),
                    ("GET", "/git/commits/" + base),
                    ("POST", "/git/trees"),
                    ("POST", "/git/commits"),
                    ("FRESH", False),
                    ("POST", "/git/refs"),
                ],
            )
            self.assertEqual(p.create(self.merge, self.files, branch, receipt, get, post, self.fail), head)
            parents[:] = [{"sha": "f" * 40}]
            with self.assertRaises(ValueError):
                p.create(self.merge, self.files, branch, receipt, get, post, self.fail)
