import ast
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

    REMOTE_GIT_SUBCOMMANDS = ("fetch", "pull", "push", "clone", "ls-remote")
    HISTORY_FREEZE_GIT_SUBCOMMANDS = ("diff", "merge-base")
    OUTBOUND_NETWORK_CALLS = {
        "urllib.request.urlopen",
        "urllib.request.urlretrieve",
        "http.client.HTTPConnection",
        "http.client.HTTPSConnection",
        "requests.get",
        "requests.post",
        "requests.put",
        "requests.delete",
        "requests.patch",
        "requests.head",
        "requests.options",
        "requests.request",
        "requests.Session",
        "socket.create_connection",
        "socket.getaddrinfo",
    }

    @classmethod
    def _remote_or_credential_leaks(cls, source: str) -> list[str]:
        tree = ast.parse(source)
        violations: set[str] = set()

        def str_value(node: ast.AST) -> str | None:
            return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None

        def is_sensitive_config_text(text: str) -> bool:
            lowered = text.lower()
            return (
                "http." in lowered
                or "http\\." in lowered
                or "extraheader" in lowered
                or "credential." in lowered
                or "credential\\." in lowered
            )

        def is_risky_config_arg(node: ast.AST) -> bool:
            text = str_value(node)
            if text is not None:
                return is_sensitive_config_text(text)
            if isinstance(node, ast.JoinedStr):
                for part in node.values:
                    part_text = str_value(part)
                    if part_text is not None and is_sensitive_config_text(part_text):
                        return True
                first_text = str_value(node.values[0]) if node.values else None
                if first_text is not None and "=" in first_text:
                    return False
                return True
            return True

        origin_develop_ref = "/".join(("origin", "develop"))
        refs_remotes_prefix = "/".join(("refs", "remotes", ""))
        refs_heads_develop = "/".join(("refs", "heads", "develop"))
        validator_paths = {f"tools/pc-ci/{name}.py" for name in ("native", "enroll", "postmerge")}

        def is_remote_ref_literal(text: str) -> bool:
            return text == origin_develop_ref or text.startswith(refs_remotes_prefix)

        def is_develop_git_arg(text: str) -> bool:
            return (
                is_remote_ref_literal(text)
                or text in ("develop", refs_heads_develop)
                or "develop.." in text
                or "..develop" in text
            )

        def is_sha256_hex(text: str) -> bool:
            return len(text) == 64 and all(ch in "0123456789abcdefABCDEF" for ch in text)

        def is_loopback_target(node: ast.AST) -> bool:
            def is_loopback_str(text: str) -> bool:
                lowered = text.lower()
                if lowered in ("127.0.0.1", "localhost", "::1"):
                    return True
                for prefix in ("http://127.0.0.1", "http://localhost", "http://[::1]"):
                    if lowered == prefix or lowered.startswith((prefix + ":", prefix + "/")):
                        return True
                return False

            text = str_value(node)
            if text is not None:
                return is_loopback_str(text)
            if isinstance(node, ast.JoinedStr) and node.values:
                first = str_value(node.values[0])
                if first is not None:
                    lowered = first.lower()
                    return lowered.startswith(
                        (
                            "http://127.0.0.1:",
                            "http://127.0.0.1/",
                            "http://localhost:",
                            "http://localhost/",
                            "http://[::1]:",
                            "http://[::1]/",
                        )
                    )
            if isinstance(node, (ast.Tuple, ast.List)) and node.elts:
                host = str_value(node.elts[0])
                return host is not None and host.lower() in ("127.0.0.1", "localhost", "::1")
            return False

        def dotted_name(node: ast.AST) -> list[str] | None:
            parts: list[str] = []
            cur: ast.AST = node
            while isinstance(cur, ast.Attribute):
                parts.append(cur.attr)
                cur = cur.value
            if isinstance(cur, ast.Name):
                parts.append(cur.id)
                parts.reverse()
                return parts
            return None

        module_aliases: dict[str, str] = {}
        symbol_aliases: dict[str, str] = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.asname:
                        module_aliases[alias.asname] = alias.name
                    else:
                        root = alias.name.split(".", 1)[0]
                        module_aliases[root] = root
                        module_aliases[alias.name] = alias.name
            elif isinstance(node, ast.ImportFrom) and node.module:
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    bound = alias.asname or alias.name
                    full = f"{node.module}.{alias.name}"
                    symbol_aliases[bound] = full
                    module_aliases[bound] = full

        def resolve_callee(func: ast.AST) -> str | None:
            parts = dotted_name(func)
            if not parts:
                return None
            if len(parts) == 1:
                return symbol_aliases.get(parts[0])
            for prefix_len in range(len(parts) - 1, 0, -1):
                prefix = ".".join(parts[:prefix_len])
                if prefix in module_aliases:
                    return ".".join([module_aliases[prefix], *parts[prefix_len:]])
            return None

        DEVELOP_QUERY_GIT_SUBCOMMANDS = {
            "rev-parse",
            "merge-base",
            "diff",
            "log",
            "show",
            "fetch",
            "pull",
            "ls-remote",
            "for-each-ref",
            "show-ref",
        }

        parent_scope: dict[ast.AST, ast.AST] = {}
        git_invocations: list[tuple[ast.AST, list[ast.AST]]] = []
        git_var_elements: dict[tuple[ast.AST, str], list[ast.AST]] = {}
        seen_git_lists: set[int] = set()
        flow_nodes: list[tuple[ast.AST, ast.AST]] = []
        var_bindings: dict[tuple[ast.AST, str], ast.AST | None] = {}
        binding_assign_count: dict[tuple[ast.AST, str], int] = {}
        binding_path: dict[tuple[ast.AST, str], tuple[tuple[int, int, bool], ...]] = {}
        node_path: dict[ast.AST, tuple[tuple[int, int, bool], ...]] = {}
        raw_alias_links: list[tuple[ast.AST, str, ast.AST, str]] = []
        state_events: list[tuple] = []
        container_mutations: list[tuple[ast.AST, ast.AST, ast.AST]] = []
        next_block_id = 0
        APPEND_ONLY_CONTAINER_METHODS = {"append", "extend"}
        MUTATING_CONTAINER_METHODS = {
            "append",
            "extend",
            "insert",
            "pop",
            "remove",
            "clear",
            "reverse",
            "sort",
            "update",
            "setdefault",
            "popitem",
        }
        TAINTING_CONTAINER_METHODS = {"append", "extend", "insert", "update", "setdefault"}

        def record_binding(
            scope: ast.AST,
            name: str,
            value: ast.AST | None,
            path: tuple[tuple[int, int, bool], ...] = (),
        ):
            key = (scope, name)
            binding_assign_count[key] = binding_assign_count.get(key, 0) + 1
            if key not in var_bindings:
                var_bindings[key] = value
                binding_path[key] = path
            else:
                var_bindings[key] = None

        def target_names(target: ast.AST) -> list[str]:
            if isinstance(target, ast.Name):
                return [target.id]
            if isinstance(target, (ast.Tuple, ast.List)):
                names: list[str] = []
                for elt in target.elts:
                    names.extend(target_names(elt))
                return names
            if isinstance(target, ast.Starred):
                return target_names(target.value)
            return []

        def root_subscript_name(node: ast.Subscript) -> str | None:
            cur: ast.AST = node.value
            while isinstance(cur, ast.Subscript):
                cur = cur.value
            return cur.id if isinstance(cur, ast.Name) else None

        def record_alias_links(scope: ast.AST, target: ast.AST, value: ast.AST):
            if isinstance(target, ast.Name) and isinstance(value, ast.Name):
                raw_alias_links.append((scope, target.id, scope, value.id))
            elif (
                isinstance(target, (ast.Tuple, ast.List))
                and isinstance(value, (ast.Tuple, ast.List))
                and len(target.elts) == len(value.elts)
                and not any(isinstance(elt, ast.Starred) for elt in target.elts)
                and not any(isinstance(elt, ast.Starred) for elt in value.elts)
            ):
                for t_elt, v_elt in zip(target.elts, value.elts):
                    record_alias_links(scope, t_elt, v_elt)

        def visit(
            node: ast.AST,
            scope: ast.AST,
            path: tuple[tuple[int, int, bool], ...],
            direct_stmt: bool = False,
            direct_stmt_expr: bool = False,
        ):
            nonlocal next_block_id
            node_path[node] = path
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                parent_scope[node] = scope
                next_scope = node
                child_base_path: tuple[tuple[int, int, bool], ...] = ()
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    flow_nodes.append((node, node))
                    for arg in (
                        list(node.args.posonlyargs)
                        + list(node.args.args)
                        + list(node.args.kwonlyargs)
                        + ([node.args.vararg] if node.args.vararg else [])
                        + ([node.args.kwarg] if node.args.kwarg else [])
                    ):
                        record_binding(node, arg.arg, None)
            else:
                next_scope = scope
                child_base_path = path

            pending_events: list[tuple] = []
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if is_remote_ref_literal(node.value):
                    violations.add("git-develop-ref-dependency")
            elif isinstance(node, ast.Dict):
                for key, value in zip(node.keys, node.values):
                    if key is not None and str_value(key) in validator_paths:
                        val_text = str_value(value)
                        if val_text is not None and is_sha256_hex(val_text):
                            violations.add("validator-digest-freeze")
            elif isinstance(node, ast.Assign):
                flow_nodes.append((next_scope, node))
                name_targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
                for other_name in name_targets[1:]:
                    raw_alias_links.append((next_scope, name_targets[0], next_scope, other_name))
                for target in node.targets:
                    record_alias_links(next_scope, target, node.value)
                    if isinstance(target, ast.Name):
                        record_binding(next_scope, target.id, node.value, path)
                        pending_events.append(("assign", next_scope, (next_scope, target.id), path))
                    elif isinstance(target, ast.Subscript) and root_subscript_name(target) is not None:
                        pending_events.append(("mutate", next_scope, target.value, path))
                        container_mutations.append((next_scope, target.value, node.value))
                    else:
                        if isinstance(target, (ast.Tuple, ast.List)) and not any(
                            isinstance(elt, ast.Starred) for elt in target.elts
                        ):
                            pending_events.append(("unpack", next_scope, target, node.value, path))
                        for name in target_names(target):
                            record_binding(next_scope, name, None, path)
                if (
                    isinstance(node.value, (ast.List, ast.Tuple))
                    and node.value.elts
                    and str_value(node.value.elts[0]) == "git"
                ):
                    elems = list(node.value.elts)
                    seen_git_lists.add(id(node.value))
                    git_invocations.append((next_scope, elems))
                    for target in node.targets:
                        for name in target_names(target):
                            git_var_elements[(next_scope, name)] = elems
            elif isinstance(node, ast.AnnAssign):
                flow_nodes.append((next_scope, node))
                if node.value is not None:
                    record_alias_links(next_scope, node.target, node.value)
                if isinstance(node.target, ast.Name):
                    record_binding(next_scope, node.target.id, node.value, path)
                    if node.value is not None:
                        pending_events.append(("assign", next_scope, (next_scope, node.target.id), path))
                elif isinstance(node.target, ast.Subscript) and root_subscript_name(node.target) is not None:
                    pending_events.append(("mutate", next_scope, node.target.value, path))
                    if node.value is not None:
                        container_mutations.append((next_scope, node.target.value, node.value))
            elif isinstance(node, ast.AugAssign):
                if isinstance(node.target, ast.Name):
                    if isinstance(node.op, ast.Add):
                        pending_events.append(("append", next_scope, node.target, "extend", node.value, path, True))
                    else:
                        record_binding(next_scope, node.target.id, None, path)
                        pending_events.append(("mutate", next_scope, node.target, path))
                    container_mutations.append((next_scope, node.target, node.value))
                elif isinstance(node.target, ast.Subscript) and root_subscript_name(node.target) is not None:
                    if isinstance(node.op, ast.Add):
                        pending_events.append(("append", next_scope, node.target, "extend", node.value, path, True))
                    else:
                        pending_events.append(("mutate", next_scope, node.target.value, path))
                    container_mutations.append((next_scope, node.target, node.value))
            elif isinstance(node, ast.Delete):
                for target in node.targets:
                    if isinstance(target, ast.Subscript) and root_subscript_name(target) is not None:
                        pending_events.append(("mutate", next_scope, target.value, path))
                    elif isinstance(target, ast.Name):
                        record_binding(next_scope, target.id, None, path)
            elif isinstance(node, (ast.NamedExpr, ast.For, ast.AsyncFor, ast.comprehension, ast.Return)):
                flow_nodes.append((next_scope, node))
                if isinstance(node, ast.NamedExpr):
                    record_alias_links(next_scope, node.target, node.value)
                    record_binding(next_scope, node.target.id, None, path)
                elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
                    for name in target_names(node.target):
                        record_binding(next_scope, name, None, path)
            elif isinstance(node, (ast.List, ast.Tuple)) and node.elts:
                if str_value(node.elts[0]) == "git" and id(node) not in seen_git_lists:
                    seen_git_lists.add(id(node))
                    git_invocations.append((next_scope, list(node.elts)))
            elif isinstance(node, ast.Call):
                callee = resolve_callee(node.func)
                if callee in cls.OUTBOUND_NETWORK_CALLS:
                    target_arg = node.args[0] if node.args else None
                    if target_arg is None:
                        for kw in node.keywords:
                            if kw.arg in ("url", "host", "address"):
                                target_arg = kw.value
                                break
                    if target_arg is None or not is_loopback_target(target_arg):
                        violations.add(f"network-call:{callee}")
                if isinstance(node.func, ast.Name) and node.func.id == "git":
                    git_invocations.append((next_scope, list(node.args)))
                elif isinstance(node.func, ast.Attribute):
                    if (
                        node.args
                        and node.func.attr == "extend"
                        and isinstance(node.args[0], (ast.List, ast.Tuple))
                    ):
                        elts = node.args[0].elts
                        for idx, elt in enumerate(elts[:-1]):
                            if str_value(elt) == "-c" and is_risky_config_arg(elts[idx + 1]):
                                violations.add("git-config-argv-forwarding")
                    mutated_name = (
                        node.func.value.id
                        if isinstance(node.func.value, ast.Name)
                        else root_subscript_name(node.func.value)
                        if isinstance(node.func.value, ast.Subscript)
                        else None
                    )
                    if mutated_name is not None and node.func.attr in MUTATING_CONTAINER_METHODS:
                        if isinstance(node.func.value, (ast.Name, ast.Subscript)) and node.func.attr in APPEND_ONLY_CONTAINER_METHODS:
                            valid_single_arg = (
                                len(node.args) == 1
                                and not node.keywords
                                and not isinstance(node.args[0], ast.Starred)
                            )
                            pending_events.append(
                                (
                                    "append",
                                    next_scope,
                                    node.func.value,
                                    node.func.attr,
                                    node.args[0] if valid_single_arg else None,
                                    path,
                                    direct_stmt_expr and valid_single_arg,
                                )
                            )
                        else:
                            pending_events.append(("mutate", next_scope, node.func.value, path))
                        if node.func.attr in TAINTING_CONTAINER_METHODS:
                            for arg in node.args:
                                container_mutations.append((next_scope, node.func.value, arg))
                            for kw in node.keywords:
                                container_mutations.append((next_scope, node.func.value, kw.value))
                    if isinstance(node.func.value, ast.Name):
                        git_elems = git_var_elements.get((next_scope, node.func.value.id))
                        if git_elems is not None and node.args:
                            if node.func.attr == "append":
                                git_elems.append(node.args[0])
                            elif node.func.attr == "extend":
                                if isinstance(node.args[0], (ast.List, ast.Tuple)):
                                    git_elems.extend(node.args[0].elts)
                                else:
                                    git_elems.append(node.args[0])
            for field_name, field_value in ast.iter_fields(node):
                if isinstance(field_value, list) and field_value and all(isinstance(item, ast.stmt) for item in field_value):
                    block_id = next_block_id
                    next_block_id += 1
                    is_loop = isinstance(node, (ast.For, ast.AsyncFor, ast.While)) and field_name == "body"
                    for stmt_idx, stmt in enumerate(field_value):
                        visit(stmt, next_scope, child_base_path + ((block_id, stmt_idx, is_loop),), direct_stmt=True)
                elif isinstance(field_value, list):
                    for child in field_value:
                        if isinstance(child, ast.AST):
                            visit(child, next_scope, child_base_path)
                elif isinstance(field_value, ast.AST):
                    is_direct_expr = isinstance(node, ast.Expr) and direct_stmt and field_name == "value"
                    visit(field_value, next_scope, child_base_path, direct_stmt_expr=is_direct_expr)
            if pending_events:
                state_events.extend(pending_events)

        visit(tree, tree, ())

        def resolve_binding_scope(name: str, scope: ast.AST) -> ast.AST:
            cur: ast.AST | None = scope
            while cur is not None:
                if (cur, name) in var_bindings:
                    return cur
                cur = parent_scope.get(cur)
            return scope

        alias_neighbors: dict[tuple[ast.AST, str], set[tuple[ast.AST, str]]] = {}

        def add_alias_link(key_a: tuple[ast.AST, str], key_b: tuple[ast.AST, str]) -> bool:
            if key_a == key_b:
                return False
            neighbors_a = alias_neighbors.setdefault(key_a, set())
            if key_b in neighbors_a:
                return False
            neighbors_a.add(key_b)
            alias_neighbors.setdefault(key_b, set()).add(key_a)
            return True

        for scope_a, name_a, scope_b, name_b in raw_alias_links:
            key_a = (resolve_binding_scope(name_a, scope_a), name_a)
            key_b = (resolve_binding_scope(name_b, scope_b), name_b)
            add_alias_link(key_a, key_b)

        def alias_component(start: tuple[ast.AST, str]) -> set[tuple[ast.AST, str]]:
            seen_keys: set[tuple[ast.AST, str]] = {start}
            stack = [start]
            while stack:
                cur_key = stack.pop()
                for nbr in alias_neighbors.get(cur_key, ()):
                    if nbr not in seen_keys:
                        seen_keys.add(nbr)
                        stack.append(nbr)
            return seen_keys

        append_only_keys: set[tuple[ast.AST, str]] = set()
        inline_container_parent: dict[tuple[ast.AST, str], tuple[ast.AST, str]] = {}
        initial_var_bindings = dict(var_bindings)
        container_member_keys: dict[tuple[ast.AST, str], set[tuple[ast.AST, str]]] = {}

        def collect_expr_member_keys(expr: ast.AST, scope: ast.AST) -> set[tuple[ast.AST, str]]:
            if isinstance(expr, ast.Name):
                return {(resolve_binding_scope(expr.id, scope), expr.id)}
            if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
                found: set[tuple[ast.AST, str]] = set()
                for elt in expr.elts:
                    found.update(collect_expr_member_keys(elt, scope))
                return found
            if isinstance(expr, ast.Dict):
                found = set()
                for val in expr.values:
                    if val is not None:
                        found.update(collect_expr_member_keys(val, scope))
                return found
            if isinstance(expr, ast.Starred):
                return collect_expr_member_keys(expr.value, scope)
            if isinstance(expr, ast.IfExp):
                return collect_expr_member_keys(expr.body, scope) | collect_expr_member_keys(expr.orelse, scope)
            if isinstance(expr, ast.BinOp):
                return collect_expr_member_keys(expr.left, scope) | collect_expr_member_keys(expr.right, scope)
            if isinstance(expr, ast.Subscript):
                root = root_subscript_name(expr)
                return {(resolve_binding_scope(root, scope), root)} if root is not None else set()
            if isinstance(expr, (ast.ListComp, ast.SetComp, ast.GeneratorExp)):
                found = collect_expr_member_keys(expr.elt, scope)
                for gen in expr.generators:
                    found.update(collect_expr_member_keys(gen.iter, scope))
                return found
            return set()

        for b_key, bound in initial_var_bindings.items():
            if isinstance(
                bound,
                (ast.List, ast.Tuple, ast.Set, ast.Dict, ast.BinOp, ast.IfExp, ast.ListComp, ast.SetComp, ast.GeneratorExp),
            ):
                members = collect_expr_member_keys(bound, b_key[0])
                if members:
                    container_member_keys.setdefault(b_key, set()).update(members)

        for m_scope, m_target, m_val in container_mutations:
            members = collect_expr_member_keys(m_val, m_scope)
            if not members:
                continue
            root_name = (
                m_target.id
                if isinstance(m_target, ast.Name)
                else root_subscript_name(m_target)
                if isinstance(m_target, ast.Subscript)
                else None
            )
            if root_name is not None:
                c_key = (resolve_binding_scope(root_name, m_scope), root_name)
                container_member_keys.setdefault(c_key, set()).update(members)

        def possible_member_keys(parent_keys: set[tuple[ast.AST, str]]) -> set[tuple[ast.AST, str]]:
            members: set[tuple[ast.AST, str]] = set()
            visited: set[tuple[ast.AST, str]] = set()
            stack = list(parent_keys)
            while stack:
                cur = stack.pop()
                for alias_k in alias_component(cur):
                    if alias_k in visited:
                        continue
                    visited.add(alias_k)
                    for child in container_member_keys.get(alias_k, ()):
                        for child_alias in alias_component(child):
                            if child_alias not in members:
                                members.add(child_alias)
                                stack.append(child_alias)
            return members
        component_appends: dict[
            tuple[ast.AST, str],
            list[
                tuple[
                    ast.AST,
                    tuple[ast.AST, str],
                    str,
                    ast.AST | None,
                    tuple[tuple[int, int, bool], ...],
                    bool,
                ]
            ],
        ] = {}

        def has_loop_since_def(
            def_path: tuple[tuple[int, int, bool], ...],
            mut_path: tuple[tuple[int, int, bool], ...],
        ) -> bool:
            shared = 0
            for (b1, i1, _), (b2, i2, _) in zip(def_path, mut_path):
                if b1 != b2:
                    break
                shared += 1
                if i1 != i2:
                    break
            return any(is_loop for _, _, is_loop in mut_path[shared:])

        def dominates_before(
            mut_path: tuple[tuple[int, int, bool], ...],
            use_path: tuple[tuple[int, int, bool], ...],
        ) -> bool:
            if not mut_path or len(use_path) < len(mut_path):
                return False
            if use_path[: len(mut_path) - 1] != mut_path[:-1]:
                return False
            m_block, m_idx, _ = mut_path[-1]
            u_block, u_idx, _ = use_path[len(mut_path) - 1]
            return m_block == u_block and m_idx < u_idx

        def is_strictly_after(
            mut_path: tuple[tuple[int, int, bool], ...],
            use_path: tuple[tuple[int, int, bool], ...],
        ) -> bool:
            for (m_block, m_idx, _), (u_block, u_idx, _) in zip(mut_path, use_path):
                if m_block != u_block:
                    return False
                if m_idx != u_idx:
                    return m_idx > u_idx
            return False

        def resolve_static_expr_meta(
            expr: ast.AST, scope: ast.AST, seen: set[tuple[ast.AST, str]] | None = None
        ) -> tuple[ast.AST, ast.AST, bool, tuple[ast.AST, str] | None]:
            if seen is None:
                seen = set()
            if isinstance(expr, ast.Name):
                cur: ast.AST | None = scope
                while cur is not None:
                    key = (cur, expr.id)
                    if key in var_bindings:
                        bound = var_bindings[key]
                        if bound is None or key in seen:
                            return expr, scope, key in append_only_keys, key
                        resolved, resolved_scope, nested_append_only, nested_key = resolve_static_expr_meta(
                            bound, cur, seen | {key}
                        )
                        return (
                            resolved,
                            resolved_scope,
                            nested_append_only or (key in append_only_keys),
                            nested_key or key,
                        )
                    cur = parent_scope.get(cur)
                return expr, scope, False, None
            if isinstance(expr, ast.Subscript) and not isinstance(expr.slice, ast.Slice):
                selected = resolve_subscript_elements(expr, scope, seen)
                if selected is not None and len(selected) == 1:
                    elem_node, elem_scope = selected[0]
                    return resolve_static_expr_meta(elem_node, elem_scope, seen)
            return expr, scope, False, None

        def resolve_static_expr(
            expr: ast.AST, scope: ast.AST, seen: set[tuple[ast.AST, str]] | None = None
        ) -> tuple[ast.AST, ast.AST]:
            resolved, resolved_scope, _, _ = resolve_static_expr_meta(expr, scope, seen)
            return resolved, resolved_scope

        def const_int(
            node: ast.AST, scope: ast.AST, seen: set[tuple[ast.AST, str]] | None = None
        ) -> int | None:
            resolved, resolved_scope = resolve_static_expr(node, scope, seen)
            if (
                isinstance(resolved, ast.Constant)
                and isinstance(resolved.value, int)
                and not isinstance(resolved.value, bool)
            ):
                return resolved.value
            if isinstance(resolved, ast.UnaryOp) and isinstance(resolved.op, (ast.UAdd, ast.USub)):
                operand = const_int(resolved.operand, resolved_scope, seen)
                if operand is not None:
                    return operand if isinstance(resolved.op, ast.UAdd) else -operand
            return None

        def resolve_sequence_elements(
            expr: ast.AST,
            scope: ast.AST,
            use_path: tuple[tuple[int, int, bool], ...],
            seen: set[tuple[ast.AST, str]] | None = None,
        ) -> tuple[list[tuple[ast.AST, ast.AST]], bool] | None:
            if seen is None:
                seen = set()
            container, container_scope, append_only, container_key = resolve_static_expr_meta(expr, scope, seen)
            if not isinstance(container, (ast.Tuple, ast.List)):
                return None
            if any(isinstance(elt, ast.Starred) for elt in container.elts):
                return None
            elts: list[tuple[ast.AST, ast.AST]] = [(elt, container_scope) for elt in container.elts]
            if not append_only:
                return elts, True
            exact_length = True
            if container_key is None or scope != container_scope or not use_path:
                return elts, False
            def_path = binding_path.get(container_key, ())
            for m_scope, m_key, m_kind, m_val, m_path, m_uncond in component_appends.get(container_key, ()):
                if (
                    m_scope != container_scope
                    or var_bindings.get(m_key) is None
                    or has_loop_since_def(def_path, m_path)
                ):
                    exact_length = False
                    break
                if is_strictly_after(m_path, use_path):
                    continue
                if not m_uncond or not dominates_before(m_path, use_path) or m_val is None:
                    exact_length = False
                    break
                if m_kind == "append":
                    elts.append((m_val, m_scope))
                else:
                    added = resolve_sequence_elements(m_val, m_scope, m_path, seen | {container_key})
                    if added is not None and added[1]:
                        elts.extend(added[0])
                    else:
                        exact_length = False
                        break
            return elts, exact_length

        def resolve_subscript_elements(
            expr: ast.Subscript, scope: ast.AST, seen: set[tuple[ast.AST, str]] | None = None
        ) -> list[tuple[ast.AST, ast.AST]] | None:
            seq = resolve_sequence_elements(expr.value, scope, node_path.get(expr, ()), seen)
            if seq is not None:
                elts, exact_length = seq
                if isinstance(expr.slice, ast.Slice):
                    lower = None if expr.slice.lower is None else const_int(expr.slice.lower, scope, seen)
                    upper = None if expr.slice.upper is None else const_int(expr.slice.upper, scope, seen)
                    step = None if expr.slice.step is None else const_int(expr.slice.step, scope, seen)
                    if (
                        (expr.slice.lower is not None and lower is None)
                        or (expr.slice.upper is not None and upper is None)
                        or (expr.slice.step is not None and (step is None or step == 0))
                    ):
                        return None
                    if not exact_length:
                        if (
                            (lower is not None and lower < 0)
                            or upper is None
                            or upper < 0
                            or upper > len(elts)
                            or (step is not None and step < 0)
                        ):
                            return None
                    return elts[slice(lower, upper, step)]
                idx = const_int(expr.slice, scope, seen)
                if idx is None:
                    return None
                if not exact_length:
                    if 0 <= idx < len(elts):
                        return [elts[idx]]
                    return None
                if -len(elts) <= idx < len(elts):
                    return [elts[idx]]
                return None
            container, container_scope, append_only, _ = resolve_static_expr_meta(expr.value, scope, seen)
            if isinstance(container, ast.Dict):
                if append_only or any(k is None for k in container.keys):
                    return None
                key_node, _ = resolve_static_expr(expr.slice, scope, seen)
                if not isinstance(key_node, ast.Constant):
                    return None
                matched: list[tuple[ast.AST, ast.AST]] = []
                for k, v in zip(container.keys, container.values):
                    if not isinstance(k, ast.Constant):
                        return None
                    if k.value == key_node.value and type(k.value) is type(key_node.value):
                        matched.append((v, container_scope))
                if len(matched) == 1:
                    return matched
                return None
            return None

        def resolve_mutation_keys(target_expr: ast.AST, scope: ast.AST) -> set[tuple[ast.AST, str]]:
            keys: set[tuple[ast.AST, str]] = set()
            if isinstance(target_expr, ast.Name):
                base_key = (resolve_binding_scope(target_expr.id, scope), target_expr.id)
                keys.update(alias_component(base_key))
                _, _, _, resolved_key = resolve_static_expr_meta(target_expr, scope)
                if resolved_key is not None:
                    keys.update(alias_component(resolved_key))
            elif isinstance(target_expr, ast.Subscript):
                _, _, _, resolved_key = resolve_static_expr_meta(target_expr, scope)
                if resolved_key is not None:
                    keys.update(alias_component(resolved_key))
                elif (root := root_subscript_name(target_expr)) is not None:
                    keys.update(alias_component((resolve_binding_scope(root, scope), root)))
            return keys

        def parent_keys_for_inline_aliases(keys: set[tuple[ast.AST, str]]) -> set[tuple[ast.AST, str]]:
            parents: set[tuple[ast.AST, str]] = set()
            for key in keys:
                parent_key = inline_container_parent.get(key)
                if parent_key is not None:
                    parents.update(alias_component(parent_key))
            return parents

        def unresolved_container_member_targets(
            target_expr: ast.AST, scope: ast.AST, target_keys: set[tuple[ast.AST, str]]
        ) -> set[tuple[ast.AST, str]]:
            parent_keys = parent_keys_for_inline_aliases(target_keys)
            if isinstance(target_expr, ast.Subscript):
                _, _, _, resolved_key = resolve_static_expr_meta(target_expr, scope)
                if resolved_key is None and (root := root_subscript_name(target_expr)) is not None:
                    parent_keys = parent_keys | alias_component((resolve_binding_scope(root, scope), root))
            if not parent_keys:
                return set()
            return possible_member_keys(parent_keys) - parent_keys

        def apply_append_event(
            m_scope: ast.AST,
            m_target: ast.AST,
            m_kind: str,
            m_val: ast.AST | None,
            m_path: tuple[tuple[int, int, bool], ...],
            m_uncond: bool,
        ):
            resolved, _, _, resolved_key = resolve_static_expr_meta(m_target, m_scope)
            target_keys = resolve_mutation_keys(m_target, m_scope)
            if isinstance(resolved, ast.List) and resolved_key is not None:
                if isinstance(m_target, ast.Name):
                    m_key = (resolve_binding_scope(m_target.id, m_scope), m_target.id)
                    add_alias_link(m_key, resolved_key)
                else:
                    m_key = resolved_key
                comp = target_keys | alias_component(resolved_key)
                append_only_keys.update(comp)
                entry = (m_scope, m_key, m_kind, m_val, m_path, m_uncond)
                for key in comp:
                    component_appends.setdefault(key, []).append(entry)
                for parent_key in parent_keys_for_inline_aliases(comp):
                    if parent_key in var_bindings:
                        var_bindings[parent_key] = None
            else:
                parent_keys = parent_keys_for_inline_aliases(target_keys)
                member_targets = unresolved_container_member_targets(m_target, m_scope, target_keys)
                direct_invalidate = target_keys | parent_keys
                for key in direct_invalidate:
                    append_only_keys.discard(key)
                    component_appends.pop(key, None)
                    if key in var_bindings:
                        var_bindings[key] = None
                handled_members: set[tuple[ast.AST, str]] = set()
                for member_key in member_targets - direct_invalidate:
                    if member_key in handled_members:
                        continue
                    m_resolved, _, _, m_resolved_key = resolve_static_expr_meta(
                        ast.Name(id=member_key[1], ctx=ast.Load()), member_key[0]
                    )
                    if isinstance(m_resolved, ast.List) and m_resolved_key is not None:
                        comp = alias_component(member_key) | alias_component(m_resolved_key)
                        handled_members.update(comp)
                        append_only_keys.update(comp)
                        entry = (m_scope, m_resolved_key, m_kind, m_val, m_path, False)
                        for key in comp:
                            component_appends.setdefault(key, []).append(entry)
                    else:
                        comp = alias_component(member_key)
                        handled_members.update(comp)
                        for key in comp:
                            append_only_keys.discard(key)
                            component_appends.pop(key, None)
                            if key in var_bindings:
                                var_bindings[key] = None

        preapplied_events: set[int] = set()
        for idx, event in enumerate(state_events):
            kind = event[0]
            if kind == "mutate":
                _, m_scope, m_target, m_path = event
                root_name = (
                    m_target.id
                    if isinstance(m_target, ast.Name)
                    else root_subscript_name(m_target)
                    if isinstance(m_target, ast.Subscript)
                    else None
                )
                if root_name is not None:
                    root_key = (resolve_binding_scope(root_name, m_scope), root_name)
                    if m_scope != root_key[0] or has_loop_since_def(binding_path.get(root_key, ()), m_path):
                        for key in alias_component(root_key):
                            append_only_keys.discard(key)
                            component_appends.pop(key, None)
                            if key in var_bindings:
                                var_bindings[key] = None
            elif kind == "append":
                _, m_scope, m_target, m_kind, m_val, m_path, m_uncond = event
                if isinstance(m_target, ast.Name):
                    m_key = (resolve_binding_scope(m_target.id, m_scope), m_target.id)
                    resolved, _, _, resolved_key = resolve_static_expr_meta(m_target, m_scope)
                    if (
                        isinstance(resolved, ast.List)
                        and resolved_key is not None
                        and (m_scope != resolved_key[0] or has_loop_since_def(binding_path.get(resolved_key, ()), m_path))
                    ):
                        apply_append_event(m_scope, m_target, m_kind, m_val, m_path, m_uncond)
                        preapplied_events.add(idx)

        for idx, event in enumerate(state_events):
            if idx in preapplied_events:
                continue
            kind = event[0]
            if kind == "assign":
                _, _, key, _ = event
                bound = var_bindings.get(key)
                if bound is None:
                    orig_bound = initial_var_bindings.get(key)
                    if (
                        isinstance(orig_bound, ast.Subscript)
                        and not isinstance(orig_bound.slice, ast.Slice)
                        and (root := root_subscript_name(orig_bound)) is not None
                    ):
                        inline_container_parent[key] = (resolve_binding_scope(root, key[0]), root)
                    continue
                _, _, _, resolved_key = resolve_static_expr_meta(bound, key[0], {key})
                if resolved_key is not None:
                    add_alias_link(key, resolved_key)
                    if isinstance(bound, ast.Subscript) and resolved_key[0] == key[0]:
                        var_bindings[key] = ast.Name(id=resolved_key[1], ctx=ast.Load())
                elif (
                    isinstance(bound, ast.Subscript)
                    and not isinstance(bound.slice, ast.Slice)
                    and (root := root_subscript_name(bound)) is not None
                ):
                    inline_container_parent[key] = (resolve_binding_scope(root, key[0]), root)
            elif kind == "unpack":
                _, u_scope, u_target, u_value, u_path = event
                seq = resolve_sequence_elements(u_value, u_scope, u_path)
                if seq is not None and seq[1] and len(seq[0]) == len(u_target.elts):
                    for t_elt, (v_elt, v_scope) in zip(u_target.elts, seq[0]):
                        if isinstance(t_elt, ast.Name):
                            t_key = (u_scope, t_elt.id)
                            if (
                                binding_assign_count.get(t_key) == 1
                                and var_bindings.get(t_key) is None
                                and v_scope == u_scope
                            ):
                                var_bindings[t_key] = v_elt
                            _, _, _, v_key = resolve_static_expr_meta(v_elt, v_scope)
                            if v_key is not None:
                                add_alias_link(t_key, v_key)
                else:
                    u_root = (
                        u_value.id
                        if isinstance(u_value, ast.Name)
                        else root_subscript_name(u_value)
                        if isinstance(u_value, ast.Subscript)
                        else None
                    )
                    if u_root is not None:
                        parent_key = (resolve_binding_scope(u_root, u_scope), u_root)
                        for name in target_names(u_target):
                            inline_container_parent[(u_scope, name)] = parent_key
            elif kind == "mutate":
                _, m_scope, m_target, _ = event
                target_keys = resolve_mutation_keys(m_target, m_scope)
                member_targets = unresolved_container_member_targets(m_target, m_scope, target_keys)
                for key in target_keys | parent_keys_for_inline_aliases(target_keys) | member_targets:
                    append_only_keys.discard(key)
                    component_appends.pop(key, None)
                    if key in var_bindings:
                        var_bindings[key] = None
            elif kind == "append":
                _, m_scope, m_target, m_kind, m_val, m_path, m_uncond = event
                apply_append_event(m_scope, m_target, m_kind, m_val, m_path, m_uncond)

        tainted_names: dict[ast.AST, set[str]] = {}
        tainted_attrs: set[str] = set()
        tainted_funcs: set[str] = set()
        fetch_head_tainted_scopes: set[ast.AST] = set()

        def is_tainted_git_cmd(elements: list[ast.AST], scope: ast.AST) -> bool:
            strings = [s for elt in elements if (s := str_value(elt)) is not None]
            if not any(s in DEVELOP_QUERY_GIT_SUBCOMMANDS for s in strings):
                return False
            return any(is_develop_expr(elt, scope) for elt in elements)

        def is_develop_expr(expr: ast.AST, scope: ast.AST) -> bool:
            text = str_value(expr)
            if text is not None:
                return is_develop_git_arg(text) or (text == "FETCH_HEAD" and scope in fetch_head_tainted_scopes)
            if isinstance(expr, ast.Name):
                cur: ast.AST | None = scope
                while cur is not None:
                    if expr.id in tainted_names.get(cur, ()):
                        return True
                    cur = parent_scope.get(cur)
                return False
            if isinstance(expr, ast.Attribute):
                if isinstance(expr.value, ast.Name) and expr.value.id in ("self", "cls") and expr.attr in tainted_attrs:
                    return True
                return is_develop_expr(expr.value, scope)
            if isinstance(expr, ast.Subscript):
                selected = resolve_subscript_elements(expr, scope)
                if selected is not None:
                    return any(is_develop_expr(elt, elt_scope) for elt, elt_scope in selected)
                return is_develop_expr(expr.value, scope)
            if isinstance(expr, ast.Starred):
                return is_develop_expr(expr.value, scope)
            if isinstance(expr, (ast.Tuple, ast.List, ast.Set)):
                if isinstance(expr, (ast.Tuple, ast.List)) and expr.elts and str_value(expr.elts[0]) == "git":
                    return is_tainted_git_cmd(list(expr.elts), scope)
                return any(is_develop_expr(elt, scope) for elt in expr.elts)
            if isinstance(expr, ast.Dict):
                return any(v is not None and is_develop_expr(v, scope) for v in expr.values)
            if isinstance(expr, ast.JoinedStr):
                joined_static = "".join(s for part in expr.values if (s := str_value(part)) is not None)
                if is_develop_git_arg(joined_static):
                    return True
                return any(
                    is_develop_expr(part.value if isinstance(part, ast.FormattedValue) else part, scope)
                    for part in expr.values
                )
            if isinstance(expr, ast.BinOp):
                return is_develop_expr(expr.left, scope) or is_develop_expr(expr.right, scope)
            if isinstance(expr, ast.IfExp):
                return is_develop_expr(expr.body, scope) or is_develop_expr(expr.orelse, scope)
            if isinstance(expr, (ast.ListComp, ast.SetComp, ast.GeneratorExp)):
                return any(is_develop_expr(gen.iter, scope) for gen in expr.generators) or is_develop_expr(
                    expr.elt, scope
                )
            if isinstance(expr, ast.Call):
                if isinstance(expr.func, ast.Name):
                    if expr.func.id in tainted_funcs:
                        return True
                    if expr.func.id == "git":
                        return is_tainted_git_cmd(list(expr.args), scope)
                    if expr.func.id in ("str", "next", "iter", "list", "tuple", "set"):
                        return any(is_develop_expr(arg, scope) for arg in expr.args)
                elif isinstance(expr.func, ast.Attribute):
                    if (
                        isinstance(expr.func.value, ast.Name)
                        and expr.func.value.id in ("self", "cls")
                        and expr.func.attr in tainted_funcs
                    ):
                        return True
                    if is_develop_expr(expr.func.value, scope):
                        return True
                    if expr.func.attr in ("run", "check_output", "check_call", "Popen"):
                        if expr.args and is_develop_expr(expr.args[0], scope):
                            return True
                        for kw in expr.keywords:
                            if kw.arg == "args" and is_develop_expr(kw.value, scope):
                                return True
                    if expr.func.attr in ("format", "join"):
                        return any(is_develop_expr(arg, scope) for arg in expr.args) or any(
                            is_develop_expr(kw.value, scope) for kw in expr.keywords
                        )
            return False

        def add_taint(scope: ast.AST, name: str) -> bool:
            bucket = tainted_names.setdefault(scope, set())
            if name not in bucket:
                bucket.add(name)
                return True
            return False

        def taint_target(scope: ast.AST, target: ast.AST) -> bool:
            changed = False
            for name in target_names(target):
                if add_taint(scope, name):
                    changed = True
                if isinstance(scope, ast.ClassDef) and name not in tainted_attrs:
                    tainted_attrs.add(name)
                    changed = True
            if (
                isinstance(target, ast.Attribute)
                and isinstance(target.value, ast.Name)
                and target.value.id in ("self", "cls")
                and target.attr not in tainted_attrs
            ):
                tainted_attrs.add(target.attr)
                changed = True
            return changed

        def taint_from_value(scope: ast.AST, target: ast.AST, value: ast.AST, value_scope: ast.AST) -> bool:
            if isinstance(target, (ast.Tuple, ast.List)) and not any(
                isinstance(elt, ast.Starred) for elt in target.elts
            ):
                seq = resolve_sequence_elements(value, value_scope, node_path.get(value, ()))
                if seq is not None and seq[1] and len(seq[0]) == len(target.elts):
                    changed_local = False
                    for t_elt, (v_elt, v_scope) in zip(target.elts, seq[0]):
                        if taint_from_value(scope, t_elt, v_elt, v_scope):
                            changed_local = True
                    return changed_local
            if is_develop_expr(value, value_scope):
                return taint_target(scope, target)
            return False

        changed = True
        while changed:
            changed = False
            for scope, elements in git_invocations:
                strings = [s for elt in elements if (s := str_value(elt)) is not None]
                if (
                    "fetch" in strings
                    and scope not in fetch_head_tainted_scopes
                    and any(is_develop_expr(elt, scope) for elt in elements)
                ):
                    fetch_head_tainted_scopes.add(scope)
                    changed = True
            for (scope, name), elements in git_var_elements.items():
                if is_tainted_git_cmd(elements, scope) and add_taint(scope, name):
                    changed = True
            for m_scope, m_target, m_val in container_mutations:
                if is_develop_expr(m_val, m_scope):
                    target_keys = resolve_mutation_keys(m_target, m_scope)
                    member_targets = unresolved_container_member_targets(m_target, m_scope, target_keys)
                    for target_scope, target_name in (
                        target_keys | parent_keys_for_inline_aliases(target_keys) | member_targets
                    ):
                        if add_taint(target_scope, target_name):
                            changed = True
                        if isinstance(target_scope, ast.ClassDef) and target_name not in tainted_attrs:
                            tainted_attrs.add(target_name)
                            changed = True
            for scope, node in flow_nodes:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    pos_args = list(node.args.posonlyargs) + list(node.args.args)
                    for arg, default in zip(
                        pos_args[len(pos_args) - len(node.args.defaults) :], node.args.defaults
                    ):
                        if is_develop_expr(default, parent_scope.get(node, tree)) and add_taint(node, arg.arg):
                            changed = True
                    for arg, default in zip(node.args.kwonlyargs, node.args.kw_defaults):
                        if (
                            default is not None
                            and is_develop_expr(default, parent_scope.get(node, tree))
                            and add_taint(node, arg.arg)
                        ):
                            changed = True
                elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
                    if is_develop_expr(node.iter, scope) and taint_target(scope, node.target):
                        changed = True
                elif isinstance(node, ast.Assign):
                    for target in node.targets:
                        if taint_from_value(scope, target, node.value, scope):
                            changed = True
                elif isinstance(node, ast.AnnAssign):
                    if node.value is not None and taint_from_value(scope, node.target, node.value, scope):
                        changed = True
                elif isinstance(node, ast.NamedExpr):
                    if taint_from_value(scope, node.target, node.value, scope):
                        changed = True
                elif isinstance(node, ast.Return):
                    if (
                        isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef))
                        and node.value is not None
                        and is_develop_expr(node.value, scope)
                        and scope.name not in tainted_funcs
                    ):
                        tainted_funcs.add(scope.name)
                        changed = True

        for scope, elements in git_invocations:
            strings = [s for elt in elements if (s := str_value(elt)) is not None]
            for subcmd in cls.REMOTE_GIT_SUBCOMMANDS:
                if subcmd in strings:
                    violations.add(f"git-remote-command:{subcmd}")
            is_query_cmd = any(s in DEVELOP_QUERY_GIT_SUBCOMMANDS for s in strings)
            feeds_develop = any(is_develop_expr(elt, scope) for elt in elements)
            if is_query_cmd and feeds_develop:
                violations.add("git-develop-ref-dependency")
            for subcmd in cls.HISTORY_FREEZE_GIT_SUBCOMMANDS:
                if subcmd in strings and feeds_develop:
                    violations.add(f"git-history-freeze:{subcmd}")
            if "remote" in strings and "get-url" in strings:
                violations.add("git-remote-command:remote")
            if "config" in strings and any(
                (t := str_value(elt)) is not None and is_sensitive_config_text(t) for elt in elements
            ):
                violations.add("git-http-config-read")
            for idx, elt in enumerate(elements[:-1]):
                if str_value(elt) == "-c" and is_risky_config_arg(elements[idx + 1]):
                    violations.add("git-config-argv-forwarding")

        return sorted(violations)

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
                "git-develop-ref-dependency",
                "git-http-config-read",
                "git-remote-command:clone",
                "git-remote-command:fetch",
                "git-remote-command:remote",
            ],
        )

        observed_develop_freeze_source = (
            "import subprocess\n"
            "def _resolve_local_develop_base(repo_root):\n"
            '    for candidate in ("refs/remotes/origin/develop", "refs/heads/develop", "develop"):\n'
            '        res = subprocess.run(["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", candidate])\n'
            "        if res.returncode == 0:\n"
            "            return res.stdout.strip()\n"
            "def _changed_ci_validator_modules(repo_root, target_ref='HEAD'):\n"
            "    base = _resolve_local_develop_base(repo_root)\n"
            '    subprocess.run(["git", "-C", str(repo_root), "merge-base", base, target_ref])\n'
            '    subprocess.run(["git", "-C", str(repo_root), "diff", "--name-only", base, "--", "tools/pc-ci/native.py"])\n'
        )
        self.assertEqual(
            self._remote_or_credential_leaks(observed_develop_freeze_source),
            [
                "git-develop-ref-dependency",
                "git-history-freeze:diff",
                "git-history-freeze:merge-base",
            ],
        )

        for label, bad_snippet, expected in (
            (
                "remote fetch",
                'subprocess.run(["git", "-C", repo, "fetch", "origin", "refs/heads/develop"])\n',
                ["git-develop-ref-dependency", "git-remote-command:fetch"],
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
            (
                "develop merge-base freeze",
                'subprocess.run(["git", "-C", repo, "merge-base", "develop", "HEAD"])\n',
                ["git-develop-ref-dependency", "git-history-freeze:merge-base"],
            ),
            (
                "validator path diff against develop",
                'subprocess.run(["git", "-C", repo, "diff", "--name-only", "develop", "--", "tools/pc-ci/native.py"])\n',
                ["git-develop-ref-dependency", "git-history-freeze:diff"],
            ),
            (
                "indirect develop ref resolution",
                'for ref in ("refs/remotes/origin/develop", "develop"):\n'
                '    subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", ref])\n',
                ["git-develop-ref-dependency"],
            ),
            (
                "local develop ref resolution without remote ref",
                'for ref in ("refs/heads/develop", "develop"):\n'
                '    subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", ref])\n',
                ["git-develop-ref-dependency"],
            ),
            (
                "validator digest pinning",
                f'PINNED = {{"tools/pc-ci/native.py": "{"a" * 64}"}}\n',
                ["validator-digest-freeze"],
            ),
            (
                "outbound urllib urlopen call",
                'import urllib.request\nurllib.request.urlopen("https://api.github.com/repos/owner/repo")\n',
                ["network-call:urllib.request.urlopen"],
            ),
            (
                "outbound http.client HTTPSConnection call",
                'import http.client\nhttp.client.HTTPSConnection("api.github.com")\n',
                ["network-call:http.client.HTTPSConnection"],
            ),
            (
                "outbound requests.get call",
                'import requests\nrequests.get("https://api.github.com/repos/owner/repo")\n',
                ["network-call:requests.get"],
            ),
            (
                "outbound socket.create_connection call",
                'import socket\nsocket.create_connection(("github.com", 443))\n',
                ["network-call:socket.create_connection"],
            ),
        ):
            with self.subTest(case=label):
                self.assertEqual(self._remote_or_credential_leaks(bad_snippet), expected)

        for label, legit_snippet in (
            (
                "local git rev-parse, merge-base, and diff without develop",
                "import subprocess\n"
                "def check_local(tmp_repo, base_sha, head_sha):\n"
                '    subprocess.run(["git", "-C", str(tmp_repo), "rev-parse", "--verify", "HEAD"])\n'
                '    subprocess.run(["git", "-C", str(tmp_repo), "merge-base", base_sha, head_sha])\n'
                '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", base_sha, head_sha, "--", "README.md"])\n',
            ),
            (
                "local git diff comparing two revisions of validator modules without develop",
                "import subprocess\n"
                "def compare_local_validators(tmp_repo, rev_a, rev_b):\n"
                '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", rev_a, rev_b, "--", "tools/pc-ci/native.py", "tools/pc-ci/enroll.py", "tools/pc-ci/postmerge.py"])\n',
            ),
            (
                "local git commit with benign static-key -c config",
                "import subprocess\n"
                "def init_repo(tmp_repo, email):\n"
                '    subprocess.run(["git", "-C", str(tmp_repo), "-c", "user.name=Test", "-c", f"user.email={email}", "commit", "-qm", "init"])\n',
            ),
            (
                "benign urllib.parse, urllib.error, and http.HTTPStatus imports",
                "from http import HTTPStatus\n"
                "from urllib.error import HTTPError, URLError\n"
                "from urllib.parse import quote, urlencode, urlparse\n"
                'url = urlparse("https://example.invalid/path?" + urlencode({"k": quote("v")}))\n'
                "status = HTTPStatus.OK\n",
            ),
            (
                "mocked http.client and urllib.request without outbound calls",
                "import http.client\n"
                "import urllib.request\n"
                "from unittest.mock import patch\n"
                'with patch.object(http.client, "HTTPSConnection"), patch.object(urllib.request, "urlopen"):\n'
                "    pass\n",
            ),
            (
                "loopback http.client and urllib calls",
                "import http.client\n"
                "import urllib.request\n"
                'http.client.HTTPConnection("127.0.0.1", 8080)\n'
                'urllib.request.urlopen(f"http://127.0.0.1:{port}/health")\n',
            ),
        ):
            with self.subTest(legit_case=label):
                self.assertEqual(self._remote_or_credential_leaks(legit_snippet), [])

        test_dir = pathlib.Path(__file__).resolve().parent
        for test_file in sorted(test_dir.glob("test_*.py")):
            with self.subTest(test_file=test_file.name):
                self.assertEqual(
                    self._remote_or_credential_leaks(test_file.read_text(encoding="utf-8")),
                    [],
                    f"{test_file.name} must not perform remote git queries, freeze files against develop, make outbound network calls, or copy HTTP config into process args",
                )

        postmerge_tree = ast.parse(pathlib.Path(__file__).resolve().read_text(encoding="utf-8"))
        imported_roots = {
            alias.name.split(".", 1)[0]
            for node in ast.walk(postmerge_tree)
            if isinstance(node, ast.Import)
            for alias in node.names
        } | {
            node.module.split(".", 1)[0]
            for node in ast.walk(postmerge_tree)
            if isinstance(node, ast.ImportFrom) and node.module
        }
        self.assertNotIn("subprocess", imported_roots)

    def test_local_validator_revision_diff_without_develop_is_allowed(self):
        local_validator_diff = (
            "import subprocess\n"
            "def compare_local_validators(tmp_repo, rev_a, rev_b):\n"
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", rev_a, rev_b, "--", "tools/pc-ci/native.py", "tools/pc-ci/enroll.py", "tools/pc-ci/postmerge.py"])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(local_validator_diff), [])

        develop_validator_diff = (
            "import subprocess\n"
            "def compare_validators_against_develop(tmp_repo):\n"
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", "develop", "--", "tools/pc-ci/native.py"])\n'
        )
        expected_develop_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]
        self.assertEqual(self._remote_or_credential_leaks(develop_validator_diff), expected_develop_violations)

    def test_local_git_comparison_ignores_unrelated_develop_branch_list(self):
        branch_list_without_local_ref = (
            "import subprocess\n"
            "def compare_with_branch_list(tmp_repo, rev_a, rev_b):\n"
            '    branches = ("develop", "main")\n'
            '    assert "develop" in branches\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "rev-parse", "--verify", rev_a])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "merge-base", rev_a, rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", rev_a, rev_b, "--", "tools/pc-ci/native.py"])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(branch_list_without_local_ref), [])

        branch_list_with_local_develop_ref = (
            "import subprocess\n"
            "def compare_with_local_develop_ref_list(tmp_repo, rev_a, rev_b):\n"
            '    local_refs = ("refs/heads/develop", "develop", "main")\n'
            '    assert "refs/heads/develop" in local_refs\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "rev-parse", "--verify", rev_a])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "merge-base", rev_a, rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", rev_a, rev_b, "--", "tools/pc-ci/native.py"])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(branch_list_with_local_develop_ref), [])

        branch_list_feeding_operations = (
            "import subprocess\n"
            "def compare_using_develop_list(tmp_repo, rev_b):\n"
            '    for ref in ("refs/heads/develop", "develop"):\n'
            '        res = subprocess.run(["git", "-C", str(tmp_repo), "rev-parse", "--verify", ref])\n'
            "        base = res.stdout.strip()\n"
            '        subprocess.run(["git", "-C", str(tmp_repo), "merge-base", base, rev_b])\n'
            '        subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", base, rev_b, "--", "tools/pc-ci/native.py"])\n'
        )
        expected_fed_violations = [
            "git-develop-ref-dependency",
            "git-history-freeze:diff",
            "git-history-freeze:merge-base",
        ]
        self.assertEqual(self._remote_or_credential_leaks(branch_list_feeding_operations), expected_fed_violations)

    def test_constant_index_selection_from_branch_list_allows_main_and_rejects_develop(self):
        main_from_list_const_idx = (
            "import subprocess\n"
            "def compare_main_from_list(tmp_repo, rev_b):\n"
            '    branches = ["develop", "main"]\n'
            '    target = branches[1]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "rev-parse", "--verify", branches[1]])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "merge-base", target, rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b, "--", "tools/pc-ci/native.py"])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", ("develop", "main")[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(main_from_list_const_idx), [])

        develop_from_same_list_const_idx = (
            "import subprocess\n"
            "def compare_develop_from_list(tmp_repo, rev_b):\n"
            '    branches = ["develop", "main"]\n'
            '    target = branches[0]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "rev-parse", "--verify", branches[0]])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "merge-base", target, rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-2], rev_b, "--", "tools/pc-ci/native.py"])\n'
        )
        expected_develop_list_violations = [
            "git-develop-ref-dependency",
            "git-history-freeze:diff",
            "git-history-freeze:merge-base",
        ]
        self.assertEqual(self._remote_or_credential_leaks(develop_from_same_list_const_idx), expected_develop_list_violations)

        develop_from_inline_tuple_idx = (
            "import subprocess\n"
            "def compare_inline_tuple_develop(tmp_repo, rev_b):\n"
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", ("develop", "main")[0], rev_b])\n'
        )
        expected_diff_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]
        self.assertEqual(self._remote_or_credential_leaks(develop_from_inline_tuple_idx), expected_diff_violations)

        dynamic_index_from_branch_list = (
            "import subprocess\n"
            "def compare_dynamic_idx(tmp_repo, idx, rev_b):\n"
            '    branches = ["develop", "main"]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[idx], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(dynamic_index_from_branch_list), expected_diff_violations)

        mutated_branch_list_const_idx = (
            "import subprocess\n"
            "def compare_mutated_list(tmp_repo, rev_b):\n"
            '    branches = ["develop", "main"]\n'
            "    branches.reverse()\n"
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(mutated_branch_list_const_idx), expected_diff_violations)

    def test_aliased_container_mutation_propagates_develop_taint_to_original_variable(self):
        expected_alias_diff_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]

        aliased_item_replace_develop = (
            "import subprocess\n"
            "def compare_aliased_replace(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias[0] = "develop"\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_item_replace_develop), expected_alias_diff_violations)

        chained_alias_replace_develop = (
            "import subprocess\n"
            "def compare_chained_alias_replace(tmp_repo, rev_b):\n"
            '    branches = alias = ["main"]\n'
            '    alias[0] = "develop"\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(chained_alias_replace_develop), expected_alias_diff_violations)

        aliased_augassign_preserves_main = (
            "import subprocess\n"
            "def compare_aliased_augassign_main(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias += ["develop"]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", alias[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_augassign_preserves_main), [])

        aliased_augassign_rejects_appended = (
            "import subprocess\n"
            "def compare_aliased_augassign_appended(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias += ["develop"]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_augassign_rejects_appended), expected_alias_diff_violations)

        aliased_augassign_rejects_negative_idx = (
            "import subprocess\n"
            "def compare_aliased_augassign_last(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias += ["develop"]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_augassign_rejects_negative_idx), expected_alias_diff_violations)

        aliased_append_preserves_main = (
            "import subprocess\n"
            "def compare_aliased_append_main(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", alias[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_append_preserves_main), [])

        aliased_append_rejects_appended = (
            "import subprocess\n"
            "def compare_aliased_append_appended(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_append_rejects_appended), expected_alias_diff_violations)

        aliased_append_rejects_negative_idx = (
            "import subprocess\n"
            "def compare_aliased_append_last(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_append_rejects_negative_idx), expected_alias_diff_violations)

        chained_alias_append_preserves_main = (
            "import subprocess\n"
            "def compare_chained_alias_append_main(tmp_repo, rev_b):\n"
            '    branches = alias = ["main"]\n'
            '    alias.extend(["develop"])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(chained_alias_append_preserves_main), [])

        chained_alias_append_rejects_appended = (
            "import subprocess\n"
            "def compare_chained_alias_append_appended(tmp_repo, rev_b):\n"
            '    branches = alias = ["main"]\n'
            '    alias.extend(["develop"])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(chained_alias_append_rejects_appended), expected_alias_diff_violations)

        aliased_benign_replace = (
            "import subprocess\n"
            "def compare_aliased_benign(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    alias = branches\n"
            '    alias[0] = "release"\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_benign_replace), [])

        unmutated_alias_selects_main = (
            "import subprocess\n"
            "def compare_unmutated_alias(tmp_repo, rev_b):\n"
            '    branches = ["develop", "main"]\n'
            "    alias = branches\n"
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", alias[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(unmutated_alias_selects_main), [])

    def test_aliased_append_tracks_known_elements_for_negative_indexing(self):
        expected_diff_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]

        aliased_append_main_negative_idx = (
            "import subprocess\n"
            "def compare_aliased_append_main_last(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", alias[-1], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_append_main_negative_idx), [])

        aliased_augassign_main_negative_idx = (
            "import subprocess\n"
            "def compare_aliased_augassign_main_last(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    alias += ["main"]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_augassign_main_negative_idx), [])

        aliased_extend_main_negative_idx = (
            "import subprocess\n"
            "def compare_aliased_extend_main_last(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    alias.extend(["main"])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_extend_main_negative_idx), [])

        aliased_append_main_rejects_develop_negative_idx = (
            "import subprocess\n"
            "def compare_aliased_append_develop_neg(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-2], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_append_main_rejects_develop_negative_idx), expected_diff_violations)

        aliased_append_main_rejects_develop_zero_idx = (
            "import subprocess\n"
            "def compare_aliased_append_develop_zero(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(aliased_append_main_rejects_develop_zero_idx), expected_diff_violations)

        conditional_aliased_append_main_rejects_negative_idx = (
            "import subprocess\n"
            "def compare_conditional_aliased_append(tmp_repo, cond, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            "    if cond:\n"
            '        alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_aliased_append_main_rejects_negative_idx), expected_diff_violations)

        read_before_aliased_append_main_rejects_negative_idx = (
            "import subprocess\n"
            "def compare_before_aliased_append(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
            '    alias.append("main")\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(read_before_aliased_append_main_rejects_negative_idx), expected_diff_violations)

        subsequent_aliased_append_develop_rejects_negative_idx = (
            "import subprocess\n"
            "def compare_after_second_append_develop(tmp_repo, rev_b):\n"
            '    branches = ["develop"]\n'
            "    alias = branches\n"
            '    alias.append("main")\n'
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(subsequent_aliased_append_develop_rejects_negative_idx), expected_diff_violations)

    def test_container_extracted_alias_mutation_propagates_to_resolved_list(self):
        expected_diff_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]

        extracted_alias_append_rejects_last = (
            "import subprocess\n"
            "def compare_extracted_alias_last(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            "    alias = groups[0]\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(extracted_alias_append_rejects_last), expected_diff_violations)

        extracted_alias_append_allows_main = (
            "import subprocess\n"
            "def compare_extracted_alias_main(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            "    alias = groups[0]\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", alias[0], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", groups[0][0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(extracted_alias_append_allows_main), [])

        extracted_alias_augassign_rejects_last = (
            "import subprocess\n"
            "def compare_extracted_alias_augassign_last(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            "    alias = groups[0]\n"
            '    alias += ["develop"]\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(extracted_alias_augassign_rejects_last), expected_diff_violations)

        extracted_alias_replace_rejects_first = (
            "import subprocess\n"
            "def compare_extracted_alias_replace_first(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            "    alias = groups[0]\n"
            '    alias[0] = "develop"\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(extracted_alias_replace_rejects_first), expected_diff_violations)

        unpacked_alias_append_rejects_last = (
            "import subprocess\n"
            "def compare_unpacked_alias_last(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            "    (alias,) = groups\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(unpacked_alias_append_rejects_last), expected_diff_violations)

        unpacked_alias_append_allows_main = (
            "import subprocess\n"
            "def compare_unpacked_alias_main(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            "    (alias,) = groups\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(unpacked_alias_append_allows_main), [])

        direct_subscript_append_rejects_last = (
            "import subprocess\n"
            "def compare_direct_subscript_last(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            '    groups[0].append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(direct_subscript_append_rejects_last), expected_diff_violations)

        direct_subscript_append_allows_main = (
            "import subprocess\n"
            "def compare_direct_subscript_main(tmp_repo, rev_b):\n"
            '    branches = ["main"]\n'
            "    groups = [branches]\n"
            '    groups[0].append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", branches[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(direct_subscript_append_allows_main), [])

    def test_container_alias_resolves_after_container_append(self):
        expected_diff_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]

        appended_second_list_rejects_develop_in_first = (
            "import subprocess\n"
            "def compare_first_after_group_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(appended_second_list_rejects_develop_in_first), expected_diff_violations)

        appended_second_list_allows_main_in_second = (
            "import subprocess\n"
            "def compare_second_after_group_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second[-1], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", alias[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(appended_second_list_allows_main_in_second), [])

        extended_second_list_rejects_develop_in_first = (
            "import subprocess\n"
            "def compare_first_after_group_extend(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["release"]\n'
            "    groups = [first]\n"
            "    groups.extend([second])\n"
            "    alias = groups[-1]\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(extended_second_list_rejects_develop_in_first), expected_diff_violations)

        augassign_second_list_allows_main_in_second = (
            "import subprocess\n"
            "def compare_second_after_group_augassign(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    groups += [second]\n"
            "    alias = groups[-1]\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(augassign_second_list_allows_main_in_second), [])

        unpacked_after_group_append_rejects_first_and_allows_second = (
            "import subprocess\n"
            "def compare_unpacked_after_group_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    groups.append(second)\n"
            "    first_alias, second_alias = groups\n"
            '    second_alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second[-1], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second_alias[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(unpacked_after_group_append_rejects_first_and_allows_second), [])

        unpacked_after_group_append_rejects_first = (
            "import subprocess\n"
            "def compare_unpacked_first_after_group_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    groups.append(second)\n"
            "    first_alias, second_alias = groups\n"
            '    second_alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(unpacked_after_group_append_rejects_first), expected_diff_violations)

        alias_assigned_before_group_append_mutates_first = (
            "import subprocess\n"
            "def compare_alias_before_group_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    alias = groups[-1]\n"
            "    groups.append(second)\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(alias_assigned_before_group_append_mutates_first), [])

        alias_assigned_before_group_append_preserves_second_develop = (
            "import subprocess\n"
            "def compare_second_unchanged_when_alias_before_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["develop"]\n'
            "    groups = [first]\n"
            "    alias = groups[-1]\n"
            "    groups.append(second)\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(alias_assigned_before_group_append_preserves_second_develop), expected_diff_violations)

        conditional_group_append_rejects_develop_in_first = (
            "import subprocess\n"
            "def compare_conditional_group_append(tmp_repo, cond, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["release"]\n'
            "    groups = [first]\n"
            "    if cond:\n"
            "        groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_group_append_rejects_develop_in_first), expected_diff_violations)

        loop_group_append_after_alias_rejects_develop_in_first = (
            "import subprocess\n"
            "def compare_loop_group_append(tmp_repo, rev_b):\n"
            '    first = ["develop"]\n'
            '    second = ["release"]\n'
            "    groups = [first]\n"
            "    for _ in range(2):\n"
            "        alias = groups[-1]\n"
            "        groups.append(second)\n"
            '    alias.append("main")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(loop_group_append_after_alias_rejects_develop_in_first), expected_diff_violations)

    def test_conditional_container_append_alias_mutation_propagates_to_possible_targets(self):
        expected_diff_violations = ["git-develop-ref-dependency", "git-history-freeze:diff"]

        conditional_append_alias_develop_rejects_first_last = (
            "import subprocess\n"
            "def compare_first_after_conditional_group_append(tmp_repo, cond, rev_b):\n"
            '    first = ["main"]\n'
            '    second = ["main"]\n'
            "    groups = [first]\n"
            "    if cond:\n"
            "        groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_append_alias_develop_rejects_first_last), expected_diff_violations)

        conditional_append_alias_develop_rejects_second_last = (
            "import subprocess\n"
            "def compare_second_after_conditional_group_append(tmp_repo, cond, rev_b):\n"
            '    first = ["main"]\n'
            '    second = ["main"]\n'
            "    groups = [first]\n"
            "    if cond:\n"
            "        groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_append_alias_develop_rejects_second_last), expected_diff_violations)

        conditional_append_alias_develop_allows_first_zero = (
            "import subprocess\n"
            "def compare_first_zero_after_conditional_group_append(tmp_repo, cond, rev_b):\n"
            '    first = ["main"]\n'
            '    second = ["main"]\n'
            "    groups = [first]\n"
            "    if cond:\n"
            "        groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[0], rev_b])\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", second[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_append_alias_develop_allows_first_zero), [])

        conditional_append_alias_replace_rejects_first_zero = (
            "import subprocess\n"
            "def compare_first_zero_after_conditional_group_replace(tmp_repo, cond, rev_b):\n"
            '    first = ["main"]\n'
            '    second = ["main"]\n'
            "    groups = [first]\n"
            "    if cond:\n"
            "        groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias[0] = "develop"\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[0], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_append_alias_replace_rejects_first_zero), expected_diff_violations)

        conditional_append_direct_subscript_develop_rejects_first_last = (
            "import subprocess\n"
            "def compare_first_after_conditional_direct_subscript(tmp_repo, cond, rev_b):\n"
            '    first = ["main"]\n'
            '    second = ["main"]\n'
            "    groups = [first]\n"
            "    if cond:\n"
            "        groups.append(second)\n"
            '    groups[-1].append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(conditional_append_direct_subscript_develop_rejects_first_last), expected_diff_violations)

        unconditional_append_alias_develop_allows_first_last = (
            "import subprocess\n"
            "def compare_first_after_unconditional_group_append(tmp_repo, rev_b):\n"
            '    first = ["main"]\n'
            '    second = ["main"]\n'
            "    groups = [first]\n"
            "    groups.append(second)\n"
            "    alias = groups[-1]\n"
            '    alias.append("develop")\n'
            '    subprocess.run(["git", "-C", str(tmp_repo), "diff", "--name-only", first[-1], rev_b])\n'
        )
        self.assertEqual(self._remote_or_credential_leaks(unconditional_append_alias_develop_allows_first_last), [])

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
