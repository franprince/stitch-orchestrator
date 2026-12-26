import hashlib
import pathlib
import subprocess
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
            "permissions: read-all",
            "environment: prod",
            "make deploy",
            "echo ${{ secrets.KEY }}",
            "actions/checkout@main",
        ):
            old = (
                "contents: read"
                if unsafe.startswith("contents")
                else "permissions:\n  contents: read"
                if unsafe.startswith("permissions:")
                else "runs-on: ubuntu-latest"
                if unsafe.startswith("environment")
                else "actions/checkout@" + "1" * 40
                if unsafe.startswith("actions/")
                else "make test"
            )
            with self.assertRaises((KeyError, ValueError)):
                p.workflow(source.replace(old, unsafe).encode(), False, self.merge, "ref", True)
        for old, bad in (
            ("runs-on: ubuntu-latest", "runs-on: ubuntu-latest\n    continue-on-error: true"),
            ("- run: make test", "- run: make test\n        continue-on-error: true"),
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                p.workflow(source.replace(old, bad).encode(), False, self.merge, "ref", True)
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

    def test_sources_collects_managed_workflow(self):
        import base64

        path = p.WORKFLOW
        item = {"path": path, "sha": "1" * 40, "mode": "100644", "size": len(p.TEMPLATE)}
        urls = []

        def get(url):
            urls.append(url)
            if url.startswith("/git/trees/"):
                return {"truncated": False, "tree": [item]}
            self.assertIn(path, url)
            return {
                "sha": item["sha"],
                "type": "file",
                "encoding": "base64",
                "content": base64.b64encode(p.TEMPLATE),
            }

        self.assertEqual(p.sources(self.merge, get), ({path: p.TEMPLATE}, False))
        self.assertEqual(
            urls,
            [f"/git/trees/{self.merge.sha}?recursive=1", f"/contents/{path}?ref={self.merge.sha}"],
        )

    def test_readme_postmerge_update_lists_all_four_modules(self):
        readme = pathlib.Path(__file__).resolve().with_name("README.md").read_text(encoding="utf-8")
        section = readme.split("## Checks después del merge", 1)[1].split("\n## ", 1)[0]
        update_line = next(
            (line for line in section.splitlines() if line.startswith("Para actualizar,")),
            "",
        )
        self.assertTrue(update_line, "Missing post-merge update guidance in tools/pc-ci/README.md")
        for module in ("postmerge.py", "native.py", "enroll.py", "agent.py"):
            with self.subTest(module=module):
                self.assertIn(f"`{module}`", update_line)

    CI_VALIDATOR_BASELINE_SHA256 = {
        "tools/pc-ci/native.py": "db24d8f96de0445e8a3bfcf2e64007d7a2d6a2c733ce7aa4818767e8c1ec3f60",
        "tools/pc-ci/enroll.py": "19e91a16987e2399b18a7bcb1cc2bc491feb8197c70899011ce6e84bc6fa524a",
        "tools/pc-ci/postmerge.py": "2b5341de688781306775710f392229b2181de8c95f3034f30e5e037bfe67292b",
    }
    CI_VALIDATOR_MODULES = tuple(CI_VALIDATOR_BASELINE_SHA256)

    @classmethod
    def _drifted_ci_validator_digests(cls, repo_root: pathlib.Path):
        drifted = []
        for rel, expected in cls.CI_VALIDATOR_BASELINE_SHA256.items():
            path = repo_root / rel
            if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                drifted.append(rel)
        return sorted(drifted)

    @classmethod
    def _changed_ci_validator_modules(cls, repo_root: pathlib.Path):
        base_ref = None
        for candidate in ("refs/remotes/origin/develop", "refs/heads/develop", "develop"):
            res = subprocess.run(
                ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", candidate],
                capture_output=True,
                text=True,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                base_ref = candidate
                break
        if base_ref is None:
            return cls._drifted_ci_validator_digests(repo_root)
        merge_base = subprocess.run(
            ["git", "-C", str(repo_root), "merge-base", base_ref, "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        compare_ref = (
            merge_base.stdout.strip()
            if merge_base.returncode == 0 and merge_base.stdout.strip()
            else base_ref
        )
        diff = subprocess.run(
            ["git", "-C", str(repo_root), "diff", "--name-only", compare_ref, "--", *cls.CI_VALIDATOR_MODULES],
            capture_output=True,
            text=True,
            check=True,
        )
        return sorted(line for line in diff.stdout.splitlines() if line.strip())

    def test_ci_validator_modules_unchanged_against_develop(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]
        changed = self._changed_ci_validator_modules(repo_root)
        self.assertEqual(changed, [], f"CI validator modules must match develop: {changed}")
        drifted = self._drifted_ci_validator_digests(repo_root)
        self.assertEqual(drifted, [], f"CI validator modules must match pinned develop digests: {drifted}")

    def test_ci_validator_scope_check_detects_modified_modules(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]

        def git(root, *args):
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(root),
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.org",
                    *args,
                ],
                capture_output=True,
                text=True,
                check=True,
            )

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            git(root, "init", "-q", "-b", "develop")
            for rel in self.CI_VALIDATOR_MODULES:
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("# baseline\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "baseline")
            git(root, "switch", "-qc", "feature")
            self.assertEqual(self._changed_ci_validator_modules(root), [])

            for rel in self.CI_VALIDATOR_MODULES:
                (root / rel).write_text("# modified\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "modify validators")
            self.assertEqual(sorted(self._changed_ci_validator_modules(root)), sorted(self.CI_VALIDATOR_MODULES))

        with tempfile.TemporaryDirectory() as tmp:
            shallow_root = pathlib.Path(tmp)
            git(shallow_root, "init", "-q", "-b", "feature")
            for rel in self.CI_VALIDATOR_MODULES:
                target = shallow_root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((repo_root / rel).read_bytes())
            git(shallow_root, "add", ".")
            git(shallow_root, "commit", "-qm", "shallow baseline without develop ref")
            self.assertEqual(self._changed_ci_validator_modules(shallow_root), [])

            for rel in self.CI_VALIDATOR_MODULES:
                (shallow_root / rel).write_text("# modified without develop ref\n", encoding="utf-8")
            git(shallow_root, "add", ".")
            git(shallow_root, "commit", "-qm", "modify validators without develop ref")
            self.assertEqual(self._changed_ci_validator_modules(shallow_root), sorted(self.CI_VALIDATOR_MODULES))
