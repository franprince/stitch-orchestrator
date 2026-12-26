import ast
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
    REMOTE_GIT_SUBCOMMANDS = ("fetch", "pull", "push", "clone", "ls-remote")
    NETWORK_MODULES = ("urllib", "http", "requests", "socket")

    @classmethod
    def _resolve_local_develop_base(cls, repo_root: pathlib.Path):
        for candidate in ("refs/remotes/origin/develop", "refs/heads/develop", "develop"):
            res = subprocess.run(
                ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", candidate],
                capture_output=True,
                text=True,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                return res.stdout.strip()
        return None

    @classmethod
    def _changed_ci_validator_modules(
        cls,
        repo_root: pathlib.Path,
        target_ref: str = "HEAD",
        base_ref: str | None = None,
    ):
        resolved_base = base_ref if base_ref is not None else cls._resolve_local_develop_base(repo_root)
        if resolved_base is None:
            return None
        merge_base = subprocess.run(
            ["git", "-C", str(repo_root), "merge-base", resolved_base, target_ref],
            capture_output=True,
            text=True,
            check=False,
        )
        compare_ref = (
            merge_base.stdout.strip()
            if merge_base.returncode == 0 and merge_base.stdout.strip()
            else resolved_base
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

    @classmethod
    def _remote_or_credential_leaks(cls, source: str) -> list[str]:
        tree = ast.parse(source)
        violations: set[str] = set()

        def str_value(node: ast.AST) -> str | None:
            return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None

        def has_http_config_hint(node: ast.AST) -> bool:
            text = str_value(node)
            if text is not None:
                lowered = text.lower()
                return "http." in lowered or "http\\." in lowered or "extraheader" in lowered
            if isinstance(node, ast.JoinedStr):
                return any(
                    isinstance(part, ast.Constant)
                    and isinstance(part.value, str)
                    and (
                        "=" in part.value
                        or "http." in part.value.lower()
                        or "extraheader" in part.value.lower()
                    )
                    for part in node.values
                )
            return False

        def inspect_git_elements(elements: list[ast.AST]):
            strings = [s for elt in elements if (s := str_value(elt)) is not None]
            for subcmd in cls.REMOTE_GIT_SUBCOMMANDS:
                if subcmd in strings:
                    violations.add(f"git-remote-command:{subcmd}")
            if "remote" in strings and "get-url" in strings:
                violations.add("git-remote-command:remote")
            if "config" in strings and any(has_http_config_hint(elt) for elt in elements):
                violations.add("git-http-config-read")
            for idx, elt in enumerate(elements[:-1]):
                if str_value(elt) == "-c":
                    cfg_arg = elements[idx + 1]
                    cfg_text = str_value(cfg_arg)
                    if cfg_text is None or has_http_config_hint(cfg_arg):
                        violations.add("git-config-argv-forwarding")

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root = alias.name.split(".", 1)[0]
                    if root in cls.NETWORK_MODULES:
                        violations.add(f"network-import:{root}")
            elif isinstance(node, ast.ImportFrom) and node.module:
                root = node.module.split(".", 1)[0]
                if root in cls.NETWORK_MODULES:
                    violations.add(f"network-import:{root}")
            elif isinstance(node, (ast.List, ast.Tuple)) and node.elts:
                if str_value(node.elts[0]) == "git":
                    inspect_git_elements(node.elts)
            elif isinstance(node, ast.Call):
                if isinstance(node.func, ast.Name) and node.func.id == "git":
                    inspect_git_elements(list(node.args))
                elif (
                    isinstance(node.func, ast.Attribute)
                    and node.func.attr == "extend"
                    and node.args
                    and isinstance(node.args[0], (ast.List, ast.Tuple))
                ):
                    elts = node.args[0].elts
                    for idx, elt in enumerate(elts[:-1]):
                        if str_value(elt) == "-c" and has_http_config_hint(elts[idx + 1]):
                            violations.add("git-config-argv-forwarding")
        return sorted(violations)

    def test_ci_validator_modules_unchanged_against_develop(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]
        changed = self._changed_ci_validator_modules(repo_root)
        if changed is not None:
            self.assertEqual(changed, [], f"CI validator modules must match develop: {changed}")

    def test_ci_validator_scope_check_detects_modified_modules_locally(self):
        repo_root = pathlib.Path(__file__).resolve().parents[2]

        def run_local_git(root, *args):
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
            root = pathlib.Path(tmp) / "local-repo"
            root.mkdir()
            run_local_git(root, "init", "-q", "-b", "develop")
            for rel in self.CI_VALIDATOR_MODULES:
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((repo_root / rel).read_bytes())
            run_local_git(root, "add", ".")
            run_local_git(root, "commit", "-qm", "develop baseline")

            run_local_git(root, "switch", "-qc", "feature")
            (root / "README.md").write_text("docs update\n", encoding="utf-8")
            run_local_git(root, "add", ".")
            run_local_git(root, "commit", "-qm", "non-validator change")
            self.assertEqual(self._changed_ci_validator_modules(root), [])

            for rel in self.CI_VALIDATOR_MODULES:
                (root / rel).write_text(f"# modified {rel}\n", encoding="utf-8")
            run_local_git(root, "add", ".")
            run_local_git(root, "commit", "-qm", "modify validator modules")
            modified_sha = run_local_git(root, "rev-parse", "HEAD").stdout.strip()
            self.assertEqual(
                self._changed_ci_validator_modules(root, modified_sha),
                sorted(self.CI_VALIDATOR_MODULES),
            )

            for rel in self.CI_VALIDATOR_MODULES:
                (root / rel).write_bytes((repo_root / rel).read_bytes())
            run_local_git(root, "add", ".")
            run_local_git(root, "commit", "-qm", "restore validator modules")
            self.assertEqual(self._changed_ci_validator_modules(root), [])

        with tempfile.TemporaryDirectory() as tmp:
            isolated = pathlib.Path(tmp) / "shallow-no-develop"
            isolated.mkdir()
            run_local_git(isolated, "init", "-q", "-b", "feature")
            for rel in self.CI_VALIDATOR_MODULES:
                target = isolated / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((repo_root / rel).read_bytes())
            run_local_git(isolated, "add", ".")
            run_local_git(isolated, "commit", "-qm", "single commit without develop ref")
            with (isolated / ".git" / "config").open("a", encoding="utf-8") as cfg:
                cfg.write(
                    '\n[remote "origin"]\n'
                    "\turl = https://example.invalid/owner/repo.git\n"
                    '[http "https://example.invalid/"]\n'
                    "\textraheader = AUTHORIZATION: basic c2VjcmV0\n"
                )

            recorded_cmds: list[list[str]] = []
            real_run = subprocess.run

            def spy_run(cmd, *args, **kwargs):
                recorded_cmds.append([str(part) for part in cmd])
                return real_run(cmd, *args, **kwargs)

            with patch.object(subprocess, "run", side_effect=spy_run):
                self.assertIsNone(self._changed_ci_validator_modules(isolated))

            self.assertTrue(recorded_cmds)
            forbidden_subcmds = set(self.REMOTE_GIT_SUBCOMMANDS) | {"remote", "config"}
            for cmd in recorded_cmds:
                self.assertTrue(forbidden_subcmds.isdisjoint(cmd), f"Unexpected git command: {cmd}")
                joined = " ".join(cmd)
                for secret_hint in ("http.", "extraheader", "AUTHORIZATION", "c2VjcmV0", "example.invalid"):
                    self.assertNotIn(secret_hint, joined, f"Leaked credential/remote config in argv: {cmd}")

    def test_tests_avoid_remote_git_queries_and_http_config_argv(self):
        observed_bad_source = (
            "import subprocess\n"
            "def _resolve_develop_base(repo_root):\n"
            '    return subprocess.run(["git", "-C", str(repo_root), "fetch", "--no-tags", "origin", "refs/heads/develop"])\n'
            "def _origin_fetch_context(repo_root):\n"
            '    subprocess.run(["git", "-C", str(repo_root), "remote", "get-url", "origin"])\n'
            '    subprocess.run(["git", "-C", str(repo_root), "config", "--local", "--null", "--get-regexp", r"^http\\."])\n'
            "    cfg_args = []\n"
            '    cfg_args.extend(["-c", f"{key}={value}"])\n'
            '    subprocess.run(["git", "clone", "-q", "file:///tmp/upstream", "/tmp/clone"])\n'
            "    return cfg_args\n"
        )
        self.assertEqual(
            self._remote_or_credential_leaks(observed_bad_source),
            [
                "git-config-argv-forwarding",
                "git-http-config-read",
                "git-remote-command:clone",
                "git-remote-command:fetch",
                "git-remote-command:remote",
            ],
        )

        for label, bad_snippet, expected in (
            (
                "remote fetch",
                'subprocess.run(["git", "-C", repo, "fetch", "origin", "refs/heads/develop"])\n',
                ["git-remote-command:fetch"],
            ),
            (
                "http config read",
                'subprocess.run(["git", "-C", repo, "config", "--local", "--get-regexp", r"^http\\."])\n',
                ["git-http-config-read"],
            ),
            (
                "http config argv forwarding",
                'subprocess.run(["git", "-C", repo, "-c", f"{k}={v}", "diff"])\n',
                ["git-config-argv-forwarding"],
            ),
        ):
            with self.subTest(case=label):
                self.assertEqual(self._remote_or_credential_leaks(bad_snippet), expected)

        test_dir = pathlib.Path(__file__).resolve().parent
        for test_file in sorted(test_dir.glob("test_*.py")):
            with self.subTest(test_file=test_file.name):
                self.assertEqual(
                    self._remote_or_credential_leaks(test_file.read_text(encoding="utf-8")),
                    [],
                    f"{test_file.name} must not perform remote git queries or copy HTTP config into process args",
                )
