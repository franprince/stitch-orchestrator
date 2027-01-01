"""Read-only release checks for the installed timers. Never check out PR code."""
import json
import re
import subprocess
import tempfile
from pathlib import Path

REPO = "franprince/stitch-orchestrator"
IMAGE = "ghcr.io/" + REPO
RELEASE = ".github/workflows/container-release.yml"
JOBS = {
    ".github/workflows/ci.yml": {"Verify"},
    RELEASE: {"Build and smoke test container", "Publish attested GHCR image"},
}
SHA = re.compile("[a-f0-9]{40}")
DIGEST = re.compile("sha256:[a-f0-9]{64}")
VISUAL = {"src/page.ts"} | {"src/ui/" + name for name in (
    "art.ts icons.ts panel.css batch-map.css loops.css processing.css "
    "batch-map.js loops.js selector.js processing.js resolution.js conflicts.js "
    "unblock.js panel.js inter.woff2 observatory.png"
).split()}
EXTRA = {"README.md", "src/dashboard.test.ts", "src/dashboard-ui.test.ts"}
BUILD = {"Dockerfile.ui", ".dockerignore", "deploy/dokploy-ui.yml", RELEASE,
         "src/dashboard-http.ts", "src/dashboard-ui.ts", "src/page.ts"}
UI_DIRECTORIES = {"src/ui", "src/review/ui"}


def ui_input(path):
    return path in BUILD or any(path.startswith(folder + "/") for folder in UI_DIRECTORIES)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def run(*args):
    return subprocess.check_output(args, timeout=120).decode()


def api(path):
    return json.loads(run("gh", "api", "repos/" + REPO + path))


def tip():
    sha = api("/git/ref/heads/develop")["object"]["sha"]
    require(SHA.fullmatch(sha), "Invalid develop SHA")
    return sha


def browser_globals(before, after):
    # A new classic script symbol (e.g. modelIcon in #210) may need a Biome declaration.
    for config in (before, after):
        for override in config["overrides"]:
            if override["includes"] == ["src/ui/batch-map.js"]:
                override["javascript"].pop("globals", None)
    return before == after


def eligible(paths, globals_only):
    return bool(paths & VISUAL) and all(
        path in VISUAL | EXTRA or re.fullmatch(r"(docs|specs)/.+\.md", path)
        or (path == "biome.json" and globals_only()) for path in paths
    )


def merged(sha, parents):
    if len(parents) != 2:
        return False
    rows = api(f"/commits/{sha}/pulls?per_page=100")
    matches = [p for p in rows if p["merged_at"] and p["merge_commit_sha"] == sha
               and p["base"]["ref"] == "develop" and p["base"]["repo"]["full_name"] == REPO
               and p["head"]["sha"] == parents[1]]
    return len(rows) < 100 and len(matches) == 1


class History:
    def __init__(self, path):
        self.path = str(path)
        run("git", "init", "--quiet", "--bare", self.path)
        self.git("fetch", "--quiet", "--no-tags", "https://github.com/" + REPO + ".git",
                 "refs/heads/develop:refs/heads/develop")

    def git(self, *args):
        return run("git", "--git-dir", self.path, *args)

    def latest_ui(self, tip):
        # A later backend-only merge must neither suppress nor replace a pending UI release.
        paths = sorted(BUILD | UI_DIRECTORIES)
        sha = self.git("log", "--first-parent", "-1", "--format=%H", tip, "--", *paths).strip()
        require(SHA.fullmatch(sha), "Missing UI history")
        require(not self.git("diff", "--name-only", sha, tip, "--", *paths), "UI inputs changed")
        return sha

    def dashboard(self, sha, pending=False):
        parents = self.git("show", "-s", "--format=%P", sha).split()
        paths = set(self.git("diff", "--no-renames", "--name-only", "-z", sha + "^1", sha)
                    .rstrip("\0").split("\0"))
        if pending and not any(map(ui_input, paths)):
            return True

        def globals_only():
            return browser_globals(*(json.loads(self.git("show", ref + ":biome.json"))
                                     for ref in (parents[0], sha)))

        return eligible(paths, globals_only) and merged(sha, parents)

    def compatible(self, live, sha):
        # Never carry a previously skipped mixed UI/API change into a later visual release.
        chain = self.git("rev-list", "--first-parent", sha).splitlines()
        require(live in chain, "Running UI is outside develop history")
        return all(self.dashboard(commit, pending=True) for commit in chain[1:chain.index(live)])


class PendingChecks(ValueError):
    """A matching push run has not reached a terminal state."""


class Cancelled(ValueError):
    """A push run ended without a verdict, as when a newer push displaces a pending run."""


def verified_run(sha):
    data = api(f"/actions/runs?head_sha={sha}&event=push&branch=develop&per_page=100")
    rows = data["workflow_runs"]
    require(len(rows) == data["total_count"], "Incomplete push history")
    found = {}
    pending = []
    cancelled = []
    for row in rows:
        path = row["path"]
        if path not in JOBS:
            continue
        require(path not in found and row["head_sha"] == sha and row["event"] == "push"
                and row["head_branch"] == "develop" and row["head_repository"]["full_name"] == REPO,
                "Unexpected push run")
        key = row["id"], row["run_attempt"]
        found[path] = key
        if row["status"] in ("queued", "in_progress", "waiting", "pending", "requested"):
            pending.append(path)
            continue
        require(row["status"] == "completed" and row["conclusion"] in ("success", "cancelled"),
                "Unsuccessful push checks")
        interrupted = row["conclusion"] == "cancelled"
        result = api("/actions/runs/%d/attempts/%d/jobs?per_page=100" % key)
        jobs = result["jobs"]
        if interrupted:
            cancelled.append(path)
            # A displaced pending run never received a runner. Once jobs
            # exist, check the complete attempt, including partial failures.
            if not jobs and result["total_count"] == 0:
                continue
        require(len(jobs) == result["total_count"] == len(JOBS[path])
                and {j["name"] for j in jobs} == JOBS[path]
                and all(j["head_sha"] == sha and (j["run_id"], j["run_attempt"]) == key
                        and ((j["conclusion"] == "success" and j["steps"])
                             or (interrupted and j["conclusion"] == "cancelled")) for j in jobs),
                "Missing or unsuccessful push job")
    # A cancellation only allows an equivalent later build once all other
    # evidence is accounted for, regardless of GitHub's result ordering.
    require(found.keys() == JOBS.keys(), "Waiting for CI and Container release")
    if pending:
        raise PendingChecks(", ".join(sorted(pending)))
    if cancelled:
        raise Cancelled("Cancelled push checks " + ", ".join(sorted(cancelled)) + " " + sha)
    return found[RELEASE]


def checksum(text, sha, key, *, worker=False):
    fields = {}
    for line in text.splitlines():
        name, eq, value = line.partition("=")
        if eq:
            require(name not in fields, "Ambiguous checksum")
            fields[name] = value
    ref = fields["ui_immutable_ref"]
    digest = ref.removeprefix(IMAGE + "@")
    require(DIGEST.fullmatch(digest) and ref == IMAGE + "@" + digest
            and ref != fields["immutable_ref"] and fields["ui_tag"] == IMAGE + ":ui-" + sha
            and fields["commit"] == sha and (fields["run_id"], fields["run_attempt"]) == tuple(map(str, key)),
            "Unexpected UI checksum")
    if worker:
        ref = fields["immutable_ref"]
        worker_digest = fields["digest"]
        require(DIGEST.fullmatch(worker_digest) and ref == IMAGE + "@" + worker_digest
                and fields["image"] == IMAGE and fields["tags"] == IMAGE + ":develop," + IMAGE + ":" + sha,
                "Unexpected worker checksum")
        return worker_digest
    return digest


def release(sha, *, worker=False):
    key = verified_run(sha)
    artifact = "container-checksums-%d-%d" % key
    with tempfile.TemporaryDirectory() as folder:
        run("gh", "run", "download", str(key[0]), "--repo", REPO, "-n", artifact, "-D", folder)
        digest = checksum((Path(folder) / (artifact + ".txt")).read_text(), sha, key, worker=worker)
    run("gh", "attestation", "verify", "oci://" + IMAGE + "@" + digest, "--repo", REPO,
        "--signer-workflow", REPO + "/" + RELEASE, "--source-ref", "refs/heads/develop",
        "--source-digest", sha, "--format", "json")
    return digest, key
