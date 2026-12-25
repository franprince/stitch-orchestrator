import ast
import pathlib
import re
import sys
import tempfile
import unittest
from unittest.mock import Mock

import verify


def require(ok):
    if not ok:
        raise ValueError("failed")


class VerifyHelpers(unittest.TestCase):
    def test_verify_module_imports_only_stdlib(self):
        path = pathlib.Path(verify.__file__)
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertIn(alias.name.split(".", 1)[0], sys.stdlib_module_names)
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(node.level, 0)
                self.assertIsNotNone(node.module)
                self.assertIn(node.module.split(".", 1)[0], sys.stdlib_module_names)

    def test_private_repo_strict_fork_and_fork_omitted(self):
        repo = "franprince/demo"
        self.assertTrue(verify.private_repo(repo, {"full_name": repo, "private": True}, reject_fork=False))
        self.assertFalse(verify.private_repo(repo, {"full_name": repo, "private": False}, reject_fork=False))
        self.assertFalse(verify.private_repo(repo, {"full_name": "other/demo", "private": True}, reject_fork=False))
        self.assertTrue(
            verify.private_repo(repo, {"full_name": repo, "private": True, "fork": False}, reject_fork=True)
        )
        self.assertFalse(
            verify.private_repo(repo, {"full_name": repo, "private": True, "fork": True}, reject_fork=True)
        )
        with self.assertRaises(KeyError):
            verify.private_repo(repo, {"full_name": repo, "private": True}, reject_fork=True)

    def test_billing_refusal_label_lists_and_short_circuit_annotation_reads(self):
        billing = "The job was not started because recent account payments have failed"
        base_job = {
            "id": 99,
            "conclusion": "failure",
            "runner_id": 0,
            "runner_name": "",
            "steps": [],
            "labels": ["ubuntu-24.04"],
        }
        get = Mock(return_value=[{"annotation_level": "failure", "message": billing + " today."}])

        self.assertTrue(verify.billing_refusal(base_job, get, billing, (["ubuntu-latest"], ["ubuntu-24.04"])))
        get.assert_called_once_with("/check-runs/99/annotations")

        get.reset_mock()
        self.assertFalse(verify.billing_refusal(base_job, get, billing, (["ubuntu-latest"],)))
        get.assert_not_called()

        for patch in (
            {"conclusion": "cancelled"},
            {"runner_id": 1},
            {"runner_name": "stitch-1234"},
            {"steps": [{"name": "checkout"}]},
            {"labels": ["self-hosted"]},
        ):
            get.reset_mock()
            self.assertFalse(
                verify.billing_refusal(
                    dict(base_job, **patch), get, billing, (["ubuntu-latest"], ["ubuntu-24.04"])
                )
            )
            get.assert_not_called()

        for bad_notes in (
            [],
            [{"annotation_level": "warning", "message": billing}],
            [{"annotation_level": "failure", "message": "Tests failed"}],
            [
                {"annotation_level": "failure", "message": billing},
                {"annotation_level": "failure", "message": billing},
            ],
        ):
            get = Mock(return_value=bad_notes)
            self.assertFalse(
                verify.billing_refusal(base_job, get, billing, (["ubuntu-latest"], ["ubuntu-24.04"]))
            )
            get.assert_called_once_with("/check-runs/99/annotations")

    def test_push_runs_and_push_run_matches(self):
        sha = "a" * 40
        get = Mock(return_value={"total_count": 1, "workflow_runs": [{"id": 10}]})
        self.assertEqual(verify.push_runs(get, sha, require), [{"id": 10}])
        get.assert_called_once_with("/actions/runs?event=push&head_sha=" + sha + "&per_page=100")

        with self.assertRaises(ValueError):
            verify.push_runs(Mock(return_value={"total_count": 2, "workflow_runs": [{"id": 10}]}), sha, require)

        run = {
            "id": 10,
            "run_attempt": 2,
            "head_sha": sha,
            "head_branch": "main",
            "event": "push",
            "head_repository": {"full_name": "franprince/demo", "private": True},
            "actor": {"login": "franprince"},
            "triggering_actor": {"login": "franprince"},
        }
        self.assertTrue(verify.push_run_matches(run, "franprince/demo", "main", sha, "franprince"))
        self.assertFalse(
            verify.push_run_matches(run, "franprince/demo", "main", sha, "franprince", first_attempt=True)
        )
        self.assertFalse(
            verify.push_run_matches(dict(run, id=True), "franprince/demo", "main", sha, "franprince")
        )
        fork_run = dict(run, head_repository={"full_name": "franprince/demo", "private": True, "fork": True})
        self.assertFalse(
            verify.push_run_matches(fork_run, "franprince/demo", "main", sha, "franprince", reject_fork=True)
        )

    def test_attempt_jobs_complete_and_partial(self):
        sha = "b" * 40
        run = {"id": 5, "run_attempt": 2, "head_sha": sha}
        job_a = {"name": "A", "run_id": 5, "run_attempt": 2, "head_sha": sha}
        get = Mock(return_value={"total_count": 1, "jobs": [job_a]})

        self.assertEqual(verify.attempt_jobs(run, ["A"], get, require), [job_a])
        get.assert_called_once_with("/actions/runs/5/attempts/2/jobs?per_page=100")

        with self.assertRaises(ValueError):
            verify.attempt_jobs(run, ["A", "B"], get, require, complete=True)
        self.assertEqual(verify.attempt_jobs(run, ["A", "B"], get, require, complete=False), [job_a])

        pending_job = {"name": "A", "run_id": 5, "run_attempt": 1, "head_sha": sha}
        pending_get = Mock(return_value={"total_count": 1, "jobs": [pending_job]})
        self.assertEqual(
            verify.attempt_jobs(
                {"id": 5, "head_sha": sha},
                {"A", "B"},
                pending_get,
                require,
                complete=False,
                attempt=1,
                path="/actions/runs/5/jobs?per_page=100",
            ),
            [pending_job],
        )
        pending_get.assert_called_once_with("/actions/runs/5/jobs?per_page=100")

    def test_create_commit_reserve_ref_and_check_parent(self):
        base = "a" * 40
        head = "c" * 40
        events = []

        def get(path):
            events.append(("GET", path))
            if path == "/git/matching-refs/heads/stitch-pc/test":
                return []
            if path == "/git/commits/" + base:
                return {"sha": base, "tree": {"sha": "d" * 40}}
            if path == "/git/commits/" + head:
                return {"sha": head, "parents": [{"sha": base}]}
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
            created = verify.reserve_ref(
                "stitch-pc/test",
                receipt,
                get,
                post,
                require,
                lambda: verify.create_commit(base, {".github/workflows/ci.yml": "yaml"}, "msg", get, post, require),
                lambda: events.append(("GUARD", receipt.exists())),
            )
            self.assertEqual(created, head)
            self.assertEqual(receipt.read_text(), head)
            self.assertEqual(
                events,
                [
                    ("GET", "/git/matching-refs/heads/stitch-pc/test"),
                    ("GET", "/git/commits/" + base),
                    ("POST", "/git/trees"),
                    ("POST", "/git/commits"),
                    ("GUARD", False),
                    ("POST", "/git/refs"),
                ],
            )

        verify.check_parent(head, base, get, require)
        with self.assertRaises(ValueError):
            verify.check_parent(head, "f" * 40, get, require)

    def test_readme_agent_update_guides_install_verify_before_agent(self):
        readme = (pathlib.Path(__file__).resolve().parent / "README.md").read_text(encoding="utf-8")
        sections = []
        heading = None
        lines = []
        for line in readme.splitlines():
            match = re.match(r"^#{2,3}\s+(.+)$", line)
            if match:
                if heading is not None:
                    sections.append((heading, "\n".join(lines)))
                heading = match.group(1).strip()
                lines = []
            elif heading is not None:
                lines.append(line)
        if heading is not None:
            sections.append((heading, "\n".join(lines)))

        guide_blocks = []
        for title, body in sections:
            for block in re.split(r"\n\s*\n", body):
                if "agent.py" in block and re.search(
                    r"\b(?:install|instalá|actualizá|reinici\w*|systemctl)\b", block, re.IGNORECASE
                ):
                    guide_blocks.append((title, block))

        matched_titles = {title for title, _ in guide_blocks}
        self.assertTrue(
            {
                "Checks después del merge",
                "Releases de Asaichi Coffee",
                "Verificación de producción",
                "Instalar en Linux x86-64",
                "Confirmación de Loops",
            }.issubset(matched_titles),
            f"Missing expected agent.py guide sections: {sorted(matched_titles)}",
        )

        for title, block in guide_blocks:
            with self.subTest(section=title):
                self.assertIn("verify.py", block)
                self.assertLess(block.index("verify.py"), block.index("agent.py"))
                agent_install = re.search(r"install\s+-m\s+\d+\s+[^\n`]*agent\.py", block)
                if agent_install:
                    verify_install = re.search(r"install\s+-m\s+600\s+[^\n`]*verify\.py", block)
                    self.assertIsNotNone(verify_install)
                    self.assertLess(verify_install.start(), agent_install.start())
