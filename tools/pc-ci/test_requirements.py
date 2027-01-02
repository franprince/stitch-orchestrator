import ast
import pathlib
import re
import sys
import unittest

PC_CI_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = PC_CI_DIR.parents[1]
REQUIREMENTS_FILE = PC_CI_DIR / "requirements.txt"
PINNED_REQ = re.compile(r"^([A-Za-z0-9_.-]+)==([A-Za-z0-9_.-]+)$")
IMPORT_TO_PACKAGE = {"yaml": "pyyaml"}


def parse_requirements(path: pathlib.Path) -> dict[str, str]:
    packages: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = PINNED_REQ.fullmatch(line)
        if not match:
            raise AssertionError(f"Unpinned or malformed requirement line: {raw_line!r}")
        name, version = match.groups()
        packages[name.lower()] = version
    return packages


def third_party_imports(directory: pathlib.Path) -> set[str]:
    local_modules = {p.stem for p in directory.glob("*.py")}
    stdlib_modules = sys.stdlib_module_names
    imported: set[str] = set()
    for py_file in sorted(directory.glob("*.py")):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".", 1)[0]
                    if top not in stdlib_modules and top not in local_modules:
                        imported.add(top)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                top = node.module.split(".", 1)[0]
                if top not in stdlib_modules and top not in local_modules:
                    imported.add(top)
    return imported


class RequirementsTest(unittest.TestCase):
    def test_requirements_manifest_is_pinned_and_matches_imports(self):
        self.assertTrue(REQUIREMENTS_FILE.is_file(), "tools/pc-ci/requirements.txt must exist")
        declared = parse_requirements(REQUIREMENTS_FILE)
        self.assertIn("pyyaml", declared)

        imports = third_party_imports(PC_CI_DIR)
        expected_packages = {IMPORT_TO_PACKAGE.get(name, name.lower()) for name in imports}
        self.assertEqual(set(declared), expected_packages)

    def test_docs_reference_requirements_manifest(self):
        for rel_path in ("AGENTS.md", "tools/pc-ci/README.md", ".github/workflows/ci.yml"):
            content = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
            with self.subTest(path=rel_path):
                self.assertIn("tools/pc-ci/requirements.txt", content)
