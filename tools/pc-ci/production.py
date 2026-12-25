"""Asaichi production verification. Never write to main or trigger deployment."""
import base64
import concurrent.futures
import hashlib
import re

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


def _map_concurrent(fn, items, max_workers=6):
    items = list(items)
    if len(items) <= 1:
        return [fn(item) for item in items]
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(max_workers, len(items))) as pool:
        return list(pool.map(fn, items))


def require(ok):
    if not ok:
        raise ValueError("Unverified production evidence")


def private(repo):
    return repo["private"] is True and repo["full_name"] == REPO


def identity(q, get):
    require(q["repo"] == REPO and type(q["pr"]) is int and q["pr"] > 0
            and all(re.fullmatch("[a-f0-9]{40}", q[k]) for k in ("main", "sha", "merge"))
            and re.fullmatch(r"release/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*", q["branch"]))
    pr, main_ref = _map_concurrent(get, ("/pulls/%d" % q["pr"], "/branches/main"), max_workers=2)
    require(pr["number"] == q["pr"] and pr["state"] == "closed" and pr["merged"] is True
            and pr["merge_commit_sha"] == q["merge"] and pr["base"]["ref"] == "main"
            and pr["head"]["ref"] == q["branch"] and pr["head"]["sha"] == q["sha"]
            and all(private(pr[k]["repo"]) for k in ("base", "head")))
    commit = main_ref["commit"]
    require(commit["sha"] == q["merge"] and [p["sha"] for p in commit["parents"]] == [q["main"], q["sha"]])


def runs(sha, get):
    result = get("/actions/runs?event=push&head_sha=" + sha + "&per_page=100")
    require(len(result["workflow_runs"]) == result["total_count"])
    return result["workflow_runs"]


def jobs(run, names, get):
    data = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (run["id"], run["run_attempt"]))
    rows = data["jobs"]
    require(len(rows) == data["total_count"] == len(names)
            and {j["name"] for j in rows} == names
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
    matched = []
    keys = []
    for path in JOBS:
        run = next(r for r in hosted if r["path"] == path)
        require(matches(run, "main", q["merge"]) and run["status"] == "completed"
                and run["conclusion"] in ("success", "failure"))
        require(all(type(run[k]) is int and run[k] > 0 for k in ("id", "run_attempt")))
        keys.extend([str(run["id"]), str(run["run_attempt"])])
        matched.append((path, run))
    job_lists = _map_concurrent(lambda item: jobs(item[1], JOBS[item[0]], get), matched, max_workers=2)
    refused = []
    for (_, run), rows in zip(matched, job_lists):
        blocked = False
        for job in rows:
            if job["conclusion"] == "success":
                require(job["steps"] and job["runner_id"])
                continue
            require(job["conclusion"] == "failure" and job["steps"] == []
                    and job["runner_id"] == 0 and not job["runner_name"]
                    and job["labels"] == ["ubuntu-latest"])
            blocked = True
            refused.append(job["id"])
        require(blocked == (run["conclusion"] == "failure"))
    require(refused)
    for notes in _map_concurrent(lambda jid: get("/check-runs/%d/annotations" % jid), refused, max_workers=5):
        require(len(notes) == 1 and notes[0]["annotation_level"] == "failure"
                and notes[0]["message"].startswith(billing))
    return "stitch-pc/production-" + "-".join(keys)


def definition(q, branch, get, cache=None):
    # Only adapt reviewed byte-for-byte sources. All job commands stay in the guest.
    def source(path):
        raw = base64.b64decode(get("/contents/" + path + "?ref=" + q["merge"])["content"])
        require(hashlib.sha256(raw).hexdigest() == SOURCES[path])
        return raw.decode().split("\njobs:\n", 1)[1]

    cached = cache.get(q["merge"]) if cache is not None else None
    if cached is None:
        store_body, smoke_body = _map_concurrent(source, (STORE, SMOKE), max_workers=2)
        if cache is not None:
            cache[q["merge"]] = (store_body, smoke_body)
    else:
        store_body, smoke_body = cached
    body = store_body + "\n" + smoke_body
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


def prepare(q, branch, get, write, cache=None):
    workflow, commit = _map_concurrent(
        lambda fn: fn(),
        (lambda: definition(q, branch, get, cache=cache), lambda: get("/git/commits/" + q["merge"])),
        max_workers=2,
    )
    require(commit["sha"] == q["merge"])
    tree = write("/git/trees", {"base_tree": commit["tree"]["sha"], "tree": [
        {"path": STORE, "mode": "100644", "type": "blob", "content": workflow}]})
    return write("/git/commits", {"message": "ci: verify Asaichi production " + q["merge"],
                                  "tree": tree["sha"], "parents": [q["merge"]]})["sha"]


def inspect_run(q, branch, head, get, cache=None):
    require(re.fullmatch("[a-f0-9]{40}", head))
    commit, ref, file_obj, expected, found = _map_concurrent(
        lambda fn: fn(),
        (
            lambda: get("/git/commits/" + head),
            lambda: get("/git/ref/heads/" + branch),
            lambda: get("/contents/" + STORE + "?ref=" + head),
            lambda: definition(q, branch, get, cache=cache),
            lambda: runs(head, get),
        ),
        max_workers=5,
    )
    require([p["sha"] for p in commit["parents"]] == [q["merge"]])
    require(ref["object"]["sha"] == head)
    raw = base64.b64decode(file_obj["content"])
    require(raw == expected.encode())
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
    data = get("/actions/runs/%d/jobs?per_page=100" % run["id"])
    rows = data["jobs"]
    require(len(rows) == data["total_count"] == len({j["name"] for j in rows})
            and all(j["name"] in ALL and j["run_id"] == run["id"] and j["run_attempt"] == 1
                    and j["head_sha"] == run["head_sha"] for j in rows))
    return rows


def process(q, home, api, billing, live, run_vm, finish, cache=None):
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
        head = prepare(q, branch, get, write, cache=cache)
        require(re.fullmatch("[a-f0-9]{40}", head) and live() == q)
        identity(q, get)
        # Never repeat a ref creation after an ambiguous write.
        with receipt.open("x") as file:
            file.write(head)
        write("/git/refs", {"ref": "refs/heads/" + branch, "sha": head})
        return "submitted"
    head = receipt.read_text()
    action, target = inspect_run(q, branch, head, get, cache=cache)
    if action:
        require(live() == q)
        identity(q, get)
        if action == "vm":
            run_vm(REPO, target)
        else:
            finish(q, head, target)
        return action
    return "waiting"
