"""Provision the fixed workflow for registered projects without PR CI.

Never check out or run repository code on this host. Only the locally shipped
template can be proposed. A setup receipt cannot authorize a different diff.
"""

import base64
import json
import os
import pathlib
import re

from profiles import ADAPTER, BRANCHES

WORKFLOW = ".github/workflows/stitch-ci.yml"
VERIFY = ["Stitch verify"]
SETUP = BRANCHES["setup"]
TEMPLATE = (ADAPTER / "stitch-ci.yml").read_bytes()
OWNER = os.environ.get("GITHUB_OWNER", "").strip() or "franprince"
if not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?", OWNER):
    raise ValueError("Invalid GITHUB_OWNER")
PROJECT = re.compile(re.escape(OWNER) + r"/[a-z0-9][a-z0-9-]{0,99}")


def unrelated(entry, get, base):
    # Existing deployment and scheduled workflows stay untouched. If a
    # workflow cannot be classified, preserve the native setup.
    if (
        entry["path"] == WORKFLOW
        or not entry["path"].endswith((".yml", ".yaml"))
        or entry.get("mode") != "100644"
        or not 0 < entry.get("size", 0) <= 128000
    ):
        return False
    import yaml
    from urllib.parse import quote

    content = get("/contents/" + quote(entry["path"]) + "?ref=" + base)
    if content.get("sha") != entry["sha"] or content.get("type") != "file":
        return False
    config = yaml.load(base64.b64decode(content["content"]), Loader=yaml.BaseLoader)
    events = config.get("on")
    if isinstance(events, str):
        events = [events]
    return (
        isinstance(events, (dict, list))
        and bool(events)
        and set(events)
        <= {"push", "workflow_dispatch", "workflow_call", "schedule", "release", "repository_dispatch"}
    )


def eligible_tree(tree, get, base):
    if tree.get("truncated") is not False:
        return False
    paths = {f["path"] for f in tree["tree"] if f.get("type") == "blob"}
    if any(
        entry["path"].startswith(".github/workflows/") and not unrelated(entry, get, base)
        for entry in tree["tree"]
    ):
        return False
    return bool(
        paths & {"uv.lock", "go.mod", "Cargo.lock", "Makefile"}
        or ("requirements.txt" in paths and any(p.startswith("tests/") for p in paths))
        or any(
            prefix + "package.json" in paths
            and any(
                prefix + lock in paths for lock in ("bun.lock", "pnpm-lock.yaml", "package-lock.json")
            )
            for prefix in ("", "frontend/")
        )
    )


def proposal(pr, repo, base, head, branch=SETUP, count=1):
    return (
        pr["state"] == "open"
        and not pr["draft"]
        and not pr["merged"]
        and not pr["auto_merge"]
        and pr["user"]["login"] == OWNER
        and pr["mergeable"] is True
        and pr["commits"] == 1 and pr["changed_files"] == count
        and pr["head"]["ref"] == branch
        and pr["head"]["sha"] == head
        and pr["base"]["ref"] == "develop"
        and pr["base"]["sha"] == base
        and all(pr[k]["repo"]["full_name"] == repo for k in ("head", "base"))
        and not pr["requested_reviewers"]
        and not pr["requested_teams"]
        and all(l["name"] == "stitch-ci-pc" for l in pr["labels"])
    )


def pr_runs(runs, pr, repo, base, head, branch, paths, *, actor=None, require_private=False, min_attempt=None):
    rows = runs["workflow_runs"]
    if runs["total_count"] != len(rows):
        return None
    for r in rows:
        if (
            r["path"] not in paths
            or r["event"] != "pull_request"
            or r["head_sha"] != head
            or r["head_branch"] != branch
            or r["head_repository"]["full_name"] != repo
            or (require_private and r["head_repository"]["private"] is not True)
            or (actor is not None and r["actor"]["login"] != actor)
            or (min_attempt is not None and r["run_attempt"] < min_attempt)
            or not any(
                p["number"] == pr
                and p["head"]["sha"] == head
                and p["base"]["ref"] == "develop"
                and p["base"]["sha"] == base
                for p in r["pull_requests"]
            )
        ):
            return None
    return rows


def latest_run(runs, pr, repo, base, head):
    rows = pr_runs(runs, pr, repo, base, head, SETUP, (WORKFLOW,), actor=OWNER)
    return max(rows, key=lambda r: r["id"]) if rows else None


def green(run, job, direct=False):
    return (
        run["status"] == "completed"
        and run["conclusion"] == "success"
        and job["status"] == "completed"
        and job["conclusion"] == "success"
        and job["run_id"] == run["id"]
        and job["run_attempt"] == run["run_attempt"]
        and job["head_sha"] == run["head_sha"]
        and job["name"] == VERIFY[0]
        and job["runner_id"] > 0
        and (job["labels"] == ["stitch-direct-%d" % run["id"]] if direct
             else job["labels"] in (["ubuntu-24.04"], ["stitch-pc-%d" % run["id"]]))
        and any(s["name"] == "Run project checks" and s["conclusion"] == "success" for s in job["steps"])
    )


def prepare_repo(repo, home, folder, get, member, require_private=False):
    if not PROJECT.fullmatch(repo) or not member(repo):
        return None
    info = get("")
    if (
        info["full_name"] != repo or (require_private and not info["private"])
        or info["fork"] or info["archived"] or info["disabled"]
        or info["default_branch"] not in ("develop", "main")
    ):
        return None
    root = home / folder
    root.mkdir(mode=0o700, exist_ok=True)
    return info, root / (repo.split("/")[1] + ".json")


def branch_in_use(get, branch):
    return bool(get("/git/matching-refs/heads/" + branch) or get("/pulls?state=all&head=" + OWNER + ":" + branch))


def pr_current(
    get, member, repo, number, base, head, branch=SETUP, count=1,
    *, check_issue_comments=False, check_base_last=False,
):
    path = "/pulls/%d" % number
    pr = get(path)

    def unreviewed():
        return (
            not get(path + "/reviews")
            and not get(path + "/comments")
            and (not check_issue_comments or not get("/issues/%d/comments" % number))
        )

    if check_base_last:
        return (
            proposal(pr, repo, base, head, branch, count)
            and unreviewed()
            and get("/branches/develop")["commit"]["sha"] == base
            and member(repo)
        )
    return (
        member(repo)
        and proposal(pr, repo, base, head, branch, count)
        and get("/branches/develop")["commit"]["sha"] == base
        and unreviewed()
    )


def merge_pr(repo, number, head, receipt, api, fresh, current, *, confirm=None):
    path = "/pulls/%d" % number
    if api(repo, path)["mergeable_state"] != "clean" or not fresh() or not current():
        return "pending"
    receipt.with_suffix(".merge").touch(mode=0o600, exist_ok=False)
    merged = api(repo, path + "/merge", {"sha": head, "merge_method": "merge"}, "PUT")
    if confirm is not None:
        confirm(merged)
    elif not merged.get("merged"):
        raise RuntimeError("CI setup merge not confirmed")
    return "merged"


def reconcile(repo, home, api, member, dispatch):
    def get(path):
        return api(repo, path)

    prepared = prepare_repo(repo, home, "enrollment", get, member)
    if not prepared:
        return
    info, receipt = prepared
    base = get("/branches/develop")["commit"]["sha"]
    if not re.fullmatch("[0-9a-f]{40}", base):
        return
    if not receipt.exists():
        if not eligible_tree(get("/git/trees/" + base + "?recursive=1"), get, base):
            return
        if branch_in_use(get, SETUP) or not member(repo) or get("/branches/develop")["commit"]["sha"] != base:
            return
        # Reserve before the first write. Never take over a pre-existing
        # branch or submit a second PR after an ambiguous response.
        receipt.touch(mode=0o600, exist_ok=False)
        api(repo, "/git/refs", {"ref": "refs/heads/" + SETUP, "sha": base}, "POST")
        if not member(repo):
            return
        result = api(
            repo,
            "/contents/" + WORKFLOW,
            {
                "message": "ci: verify managed pull requests with isolated fallback",
                "branch": SETUP,
                "content": base64.b64encode(TEMPLATE).decode(),
            },
            "PUT",
        )
        head = result["commit"]["sha"]
        if (
            not member(repo)
            or get("/branches/develop")["commit"]["sha"] != base
            or get("/branches/" + SETUP)["commit"]["sha"] != head
        ):
            return
        pr = api(
            repo,
            "/pulls",
            {
                "base": "develop",
                "head": SETUP,
                "title": "ci: enable managed project checks",
                "body": "Add the reviewed Stitch workflow. Require fresh checks before merging. "
                "Only verified private billing failures qualify for the PC runner.",
            },
            "POST",
        )
        receipt.write_text(json.dumps({"base": base, "head": head, "pr": pr["number"]}))
        return "pending"

    if not receipt.stat().st_size or receipt.with_suffix(".merge").exists():
        return
    saved = json.loads(receipt.read_text())
    if saved["base"] != base:
        return
    head, number = saved["head"], saved["pr"]
    path = "/pulls/%d" % number

    def current():
        return pr_current(get, member, repo, number, base, head)

    if not current():
        return
    files = get(path + "/files")
    if (
        len(files) != 1
        or files[0]["filename"] != WORKFLOW
        or files[0]["status"] != "added"
        or base64.b64decode(get("/contents/" + WORKFLOW + "?ref=" + head)["content"]) != TEMPLATE
    ):
        return

    def runs():
        return get("/actions/runs?event=pull_request&per_page=100&head_sha=" + head)

    result = runs()
    latest = latest_run(result, number, repo, base, head)
    if not latest:
        return "pending"
    if latest["conclusion"] == "success":
        jobs = get("/actions/runs/%d/jobs?per_page=100" % latest["id"])
        if jobs["total_count"] == len(jobs["jobs"]) == 1 and green(latest, jobs["jobs"][0]):
            fresh = lambda: latest_run(runs(), number, repo, base, head) == latest
            return merge_pr(repo, number, head, receipt, api, fresh, current)
        return "pending"
    if info["private"] is True:
        original = min(result["workflow_runs"], key=lambda r: r["id"])
        if original["status"] == "completed" and original["conclusion"] == "failure":
            jobs = get("/actions/runs/%d/jobs?per_page=100" % original["id"])
            if jobs["total_count"] == len(jobs["jobs"]) == 1:
                q = dict(
                    repo=repo,
                    pr=number,
                    head=head,
                    base=base,
                    workflow=WORKFLOW,
                    jobs=VERIFY,
                    branch=SETUP,
                    run=original["id"],
                    attempt=original["run_attempt"],
                    checkIds=[jobs["jobs"][0]["id"]],
                    setup=True,
                )
                if dispatch(q, current):
                    return "pending"
    return "pending" if latest["status"] != "completed" else None
