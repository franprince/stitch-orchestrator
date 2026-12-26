import ast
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

    def _refresh_request(self):
        branch = "stitch/import"
        self.pr["head"]["ref"] = self.run["head_branch"] = branch
        self.run["pull_requests"] = [dict(self.pr, base=dict(ref="develop", sha="d" * 40))]
        return dict(
            repo=self.repo,
            pr=13,
            head=self.head,
            base=self.base,
            branch=branch,
            id="c" * 64,
            refresh=self.run["id"],
            loop=True,
            workflow=enroll.WORKFLOW,
            jobs=enroll.VERIFY,
        )

    def test_process_loop_creates_label_without_description_and_touches_before_delete_post(self):
        refresh = self._refresh_request()
        self.pr["labels"] = [dict(name="stitch-ci")]
        home = pathlib.Path(self.home.name)
        receipt = home / "dispatched" / ("refresh-" + refresh["id"])
        events = []

        def fake_api(repo, path, data=None, method="GET"):
            self.assertEqual(repo, self.repo)
            if method == "GET":
                if path == "/labels?per_page=100":
                    return []
                return self.get(path)
            events.append((method, path, data, receipt.exists()))
            return {}

        directory = dict(projects=[self.repo], loopChecks=[refresh])
        with (patch.object(agent, "HOME", home),
              patch.object(agent, "api", fake_api),
              patch.object(agent, "queue", return_value=directory)):
            self.assertTrue(agent.process_loop(refresh))
            self.assertFalse(agent.process_loop(refresh))

        self.assertEqual(events, [
            ("POST", "/labels", {"name": "stitch-ci", "color": "2451a4"}, False),
            ("DELETE", "/issues/13/labels/stitch-ci", None, True),
            ("POST", "/issues/13/labels", {"labels": ["stitch-ci"]}, True),
        ])
        self.assertNotIn("description", events[0][2])

    def test_process_loop_rejects_unmergeable_pr_on_recheck(self):
        refresh = self._refresh_request()
        home = pathlib.Path(self.home.name)
        receipt = home / "dispatched" / ("refresh-" + refresh["id"])
        writes = []
        pr_fetches = 0

        def fake_api(repo, path, data=None, method="GET"):
            nonlocal pr_fetches
            self.assertEqual(repo, self.repo)
            if method == "GET":
                if path == "/labels?per_page=100":
                    return [dict(name="stitch-ci")]
                if path == "/pulls/13":
                    pr_fetches += 1
                    return self.pr if pr_fetches == 1 else dict(self.pr, mergeable=False)
                return self.get(path)
            writes.append((method, path, data))
            return {}

        directory = dict(projects=[self.repo], loopChecks=[refresh])
        with (patch.object(agent, "HOME", home),
              patch.object(agent, "api", fake_api),
              patch.object(agent, "queue", return_value=directory)):
            self.assertFalse(agent.process_loop(refresh))

        self.assertEqual(pr_fetches, 2)
        self.assertFalse(receipt.exists())
        self.assertEqual(writes, [])

    def _api_path_markers(self, expr, bindings):
        markers = set()
        for sub in ast.walk(expr):
            if isinstance(sub, ast.Constant) and isinstance(sub.value, str):
                value = sub.value
                for marker in ("/pulls/", "/branches/", "/actions/runs?", "/contents/"):
                    if marker in value:
                        markers.add(marker)
                if value == "/labels" or value.startswith("/labels?"):
                    markers.add("/labels")
            elif isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load) and sub.id in bindings:
                markers.update(bindings[sub.id])
        return markers

    def _is_dispatched_path(self, expr, dispatched_vars):
        if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Div):
            for side in (expr.left, expr.right):
                if (isinstance(side, ast.Constant) and side.value == "dispatched") or (
                    isinstance(side, ast.Name) and side.id in dispatched_vars
                ):
                    return True
                if self._is_dispatched_path(side, dispatched_vars):
                    return True
        if isinstance(expr, ast.Call):
            callee = expr.func
            name = callee.attr if isinstance(callee, ast.Attribute) else (
                callee.id if isinstance(callee, ast.Name) else None
            )
            if name in ("joinpath", "join"):
                for arg in expr.args:
                    if (isinstance(arg, ast.Constant) and arg.value == "dispatched") or (
                        isinstance(arg, ast.Name) and arg.id in dispatched_vars
                    ):
                        return True
        return isinstance(expr, ast.Name) and expr.id in dispatched_vars

    def _param_names(self, func_def):
        args = func_def.args
        names = {p.arg for p in args.posonlyargs} | {p.arg for p in args.args} | {p.arg for p in args.kwonlyargs}
        if args.vararg is not None:
            names.add(args.vararg.arg)
        if args.kwarg is not None:
            names.add(args.kwarg.arg)
        return names

    def _global_fetchers(self, func_def):
        return set() if "api" in self._param_names(func_def) else {"api"}

    def _scope_nodes(self, node):
        stack = list(node.body) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else [node.body]
        nodes = []
        while stack:
            cur = stack.pop()
            nodes.append(cur)
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
                stack.extend(cur.decorator_list)
                stack.extend(cur.args.defaults)
                stack.extend(d for d in cur.args.kw_defaults if d is not None)
            elif isinstance(cur, ast.Lambda):
                stack.extend(cur.args.defaults)
                stack.extend(d for d in cur.args.kw_defaults if d is not None)
            else:
                stack.extend(ast.iter_child_nodes(cur))
        return nodes

    def _is_fetcher_expr(self, expr, fetchers):
        if isinstance(expr, ast.Name) and expr.id in fetchers:
            return True
        if isinstance(expr, ast.Lambda):
            inner_fetchers = fetchers - self._param_names(expr)
            for _, scope_nodes, _, _, local_fetchers, _, _, _ in self._iter_function_scopes(expr, inner_fetchers):
                if any(
                    isinstance(sub, ast.Call) and isinstance(sub.func, ast.Name) and sub.func.id in local_fetchers
                    for sub in scope_nodes
                ):
                    return True
        return False

    def _default_fetcher_params(self, func_def, default_fetchers):
        bound = set()
        positional = list(func_def.args.posonlyargs) + list(func_def.args.args)
        defaults = func_def.args.defaults
        if defaults:
            for param, default in zip(positional[-len(defaults):], defaults):
                if self._is_fetcher_expr(default, default_fetchers):
                    bound.add(param.arg)
        for param, default in zip(func_def.args.kwonlyargs, func_def.args.kw_defaults):
            if default is not None and self._is_fetcher_expr(default, default_fetchers):
                bound.add(param.arg)
        return bound

    def _bound_fetcher_params(self, call, callee_def, caller_fetchers, default_fetchers=None):
        if default_fetchers is None:
            default_fetchers = {"api"}
        bound = set()
        supplied = set()
        positional = list(callee_def.args.posonlyargs) + list(callee_def.args.args)
        for index, arg in enumerate(call.args):
            if isinstance(arg, ast.Starred):
                break
            if index < len(positional):
                param_name = positional[index].arg
                supplied.add(param_name)
                if self._is_fetcher_expr(arg, caller_fetchers):
                    bound.add(param_name)
        kw_params = {p.arg for p in callee_def.args.args} | {p.arg for p in callee_def.args.kwonlyargs}
        for kw in call.keywords:
            if kw.arg in kw_params:
                supplied.add(kw.arg)
                if self._is_fetcher_expr(kw.value, caller_fetchers):
                    bound.add(kw.arg)
        defaults = callee_def.args.defaults
        if defaults:
            for param, default in zip(positional[-len(defaults):], defaults):
                if param.arg not in supplied and self._is_fetcher_expr(default, default_fetchers):
                    bound.add(param.arg)
        for param, default in zip(callee_def.args.kwonlyargs, callee_def.args.kw_defaults):
            if param.arg not in supplied and default is not None and self._is_fetcher_expr(default, default_fetchers):
                bound.add(param.arg)
        return bound

    def _local_bindings(
        self,
        scope_node,
        scope_nodes,
        fetchers,
        outer_paths=None,
        outer_dispatched=None,
        outer_funcs=None,
        outer_private_funcs=None,
        module_private_funcs=None,
    ):
        path_bindings = {k: set(v) for k, v in (outer_paths or {}).items()}
        dispatched_vars = set(outer_dispatched or ())
        local_fetchers = set(fetchers)
        local_funcs = {k: set(v) for k, v in (outer_funcs or {}).items()}
        local_private_funcs = {k: set(v) for k, v in (outer_private_funcs or {}).items()}
        own_funcs = {}
        assignments = []
        assigned_names = set()
        global_names = set()
        nonlocal_names = set()
        assigned_lambdas = set()
        alias_rhs_ids = set()
        for sub in scope_nodes:
            if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                own_funcs.setdefault(sub.name, set()).add(sub)
                assigned_names.add(sub.name)
            elif isinstance(sub, ast.Global):
                global_names.update(sub.names)
            elif isinstance(sub, ast.Nonlocal):
                nonlocal_names.update(sub.names)
            elif isinstance(sub, ast.Assign):
                all_names = all(isinstance(target, ast.Name) for target in sub.targets)
                for target in sub.targets:
                    if isinstance(target, ast.Name):
                        assignments.append((target.id, sub.value, all_names))
                        assigned_names.add(target.id)
            elif isinstance(sub, ast.AnnAssign) and isinstance(sub.target, ast.Name) and sub.value is not None:
                assignments.append((sub.target.id, sub.value, True))
                assigned_names.add(sub.target.id)
            elif isinstance(sub, ast.NamedExpr) and isinstance(sub.target, ast.Name):
                assignments.append((sub.target.id, sub.value, False))
                assigned_names.add(sub.target.id)
        params = self._param_names(scope_node)
        shadowed = assigned_names - params - global_names - nonlocal_names
        local_fetchers -= shadowed
        for shadowed_name in shadowed:
            path_bindings.pop(shadowed_name, None)
            local_funcs.pop(shadowed_name, None)
            local_private_funcs.pop(shadowed_name, None)
        for param_name in params:
            local_private_funcs.pop(param_name, None)
        dispatched_vars -= shadowed
        if "api" in global_names and "api" not in params:
            local_fetchers.add("api")
        if module_private_funcs:
            for name in global_names - params:
                if name in module_private_funcs:
                    local_private_funcs[name] = set(module_private_funcs[name])
        for fn_name, fn_nodes in own_funcs.items():
            local_funcs.setdefault(fn_name, set()).update(fn_nodes)
        changed = True
        while changed:
            changed = False
            for name, value, is_pure_alias in assignments:
                markers = self._api_path_markers(value, path_bindings)
                if markers and not markers.issubset(path_bindings.get(name, set())):
                    path_bindings.setdefault(name, set()).update(markers)
                    changed = True
                if name not in dispatched_vars and self._is_dispatched_path(value, dispatched_vars):
                    dispatched_vars.add(name)
                    changed = True
                if name not in local_fetchers and self._is_fetcher_expr(value, local_fetchers):
                    local_fetchers.add(name)
                    changed = True
                if isinstance(value, ast.Lambda):
                    assigned_lambdas.add(id(value))
                    if value not in local_funcs.get(name, set()):
                        local_funcs.setdefault(name, set()).add(value)
                        changed = True
                elif isinstance(value, ast.Name):
                    if value.id in local_funcs:
                        if is_pure_alias:
                            alias_rhs_ids.add(id(value))
                        if not local_funcs[value.id].issubset(local_funcs.get(name, set())):
                            local_funcs.setdefault(name, set()).update(local_funcs[value.id])
                            changed = True
                    if value.id in local_private_funcs:
                        if is_pure_alias:
                            alias_rhs_ids.add(id(value))
                        if not local_private_funcs[value.id].issubset(local_private_funcs.get(name, set())):
                            local_private_funcs.setdefault(name, set()).update(local_private_funcs[value.id])
                            changed = True
        return (
            path_bindings,
            dispatched_vars,
            local_fetchers,
            local_funcs,
            local_private_funcs,
            assigned_lambdas,
            alias_rhs_ids,
        )

    def _iter_function_scopes(self, root_node, initial_fetchers, module_private_funcs=None):
        seen = {}
        pending = []
        def_envs = {}
        called_funcs = set()
        escaped_funcs = set()

        def enqueue(fn_node, fetchers, paths, dispatched, funcs, private_funcs):
            key = id(fn_node)
            if key not in seen:
                seen[key] = (
                    set(fetchers),
                    {k: set(v) for k, v in paths.items()},
                    set(dispatched),
                    {k: set(v) for k, v in funcs.items()},
                    {k: set(v) for k, v in private_funcs.items()},
                )
                pending.append(fn_node)
                return
            cur_fetchers, cur_paths, cur_dispatched, cur_funcs, cur_private_funcs = seen[key]
            updated = False
            if not fetchers.issubset(cur_fetchers):
                cur_fetchers.update(fetchers)
                updated = True
            for k, v in paths.items():
                if not v.issubset(cur_paths.get(k, set())):
                    cur_paths.setdefault(k, set()).update(v)
                    updated = True
            if not dispatched.issubset(cur_dispatched):
                cur_dispatched.update(dispatched)
                updated = True
            for k, v in funcs.items():
                if not v.issubset(cur_funcs.get(k, set())):
                    cur_funcs.setdefault(k, set()).update(v)
                    updated = True
            for k, v in private_funcs.items():
                if not v.issubset(cur_private_funcs.get(k, set())):
                    cur_private_funcs.setdefault(k, set()).update(v)
                    updated = True
            if updated:
                pending.append(fn_node)

        def record_def_env(sub, fetchers, paths, dispatched, funcs, private_funcs):
            key = id(sub)
            if key not in def_envs:
                def_envs[key] = (
                    sub,
                    set(fetchers),
                    {k: set(v) for k, v in paths.items()},
                    set(dispatched),
                    {k: set(v) for k, v in funcs.items()},
                    {k: set(v) for k, v in private_funcs.items()},
                )
                return
            _, cur_fetchers, cur_paths, cur_dispatched, cur_funcs, cur_private_funcs = def_envs[key]
            cur_fetchers.update(fetchers)
            for k, v in paths.items():
                cur_paths.setdefault(k, set()).update(v)
            cur_dispatched.update(dispatched)
            for k, v in funcs.items():
                cur_funcs.setdefault(k, set()).update(v)
            for k, v in private_funcs.items():
                cur_private_funcs.setdefault(k, set()).update(v)

        def enqueue_with_defaults(fn_id):
            sub, def_fetchers, def_paths, def_dispatched, def_funcs, def_private_funcs = def_envs[fn_id]
            nested_params = self._param_names(sub)
            default_bound = self._default_fetcher_params(sub, def_fetchers)
            enqueue(
                sub,
                (def_fetchers - nested_params) | default_bound,
                {k: set(v) for k, v in def_paths.items() if k not in nested_params},
                def_dispatched - nested_params,
                {k: set(v) for k, v in def_funcs.items() if k not in nested_params},
                {k: set(v) for k, v in def_private_funcs.items() if k not in nested_params},
            )

        enqueue(root_node, set(initial_fetchers), {}, set(), {}, module_private_funcs or {})
        while pending:
            scope_node = pending.pop()
            scope_fetchers, scope_paths, scope_dispatched, scope_funcs, scope_private_funcs = seen[id(scope_node)]
            scope_nodes = self._scope_nodes(scope_node)
            (
                path_bindings,
                dispatched_vars,
                local_fetchers,
                local_funcs,
                local_private_funcs,
                assigned_lambdas,
                alias_rhs_ids,
            ) = self._local_bindings(
                scope_node,
                scope_nodes,
                scope_fetchers,
                scope_paths,
                scope_dispatched,
                scope_funcs,
                scope_private_funcs,
                module_private_funcs,
            )
            for sub in scope_nodes:
                if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                    record_def_env(
                        sub,
                        local_fetchers,
                        path_bindings,
                        dispatched_vars,
                        local_funcs,
                        local_private_funcs,
                    )
            yield (
                scope_node,
                scope_nodes,
                path_bindings,
                dispatched_vars,
                local_fetchers,
                local_funcs,
                local_private_funcs,
                alias_rhs_ids,
            )
            direct_lambda_calls = set()
            call_func_names = set()
            for sub in scope_nodes:
                if isinstance(sub, ast.Call):
                    if isinstance(sub.func, ast.Lambda):
                        nested = sub.func
                        direct_lambda_calls.add(id(nested))
                        called_funcs.add(id(nested))
                        (
                            _,
                            def_fetchers,
                            def_paths,
                            def_dispatched,
                            def_funcs,
                            def_private_funcs,
                        ) = def_envs[id(nested)]
                        bound = self._bound_fetcher_params(sub, nested, local_fetchers, default_fetchers=def_fetchers)
                        nested_params = self._param_names(nested)
                        enqueue(
                            nested,
                            (def_fetchers - nested_params) | bound,
                            {k: set(v) for k, v in def_paths.items() if k not in nested_params},
                            def_dispatched - nested_params,
                            {k: set(v) for k, v in def_funcs.items() if k not in nested_params},
                            {k: set(v) for k, v in def_private_funcs.items() if k not in nested_params},
                        )
                    elif isinstance(sub.func, ast.Name) and sub.func.id in local_funcs:
                        call_func_names.add(id(sub.func))
                        for nested in local_funcs[sub.func.id]:
                            called_funcs.add(id(nested))
                            (
                                _,
                                def_fetchers,
                                def_paths,
                                def_dispatched,
                                def_funcs,
                                def_private_funcs,
                            ) = def_envs[id(nested)]
                            bound = self._bound_fetcher_params(
                                sub, nested, local_fetchers, default_fetchers=def_fetchers
                            )
                            nested_params = self._param_names(nested)
                            enqueue(
                                nested,
                                (def_fetchers - nested_params) | bound,
                                {k: set(v) for k, v in def_paths.items() if k not in nested_params},
                                def_dispatched - nested_params,
                                {k: set(v) for k, v in def_funcs.items() if k not in nested_params},
                                {k: set(v) for k, v in def_private_funcs.items() if k not in nested_params},
                            )
            for sub in scope_nodes:
                if (isinstance(sub, ast.Name)
                        and isinstance(sub.ctx, ast.Load)
                        and sub.id in local_funcs
                        and id(sub) not in call_func_names
                        and id(sub) not in alias_rhs_ids):
                    for nested in local_funcs[sub.id]:
                        escaped_funcs.add(id(nested))
                elif (isinstance(sub, ast.Lambda)
                        and id(sub) not in direct_lambda_calls
                        and id(sub) not in assigned_lambdas):
                    escaped_funcs.add(id(sub))
            if not pending:
                for fn_id in list(escaped_funcs):
                    if fn_id in def_envs:
                        enqueue_with_defaults(fn_id)
            if not pending:
                for fn_id in list(def_envs):
                    if fn_id not in called_funcs:
                        enqueue_with_defaults(fn_id)

    def _is_extracted_ci_control_helper(self, node, fetchers):
        for _, scope_nodes, path_bindings, dispatched_vars, local_fetchers, _, _, _ in self._iter_function_scopes(
            node, fetchers
        ):
            for sub in scope_nodes:
                if isinstance(sub, ast.Call):
                    if isinstance(sub.func, ast.Name) and sub.func.id in local_fetchers:
                        call_args = list(sub.args) + [kw.value for kw in sub.keywords]
                        if any(self._api_path_markers(arg, path_bindings) for arg in call_args):
                            return True
                    if self._is_dispatched_path(sub, dispatched_vars):
                        return True
                    if (isinstance(sub.func, ast.Attribute)
                            and sub.func.attr in ("mkdir", "touch", "exists")
                            and self._is_dispatched_path(sub.func.value, dispatched_vars)):
                        return True
                elif isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.Div):
                    if self._is_dispatched_path(sub, dispatched_vars):
                        return True
        return False

    def _extracted_ci_control_helpers(self, source):
        tree = ast.parse(source)
        defs = {
            node.name: node for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
        private_defs = {name for name in defs if name.startswith("_")}
        module_private_funcs = {name: {name} for name in private_defs}
        module_assignments = []
        for stmt in tree.body:
            if isinstance(stmt, ast.Assign):
                for target in stmt.targets:
                    if isinstance(target, ast.Name):
                        module_assignments.append((target.id, stmt.value))
            elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
                module_assignments.append((stmt.target.id, stmt.value))
        changed = True
        while changed:
            changed = False
            for target_name, value in module_assignments:
                if isinstance(value, ast.Name) and value.id in module_private_funcs:
                    if not module_private_funcs[value.id].issubset(module_private_funcs.get(target_name, set())):
                        module_private_funcs.setdefault(target_name, set()).update(module_private_funcs[value.id])
                        changed = True
        controls = {
            "decide": {"api", "get"},
            "process": {"api"},
            "loop_check": {"api", "get"},
            "process_loop": {"api"},
        }
        extracted = {}
        for name, initial_fetchers in controls.items():
            self.assertIn(name, defs)
            seen_fetchers = {}
            pending = [(defs[name], set(initial_fetchers))]
            while pending:
                current_node, current_fetchers = pending.pop()
                for (
                    _,
                    scope_nodes,
                    _,
                    _,
                    local_fetchers,
                    _,
                    local_private_funcs,
                    alias_rhs_ids,
                ) in self._iter_function_scopes(
                    current_node, current_fetchers, module_private_funcs
                ):
                    call_func_names = set()
                    for sub in scope_nodes:
                        if (isinstance(sub, ast.Call)
                                and isinstance(sub.func, ast.Name)
                                and sub.func.id in local_private_funcs):
                            call_func_names.add(id(sub.func))
                            for callee in local_private_funcs[sub.func.id]:
                                callee_def = defs[callee]
                                bound = self._global_fetchers(callee_def) | self._bound_fetcher_params(
                                    sub, callee_def, local_fetchers
                                )
                                if callee not in seen_fetchers or not bound.issubset(seen_fetchers[callee]):
                                    seen_fetchers.setdefault(callee, set()).update(bound)
                                    pending.append((callee_def, set(seen_fetchers[callee])))
                    for sub in scope_nodes:
                        if (isinstance(sub, ast.Name)
                                and isinstance(sub.ctx, ast.Load)
                                and id(sub) not in call_func_names
                                and id(sub) not in alias_rhs_ids
                                and sub.id in local_private_funcs):
                            for callee in local_private_funcs[sub.id]:
                                callee_def = defs[callee]
                                default_fetchers = self._global_fetchers(callee_def) | self._default_fetcher_params(
                                    callee_def, {"api"}
                                )
                                if callee not in seen_fetchers or not default_fetchers.issubset(seen_fetchers[callee]):
                                    seen_fetchers.setdefault(callee, set()).update(default_fetchers)
                                    pending.append((callee_def, set(seen_fetchers[callee])))
            used = sorted(
                helper for helper, helper_fetchers in seen_fetchers.items()
                if self._is_extracted_ci_control_helper(defs[helper], helper_fetchers)
            )
            if used:
                extracted[name] = used
        return extracted

    def test_agent_keeps_ci_trust_and_dispatch_controls_inline(self):
        source = (agent.HOME / "agent.py").read_text(encoding="utf-8")
        self.assertEqual(self._extracted_ci_control_helpers(source), {})

        self.assertIn('    repo = q["repo"]\n', source)
        with_invoked_private = (
            source.replace('    repo = q["repo"]\n', '    repo = _unrelated_helper(q["repo"])\n', 1)
            + "\n\ndef _unrelated_helper(value):\n    return value\n"
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_invoked_private), {})

        with_logging_private = (
            source.replace('    repo = q["repo"]\n', '    repo = _log_route(q)\n', 1)
            + '\n\ndef _log_route(q):\n'
              '    """Record the /pulls/ and /actions/runs? API path for diagnostics."""\n'
              '    print("/pulls/%d" % q["pr"], "/contents/", "/labels?per_page=100", "dispatched")\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_logging_private), {})

        default_api_helper = (
            '\n\ndef _trace_route(q, fetch=api):\n'
            '    fetch("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        with_positional_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_route(q, print)\n', 1)
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_positional_override), {})

        with_keyword_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_route(q, fetch=print)\n', 1)
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_keyword_override), {})

        with_default_api_call = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_route(q)\n', 1)
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_default_api_call), {"decide": ["_trace_route"]})

        kwonly_default_api_helper = (
            '\n\ndef _trace_route_kw(q, *, fetch=api):\n'
            '    fetch("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        with_kwonly_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_route_kw(q, fetch=print)\n', 1)
            + kwonly_default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_kwonly_override), {})

        with_kwonly_default_call = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_route_kw(q)\n', 1)
            + kwonly_default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_kwonly_default_call), {"decide": ["_trace_route_kw"]})

        shadowed_api_helper = (
            '\n\ndef _trace_shadow_api(q, api=api):\n'
            '    api("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        with_shadowed_positional_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_shadow_api(q, print)\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_shadowed_positional_override), {})

        with_shadowed_keyword_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_shadow_api(q, api=print)\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_shadowed_keyword_override), {})

        with_shadowed_default_call = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_shadow_api(q)\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(
            self._extracted_ci_control_helpers(with_shadowed_default_call),
            {"decide": ["_trace_shadow_api"]},
        )

        shadowed_kwonly_api_helper = (
            '\n\ndef _trace_shadow_api_kw(q, *, api=api):\n'
            '    api("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        with_shadowed_kwonly_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_shadow_api_kw(q, api=print)\n', 1)
            + shadowed_kwonly_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(with_shadowed_kwonly_override), {})

        with_shadowed_kwonly_default_call = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_shadow_api_kw(q)\n', 1)
            + shadowed_kwonly_api_helper
        )
        self.assertEqual(
            self._extracted_ci_control_helpers(with_shadowed_kwonly_default_call),
            {"decide": ["_trace_shadow_api_kw"]},
        )

        nested_def_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_api(q)\n', 1)
            + '\n\ndef _trace_nested_api(q):\n'
              '    def _record(api=api):\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    _record(print)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_def_override), {})

        nested_def_kw_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_api_kw(q)\n', 1)
            + '\n\ndef _trace_nested_api_kw(q):\n'
              '    def _record(*, api=api):\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    _record(api=print)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_def_kw_override), {})

        nested_def_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_api_default(q)\n', 1)
            + '\n\ndef _trace_nested_api_default(q):\n'
              '    def _record(api=api):\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    _record()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_def_default), {"decide": ["_trace_nested_api_default"]})

        nested_lambda_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_lambda_api(q)\n', 1)
            + '\n\ndef _trace_lambda_api(q):\n'
              '    (lambda api=api: api("/pulls/%d" % q["pr"]))(print)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_lambda_override), {})

        nested_lambda_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_lambda_api_default(q)\n', 1)
            + '\n\ndef _trace_lambda_api_default(q):\n'
              '    (lambda api=api: api("/pulls/%d" % q["pr"]))()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_lambda_default), {"decide": ["_trace_lambda_api_default"]})

        assigned_lambda_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_assigned_lambda(q)\n', 1)
            + '\n\ndef _trace_assigned_lambda(q):\n'
              '    record = lambda api=api: api("/pulls/%d" % q["pr"])\n'
              '    record(print)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(assigned_lambda_override), {})

        assigned_lambda_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_assigned_lambda_default(q)\n', 1)
            + '\n\ndef _trace_assigned_lambda_default(q):\n'
              '    record = lambda api=api: api("/pulls/%d" % q["pr"])\n'
              '    record()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(assigned_lambda_default), {"decide": ["_trace_assigned_lambda_default"]})

        caller_lambda_override = (
            source.replace('    repo = q["repo"]\n', '    repo = (lambda api=api: _trace_shadow_api(q, api))(print)\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(caller_lambda_override), {})

        caller_lambda_default = (
            source.replace('    repo = q["repo"]\n', '    repo = (lambda api=api: _trace_shadow_api(q, api))()\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(caller_lambda_default), {"decide": ["_trace_shadow_api"]})

        sibling_def_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_sibling_api(q)\n', 1)
            + '\n\ndef _trace_sibling_api(q):\n'
              '    def _record(api=api):\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    def _run():\n'
              '        _record(print)\n'
              '    _run()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(sibling_def_override), {})

        sibling_def_kw_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_sibling_api_kw(q)\n', 1)
            + '\n\ndef _trace_sibling_api_kw(q):\n'
              '    def _record(*, api=api):\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    def _run():\n'
              '        _record(api=print)\n'
              '    _run()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(sibling_def_kw_override), {})

        sibling_def_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_sibling_api_default(q)\n', 1)
            + '\n\ndef _trace_sibling_api_default(q):\n'
              '    def _record(api=api):\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    def _run():\n'
              '        _record()\n'
              '    _run()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(sibling_def_default), {"decide": ["_trace_sibling_api_default"]})

        sibling_def_shadowed_caller_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_sibling_shadowed_caller(q)\n', 1)
            + '\n\ndef _trace_sibling_shadowed_caller(q):\n'
              '    def _record(fetch=api):\n'
              '        fetch("/pulls/%d" % q["pr"])\n'
              '    def _run(api):\n'
              '        _record()\n'
              '    _run(print)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(sibling_def_shadowed_caller_default), {"decide": ["_trace_sibling_shadowed_caller"]})

        sibling_lambda_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_sibling_lambda(q)\n', 1)
            + '\n\ndef _trace_sibling_lambda(q):\n'
              '    record = lambda api=api: api("/pulls/%d" % q["pr"])\n'
              '    def _run():\n'
              '        record(print)\n'
              '    _run()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(sibling_lambda_override), {})

        sibling_lambda_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_sibling_lambda_default(q)\n', 1)
            + '\n\ndef _trace_sibling_lambda_default(q):\n'
              '    record = lambda api=api: api("/pulls/%d" % q["pr"])\n'
              '    def _run():\n'
              '        record()\n'
              '    _run()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(sibling_lambda_default), {"decide": ["_trace_sibling_lambda_default"]})

        local_alias_override = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_route\n    repo = tracer(q, print)\n', 1)
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_alias_override), {})

        local_alias_kw_override = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_route\n    repo = tracer(q, fetch=print)\n', 1)
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_alias_kw_override), {})

        local_alias_default = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_route\n    repo = tracer(q)\n', 1)
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_alias_default), {"decide": ["_trace_route"]})

        shadow_alias_override = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_shadow_api\n    repo = tracer(q, print)\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(shadow_alias_override), {})

        shadow_alias_default = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_shadow_api\n    repo = tracer(q)\n', 1)
            + shadowed_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(shadow_alias_default), {"decide": ["_trace_shadow_api"]})

        chained_alias_override = (
            source.replace(
                '    repo = q["repo"]\n',
                '    first = _trace_route\n    second = first\n    repo = second(q, print)\n',
                1,
            )
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(chained_alias_override), {})

        chained_alias_default = (
            source.replace(
                '    repo = q["repo"]\n',
                '    first = _trace_route\n    second = first\n    repo = second(q)\n',
                1,
            )
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(chained_alias_default), {"decide": ["_trace_route"]})

        nested_alias_override = (
            source.replace(
                '    repo = q["repo"]\n',
                '    tracer = _trace_route\n    def _run():\n        return tracer(q, print)\n    repo = _run()\n',
                1,
            )
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_alias_override), {})

        nested_alias_default = (
            source.replace(
                '    repo = q["repo"]\n',
                '    tracer = _trace_route\n    def _run():\n        return tracer(q)\n    repo = _run()\n',
                1,
            )
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_alias_default), {"decide": ["_trace_route"]})

        module_alias_override = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_alias(q, print)\n', 1)
            + default_api_helper
            + '\n_trace_alias = _trace_route\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(module_alias_override), {})

        module_alias_default = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_alias(q)\n', 1)
            + default_api_helper
            + '\n_trace_alias = _trace_route\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(module_alias_default), {"decide": ["_trace_route"]})

        escaped_alias = (
            source.replace(
                '    repo = q["repo"]\n',
                '    tracer = _trace_route\n    callbacks = [tracer]\n    repo = q["repo"]\n',
                1,
            )
            + default_api_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(escaped_alias), {"decide": ["_trace_route"]})

        custom_fetch_helper = (
            '\n\ndef _trace_custom(q, fetch):\n'
            '    fetch("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        custom_alias_override = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_custom\n    repo = tracer(q, print)\n', 1)
            + custom_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(custom_alias_override), {})

        custom_alias_fetcher = (
            source.replace('    repo = q["repo"]\n', '    tracer = _trace_custom\n    repo = tracer(q, get)\n', 1)
            + custom_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(custom_alias_fetcher), {"decide": ["_trace_custom"]})

        regressed = (
            'def _verified_pr(q, base, get):\n    return get("/pulls/%d" % q["pr"]) and get("/branches/" + base)\n'
            'def _workflow_runs(get, head, workflow):\n    return get("/actions/runs?" + head)\n'
            'def _trusted_managed_workflow(q, get, original=None):\n    return get("/contents/" + q["head"])\n'
            'def _receipt_path(name):\n    return HOME / "dispatched" / name\n'
            'def _ensure_label(repo, name, description=None):\n    return api(repo, "/labels?per_page=100")\n'
            "def decide(q, get):\n"
            "    return _verified_pr(q, 'develop', get) and _workflow_runs(get, q['head'], q['workflow']) "
            "and _trusted_managed_workflow(q, get)\n"
            "def process(q, eligible=None):\n"
            "    return _receipt_path('1-1') and _ensure_label(q['repo'], 'stitch-ci-pc')\n"
            "def loop_check(request, get):\n"
            "    return _verified_pr(request, 'develop', get) and _trusted_managed_workflow(request, get) "
            "and _workflow_runs(get, request['head'], 'wf')\n"
            "def process_loop(request):\n"
            "    return _receipt_path('refresh-1') and _ensure_label(request['repo'], 'stitch-ci')\n"
        )
        self.assertEqual(
            self._extracted_ci_control_helpers(regressed),
            {
                "decide": ["_trusted_managed_workflow", "_verified_pr", "_workflow_runs"],
                "process": ["_ensure_label", "_receipt_path"],
                "loop_check": ["_trusted_managed_workflow", "_verified_pr", "_workflow_runs"],
                "process_loop": ["_ensure_label", "_receipt_path"],
            },
        )

    def test_decide_and_loop_check_preserve_managed_route_equivalence(self):
        # 1. Setup route in decide(): trusts owner actor without fetching workflow from base,
        #    while loop_check() rejects setup requests up front.
        self.run["conclusion"] = "failure"
        self.job.update(runner_id=0, runner_name="", steps=[], conclusion="failure")
        setup_q = dict(
            repo=self.repo,
            pr=13,
            head=self.head,
            base=self.base,
            branch=enroll.SETUP,
            setup=True,
            run=76,
            attempt=1,
            checkIds=[88],
            workflow=enroll.WORKFLOW,
            jobs=enroll.VERIFY,
        )
        base_workflow_path = "/contents/" + enroll.WORKFLOW + "?ref=" + self.base
        head_workflow_path = "/contents/" + enroll.WORKFLOW + "?ref=" + self.head
        saved_base_workflow = self.data.pop(base_workflow_path)
        try:
            self.assertEqual(agent.decide(setup_q, self.get), "label")
            with patch.dict(self.run, {"actor": dict(login="other")}):
                self.assertIsNone(agent.decide(setup_q, self.get))
            with patch.dict(self.data[head_workflow_path], {"content": "ZmFrZQ=="}):
                self.assertIsNone(agent.decide(setup_q, self.get))
        finally:
            self.data[base_workflow_path] = saved_base_workflow

        # 2. Managed loop route in decide() vs loop_check(): both require pinned workflow digest
        #    and matching base workflow SHA, and preserve their API ordering and head_branch filtering.
        branch = "stitch/import"
        self.pr["head"]["ref"] = self.run["head_branch"] = branch
        self.pr["labels"] = []
        loop_decide_q = dict(
            repo=self.repo,
            pr=13,
            head=self.head,
            base=self.base,
            branch=branch,
            loop=True,
            run=76,
            attempt=1,
            checkIds=[88],
            workflow=enroll.WORKFLOW,
            jobs=enroll.VERIFY,
        )
        decide_seen = []
        self.assertEqual(
            agent.decide(loop_decide_q, lambda p: (decide_seen.append(p), self.get(p))[1]),
            "label",
        )
        self.assertLess(
            next(i for i, p in enumerate(decide_seen) if p.startswith("/actions/runs?")),
            next(i for i, p in enumerate(decide_seen) if p.startswith("/contents/")),
        )

        # Unrelated branch run with higher ID is ignored by decide() (head_branch filter),
        # while loop_check() inspects all runs for head_sha on WORKFLOW.
        other_branch_run = dict(self.run, id=78, head_branch="other/branch", status="completed")
        self.runs.append(other_branch_run)
        try:
            self.assertEqual(agent.decide(loop_decide_q, self.get), "label")
            refresh_q = self._refresh_request()
            loop_seen = []
            self.assertIsNone(
                agent.loop_check(refresh_q, lambda p: (loop_seen.append(p), self.get(p))[1])
            )
            self.assertLess(
                next(i for i, p in enumerate(loop_seen) if p.startswith("/contents/")),
                next(i for i, p in enumerate(loop_seen) if p.startswith("/actions/runs?")),
            )
        finally:
            self.runs.pop()

        refresh_q = self._refresh_request()
        self.assertEqual(agent.loop_check(refresh_q, self.get), "refresh")
        self.assertIsNone(agent.loop_check(dict(refresh_q, setup=True), self.get))
        with patch.dict(self.data[base_workflow_path], {"sha": "different"}):
            self.assertIsNone(agent.decide(loop_decide_q, self.get))
            self.assertIsNone(agent.loop_check(refresh_q, self.get))
        with patch.dict(self.data[head_workflow_path], {"content": "ZmFrZQ=="}):
            self.assertIsNone(agent.decide(loop_decide_q, self.get))
            self.assertIsNone(agent.loop_check(refresh_q, self.get))
