"""Asaichi production verification. Never write to main or trigger deployment."""
import base64
import hashlib
import re

import verify

REPO = "franprince/asaichi-coffee"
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
GUARD = "${{ github.repository == 'franprince/asaichi-coffee' && github.event.repository.private == true && github.actor == github.repository_owner && vars.BACKUP_GATED_DEPLOY != 'true' }}"


def require(ok):
    if not ok:
        raise ValueError("Unverified production evidence")


def private(repo):
    return verify.private_repo(REPO, repo, reject_fork=False)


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
    return verify.push_runs(get, sha, require)


def jobs(run, names, get):
    return verify.attempt_jobs(run, names, get, require)


def matches(run, branch, head):
    return verify.push_run_matches(run, REPO, branch, head, "franprince", reject_fork=False)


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
        keys.extend([str(run["id"]), str(run["run_attempt"])])
        blocked = False
        for job in jobs(run, JOBS[path], get):
            if job["conclusion"] == "success":
                require(job["steps"] and job["runner_id"])
                continue
            require(verify.billing_refusal(job, get, billing, (["ubuntu-latest"],)))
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
    return ("name: Asaichi production verification\non:\n  push:\n    branches: [" + branch +
            "]\npermissions:\n  contents: read\njobs:\n" + body)


def prepare(q, branch, get, write):
    return verify.create_commit(q["merge"], {STORE: definition(q, branch, get)},
                                "ci: verify Asaichi production " + q["merge"], get, write, require)


def inspect_run(q, branch, head, get):
    require(verify.SHA.fullmatch(head))
    verify.check_parent(head, q["merge"], get, require)
    require(get("/git/ref/heads/" + branch)["object"]["sha"] == head)
    raw = base64.b64decode(get("/contents/" + STORE + "?ref=" + head)["content"])
    require(raw == definition(q, branch, get).encode())
    found = runs(head, get)
    require(found)
    require(len(found) == 1)
    run = found[0]
    require(matches(run, branch, head) and run["path"] == STORE and run["run_attempt"] == 1)
    label = "stitch-pc-%d" % run["id"]
    complete = run["status"] == "completed"
    rows = jobs(run, ALL, get) if complete else pending(run, get)
    for job in rows:
        require(job["labels"] == [label] and job["conclusion"] in (None, "success"))
        if job["conclusion"] == "success":
            require(job["runner_name"].startswith("stitch-") and job["steps"])
    if complete:
        require(run["conclusion"] == "success" and all(j["conclusion"] == "success" for j in rows))
        return "done", run["id"]
    if any(j["status"] == "queued" for j in rows) and not any(j["status"] == "in_progress" for j in rows):
        return "vm", label
    return None, None


def pending(run, get):
    return verify.attempt_jobs(run, ALL, get, require, complete=False, attempt=1,
                               path="/actions/runs/%d/jobs?per_page=100" % run["id"])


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
        def guard():
            require(live() == q)
            identity(q, get)

        # Never repeat a ref creation after an ambiguous write.
        verify.reserve_ref(branch, receipt, get, write, require, lambda: prepare(q, branch, get, write), guard)
        return "submitted"
    head = receipt.read_text()
    action, target = inspect_run(q, branch, head, get)
    if action:
        require(live() == q)
        identity(q, get)
        if action == "vm":
            run_vm(REPO, target)
        else:
            finish(q, head, target)
        return action
    return "waiting"
