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

    def _make_env(self, paths=None, dispatched=None, fetchers=None, funcs=None, private_funcs=None):
        return {
            "paths": {k: set(v) for k, v in (paths or {}).items()},
            "dispatched": set(dispatched or ()),
            "fetchers": set(fetchers or ()),
            "funcs": {k: set(v) for k, v in (funcs or {}).items()},
            "private_funcs": {k: set(v) for k, v in (private_funcs or {}).items()},
        }

    def _copy_env(self, env):
        return self._make_env(
            env["paths"], env["dispatched"], env["fetchers"], env["funcs"], env["private_funcs"]
        )

    def _merge_env_into(self, target, source):
        changed = False
        for key in ("paths", "funcs", "private_funcs"):
            for name, vals in source[key].items():
                if not vals.issubset(target[key].get(name, set())):
                    target[key].setdefault(name, set()).update(vals)
                    changed = True
        for key in ("dispatched", "fetchers"):
            if not source[key].issubset(target[key]):
                target[key].update(source[key])
                changed = True
        return changed

    def _join_env(self, env_a, env_b):
        joined = self._copy_env(env_a)
        self._merge_env_into(joined, env_b)
        return joined

    def _clear_env_name(self, env, name):
        env["paths"].pop(name, None)
        env["dispatched"].discard(name)
        env["fetchers"].discard(name)
        env["funcs"].pop(name, None)
        env["private_funcs"].pop(name, None)

    def _filter_env(self, env, exclude_names):
        filtered = self._copy_env(env)
        for name in exclude_names:
            self._clear_env_name(filtered, name)
        return filtered

    def _assign_target_names(self, target):
        names = set()
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                names.update(self._assign_target_names(elt))
        elif isinstance(target, ast.Starred):
            names.update(self._assign_target_names(target.value))
        return names

    def _pattern_names(self, pattern):
        names = set()
        if hasattr(ast, "MatchAs") and isinstance(pattern, ast.MatchAs):
            if pattern.name:
                names.add(pattern.name)
            if pattern.pattern is not None:
                names.update(self._pattern_names(pattern.pattern))
        elif hasattr(ast, "MatchStar") and isinstance(pattern, ast.MatchStar):
            if pattern.name:
                names.add(pattern.name)
        elif hasattr(ast, "MatchMapping") and isinstance(pattern, ast.MatchMapping):
            if pattern.rest:
                names.add(pattern.rest)
            for sub in pattern.patterns:
                names.update(self._pattern_names(sub))
        elif hasattr(ast, "MatchSequence") and isinstance(pattern, ast.MatchSequence):
            for sub in pattern.patterns:
                names.update(self._pattern_names(sub))
        elif hasattr(ast, "MatchClass") and isinstance(pattern, ast.MatchClass):
            for sub in pattern.patterns:
                names.update(self._pattern_names(sub))
            for sub in pattern.kwd_patterns:
                names.update(self._pattern_names(sub))
        elif hasattr(ast, "MatchOr") and isinstance(pattern, ast.MatchOr):
            for sub in pattern.patterns:
                names.update(self._pattern_names(sub))
        return names

    def _scope_assigned_names(self, scope_node):
        assigned_names = set()
        global_names = set()
        nonlocal_names = set()
        stack = list(scope_node.body) if isinstance(scope_node, (ast.FunctionDef, ast.AsyncFunctionDef)) else [scope_node.body]
        while stack:
            cur = stack.pop()
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
                assigned_names.add(cur.name)
                stack.extend(cur.decorator_list)
                stack.extend(cur.args.defaults)
                stack.extend(d for d in cur.args.kw_defaults if d is not None)
                continue
            if isinstance(cur, ast.Lambda):
                stack.extend(cur.args.defaults)
                stack.extend(d for d in cur.args.kw_defaults if d is not None)
                continue
            if isinstance(cur, ast.ClassDef):
                assigned_names.add(cur.name)
                stack.extend(cur.decorator_list)
                stack.extend(cur.bases)
                stack.extend(kw.value for kw in cur.keywords)
                continue
            if isinstance(cur, ast.Global):
                global_names.update(cur.names)
            elif isinstance(cur, ast.Nonlocal):
                nonlocal_names.update(cur.names)
            elif isinstance(cur, ast.Assign):
                for target in cur.targets:
                    assigned_names.update(self._assign_target_names(target))
            elif isinstance(cur, (ast.AnnAssign, ast.AugAssign)):
                assigned_names.update(self._assign_target_names(cur.target))
            elif isinstance(cur, ast.NamedExpr) and isinstance(cur.target, ast.Name):
                assigned_names.add(cur.target.id)
            elif isinstance(cur, (ast.For, ast.AsyncFor)):
                assigned_names.update(self._assign_target_names(cur.target))
            elif isinstance(cur, (ast.With, ast.AsyncWith)):
                for item in cur.items:
                    if item.optional_vars is not None:
                        assigned_names.update(self._assign_target_names(item.optional_vars))
            elif isinstance(cur, ast.ExceptHandler):
                if cur.name:
                    assigned_names.add(cur.name)
            elif isinstance(cur, (ast.Import, ast.ImportFrom)):
                for alias in cur.names:
                    assigned_names.add(alias.asname or alias.name.split(".")[0])
            elif isinstance(cur, ast.Delete):
                for target in cur.targets:
                    assigned_names.update(self._assign_target_names(target))
            elif hasattr(ast, "match_case") and isinstance(cur, ast.match_case):
                assigned_names.update(self._pattern_names(cur.pattern))
            stack.extend(ast.iter_child_nodes(cur))
        return assigned_names, global_names, nonlocal_names

    def _eval_binding(self, value, env):
        markers = self._api_path_markers(value, env["paths"])
        is_dispatched = self._is_dispatched_path(value, env["dispatched"])
        is_fetcher = self._is_fetcher_expr(value, env["fetchers"])
        if isinstance(value, ast.Lambda):
            funcs = {value}
            private_funcs = set()
        elif isinstance(value, ast.Name):
            funcs = set(env["funcs"].get(value.id, ()))
            private_funcs = set(env["private_funcs"].get(value.id, ()))
        else:
            funcs = set()
            private_funcs = set()
        return markers, is_dispatched, is_fetcher, funcs, private_funcs

    def _set_env_binding(self, env, name, binding):
        markers, is_dispatched, is_fetcher, funcs, private_funcs = binding
        if markers:
            env["paths"][name] = set(markers)
        else:
            env["paths"].pop(name, None)
        if is_dispatched:
            env["dispatched"].add(name)
        else:
            env["dispatched"].discard(name)
        if is_fetcher:
            env["fetchers"].add(name)
        else:
            env["fetchers"].discard(name)
        if funcs:
            env["funcs"][name] = set(funcs)
        else:
            env["funcs"].pop(name, None)
        if private_funcs:
            env["private_funcs"][name] = set(private_funcs)
        else:
            env["private_funcs"].pop(name, None)

    def _is_fetcher_expr(self, expr, fetchers):
        if isinstance(expr, ast.Name) and expr.id in fetchers:
            return True
        if isinstance(expr, ast.NamedExpr):
            return self._is_fetcher_expr(expr.value, fetchers)
        if isinstance(expr, ast.Lambda):
            inner_fetchers = fetchers - self._param_names(expr)
            for event in self._iter_function_events(expr, inner_fetchers):
                if event[0] == "call" and event[3]["is_fetcher"]:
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

    def _bound_fetcher_params(
        self,
        call,
        callee_def,
        caller_fetchers,
        default_fetchers=None,
        arg_fetchers=None,
        kw_fetchers=None,
    ):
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
                is_fetcher = (
                    arg_fetchers[index]
                    if arg_fetchers is not None
                    else self._is_fetcher_expr(arg, caller_fetchers)
                )
                if is_fetcher:
                    bound.add(param_name)
        kw_params = {p.arg for p in callee_def.args.args} | {p.arg for p in callee_def.args.kwonlyargs}
        for index, kw in enumerate(call.keywords):
            if kw.arg in kw_params:
                supplied.add(kw.arg)
                is_fetcher = (
                    kw_fetchers[index]
                    if kw_fetchers is not None
                    else self._is_fetcher_expr(kw.value, caller_fetchers)
                )
                if is_fetcher:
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

    def _default_path_params(self, func_def, default_paths):
        bound = {}
        positional = list(func_def.args.posonlyargs) + list(func_def.args.args)
        defaults = func_def.args.defaults
        if defaults:
            for param, default in zip(positional[-len(defaults):], defaults):
                markers = self._api_path_markers(default, default_paths)
                if markers:
                    bound[param.arg] = markers
        for param, default in zip(func_def.args.kwonlyargs, func_def.args.kw_defaults):
            if default is not None:
                markers = self._api_path_markers(default, default_paths)
                if markers:
                    bound[param.arg] = markers
        return bound

    def _bound_path_params(
        self,
        call,
        callee_def,
        caller_paths,
        default_paths=None,
        arg_paths=None,
        kw_paths=None,
    ):
        if default_paths is None:
            default_paths = {}
        bound = {}
        supplied = set()
        positional = list(callee_def.args.posonlyargs) + list(callee_def.args.args)
        seen_starred = False
        for index, arg in enumerate(call.args):
            markers = (
                set(arg_paths[index])
                if arg_paths is not None
                else self._api_path_markers(arg, caller_paths)
            )
            if isinstance(arg, ast.Starred):
                seen_starred = True
                if callee_def.args.vararg is not None and markers:
                    bound.setdefault(callee_def.args.vararg.arg, set()).update(markers)
                continue
            if not seen_starred and index < len(positional):
                param_name = positional[index].arg
                supplied.add(param_name)
                if markers:
                    bound.setdefault(param_name, set()).update(markers)
            elif callee_def.args.vararg is not None and markers:
                bound.setdefault(callee_def.args.vararg.arg, set()).update(markers)
        kw_params = {p.arg for p in callee_def.args.args} | {p.arg for p in callee_def.args.kwonlyargs}
        for index, kw in enumerate(call.keywords):
            markers = (
                set(kw_paths[index])
                if kw_paths is not None
                else self._api_path_markers(kw.value, caller_paths)
            )
            if kw.arg in kw_params:
                supplied.add(kw.arg)
                if markers:
                    bound.setdefault(kw.arg, set()).update(markers)
            elif callee_def.args.kwarg is not None and markers:
                bound.setdefault(callee_def.args.kwarg.arg, set()).update(markers)
        defaults = callee_def.args.defaults
        if defaults:
            for param, default in zip(positional[-len(defaults):], defaults):
                if param.arg not in supplied:
                    markers = self._api_path_markers(default, default_paths)
                    if markers:
                        bound.setdefault(param.arg, set()).update(markers)
        for param, default in zip(callee_def.args.kwonlyargs, callee_def.args.kw_defaults):
            if param.arg not in supplied and default is not None:
                markers = self._api_path_markers(default, default_paths)
                if markers:
                    bound.setdefault(param.arg, set()).update(markers)
        return bound

    def _iter_function_events(self, root_node, initial_fetchers, module_private_funcs=None, initial_paths=None):
        seen = {}
        seen_ancestors = {}
        pending = []
        def_info = {}
        escaped_envs = {}
        scope_exit_envs = {}

        def enqueue(fn_node, env, ancestors):
            key = id(fn_node)
            if key not in seen:
                seen[key] = self._copy_env(env)
                seen_ancestors[key] = {k: self._copy_env(v) for k, v in ancestors.items()}
                pending.append(fn_node)
                return
            updated = self._merge_env_into(seen[key], env)
            cur_anc = seen_ancestors[key]
            for anc_id, anc_env in ancestors.items():
                if anc_id not in cur_anc:
                    cur_anc[anc_id] = self._copy_env(anc_env)
                    updated = True
                elif self._merge_env_into(cur_anc[anc_id], anc_env):
                    updated = True
            if updated:
                pending.append(fn_node)

        def record_def(fn_node, env, parent_id):
            key = id(fn_node)
            if key not in def_info:
                def_info[key] = (fn_node, self._copy_env(env), parent_id)
            else:
                self._merge_env_into(def_info[key][1], env)

        def record_escape(fn_node, env, scope_id, ancestors):
            key = id(fn_node)
            if key not in def_info:
                return
            _, def_env, parent_id = def_info[key]
            parent_env = env if parent_id == scope_id else ancestors.get(parent_id, def_env)
            if key not in escaped_envs:
                escaped_envs[key] = (self._copy_env(parent_env), {k: self._copy_env(v) for k, v in ancestors.items()})
            else:
                self._merge_env_into(escaped_envs[key][0], parent_env)
                for anc_id, anc_env in ancestors.items():
                    if anc_id not in escaped_envs[key][1]:
                        escaped_envs[key][1][anc_id] = self._copy_env(anc_env)
                    else:
                        self._merge_env_into(escaped_envs[key][1][anc_id], anc_env)

        enqueue(
            root_node,
            self._make_env(
                paths=initial_paths,
                fetchers=initial_fetchers,
                private_funcs=module_private_funcs or {},
            ),
            {},
        )
        while pending:
            scope_node = pending.pop()
            scope_id = id(scope_node)
            ancestors = seen_ancestors[scope_id]
            env = self._copy_env(seen[scope_id])
            assigned_names, global_names, nonlocal_names = self._scope_assigned_names(scope_node)
            params = self._param_names(scope_node)
            shadowed = assigned_names - params - global_names - nonlocal_names
            for shadowed_name in shadowed:
                self._clear_env_name(env, shadowed_name)
            for param_name in params:
                env["private_funcs"].pop(param_name, None)
            if "api" in global_names and "api" not in params:
                env["fetchers"].add("api")
            if module_private_funcs:
                for name in global_names - params:
                    if name in module_private_funcs:
                        env["private_funcs"][name] = set(module_private_funcs[name])

            events = []

            def enqueue_nested_call(call_node, nested, call_env, arg_fetchers, kw_fetchers, arg_paths, kw_paths):
                if id(nested) not in def_info:
                    return
                _, def_default_env, parent_id = def_info[id(nested)]
                parent_live_env = call_env if parent_id == scope_id else ancestors.get(parent_id, def_default_env)
                bound = self._bound_fetcher_params(
                    call_node,
                    nested,
                    call_env["fetchers"],
                    default_fetchers=def_default_env["fetchers"],
                    arg_fetchers=arg_fetchers,
                    kw_fetchers=kw_fetchers,
                )
                bound_paths = self._bound_path_params(
                    call_node,
                    nested,
                    call_env["paths"],
                    default_paths=def_default_env["paths"],
                    arg_paths=arg_paths,
                    kw_paths=kw_paths,
                )
                nested_params = self._param_names(nested)
                nested_env = self._filter_env(parent_live_env, nested_params)
                nested_env["fetchers"].update(bound)
                for param_name, markers in bound_paths.items():
                    nested_env["paths"].setdefault(param_name, set()).update(markers)
                nested_ancestors = {k: self._copy_env(v) for k, v in ancestors.items()}
                nested_ancestors[scope_id] = self._copy_env(call_env)
                enqueue(nested, nested_env, nested_ancestors)

            def eval_target_subexprs(target, cur_env):
                if isinstance(target, (ast.Tuple, ast.List)):
                    for elt in target.elts:
                        eval_target_subexprs(elt, cur_env)
                elif isinstance(target, ast.Starred):
                    eval_target_subexprs(target.value, cur_env)
                elif isinstance(target, ast.Attribute):
                    eval_expr(target.value, cur_env)
                elif isinstance(target, ast.Subscript):
                    eval_expr(target.value, cur_env)
                    eval_expr(target.slice, cur_env)

            def eval_expr(expr, cur_env, pure_alias_rhs=False):
                if expr is None:
                    return
                if isinstance(expr, ast.NamedExpr):
                    eval_expr(expr.value, cur_env, pure_alias_rhs=pure_alias_rhs)
                    if isinstance(expr.target, ast.Name):
                        self._set_env_binding(cur_env, expr.target.id, self._eval_binding(expr.value, cur_env))
                    return
                if isinstance(expr, ast.Call):
                    if isinstance(expr.func, ast.Lambda):
                        for default in expr.func.args.defaults:
                            eval_expr(default, cur_env)
                        for default in expr.func.args.kw_defaults:
                            eval_expr(default, cur_env)
                        record_def(expr.func, cur_env, scope_id)
                        callee_is_fetcher = False
                        callee_funcs = {expr.func}
                        callee_private_funcs = set()
                        callee_dispatched = False
                    elif isinstance(expr.func, ast.Name):
                        callee_is_fetcher = expr.func.id in cur_env["fetchers"]
                        callee_funcs = set(cur_env["funcs"].get(expr.func.id, ()))
                        callee_private_funcs = set(cur_env["private_funcs"].get(expr.func.id, ()))
                        callee_dispatched = False
                    elif isinstance(expr.func, ast.NamedExpr) and isinstance(expr.func.target, ast.Name):
                        eval_expr(expr.func, cur_env, pure_alias_rhs=True)
                        target_id = expr.func.target.id
                        callee_is_fetcher = target_id in cur_env["fetchers"]
                        callee_funcs = set(cur_env["funcs"].get(target_id, ()))
                        callee_private_funcs = set(cur_env["private_funcs"].get(target_id, ()))
                        callee_dispatched = False
                    else:
                        eval_expr(expr.func, cur_env)
                        callee_is_fetcher = False
                        callee_funcs = set()
                        callee_private_funcs = set()
                        callee_dispatched = (
                            isinstance(expr.func, ast.Attribute)
                            and expr.func.attr in ("mkdir", "touch", "exists")
                            and self._is_dispatched_path(expr.func.value, cur_env["dispatched"])
                        )
                    arg_fetchers = []
                    kw_fetchers = []
                    arg_paths = []
                    kw_paths = []
                    has_api_path_arg = False
                    dispatched_join_arg = False
                    join_call = (
                        isinstance(expr.func, ast.Attribute) and expr.func.attr in ("joinpath", "join")
                    ) or (
                        isinstance(expr.func, ast.Name) and expr.func.id in ("joinpath", "join")
                    )
                    for arg in expr.args:
                        eval_expr(arg, cur_env)
                        arg_fetchers.append(self._is_fetcher_expr(arg, cur_env["fetchers"]))
                        markers = self._api_path_markers(arg, cur_env["paths"])
                        arg_paths.append(markers)
                        if markers:
                            has_api_path_arg = True
                        if join_call and (
                            (isinstance(arg, ast.Constant) and arg.value == "dispatched")
                            or (isinstance(arg, ast.Name) and arg.id in cur_env["dispatched"])
                        ):
                            dispatched_join_arg = True
                    for kw in expr.keywords:
                        eval_expr(kw.value, cur_env)
                        kw_fetchers.append(self._is_fetcher_expr(kw.value, cur_env["fetchers"]))
                        markers = self._api_path_markers(kw.value, cur_env["paths"])
                        kw_paths.append(markers)
                        if markers:
                            has_api_path_arg = True
                    call_env = self._copy_env(cur_env)
                    events.append((
                        "call",
                        expr,
                        call_env,
                        {
                            "is_fetcher": callee_is_fetcher,
                            "private_funcs": callee_private_funcs,
                            "dispatched": callee_dispatched or dispatched_join_arg,
                            "arg_fetchers": arg_fetchers,
                            "kw_fetchers": kw_fetchers,
                            "arg_paths": arg_paths,
                            "kw_paths": kw_paths,
                            "has_api_path_arg": has_api_path_arg,
                        },
                    ))
                    for nested in callee_funcs:
                        enqueue_nested_call(expr, nested, call_env, arg_fetchers, kw_fetchers, arg_paths, kw_paths)
                    return
                if isinstance(expr, ast.Lambda):
                    for default in expr.args.defaults:
                        eval_expr(default, cur_env)
                    for default in expr.args.kw_defaults:
                        eval_expr(default, cur_env)
                    record_def(expr, cur_env, scope_id)
                    if not pure_alias_rhs:
                        record_escape(expr, cur_env, scope_id, ancestors)
                    return
                if isinstance(expr, ast.Name) and isinstance(expr.ctx, ast.Load):
                    if not pure_alias_rhs:
                        for nested in cur_env["funcs"].get(expr.id, ()):
                            record_escape(nested, cur_env, scope_id, ancestors)
                        if expr.id in cur_env["private_funcs"]:
                            events.append(("escape_private", expr, set(cur_env["private_funcs"][expr.id])))
                    return
                if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Div):
                    eval_expr(expr.left, cur_env)
                    eval_expr(expr.right, cur_env)
                    events.append(("div", expr, self._copy_env(cur_env)))
                    return
                if isinstance(expr, ast.IfExp):
                    eval_expr(expr.test, cur_env, pure_alias_rhs=True)
                    env_a = self._copy_env(cur_env)
                    env_b = self._copy_env(cur_env)
                    eval_expr(expr.body, env_a, pure_alias_rhs=pure_alias_rhs)
                    eval_expr(expr.orelse, env_b, pure_alias_rhs=pure_alias_rhs)
                    cur_env.clear()
                    cur_env.update(self._join_env(env_a, env_b))
                    return
                if isinstance(expr, ast.BoolOp):
                    if expr.values:
                        non_last_pure = pure_alias_rhs or isinstance(expr.op, ast.And)
                        eval_expr(
                            expr.values[0],
                            cur_env,
                            pure_alias_rhs=non_last_pure if len(expr.values) > 1 else pure_alias_rhs,
                        )
                        running = self._copy_env(cur_env)
                        for idx, val in enumerate(expr.values[1:], start=1):
                            is_last = idx == len(expr.values) - 1
                            eval_expr(val, running, pure_alias_rhs=pure_alias_rhs if is_last else non_last_pure)
                            self._merge_env_into(cur_env, running)
                    return
                if isinstance(expr, ast.Compare):
                    eval_expr(expr.left, cur_env, pure_alias_rhs=True)
                    for comp in expr.comparators:
                        eval_expr(comp, cur_env, pure_alias_rhs=True)
                    return
                if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
                    eval_expr(expr.operand, cur_env, pure_alias_rhs=True)
                    return
                if isinstance(expr, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                    comp_env = self._copy_env(cur_env)
                    for index, gen in enumerate(expr.generators):
                        eval_expr(gen.iter, cur_env if index == 0 else comp_env)
                        for target_name in self._assign_target_names(gen.target):
                            self._clear_env_name(comp_env, target_name)
                        for cond in gen.ifs:
                            eval_expr(cond, comp_env)
                    if isinstance(expr, ast.DictComp):
                        eval_expr(expr.key, comp_env)
                        eval_expr(expr.value, comp_env)
                    else:
                        eval_expr(expr.elt, comp_env)
                    return
                for child in ast.iter_child_nodes(expr):
                    if isinstance(child, ast.expr):
                        eval_expr(child, cur_env)

            def exec_stmts(stmts, cur_env):
                for stmt in stmts:
                    if isinstance(stmt, ast.Assign):
                        all_names = all(isinstance(target, ast.Name) for target in stmt.targets)
                        is_pure_alias = all_names and isinstance(stmt.value, (ast.Name, ast.Lambda))
                        eval_expr(stmt.value, cur_env, pure_alias_rhs=is_pure_alias)
                        binding = self._eval_binding(stmt.value, cur_env)
                        for target in stmt.targets:
                            if isinstance(target, ast.Name):
                                self._set_env_binding(cur_env, target.id, binding)
                            else:
                                eval_target_subexprs(target, cur_env)
                                for target_name in self._assign_target_names(target):
                                    self._clear_env_name(cur_env, target_name)
                    elif isinstance(stmt, ast.AnnAssign):
                        if stmt.value is not None:
                            is_pure_alias = (
                                isinstance(stmt.target, ast.Name)
                                and isinstance(stmt.value, (ast.Name, ast.Lambda))
                            )
                            eval_expr(stmt.value, cur_env, pure_alias_rhs=is_pure_alias)
                            if isinstance(stmt.target, ast.Name):
                                binding = self._eval_binding(stmt.value, cur_env)
                                self._set_env_binding(cur_env, stmt.target.id, binding)
                            else:
                                eval_target_subexprs(stmt.target, cur_env)
                        elif not isinstance(stmt.target, ast.Name):
                            eval_target_subexprs(stmt.target, cur_env)
                    elif isinstance(stmt, ast.AugAssign):
                        eval_expr(stmt.value, cur_env)
                        if isinstance(stmt.target, ast.Name):
                            markers = set(cur_env["paths"].get(stmt.target.id, ())) | self._api_path_markers(
                                stmt.value, cur_env["paths"]
                            )
                            self._clear_env_name(cur_env, stmt.target.id)
                            if markers:
                                cur_env["paths"][stmt.target.id] = markers
                        else:
                            eval_target_subexprs(stmt.target, cur_env)
                    elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        for dec in stmt.decorator_list:
                            eval_expr(dec, cur_env)
                        for default in stmt.args.defaults:
                            eval_expr(default, cur_env)
                        for default in stmt.args.kw_defaults:
                            eval_expr(default, cur_env)
                        record_def(stmt, cur_env, scope_id)
                        self._clear_env_name(cur_env, stmt.name)
                        cur_env["funcs"][stmt.name] = {stmt}
                        if stmt.decorator_list:
                            record_escape(stmt, cur_env, scope_id, ancestors)
                    elif isinstance(stmt, ast.ClassDef):
                        for dec in stmt.decorator_list:
                            eval_expr(dec, cur_env)
                        for base in stmt.bases:
                            eval_expr(base, cur_env)
                        for kw in stmt.keywords:
                            eval_expr(kw.value, cur_env)
                        self._clear_env_name(cur_env, stmt.name)
                    elif isinstance(stmt, ast.Delete):
                        for target in stmt.targets:
                            if isinstance(target, ast.Name):
                                self._clear_env_name(cur_env, target.id)
                            else:
                                eval_target_subexprs(target, cur_env)
                    elif isinstance(stmt, (ast.Import, ast.ImportFrom)):
                        for alias in stmt.names:
                            self._clear_env_name(cur_env, alias.asname or alias.name.split(".")[0])
                    elif isinstance(stmt, ast.Expr):
                        eval_expr(stmt.value, cur_env, pure_alias_rhs=True)
                    elif isinstance(stmt, ast.Return):
                        eval_expr(stmt.value, cur_env)
                        return cur_env, True
                    elif isinstance(stmt, ast.Raise):
                        eval_expr(stmt.exc, cur_env)
                        eval_expr(stmt.cause, cur_env)
                        return cur_env, True
                    elif isinstance(stmt, ast.Assert):
                        eval_expr(stmt.test, cur_env, pure_alias_rhs=True)
                        eval_expr(stmt.msg, cur_env)
                    elif isinstance(stmt, ast.If):
                        eval_expr(stmt.test, cur_env, pure_alias_rhs=True)
                        env_a, term_a = exec_stmts(stmt.body, self._copy_env(cur_env))
                        env_b, term_b = exec_stmts(stmt.orelse, self._copy_env(cur_env))
                        if term_a and term_b:
                            return cur_env, True
                        if term_a:
                            cur_env = env_b
                        elif term_b:
                            cur_env = env_a
                        else:
                            cur_env = self._join_env(env_a, env_b)
                    elif isinstance(stmt, (ast.For, ast.AsyncFor)):
                        eval_expr(stmt.iter, cur_env)
                        loop_env = self._copy_env(cur_env)
                        while True:
                            body_env = self._copy_env(loop_env)
                            eval_target_subexprs(stmt.target, body_env)
                            for target_name in self._assign_target_names(stmt.target):
                                self._clear_env_name(body_env, target_name)
                            after_body, body_term = exec_stmts(stmt.body, body_env)
                            if body_term or not self._merge_env_into(loop_env, after_body):
                                break
                        else_env, else_term = exec_stmts(stmt.orelse, self._copy_env(loop_env))
                        cur_env = loop_env if else_term else self._join_env(loop_env, else_env)
                    elif isinstance(stmt, ast.While):
                        loop_env = self._copy_env(cur_env)
                        while True:
                            body_env = self._copy_env(loop_env)
                            eval_expr(stmt.test, body_env, pure_alias_rhs=True)
                            after_body, body_term = exec_stmts(stmt.body, body_env)
                            if body_term or not self._merge_env_into(loop_env, after_body):
                                break
                        eval_expr(stmt.test, loop_env, pure_alias_rhs=True)
                        else_env, else_term = exec_stmts(stmt.orelse, self._copy_env(loop_env))
                        cur_env = loop_env if else_term else self._join_env(loop_env, else_env)
                    elif isinstance(stmt, (ast.With, ast.AsyncWith)):
                        for item in stmt.items:
                            eval_expr(item.context_expr, cur_env)
                            if item.optional_vars is not None:
                                eval_target_subexprs(item.optional_vars, cur_env)
                                for target_name in self._assign_target_names(item.optional_vars):
                                    self._clear_env_name(cur_env, target_name)
                        cur_env, body_term = exec_stmts(stmt.body, cur_env)
                        if body_term:
                            return cur_env, True
                    elif isinstance(stmt, ast.Try) or (hasattr(ast, "TryStar") and isinstance(stmt, ast.TryStar)):
                        try_join = self._copy_env(cur_env)
                        body_env = self._copy_env(cur_env)
                        body_term = False
                        for body_stmt in stmt.body:
                            body_env, body_term = exec_stmts([body_stmt], body_env)
                            self._merge_env_into(try_join, body_env)
                            if body_term:
                                break
                        branch_envs = []
                        if not body_term:
                            orelse_env, orelse_term = exec_stmts(stmt.orelse, body_env)
                            if not orelse_term:
                                branch_envs.append(orelse_env)
                        for handler in stmt.handlers:
                            handler_env = self._copy_env(try_join)
                            eval_expr(handler.type, handler_env)
                            if handler.name:
                                self._clear_env_name(handler_env, handler.name)
                            handler_env, handler_term = exec_stmts(handler.body, handler_env)
                            if not handler_term:
                                branch_envs.append(handler_env)
                        if branch_envs:
                            merged = branch_envs[0]
                            for extra in branch_envs[1:]:
                                merged = self._join_env(merged, extra)
                            cur_env, final_term = exec_stmts(stmt.finalbody, merged)
                            if final_term:
                                return cur_env, True
                        else:
                            exec_stmts(stmt.finalbody, self._copy_env(try_join))
                            return cur_env, True
                    elif hasattr(ast, "Match") and isinstance(stmt, ast.Match):
                        eval_expr(stmt.subject, cur_env)
                        branch_envs = []
                        has_wildcard = False
                        for case in stmt.cases:
                            case_env = self._copy_env(cur_env)
                            for target_name in self._pattern_names(case.pattern):
                                self._clear_env_name(case_env, target_name)
                            if case.guard is not None:
                                eval_expr(case.guard, case_env)
                            elif (hasattr(ast, "MatchAs")
                                    and isinstance(case.pattern, ast.MatchAs)
                                    and case.pattern.pattern is None):
                                has_wildcard = True
                            case_env, case_term = exec_stmts(case.body, case_env)
                            if not case_term:
                                branch_envs.append(case_env)
                        if not has_wildcard:
                            branch_envs.append(cur_env)
                        if not branch_envs:
                            return cur_env, True
                        cur_env = branch_envs[0]
                        for extra in branch_envs[1:]:
                            cur_env = self._join_env(cur_env, extra)
                return cur_env, False

            if isinstance(scope_node, ast.Lambda):
                eval_expr(scope_node.body, env)
                exit_env = env
            else:
                exit_env, _ = exec_stmts(scope_node.body, env)

            if scope_id not in scope_exit_envs:
                scope_exit_envs[scope_id] = self._copy_env(exit_env)
            else:
                self._merge_env_into(scope_exit_envs[scope_id], exit_env)

            for event in events:
                yield event

            if not pending:
                for fn_id, (escape_parent_env, escape_ancestors) in list(escaped_envs.items()):
                    if fn_id in def_info:
                        nested, def_default_env, parent_id = def_info[fn_id]
                        merged_parent = self._copy_env(escape_parent_env)
                        if parent_id in scope_exit_envs:
                            self._merge_env_into(merged_parent, scope_exit_envs[parent_id])
                        nested_params = self._param_names(nested)
                        default_bound = self._default_fetcher_params(nested, def_default_env["fetchers"])
                        default_paths = self._default_path_params(nested, def_default_env["paths"])
                        nested_env = self._filter_env(merged_parent, nested_params)
                        nested_env["fetchers"].update(default_bound)
                        for param_name, markers in default_paths.items():
                            nested_env["paths"].setdefault(param_name, set()).update(markers)
                        enqueue(nested, nested_env, escape_ancestors)

    def _module_private_funcs(self, tree):
        def copy_state(state):
            return {k: set(v) for k, v in state.items()}

        def merge_into(target, source):
            changed = False
            for k, v in source.items():
                if not v.issubset(target.get(k, set())):
                    target.setdefault(k, set()).update(v)
                    changed = True
            return changed

        def join_state(state_a, state_b):
            joined = copy_state(state_a)
            merge_into(joined, state_b)
            return joined

        def exec_module_stmts(stmts, state):
            for stmt in stmts:
                if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if stmt.name.startswith("_"):
                        state[stmt.name] = {stmt.name}
                    else:
                        state.pop(stmt.name, None)
                elif isinstance(stmt, ast.Assign):
                    rhs = set(state[stmt.value.id]) if isinstance(stmt.value, ast.Name) and stmt.value.id in state else set()
                    for target in stmt.targets:
                        if isinstance(target, ast.Name):
                            if rhs:
                                state[target.id] = set(rhs)
                            else:
                                state.pop(target.id, None)
                        else:
                            for target_name in self._assign_target_names(target):
                                state.pop(target_name, None)
                elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                    if isinstance(stmt.target, ast.Name):
                        rhs = set(state[stmt.value.id]) if isinstance(stmt.value, ast.Name) and stmt.value.id in state else set()
                        if rhs:
                            state[stmt.target.id] = set(rhs)
                        else:
                            state.pop(stmt.target.id, None)
                elif isinstance(stmt, ast.Delete):
                    for target in stmt.targets:
                        for target_name in self._assign_target_names(target):
                            state.pop(target_name, None)
                elif isinstance(stmt, (ast.Import, ast.ImportFrom)):
                    for alias in stmt.names:
                        state.pop(alias.asname or alias.name.split(".")[0], None)
                elif isinstance(stmt, ast.ClassDef):
                    state.pop(stmt.name, None)
                elif isinstance(stmt, ast.If):
                    state = join_state(
                        exec_module_stmts(stmt.body, copy_state(state)),
                        exec_module_stmts(stmt.orelse, copy_state(state)),
                    )
                elif isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
                    loop_state = copy_state(state)
                    while True:
                        body_state = copy_state(loop_state)
                        if isinstance(stmt, (ast.For, ast.AsyncFor)):
                            for target_name in self._assign_target_names(stmt.target):
                                body_state.pop(target_name, None)
                        after_body = exec_module_stmts(stmt.body, body_state)
                        if not merge_into(loop_state, after_body):
                            break
                    else_state = exec_module_stmts(stmt.orelse, copy_state(loop_state))
                    state = join_state(loop_state, else_state)
                elif isinstance(stmt, (ast.With, ast.AsyncWith)):
                    for item in stmt.items:
                        if item.optional_vars is not None:
                            for target_name in self._assign_target_names(item.optional_vars):
                                state.pop(target_name, None)
                    state = exec_module_stmts(stmt.body, state)
                elif isinstance(stmt, ast.Try) or (hasattr(ast, "TryStar") and isinstance(stmt, ast.TryStar)):
                    try_join = copy_state(state)
                    body_state = copy_state(state)
                    for body_stmt in stmt.body:
                        body_state = exec_module_stmts([body_stmt], body_state)
                        merge_into(try_join, body_state)
                    merged = exec_module_stmts(stmt.orelse, body_state)
                    for handler in stmt.handlers:
                        handler_state = copy_state(try_join)
                        if handler.name:
                            handler_state.pop(handler.name, None)
                        merged = join_state(merged, exec_module_stmts(handler.body, handler_state))
                    state = exec_module_stmts(stmt.finalbody, merged)
                elif hasattr(ast, "Match") and isinstance(stmt, ast.Match):
                    branches = []
                    has_wildcard = False
                    for case in stmt.cases:
                        case_state = copy_state(state)
                        for target_name in self._pattern_names(case.pattern):
                            case_state.pop(target_name, None)
                        if (case.guard is None
                                and hasattr(ast, "MatchAs")
                                and isinstance(case.pattern, ast.MatchAs)
                                and case.pattern.pattern is None):
                            has_wildcard = True
                        branches.append(exec_module_stmts(case.body, case_state))
                    if not has_wildcard:
                        branches.append(state)
                    state = branches[0]
                    for extra in branches[1:]:
                        state = join_state(state, extra)
            return state

        return exec_module_stmts(tree.body, {})

    def _is_extracted_ci_control_helper(self, node, fetchers, paths=None):
        for event in self._iter_function_events(node, fetchers, initial_paths=paths):
            kind, sub, env = event[0], event[1], event[2]
            if kind == "call":
                callee = event[3]
                if callee["is_fetcher"] and callee["has_api_path_arg"]:
                    return True
                if callee["dispatched"]:
                    return True
            elif kind == "div":
                if self._is_dispatched_path(sub, env["dispatched"]):
                    return True
        return False

    def _extracted_ci_control_helpers(self, source):
        tree = ast.parse(source)
        defs = {
            node.name: node for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
        module_private_funcs = self._module_private_funcs(tree)
        controls = {
            "decide": {"api", "get"},
            "process": {"api"},
            "loop_check": {"api", "get"},
            "process_loop": {"api"},
        }

        def freeze_state(fetchers, paths):
            return (
                frozenset(fetchers),
                frozenset((k, frozenset(v)) for k, v in paths.items() if v),
            )

        extracted = {}
        for name, initial_fetchers in controls.items():
            self.assertIn(name, defs)
            seen_states = {}
            pending = [(defs[name], set(initial_fetchers), {})]
            while pending:
                current_node, current_fetchers, current_paths = pending.pop()
                for event in self._iter_function_events(
                    current_node, current_fetchers, module_private_funcs, initial_paths=current_paths
                ):
                    if event[0] == "call":
                        sub, env, callee_info = event[1], event[2], event[3]
                        for callee in callee_info["private_funcs"]:
                            callee_def = defs[callee]
                            bound_fetchers = self._global_fetchers(callee_def) | self._bound_fetcher_params(
                                sub,
                                callee_def,
                                env["fetchers"],
                                arg_fetchers=callee_info["arg_fetchers"],
                                kw_fetchers=callee_info["kw_fetchers"],
                            )
                            bound_paths = self._bound_path_params(
                                sub,
                                callee_def,
                                env["paths"],
                                arg_paths=callee_info["arg_paths"],
                                kw_paths=callee_info["kw_paths"],
                            )
                            state_key = freeze_state(bound_fetchers, bound_paths)
                            if state_key not in seen_states.setdefault(callee, set()):
                                seen_states[callee].add(state_key)
                                pending.append((
                                    callee_def,
                                    set(bound_fetchers),
                                    {k: set(v) for k, v in bound_paths.items()},
                                ))
                    elif event[0] == "escape_private":
                        for callee in event[2]:
                            callee_def = defs[callee]
                            default_fetchers = self._global_fetchers(callee_def) | self._default_fetcher_params(
                                callee_def, {"api"}
                            )
                            default_paths = self._default_path_params(callee_def, {})
                            state_key = freeze_state(default_fetchers, default_paths)
                            if state_key not in seen_states.setdefault(callee, set()):
                                seen_states[callee].add(state_key)
                                pending.append((
                                    callee_def,
                                    set(default_fetchers),
                                    {k: set(v) for k, v in default_paths.items()},
                                ))
            used = sorted(
                helper
                for helper, states in seen_states.items()
                if any(
                    self._is_extracted_ci_control_helper(
                        defs[helper],
                        set(helper_fetchers),
                        {k: set(v) for k, v in helper_paths},
                    )
                    for helper_fetchers, helper_paths in states
                )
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

        reassigned_helpers = (
            '\n\ndef _query_api(q):\n'
            '    api(q["repo"], "/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
            '\n\ndef _log_only(q):\n'
            '    print("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        local_reassigned_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    handler = _log_only\n    repo = handler(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_reassigned_to_log), {})

        local_reassigned_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    handler = _query_api\n    repo = handler(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_reassigned_to_api), {"decide": ["_query_api"]})

        local_reassigned_to_print = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    handler = print\n    handler(q)\n    repo = q["repo"]\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_reassigned_to_print), {})

        local_reassigned_from_print = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = print\n    handler = _query_api\n    repo = handler(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(local_reassigned_from_print), {"decide": ["_query_api"]})

        call_before_reassign_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    repo = handler(q)\n    handler = _log_only\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(call_before_reassign_to_log), {"decide": ["_query_api"]})

        call_before_reassign_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    repo = handler(q)\n    handler = _query_api\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(call_before_reassign_to_api), {})

        module_reassigned_to_log = (
            source.replace('    repo = q["repo"]\n', '    repo = _handler(q)\n', 1)
            + reassigned_helpers
            + '\n_handler = _query_api\n_handler = _log_only\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(module_reassigned_to_log), {})

        module_reassigned_to_api = (
            source.replace('    repo = q["repo"]\n', '    repo = _handler(q)\n', 1)
            + reassigned_helpers
            + '\n_handler = _log_only\n_handler = _query_api\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(module_reassigned_to_api), {"decide": ["_query_api"]})

        module_reassigned_to_print = (
            source.replace('    repo = q["repo"]\n', '    _handler(q)\n    repo = q["repo"]\n', 1)
            + reassigned_helpers
            + '\n_handler = _query_api\n_handler = print\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(module_reassigned_to_print), {})

        chained_reassigned_target = (
            source.replace(
                '    repo = q["repo"]\n',
                '    first = _query_api\n    second = first\n    second = _log_only\n    repo = second(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(chained_reassigned_target), {})

        chained_reassigned_source = (
            source.replace(
                '    repo = q["repo"]\n',
                '    first = _query_api\n    second = first\n    first = _log_only\n    repo = second(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(chained_reassigned_source), {"decide": ["_query_api"]})

        conditional_branch_alias = (
            source.replace(
                '    repo = q["repo"]\n',
                '    if q.get("flag"):\n        handler = _query_api\n    else:\n        handler = _log_only\n    repo = handler(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(conditional_branch_alias), {"decide": ["_query_api"]})

        conditional_then_overwrite = (
            source.replace(
                '    repo = q["repo"]\n',
                '    if q.get("flag"):\n        handler = _query_api\n    handler = _log_only\n    repo = handler(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(conditional_then_overwrite), {})

        nested_reassigned_to_log = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_reassigned_nested(q)\n', 1)
            + '\n\ndef _trace_reassigned_nested(q):\n'
              '    def _query():\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    def _log():\n'
              '        print("/pulls/%d" % q["pr"])\n'
              '    handler = _query\n'
              '    handler = _log\n'
              '    handler()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_reassigned_to_log), {})

        nested_reassigned_to_api = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_reassigned_nested_api(q)\n', 1)
            + '\n\ndef _trace_reassigned_nested_api(q):\n'
              '    def _query():\n'
              '        api("/pulls/%d" % q["pr"])\n'
              '    def _log():\n'
              '        print("/pulls/%d" % q["pr"])\n'
              '    handler = _log\n'
              '    handler = _query\n'
              '    handler()\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_reassigned_to_api), {"decide": ["_trace_reassigned_nested_api"]})

        closure_reassigned_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    def _run():\n        return handler(q)\n    handler = _log_only\n    repo = _run()\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(closure_reassigned_to_log), {})

        closure_reassigned_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    def _run():\n        return handler(q)\n    handler = _query_api\n    repo = _run()\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(closure_reassigned_to_api), {"decide": ["_query_api"]})

        escaped_after_reassign_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    handler = _log_only\n    callbacks = [handler]\n    repo = q["repo"]\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(escaped_after_reassign_to_log), {})

        escaped_before_reassign_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    callbacks = [handler]\n    handler = _log_only\n    repo = q["repo"]\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(escaped_before_reassign_to_log), {"decide": ["_query_api"]})

        loop_reassigned_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    for _ in range(2):\n        repo = handler(q)\n        handler = _query_api\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(loop_reassigned_to_api), {"decide": ["_query_api"]})

        fetcher_reassigned_to_print = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_reassigned_fetcher(q)\n', 1)
            + '\n\ndef _trace_reassigned_fetcher(q):\n'
              '    fetch = api\n'
              '    fetch = print\n'
              '    fetch("/pulls/%d" % q["pr"])\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(fetcher_reassigned_to_print), {})

        fetcher_reassigned_to_api = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_reassigned_fetcher_api(q)\n', 1)
            + '\n\ndef _trace_reassigned_fetcher_api(q):\n'
              '    fetch = print\n'
              '    fetch = api\n'
              '    fetch("/pulls/%d" % q["pr"])\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(fetcher_reassigned_to_api), {"decide": ["_trace_reassigned_fetcher_api"]})

        arg_reassign_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    repo = handler((handler := _log_only) and q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(arg_reassign_to_log), {"decide": ["_query_api"]})

        arg_reassign_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    repo = handler((handler := _query_api) and q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(arg_reassign_to_api), {})

        kwarg_reassign_to_log = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _query_api\n    repo = handler(q=(handler := _log_only) and q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(kwarg_reassign_to_log), {"decide": ["_query_api"]})

        kwarg_reassign_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    repo = handler(q=(handler := _query_api) and q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(kwarg_reassign_to_api), {})

        arg_reassign_to_api_then_call = (
            source.replace(
                '    repo = q["repo"]\n',
                '    handler = _log_only\n    handler((handler := _query_api) and q)\n    repo = handler(q)\n',
                1,
            )
            + reassigned_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(arg_reassign_to_api_then_call), {"decide": ["_query_api"]})

        nested_arg_reassign_to_log = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_arg_to_log(q)\n', 1)
            + '\n\ndef _trace_nested_arg_to_log(q):\n'
              '    def _query(item):\n'
              '        api("/pulls/%d" % item["pr"])\n'
              '    def _log(item):\n'
              '        print("/pulls/%d" % item["pr"])\n'
              '    handler = _query\n'
              '    handler((handler := _log) and q)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_arg_reassign_to_log), {"decide": ["_trace_nested_arg_to_log"]})

        nested_arg_reassign_to_api = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_arg_to_api(q)\n', 1)
            + '\n\ndef _trace_nested_arg_to_api(q):\n'
              '    def _query(item):\n'
              '        api("/pulls/%d" % item["pr"])\n'
              '    def _log(item):\n'
              '        print("/pulls/%d" % item["pr"])\n'
              '    handler = _log\n'
              '    handler((handler := _query) and q)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_arg_reassign_to_api), {})

        fetcher_arg_reassign_to_print = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_fetcher_arg_to_print(q)\n', 1)
            + '\n\ndef _trace_fetcher_arg_to_print(q):\n'
              '    fetch = api\n'
              '    fetch((fetch := print) and "/pulls/%d" % q["pr"])\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(fetcher_arg_reassign_to_print), {"decide": ["_trace_fetcher_arg_to_print"]})

        fetcher_arg_reassign_to_api = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_fetcher_arg_to_api(q)\n', 1)
            + '\n\ndef _trace_fetcher_arg_to_api(q):\n'
              '    fetch = print\n'
              '    fetch((fetch := api) and "/pulls/%d" % q["pr"])\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(fetcher_arg_reassign_to_api), {})

        first_fetch_helper = (
            '\n\ndef _trace_first_fetch(fetch, q):\n'
            '    fetch("/pulls/%d" % q["pr"])\n'
            '    return q["repo"]\n'
        )
        passed_fetcher_later_arg_to_print = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = api\n    repo = _trace_first_fetch(fetch, (fetch := print) and q)\n',
                1,
            )
            + first_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_later_arg_to_print), {"decide": ["_trace_first_fetch"]})

        passed_fetcher_later_arg_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = print\n    repo = _trace_first_fetch(fetch, (fetch := api) and q)\n',
                1,
            )
            + first_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_later_arg_to_api), {})

        passed_fetcher_later_arg_to_api_then_call = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = print\n    _trace_first_fetch(fetch, (fetch := api) and q)\n    repo = _trace_first_fetch(fetch, q)\n',
                1,
            )
            + first_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_later_arg_to_api_then_call), {"decide": ["_trace_first_fetch"]})

        passed_fetcher_kwarg_to_print = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = api\n    repo = _trace_custom(fetch=fetch, q=(fetch := print) and q)\n',
                1,
            )
            + custom_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_kwarg_to_print), {"decide": ["_trace_custom"]})

        passed_fetcher_kwarg_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = print\n    repo = _trace_custom(fetch=fetch, q=(fetch := api) and q)\n',
                1,
            )
            + custom_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_kwarg_to_api), {})

        passed_fetcher_pos_then_kwarg_to_print = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = api\n    repo = _trace_first_fetch(fetch, q=(fetch := print) and q)\n',
                1,
            )
            + first_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_pos_then_kwarg_to_print), {"decide": ["_trace_first_fetch"]})

        passed_fetcher_pos_then_kwarg_to_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    fetch = print\n    repo = _trace_first_fetch(fetch, q=(fetch := api) and q)\n',
                1,
            )
            + first_fetch_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_fetcher_pos_then_kwarg_to_api), {})

        nested_passed_fetcher_to_print = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_passed_fetch_to_print(q)\n', 1)
            + '\n\ndef _trace_nested_passed_fetch_to_print(q):\n'
              '    def _run(fetch, item):\n'
              '        fetch("/pulls/%d" % item["pr"])\n'
              '    fetch = api\n'
              '    _run(fetch, (fetch := print) and q)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_passed_fetcher_to_print), {"decide": ["_trace_nested_passed_fetch_to_print"]})

        nested_passed_fetcher_to_api = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_nested_passed_fetch_to_api(q)\n', 1)
            + '\n\ndef _trace_nested_passed_fetch_to_api(q):\n'
              '    def _run(fetch, item):\n'
              '        fetch("/pulls/%d" % item["pr"])\n'
              '    fetch = print\n'
              '    _run(fetch, (fetch := api) and q)\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_passed_fetcher_to_api), {})

        passed_path_arg_reassigned_safe = (
            source.replace('    repo = q["repo"]\n', '    repo = _trace_path_arg_reassigned_safe(q)\n', 1)
            + '\n\ndef _trace_path_arg_reassigned_safe(q):\n'
              '    route = "/pulls/%d" % q["pr"]\n'
              '    api(route, (route := "safe"))\n'
              '    return q["repo"]\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_path_arg_reassigned_safe), {"decide": ["_trace_path_arg_reassigned_safe"]})

        path_param_helper = (
            '\n\ndef _fetch_path(fetch, path):\n'
            '    fetch(path)\n'
            '    return path\n'
        )
        passed_api_path_param = (
            source.replace('    repo = q["repo"]\n', '    _fetch_path(get, "/pulls/%d" % q["pr"])\n    repo = q["repo"]\n', 1)
            + path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_api_path_param), {"decide": ["_fetch_path"]})

        passed_innocuous_path_param = (
            source.replace('    repo = q["repo"]\n', '    _fetch_path(get, "/status")\n    repo = q["repo"]\n', 1)
            + path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_innocuous_path_param), {})

        passed_api_path_non_fetcher = (
            source.replace('    repo = q["repo"]\n', '    _fetch_path(print, "/pulls/%d" % q["pr"])\n    repo = q["repo"]\n', 1)
            + path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_api_path_non_fetcher), {})

        passed_separate_fetcher_and_api_path = (
            source.replace(
                '    repo = q["repo"]\n',
                '    _fetch_path(print, "/pulls/%d" % q["pr"])\n    _fetch_path(get, "/status")\n    repo = q["repo"]\n',
                1,
            )
            + path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_separate_fetcher_and_api_path), {})

        passed_kw_api_path_param = (
            source.replace('    repo = q["repo"]\n', '    _fetch_path(get, path="/pulls/%d" % q["pr"])\n    repo = q["repo"]\n', 1)
            + path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_kw_api_path_param), {"decide": ["_fetch_path"]})

        passed_kw_innocuous_path_param = (
            source.replace('    repo = q["repo"]\n', '    _fetch_path(get, path="/status")\n    repo = q["repo"]\n', 1)
            + path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_kw_innocuous_path_param), {})

        default_path_param_helper = (
            '\n\ndef _fetch_default_path(fetch, path="/pulls/1"):\n'
            '    fetch(path)\n'
            '    return path\n'
        )
        default_api_path_used = (
            source.replace('    repo = q["repo"]\n', '    _fetch_default_path(get)\n    repo = q["repo"]\n', 1)
            + default_path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(default_api_path_used), {"decide": ["_fetch_default_path"]})

        default_api_path_overridden = (
            source.replace('    repo = q["repo"]\n', '    _fetch_default_path(get, "/status")\n    repo = q["repo"]\n', 1)
            + default_path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(default_api_path_overridden), {})

        default_api_path_kw_overridden = (
            source.replace('    repo = q["repo"]\n', '    _fetch_default_path(get, path="/status")\n    repo = q["repo"]\n', 1)
            + default_path_param_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(default_api_path_kw_overridden), {})

        transitive_path_helpers = (
            '\n\ndef _leaf_fetch(fetch, route):\n'
            '    return fetch(route)\n'
            '\n\ndef _mid_fetch(fetch, path):\n'
            '    return _leaf_fetch(fetch, path)\n'
        )
        transitive_api_path = (
            source.replace('    repo = q["repo"]\n', '    _mid_fetch(get, "/pulls/%d" % q["pr"])\n    repo = q["repo"]\n', 1)
            + transitive_path_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(transitive_api_path), {"decide": ["_leaf_fetch"]})

        transitive_innocuous_path = (
            source.replace('    repo = q["repo"]\n', '    _mid_fetch(get, "/status")\n    repo = q["repo"]\n', 1)
            + transitive_path_helpers
        )
        self.assertEqual(self._extracted_ci_control_helpers(transitive_innocuous_path), {})

        nested_api_path_param = (
            source.replace('    repo = q["repo"]\n', '    _nested_path_api(q, get)\n    repo = q["repo"]\n', 1)
            + '\n\ndef _nested_path_api(q, get):\n'
              '    def _run(fetch, path):\n'
              '        return fetch(path)\n'
              '    return _run(get, "/pulls/%d" % q["pr"])\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_api_path_param), {"decide": ["_nested_path_api"]})

        nested_innocuous_path_param = (
            source.replace('    repo = q["repo"]\n', '    _nested_path_safe(q, get)\n    repo = q["repo"]\n', 1)
            + '\n\ndef _nested_path_safe(q, get):\n'
              '    def _run(fetch, path):\n'
              '        return fetch(path)\n'
              '    return _run(get, "/status")\n'
        )
        self.assertEqual(self._extracted_ci_control_helpers(nested_innocuous_path_param), {})

        path_extra_helper = (
            '\n\ndef _fetch_path_extra(fetch, path, extra):\n'
            '    fetch(path)\n'
            '    return extra\n'
        )
        passed_path_param_reassigned_safe = (
            source.replace(
                '    repo = q["repo"]\n',
                '    route = "/pulls/%d" % q["pr"]\n    _fetch_path_extra(get, route, (route := "/status"))\n    repo = q["repo"]\n',
                1,
            )
            + path_extra_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_path_param_reassigned_safe), {"decide": ["_fetch_path_extra"]})

        passed_path_param_reassigned_api = (
            source.replace(
                '    repo = q["repo"]\n',
                '    route = "/status"\n    _fetch_path_extra(get, route, (route := "/pulls/%d" % q["pr"]))\n    repo = q["repo"]\n',
                1,
            )
            + path_extra_helper
        )
        self.assertEqual(self._extracted_ci_control_helpers(passed_path_param_reassigned_api), {})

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

    def test_real_refusal_only_and_no_sliding_expiry(self):
        import billing
        self.repo = self.info["full_name"] = billing.REPO
        agent.MANAGED.add(self.repo)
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
        import billing
        self.repo = self.info["full_name"] = billing.REPO
        agent.MANAGED.add(self.repo)
        branch = self.pr["head"]["ref"] = self.run["head_branch"] = "stitch/feature"
        self.run.update(status="queued", conclusion=None)
        self.job.update(status="queued", conclusion=None, runner_id=None, labels=["stitch-direct-76"], steps=[])
        pc = dict(run=76, attempt=1, checkIds=[88], direct=True)
        target = dict(repo=self.repo, branch=branch, pr=13, base=self.base, head=self.head)
        q = dict(target, **pc, workflow=enroll.WORKFLOW, jobs=enroll.VERIFY, loop=True)
        self.assertEqual(agent.decide(q, self.get), "stitch-direct-76")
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

    def test_billing_route_expires_and_probes_hosted_without_replaying_old_refusal(self):
        import billing
        self.repo = self.info["full_name"] = billing.REPO
        agent.MANAGED.add(self.repo)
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

        self.assertIsNone(billing.reconcile(False, api, now))
        self.assertEqual(billing.reconcile(True, api, now+1), "pc")
        self.assertIsNone(billing.reconcile(True, api, now+3599))
        self.assertEqual(billing.reconcile(True, api, now+3600), "github")
        self.assertIsNone(billing.reconcile(True, api, now+3601))
        self.run.update(created_at="2026-12-28T17:00:01Z", conclusion="success")
        self.assertIsNone(billing.reconcile(True, api, now+3602))
        self.assertEqual(variables, [])
        self.run.update(conclusion="failure")
        self.assertEqual(billing.reconcile(True, api, now+3603), "pc")
        self.assertEqual(billing.reconcile(False, api, now+3604), "github")
