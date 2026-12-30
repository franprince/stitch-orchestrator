"""Pinned production verification. Never write to main or trigger deployment."""
import base64
import hashlib
import re

import json
from pathlib import Path

# This verifier also runs independently with only the standard library.
_catalog = Path(__file__).resolve().with_name("project-profiles.json")
if not _catalog.is_file():
    _catalog = _catalog.parent.parent.parent / "src" / "project-profiles.json"
_projects = json.loads(_catalog.read_text())["projects"]
RUNNER, = (key for key, value in _projects.items() if value.get("releaseRunner"))
RELEASE = _projects[RUNNER]

REPO = RELEASE["releaseOwner"] + "/" + RUNNER
STORE = ".github/workflows/checks.yml"
SMOKE = ".github/workflows/post-deploy-smoke.yml"
SOURCES = {
    STORE: "d91d5e016aadc9a4164bd173103eb66ec2fc102763dcc52315e9beb01d5b10da",
    SMOKE: "51543b85be1b48194d001c52ba6e90c3791978b7dba4d5839dafffeee7529adb",
}
SMOKE_JOB = "Post-deploy smoke"
JOBS = {STORE: {"Verify", "Security audit", "Integration tests", "Container image"},
        SMOKE: {SMOKE_JOB}}
ALL = JOBS[STORE] | JOBS[SMOKE]
LABEL = "${{ format('stitch-pc-{0}', github.run_id) }}"
GUARD = "${{ github.repository == '" + REPO + "' && github.event.repository.private == true && github.actor == github.repository_owner && vars.BACKUP_GATED_DEPLOY != 'true' }}"


def require(ok):
    if not ok:
        raise ValueError("Unverified production evidence")


def private(repo):
    return repo["private"] is True and repo["full_name"] == REPO


def identity(q, get):
    require(q["repo"] == REPO and type(q["pr"]) is int and q["pr"] > 0
            and all(re.fullmatch("[a-f0-9]{40}", q[k]) for k in ("main", "sha", "merge"))
            and re.fullmatch(r"release/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*", q["branch"]))
    pr = get("/pulls/%d" % q["pr"])
    require(pr["number"] == q["pr"] and pr["state"] == "closed" and pr["merged"] is True
            and pr["merge_commit_sha"] == q["merge"] and pr["base"]["ref"] == "main"
            and pr["head"]["ref"] == q["branch"] and pr["head"]["sha"] == q["sha"]
            and all(private(pr[k]["repo"]) for k in ("base", "head")))
    commit = get("/branches/main")["commit"]
    require(commit["sha"] == q["merge"] and [p["sha"] for p in commit["parents"]] == [q["main"], q["sha"]])


def runs(sha, get):
    result = get("/actions/runs?event=push&head_sha=" + sha + "&per_page=100")
    require(len(result["workflow_runs"]) == result["total_count"])
    return result["workflow_runs"]


def jobs(run, names, get, *, partial=False):
    data = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (run["id"], run["run_attempt"]))
    rows = data["jobs"]
    seen = {j["name"] for j in rows}
    require(len(rows) == data["total_count"] == len(seen)
            and (seen <= names if partial else seen == names)
            and all(j["run_id"] == run["id"] and j["head_sha"] == run["head_sha"]
                    and j["run_attempt"] == run["run_attempt"] for j in rows))
    return rows


def matches(run, branch, head):
    return (run["head_branch"] == branch and run["head_sha"] == head
            and run["event"] == "push" and private(run["head_repository"])
            and run["actor"]["login"] == "franprince"
            and run["triggering_actor"]["login"] == "franprince")


def evidence(q, get, billing):
    identity(q, get)
    hosted = runs(q["merge"], get)
    require(len(hosted) == 2 and {r["path"] for r in hosted} == set(JOBS))
    refused = []
    keys = []
    for path in JOBS:
        run = next(r for r in hosted if r["path"] == path)
        require(matches(run, "main", q["merge"]) and run["status"] == "completed"
                and run["conclusion"] in ("success", "failure"))
        require(all(type(run[k]) is int and run[k] > 0 for k in ("id", "run_attempt")))
        keys.extend([str(run["id"]), str(run["run_attempt"])])
        blocked = False
        for job in jobs(run, JOBS[path], get):
            if job["conclusion"] == "success":
                require(job["steps"] and job["runner_id"])
                continue
            require(job["conclusion"] == "failure" and job["steps"] == []
                    and job["runner_id"] == 0 and not job["runner_name"]
                    and job["labels"] == ["ubuntu-latest"])
            notes = get("/check-runs/%d/annotations" % job["id"])
            require(len(notes) == 1 and notes[0]["annotation_level"] == "failure"
                    and notes[0]["message"].startswith(billing))
            blocked = True
            refused.append(job["id"])
        require(blocked == (run["conclusion"] == "failure"))
    require(refused)
    return "stitch-pc/production-" + "-".join(keys)


def definition(q, branch, get):
    # Only adapt reviewed byte-for-byte sources. All job commands stay in the guest.
    def source(path):
        raw = base64.b64decode(get("/contents/" + path + "?ref=" + q["merge"])["content"])
        require(hashlib.sha256(raw).hexdigest() == SOURCES[path])
        return raw.decode().split("\njobs:\n", 1)[1]

    body = source(STORE) + "\n" + source(SMOKE)
    body = re.sub(r"    if: >-\n.*?(?=    concurrency:)", "    if: " + GUARD + "\n", body, flags=re.S)
    body = re.sub(r"    runs-on: (?:>-\n.*?|ubuntu-latest\n)(?=    timeout-minutes:)",
                  "    runs-on: " + LABEL + "\n", body, flags=re.S)
    body = body.replace("  smoke:\n", "  smoke:\n    needs: [verify, audit, integration, docker]\n")
    body = body.replace("          ref: main\n", "")
    body = re.sub(r"(      - uses: actions/checkout@[^\n]+\n)(?:        with:\n)?",
                  r"\1        with:" + "\n          ref: " + q["merge"] + "\n", body)
    body = body.replace("${{ github.event.pull_request.base.sha || github.event.before }}", q["main"])
    require(body.count(GUARD) == body.count(LABEL) == body.count("ref: " + q["merge"]) == 5)
    return ("name: " + RELEASE["verificationName"] + "\non:\n  push:\n    branches: [" + branch +
            "]\npermissions:\n  contents: read\njobs:\n" + body)


def prepare(q, branch, get, write):
    workflow = definition(q, branch, get)
    commit = get("/git/commits/" + q["merge"])
    require(commit["sha"] == q["merge"])
    tree = write("/git/trees", {"base_tree": commit["tree"]["sha"], "tree": [
        {"path": STORE, "mode": "100644", "type": "blob", "content": workflow}]})
    return write("/git/commits", {"message": "ci: verify " + RUNNER + " production " + q["merge"],
                                  "tree": tree["sha"], "parents": [q["merge"]]})["sha"]


def verify_failure(rows, label, *, pending=False):
    """Only Verify failed, so its dependent production smoke job never ran."""
    runners = set()
    for job in rows:
        require(job["labels"] == [label])
        if pending and job["name"] in JOBS[STORE] - {"Verify"} and job["conclusion"] is None:
            require(job["status"] in ("queued", "in_progress"))
            continue
        require(job["status"] == "completed")
        if job["name"] == SMOKE_JOB:
            require(job["conclusion"] == "skipped" and job["steps"] == []
                    and job["runner_id"] in (None, 0) and job["runner_name"] in (None, ""))
            continue
        runner = job["runner_id"]
        require(type(runner) is int and runner > 0 and runner not in runners
                and re.fullmatch(r"stitch-[a-f0-9]{16}", job["runner_name"] or "")
                and any(s["name"].startswith("Run actions/checkout@") and s["conclusion"] == "success"
                        for s in job["steps"]))
        runners.add(runner)
        failures = [(s["name"], s["conclusion"]) for s in job["steps"]
                    if s["conclusion"] not in ("success", "skipped")]
        if job["name"] == "Verify":
            require(job["conclusion"] == "failure" and failures == [("Run bun run verify", "failure")])
        else:
            require(job["conclusion"] == "success" and not failures)


def inspect_run(q, branch, head, get, recheck=None):
    require(re.fullmatch("[a-f0-9]{40}", head))
    commit = get("/git/commits/" + head)
    require([p["sha"] for p in commit["parents"]] == [q["merge"]])
    require(get("/git/ref/heads/" + branch)["object"]["sha"] == head)
    raw = base64.b64decode(get("/contents/" + STORE + "?ref=" + head)["content"])
    require(raw == definition(q, branch, get).encode())
    found = runs(head, get)
    require(len(found) == 1)
    run = found[0]
    require(matches(run, branch, head) and run["path"] == STORE
            and type(run["id"]) is int and run["id"] > 0
            and type(run["run_attempt"]) is int and run["run_attempt"] in (1, 2))
    label = "stitch-pc-%d" % run["id"]
    complete = run["status"] == "completed"
    if run["run_attempt"] == 2:
        require(recheck is not None and run["id"] == q["recheckRun"]
                and recheck.is_file() and recheck.read_text() == head)
    rows = jobs(run, ALL, get, partial=not complete)
    if complete and run["conclusion"] == "failure":
        require(run["run_attempt"] == 1 and recheck is not None and run["id"] == q["recheckRun"])
        verify_failure(rows, label)
        if recheck.exists():
            require(recheck.read_text() == head)
            return None, None
        return "rerun", run["id"]
    require(complete or (run["status"] in ("queued", "in_progress", "pending") and run["conclusion"] is None))
    if not complete and run["run_attempt"] == 2 and any(j["conclusion"] == "failure" for j in rows):
        # GitHub keeps the run open until all independent store jobs finish.
        # They share one label with smoke, so reject any runnable smoke job.
        require(JOBS[STORE] <= {j["name"] for j in rows})
        verify_failure(rows, label, pending=True)
        return next_runner(rows, label)
    for job in rows:
        require(job["labels"] == [label] and job["conclusion"] in (None, "success"))
        if job["conclusion"] == "success":
            require(job["status"] == "completed" and job["runner_name"].startswith("stitch-") and job["steps"])
    if complete:
        require(run["conclusion"] == "success" and all(j["conclusion"] == "success" for j in rows))
        return "done", run["id"]
    return next_runner(rows, label)


def next_runner(rows, label):
    if any(j["status"] == "queued" for j in rows) and not any(j["status"] == "in_progress" for j in rows):
        return "vm", label
    return None, None


def process(q, home, api, billing, live, run_vm, finish):
    def get(path):
        return api(REPO, path)

    def write(path, data):
        return api(REPO, path, data, "POST")

    branch = evidence(q, get, billing)
    receipts = home / "production"
    receipts.mkdir(mode=0o700, exist_ok=True)
    receipt = receipts / branch.split("/")[1]
    if not receipt.exists():
        require(not get("/git/matching-refs/heads/" + branch))
        head = prepare(q, branch, get, write)
        require(re.fullmatch("[a-f0-9]{40}", head))
        identity(q, get)
        require(live() == q)
        # Never repeat a ref creation after an ambiguous write.
        with receipt.open("x") as file:
            file.write(head)
        write("/git/refs", {"ref": "refs/heads/" + branch, "sha": head})
        return "submitted"
    head = receipt.read_text()
    allowed = q.get("recheckRun")
    recheck = receipts / ("recheck-%d" % allowed) if type(allowed) is int and allowed > 0 else None
    action, target = inspect_run(q, branch, head, get, recheck)
    if action == "rerun":
        identity(q, get)
        require(get("/git/ref/heads/" + branch)["object"]["sha"] == head)
        # A run may have advanced while we were checking the first attempt.
        latest = get("/actions/runs/%d" % target)
        require(matches(latest, branch, head) and latest["path"] == STORE and latest["id"] == target
                and latest["run_attempt"] == 1 and latest["status"] == "completed"
                and latest["conclusion"] == "failure")
        require(live() == q)
        # A lost response or concurrent poll must never issue another full rerun.
        try:
            with recheck.open("x") as file:
                file.write(head)
        except FileExistsError:
            return "waiting"
        write("/actions/runs/%d/rerun" % target, None)
        return "submitted"
    if action:
        identity(q, get)
        require(live() == q)
        if action == "vm":
            run_vm(REPO, target)
        else:
            finish(q, head, target)
        return action
    return "waiting"
