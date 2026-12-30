"""Read the operator-installed catalog, never configuration from a PR."""
import json
from pathlib import Path

HOME = Path(__file__).resolve().parent
SOURCE = HOME.parent.parent / "src"
CATALOG = HOME if (HOME / "project-profiles.json").is_file() else SOURCE
ADAPTER = HOME if CATALOG == HOME else SOURCE / "review" / "pc"
CONFIG = json.loads((CATALOG / "project-profiles.json").read_text())
BRANCHES = json.loads((ADAPTER / "branches.json").read_text())
PROJECTS = CONFIG["projects"]
CONTROL = CONFIG["control"]
RUNNER, = (key for key, value in PROJECTS.items() if value.get("releaseRunner"))
RELEASE = PROJECTS[RUNNER]
