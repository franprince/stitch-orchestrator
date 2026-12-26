import ast
import os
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

    CI_VALIDATOR_MODULES = (
        "tools/pc-ci/native.py",
        "tools/pc-ci/enroll.py",
        "tools/pc-ci/postmerge.py",
    )
    OBSERVED_VALIDATOR_EDIT_COMMIT = "3f1a457534ec64c41482a09a7cce91914abdc8ac"
    OBSERVED_REGRESSION_CONTEXT_COMMIT = "96d7212844846129f786ed003e1f94777ff35379"
    OBSERVED_SELF_MENTION_COMMIT = "7671e9a7a765a5198acf44c69d80690c8bb0350b"

    @classmethod
    def _resolve_develop_base(cls, repo_root: pathlib.Path):
        shallow = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--is-shallow-repository"],
            capture_output=True,
            text=True,
            check=False,
        )
        fetch_cmd = ["git", "-C", str(repo_root), "fetch", "--no-tags"]
        if shallow.returncode == 0 and shallow.stdout.strip() == "true":
            fetch_cmd.append("--depth=1")
        fetch_cmd.extend(["origin", "refs/heads/develop"])
        fetch = subprocess.run(
            fetch_cmd,
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        )
        if fetch.returncode != 0:
            detail = fetch.stderr.strip() or fetch.stdout.strip()
            raise RuntimeError(f"Unable to fetch develop base ref from origin in {repo_root}: {detail}")
        fetched = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", "FETCH_HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        if fetched.returncode == 0 and fetched.stdout.strip():
            return fetched.stdout.strip()
        raise RuntimeError(f"Unable to resolve fetched develop base ref in {repo_root}")

    @classmethod
    def _origin_fetch_context(cls, repo_root: pathlib.Path):
        remote = subprocess.run(
            ["git", "-C", str(repo_root), "remote", "get-url", "origin"],
            capture_output=True,
            text=True,
            check=False,
        )
        origin_url = remote.stdout.strip()
        if remote.returncode != 0 or not origin_url:
            detail = remote.stderr.strip() or remote.stdout.strip()
            raise RuntimeError(f"Unable to resolve origin URL in {repo_root}: {detail}")
        http_cfg = subprocess.run(
            ["git", "-C", str(repo_root), "config", "--local", "--null", "--get-regexp", r"^http\."],
            capture_output=True,
            text=True,
            check=False,
        )
        cfg_args = []
        if http_cfg.returncode == 0 and http_cfg.stdout:
            for entry in http_cfg.stdout.split("\0"):
                if "\n" in entry:
                    key, value = entry.split("\n", 1)
                    cfg_args.extend(["-c", f"{key}={value}"])
        return origin_url, cfg_args

    @classmethod
    def _read_repo_file(cls, repo_root: pathlib.Path, rel_path: str, target_ref: str = "HEAD"):
        if target_ref == "HEAD":
            return (repo_root / rel_path).read_text(encoding="utf-8")
        has_target = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", f"{target_ref}^{{commit}}"],
            capture_output=True,
            text=True,
            check=False,
        )
        if has_target.returncode == 0:
            shown = subprocess.run(
                ["git", "-C", str(repo_root), "show", f"{target_ref}:{rel_path}"],
                capture_output=True,
                text=True,
                check=True,
            )
            return shown.stdout
        origin_url, cfg_args = cls._origin_fetch_context(repo_root)
        with tempfile.TemporaryDirectory() as tmp:
            bare = pathlib.Path(tmp) / "bare.git"
            subprocess.run(
                ["git", "init", "--bare", "-q", str(bare)],
                capture_output=True,
                text=True,
                check=True,
            )
            fetch = subprocess.run(
                [
                    "git",
                    "-C",
                    str(bare),
                    *cfg_args,
                    "fetch",
                    "--no-tags",
                    "--depth=1",
                    origin_url,
                    target_ref,
                ],
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
            )
            if fetch.returncode != 0:
                detail = fetch.stderr.strip() or fetch.stdout.strip()
                raise RuntimeError(f"Unable to fetch {target_ref} from origin in {repo_root}: {detail}")
            shown = subprocess.run(
                ["git", "-C", str(bare), "show", f"FETCH_HEAD:{rel_path}"],
                capture_output=True,
                text=True,
                check=True,
            )
            return shown.stdout

    @classmethod
    def _missing_observed_regression_commits(
        cls,
        repo_root: pathlib.Path,
        target_ref: str = "HEAD",
        required_commits: tuple[str, ...] | None = None,
    ):
        required = (
            required_commits
            if required_commits is not None
            else (cls.OBSERVED_VALIDATOR_EDIT_COMMIT, cls.OBSERVED_REGRESSION_CONTEXT_COMMIT)
        )
        source = cls._read_repo_file(repo_root, "tools/pc-ci/test_postmerge.py", target_ref)
        tree = ast.parse(source)
        postmerge_cls = next(
            (node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "PostMerge"),
            None,
        )
        if postmerge_cls is None:
            return sorted(required)
        declared: dict[str, str] = {}
        for stmt in postmerge_cls.body:
            if (
                isinstance(stmt, ast.Assign)
                and isinstance(stmt.value, ast.Constant)
                and isinstance(stmt.value.value, str)
            ):
                for target in stmt.targets:
                    if isinstance(target, ast.Name):
                        declared[target.id] = stmt.value.value

        def resolve_commit(expr: ast.AST) -> str | None:
            if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                return expr.value
            if (
                isinstance(expr, ast.Attribute)
                and isinstance(expr.value, ast.Name)
                and expr.value.id in ("self", "cls", "PostMerge")
                and expr.attr in declared
            ):
                return declared[expr.attr]
            return None

        scope_checked_commits: set[str] = set()
        for stmt in postmerge_cls.body:
            if isinstance(stmt, ast.FunctionDef) and stmt.name.startswith("test_"):
                for node in ast.walk(stmt):
                    if not isinstance(node, ast.Call):
                        continue
                    func = node.func
                    if not (
                        isinstance(func, ast.Attribute)
                        and func.attr == "_changed_ci_validator_modules"
                        and isinstance(func.value, ast.Name)
                        and func.value.id in ("self", "cls", "PostMerge")
                    ):
                        continue
                    target_arg = node.args[1] if len(node.args) >= 2 else None
                    if target_arg is None:
                        target_arg = next(
                            (kw.value for kw in node.keywords if kw.arg == "target_ref"),
                            None,
                        )
                    if target_arg is None:
                        continue
                    commit = resolve_commit(target_arg)
                    if commit is not None:
                        scope_checked_commits.add(commit)
        return sorted(commit for commit in required if commit not in scope_checked_commits)

    @classmethod
    def _diff_remote_target_against_develop(cls, repo_root: pathlib.Path, target_ref: str):
        origin_url, cfg_args = cls._origin_fetch_context(repo_root)
        with tempfile.TemporaryDirectory() as tmp:
            bare = pathlib.Path(tmp) / "bare.git"
            subprocess.run(
                ["git", "init", "--bare", "-q", str(bare)],
                capture_output=True,
                text=True,
                check=True,
            )
            fetch = subprocess.run(
                [
                    "git",
                    "-C",
                    str(bare),
                    *cfg_args,
                    "fetch",
                    "--no-tags",
                    "--depth=1",
                    origin_url,
                    "refs/heads/develop",
                    target_ref,
                ],
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
            )
            if fetch.returncode != 0:
                detail = fetch.stderr.strip() or fetch.stdout.strip()
                raise RuntimeError(
                    f"Unable to fetch develop and {target_ref} from origin in {repo_root}: {detail}"
                )
            lines = [line for line in (bare / "FETCH_HEAD").read_text(encoding="utf-8").splitlines() if line.strip()]
            if len(lines) < 2:
                raise RuntimeError(f"Unable to resolve fetched develop and {target_ref} refs in {repo_root}")
            base_ref = lines[0].split()[0]
            target_sha = lines[1].split()[0]
            diff = subprocess.run(
                [
                    "git",
                    "-C",
                    str(bare),
                    "diff",
                    "--name-only",
                    base_ref,
                    target_sha,
                    "--",
                    *cls.CI_VALIDATOR_MODULES,
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            return sorted(line for line in diff.stdout.splitlines() if line.strip())

    @classmethod
    def _changed_ci_validator_modules(cls, repo_root: pathlib.Path, target_ref: str = "HEAD"):
        if target_ref != "HEAD":
            has_target = subprocess.run(
                ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", f"{target_ref}^{{commit}}"],
                capture_output=True,
                text=True,
                check=False,
            )
            if has_target.returncode != 0:
                return cls._diff_remote_target_against_develop(repo_root, target_ref)
        base_ref = cls._resolve_develop_base(repo_root)
        merge_base = subprocess.run(
            ["git", "-C", str(repo_root), "merge-base", base_ref, target_ref],
            capture_output=True,
            text=True,
            check=False,
        )
        compare_ref = (
            merge_base.stdout.strip()
            if merge_base.returncode == 0 and merge_base.stdout.strip()
            else base_ref
        )
        diff_cmd = ["git", "-C", str(repo_root), "diff", "--name-only", compare_ref]
        if target_ref != "HEAD":
            diff_cmd.append(target_ref)
        diff_cmd.extend(["--", *cls.CI_VALIDATOR_MODULES])
        diff = subprocess.run(
            diff_cmd,
            capture_output=True,
            text=True,
            check=True,
        )
        return sorted(line for line in diff.stdout.splitlines() if line.strip())

    def test_ci_validator_modules_unchanged_against_develop(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]
        changed = self._changed_ci_validator_modules(repo_root)
        self.assertEqual(changed, [], f"CI validator modules must match develop: {changed}")

    def test_ci_validator_scope_check_rejects_observed_commit_and_accepts_head(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]
        rejected = self._changed_ci_validator_modules(repo_root, self.OBSERVED_VALIDATOR_EDIT_COMMIT)
        self.assertEqual(
            rejected,
            sorted(self.CI_VALIDATOR_MODULES),
            f"Expected scope check to reject observed commit {self.OBSERVED_VALIDATOR_EDIT_COMMIT}: {rejected}",
        )
        context_checked = self._changed_ci_validator_modules(repo_root, self.OBSERVED_REGRESSION_CONTEXT_COMMIT)
        self.assertEqual(
            context_checked,
            [],
            f"Expected scope check to accept observed context commit {self.OBSERVED_REGRESSION_CONTEXT_COMMIT}: {context_checked}",
        )
        accepted = self._changed_ci_validator_modules(repo_root)
        self.assertEqual(accepted, [], f"Expected scope check to accept current patch: {accepted}")

        missing_in_context = self._missing_observed_regression_commits(
            repo_root, self.OBSERVED_REGRESSION_CONTEXT_COMMIT
        )
        self.assertEqual(missing_in_context, [self.OBSERVED_REGRESSION_CONTEXT_COMMIT])
        missing_in_observed = self._missing_observed_regression_commits(
            repo_root, self.OBSERVED_SELF_MENTION_COMMIT
        )
        self.assertEqual(missing_in_observed, [self.OBSERVED_REGRESSION_CONTEXT_COMMIT])
        missing_in_head = self._missing_observed_regression_commits(repo_root)
        self.assertEqual(missing_in_head, [])

    def test_ci_validator_scope_check_detects_modified_modules(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]

        def git(root, *args):
            return subprocess.run(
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
            base = pathlib.Path(tmp)
            upstream = base / "upstream"
            upstream.mkdir()
            git(upstream, "init", "-q", "-b", "develop")
            git(upstream, "config", "uploadpack.allowAnySHA1InWant", "true")
            for rel in self.CI_VALIDATOR_MODULES:
                target = upstream / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((repo_root / rel).read_bytes())
            test_file = upstream / "tools/pc-ci/test_postmerge.py"
            test_file.write_text("class PostMerge:\n    pass\n", encoding="utf-8")
            git(upstream, "add", ".")
            git(upstream, "commit", "-qm", "develop v1")
            v1_sha = git(upstream, "rev-parse", "develop").stdout.strip()

            full_clone = base / "full"
            subprocess.run(
                ["git", "clone", "-q", f"file://{upstream}", str(full_clone)],
                capture_output=True,
                text=True,
                check=True,
            )

            for rel in self.CI_VALIDATOR_MODULES:
                (upstream / rel).write_text(f"# updated develop v2 for {rel}\n", encoding="utf-8")
            git(upstream, "add", ".")
            git(upstream, "commit", "-qm", "develop v2")
            v2_sha = git(upstream, "rev-parse", "develop").stdout.strip()
            self.assertNotEqual(v1_sha, v2_sha)

            git(upstream, "switch", "-qc", "feature")
            (upstream / "README.md").write_text("feature change\n", encoding="utf-8")
            git(upstream, "add", ".")
            git(upstream, "commit", "-qm", "feature commit on develop v2")

            git(full_clone, "fetch", "--no-tags", "origin", "refs/heads/feature")
            git(full_clone, "checkout", "-q", "--detach", "FETCH_HEAD")
            self.assertEqual(git(full_clone, "rev-parse", "refs/heads/develop").stdout.strip(), v1_sha)
            self.assertEqual(git(full_clone, "rev-parse", "refs/remotes/origin/develop").stdout.strip(), v1_sha)
            self.assertEqual(self._resolve_develop_base(full_clone), v2_sha)
            self.assertEqual(git(full_clone, "rev-parse", "--is-shallow-repository").stdout.strip(), "false")
            self.assertEqual(self._changed_ci_validator_modules(full_clone), [])

            git(full_clone, "update-ref", "refs/remotes/origin/develop", v1_sha)
            git(full_clone, "update-ref", "refs/heads/develop", v1_sha)
            for rel in self.CI_VALIDATOR_MODULES:
                (full_clone / rel).write_bytes((repo_root / rel).read_bytes())
            git(full_clone, "add", ".")
            git(full_clone, "commit", "-qm", "revert validators to stale develop v1")
            self.assertEqual(self._changed_ci_validator_modules(full_clone), sorted(self.CI_VALIDATOR_MODULES))

            git(full_clone, "remote", "set-url", "origin", f"file://{base / 'missing-upstream'}")
            with self.assertRaises(RuntimeError):
                self._resolve_develop_base(full_clone)
            with self.assertRaises(RuntimeError):
                self._changed_ci_validator_modules(full_clone)

            shallow_root = base / "shallow"
            subprocess.run(
                [
                    "git",
                    "clone",
                    "-q",
                    "--depth=1",
                    "--single-branch",
                    "--branch",
                    "feature",
                    f"file://{upstream}",
                    str(shallow_root),
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            has_local_develop = subprocess.run(
                ["git", "-C", str(shallow_root), "rev-parse", "--verify", "--quiet", "refs/remotes/origin/develop"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(has_local_develop.returncode, 0)
            has_local_v1 = subprocess.run(
                ["git", "-C", str(shallow_root), "rev-parse", "--verify", "--quiet", f"{v1_sha}^{{commit}}"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(has_local_v1.returncode, 0)
            self.assertEqual(self._changed_ci_validator_modules(shallow_root, v1_sha), sorted(self.CI_VALIDATOR_MODULES))
            self.assertEqual(self._missing_observed_regression_commits(shallow_root, v1_sha, (v2_sha,)), [v2_sha])
            self.assertEqual(self._resolve_develop_base(shallow_root), v2_sha)
            self.assertEqual(self._changed_ci_validator_modules(shallow_root), [])

            shallow_test = shallow_root / "tools/pc-ci/test_postmerge.py"
            shallow_test.write_text(
                (
                    "class PostMerge:\n"
                    f"    OBSERVED = {v2_sha!r}\n"
                    "    def test_only_mentions_commit(self):\n"
                    f"        '''{v2_sha}'''\n"
                    "        self._missing_observed_regression_commits(repo_root, self.OBSERVED)\n"
                ),
                encoding="utf-8",
            )
            self.assertEqual(self._missing_observed_regression_commits(shallow_root, "HEAD", (v2_sha,)), [v2_sha])

            shallow_test.write_text(
                (
                    "class PostMerge:\n"
                    f"    OBSERVED = {v2_sha!r}\n"
                    "    def test_passes_commit_to_scope_check(self):\n"
                    "        self._changed_ci_validator_modules(repo_root, target_ref=self.OBSERVED)\n"
                ),
                encoding="utf-8",
            )
            self.assertEqual(self._missing_observed_regression_commits(shallow_root, "HEAD", (v2_sha,)), [])

            for rel in self.CI_VALIDATOR_MODULES:
                (shallow_root / rel).write_bytes((repo_root / rel).read_bytes())
            git(shallow_root, "add", ".")
            git(shallow_root, "commit", "-qm", "revert validators to stale develop v1")
            self.assertEqual(self._changed_ci_validator_modules(shallow_root), sorted(self.CI_VALIDATOR_MODULES))

        with tempfile.TemporaryDirectory() as tmp:
            isolated = pathlib.Path(tmp)
            git(isolated, "init", "-q", "-b", "develop")
            for rel in self.CI_VALIDATOR_MODULES:
                target = isolated / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((repo_root / rel).read_bytes())
            git(isolated, "add", ".")
            git(isolated, "commit", "-qm", "isolated repo with local develop only")
            git(isolated, "switch", "-qc", "feature")
            with self.assertRaises(RuntimeError):
                self._resolve_develop_base(isolated)
            with self.assertRaises(RuntimeError):
                self._changed_ci_validator_modules(isolated)
