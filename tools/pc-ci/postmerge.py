"""Verify current private merges without changing a project or deployment branch."""

import hashlib
import json
import re
from dataclasses import dataclass
from urllib.parse import urlencode

import native
from enroll import OWNER, PROJECT, TEMPLATE, WORKFLOW

SHA = re.compile("[a-f0-9]{40}")
BRANCHES = ("develop", "main")
SEPARATE = OWNER + "/asaichi-coffee"
RUNNER = "${{ format('stitch-pc-{0}', github.run_id) }}"
MANAGED = {
    hashlib.sha256(TEMPLATE).hexdigest(),
    "202d396e8e7edef227e66b3fa0aa6b0d3975aef9876d38f234a9872ee4e42f19",
    "319b9e38ceb72d83d2ddf37ccd26eabe5ce76e17ce9294a09b03d506b7e0b0a0",
    "08a404e5877bb4553b7582456c2ac8e29ea9bb5a6702659cac9810b80f8317b7",
}


def check(ok):
    if not ok:
        raise ValueError("Unverified post-merge CI")


def private(repo, info):
    return info["full_name"] == repo and info["private"] is True and not info["fork"]


@dataclass(frozen=True)
class Merge:
    repo: str
    branch: str
    sha: str
    base: str
    head: str
    pr: int


def current(repo, branch, get):
    check(PROJECT.fullmatch(repo) and repo != SEPARATE and branch in BRANCHES)
    info = get("")
    if not private(repo, info) or info["archived"] or info["disabled"]:
        return
    refs = [r for r in get("/git/matching-refs/heads/" + branch) if r["ref"] == "refs/heads/" + branch]
    if not refs:
        return
    check(len(refs) == 1)
    sha = refs[0]["object"]["sha"]
    check(SHA.fullmatch(sha))
    commit = get("/git/commits/" + sha)
    if commit["sha"] != sha or len(commit["parents"]) != 2:
        return
    base, head = (p["sha"] for p in commit["parents"])
    check(SHA.fullmatch(base) and SHA.fullmatch(head))
    prs = get("/commits/" + sha + "/pulls?per_page=100")
    check(len(prs) < 100)
    candidates = [p for p in prs if p["merge_commit_sha"] == sha and p["base"]["ref"] == branch]
    if len(candidates) != 1:
        return
    number = candidates[0]["number"]
    pr = get(f"/pulls/{number}")
    check(
        pr["state"] == "closed"
        and pr["number"] == number
        and pr["merged"] is True
        and pr["merged_by"]["login"] == OWNER
        and pr["merge_commit_sha"] == sha
        and pr["base"]["ref"] == branch
        and pr["base"]["sha"] == base
        and pr["head"]["sha"] == head
        and all(private(repo, pr[k]["repo"]) for k in ("head", "base"))
    )
    return Merge(repo, branch, sha, base, head, number)


def applicable(config, branch):
    events = config["on"]
    if isinstance(events, str):
        events = [events]
    check(
        isinstance(events, (list, dict))
        and set(events)
        <= {"push", "pull_request", "schedule", "workflow_call", "workflow_dispatch", "release"}
    )
    if "push" not in events:
        return False
    opts = (events["push"] or {}) if isinstance(events, dict) else {}
    # Every unfiltered push workflow must be part of the verified set.
    if not opts:
        return True
    check(set(opts) <= {"branches", "tags"})
    branches = opts.get("branches", [])
    check(isinstance(branches, list) and all(re.fullmatch("[A-Za-z0-9_.-]+", b) for b in branches))
    return branch in branches


def workflow(raw, managed, merge, ref, pc):
    """Keep the source steps, matrix and dependency graph. Bind every checkout to the merge."""
    text = raw.decode()
    config, nodes = native.parse(text)
    check(set(config) <= {"name", "on", "permissions", "jobs", "concurrency"})
    if managed:
        check(hashlib.sha256(raw).hexdigest() in MANAGED)
    fields = native.mapping(nodes["jobs"])
    edits, names = [], []
    for key, job in config["jobs"].items():
        check(not set(job).intersection({"uses", "environment", "secrets", "continue-on-error"}))
        permissions = job.get("permissions", config.get("permissions", {}))
        check(isinstance(permissions, dict) and all(v in ("read", "none") for v in permissions.values()))
        runner = job["runs-on"]
        if not managed:
            check(runner in native.UBUNTU or runner in [native.selector(h) for h in native.UBUNTU])
        # The guard installed by native.adapt is true for pushes and must be preserved.
        check(
            job.get("if") in (None, native.PREFIX + native.LABEL_GUARD + " }}") and not job.get("concurrency")
        )
        names.extend(native.names(job, key))
        steps = job["steps"]
        check(
            any(step.get("run") for step in steps[1:])
            and re.fullmatch(r"actions/checkout@[a-f0-9]{40}", steps[0].get("uses", ""))
        )
        check(
            not steps[0].get("if") and set(steps[0].get("with", {})) <= {"fetch-depth", "persist-credentials"}
        )
        check(not any("continue-on-error" in s for s in steps))
        check(not any(s.get("uses", "").lower().startswith("actions/checkout") for s in steps[1:]))
        if not managed:
            # Only plain verification jobs. No deployment credentials, local actions,
            # dynamic ref selection, publications or writes to external services.
            check(
                all(
                    "uses" not in s
                    or re.fullmatch(
                        r"(?:actions/(?:checkout|setup-node|setup-python|setup-go|setup-java|cache)|oven-sh/setup-bun|astral-sh/setup-uv)@[a-f0-9]{40}",
                        s["uses"],
                    )
                    for s in steps
                )
            )
            inspected = json.dumps({k: v for k, v in job.items() if k not in ("runs-on", "if")})
            check(
                not re.search(
                    r"\b(?:github|secrets|vars)\b|github_|\b(?:deploy|publish|release|upload|webhook)\w*\b",
                    inspected,
                    re.IGNORECASE,
                )
            )
        job_fields = native.mapping(fields[key])
        node = job_fields["runs-on"]
        edits.append(
            (node.start_mark.index, node.end_mark.index, json.dumps(RUNNER if pc else "ubuntu-24.04"))
        )
        checkout = native.mapping(job_fields["steps"].value[0])
        pos = job_fields["steps"].value[0].start_mark
        check(not job_fields["steps"].value[0].flow_style)
        options = {**steps[0].get("with", {}), "ref": merge.sha, "persist-credentials": "false"}
        if "with" in checkout:
            node = checkout["with"]
            edits.append((node.start_mark.index, node.end_mark.index, json.dumps(options)))
        else:
            edits.append((pos.index, pos.index, "with: " + json.dumps(options) + "\n" + " " * pos.column))
        job["runs-on"] = RUNNER if pc else "ubuntu-24.04"
        steps[0]["with"] = options
    check(0 < len(names) <= 64 and len(set(names)) == len(names))
    # Replace trigger, top-level permissions and concurrency. Leave the jobs intact.
    start = nodes["jobs"].start_mark
    check(not nodes["jobs"].flow_style)
    for a, b, value in sorted(edits, reverse=True):
        text = text[:a] + value + text[a + len(text[a:b].rstrip()) :]
    header = (
        "name: Stitch post-merge "
        + ("PC" if pc else "CI")
        + "\non:\n  push:\n    branches: ["
        + ref
        + "]\npermissions:\n  contents: read\n"
    )
    result = header + "jobs:\n" + " " * start.column + text[start.index :]
    parsed = native.parse(result)[0]
    check(
        parsed["on"] == {"push": {"branches": [ref]}}
        and parsed["jobs"] == config["jobs"]
        and set(parsed) == {"name", "on", "permissions", "jobs"}
        and parsed["permissions"] == {"contents": "read"}
    )
    return result, sorted(names)


def sources(merge, get):
    tree = get("/git/trees/" + merge.sha + "?recursive=1")
    check(tree["truncated"] is False)
    checks, pushes = {}, {}
    for item in tree["tree"]:
        path = item["path"]
        if not path.startswith(".github/workflows/") or not path.endswith((".yml", ".yaml")):
            continue
        check(native.PATH.fullmatch(path) and item["mode"] == "100644" and 0 < item["size"] <= 128000)
        sha, raw = native.file_at(get, path, merge.sha)
        check(sha == item["sha"])
        config = native.parse(raw.decode())[0]
        if applicable(config, merge.branch):
            pushes[path] = raw
        elif path == WORKFLOW:
            check(hashlib.sha256(raw).hexdigest() in MANAGED)
            checks[path] = raw
        elif isinstance(config["on"], dict) and "pull_request" in config["on"]:
            # Only already-enrolled native PR checks with an explicit compatible base.
            opts = config["on"]["pull_request"] or {}
            if merge.branch in opts.get("branches", [merge.branch]):
                check(
                    set(opts) <= {"branches", "types"}
                    and all(
                        job["runs-on"] in [native.selector(h) for h in native.UBUNTU]
                        for job in config["jobs"].values()
                    )
                )
                checks[path] = raw
    check(len(pushes or checks) <= 12)
    return pushes or checks, bool(pushes)


def runs(get, sha):
    response = get("/actions/runs?" + urlencode({"event": "push", "head_sha": sha, "per_page": 100}))
    check(len(response["workflow_runs"]) == response["total_count"])
    return response["workflow_runs"]


def create(merge, files, branch, receipt, get, post, fresh):
    if not receipt.exists():
        check(not get("/git/matching-refs/heads/" + branch))
        fresh()
        commit = get("/git/commits/" + merge.sha)
        tree = post(
            "/git/trees",
            {
                "base_tree": commit["tree"]["sha"],
                "tree": [
                    {"path": path, "mode": "100644", "type": "blob", "content": content}
                    for path, (content, _) in files.items()
                ],
            },
        )
        head = post(
            "/git/commits",
            {
                "message": "ci: verify " + merge.branch + " merge " + merge.sha,
                "tree": tree["sha"],
                "parents": [merge.sha],
            },
        )["sha"]
        check(SHA.fullmatch(head))
        fresh()
        with receipt.open("x") as f:
            f.write(head)
        post("/git/refs", {"ref": "refs/heads/" + branch, "sha": head})
        return
    head = receipt.read_text()
    check(SHA.fullmatch(head) and get("/git/ref/heads/" + branch)["object"]["sha"] == head)
    check([p["sha"] for p in get("/git/commits/" + head)["parents"]] == [merge.sha])
    for path, (expected, _) in files.items():
        check(native.file_at(get, path, head)[1] == expected.encode())
    return head


def inspect(merge, files, head, branch, get, billing, pc=False):
    found = runs(get, head)
    check(found)
    check(len(found) == len(files) and {r["path"] for r in found} == set(files))
    refused, queued, outcomes = [], [], []
    for run in sorted(found, key=lambda r: r["path"]):
        rid, attempt = run["id"], run["run_attempt"]
        check(
            all(type(n) is int and n > 0 for n in (rid, attempt))
            and run["head_sha"] == head
            and run["head_branch"] == branch
            and run["event"] == "push"
            and private(merge.repo, run["head_repository"])
            and run["actor"]["login"] == run["triggering_actor"]["login"] == OWNER
            and (not pc or attempt == 1)
        )
        if run["status"] != "completed" and not pc:
            return "waiting", None
        data = get(f"/actions/runs/{rid}/attempts/{attempt}/jobs?per_page=100")
        rows = data["jobs"]
        done = run["status"] == "completed"
        expected = files[run["path"]][1]
        names = {j["name"] for j in rows}
        check(len(names) == len(rows) == data["total_count"] and names <= set(expected))
        if done:
            check(names == set(expected))
        blocked = False
        label = f"stitch-pc-{rid}"
        for job in rows:
            check(job["run_id"] == rid and job["run_attempt"] == attempt and job["head_sha"] == head)
            if pc:
                check(job["labels"] == [label])
            if not done and job["status"] in ("queued", "waiting", "in_progress"):
                if job["status"] == "queued":
                    queued.append(label)
                continue
            check(job["status"] == "completed")
            if job["conclusion"] == "success":
                passed = [s["name"] for s in job["steps"] if s["conclusion"] == "success"]
                check(
                    job["runner_id"] > 0
                    and (not pc or re.fullmatch("stitch-[a-f0-9]{16}", job["runner_name"]))
                    and any(s.startswith("Run actions/checkout@") for s in passed)
                )
                if run["path"] == WORKFLOW:
                    check("Run project checks" in passed)
                else:
                    check(not any(s["conclusion"] != "success" for s in job["steps"]))
                continue
            check(
                not pc
                and job["conclusion"] == "failure"
                and job["runner_id"] == 0
                and not job["runner_name"]
                and job["steps"] == []
                and job["labels"] in (["ubuntu-latest"], ["ubuntu-24.04"])
            )
            notes = get(f"/check-runs/{job['id']}/annotations")
            check(
                len(notes) == 1
                and notes[0]["annotation_level"] == "failure"
                and notes[0]["message"].startswith(billing)
            )
            blocked = True
            refused.append(job["id"])
        if done:
            check(run["conclusion"] == ("failure" if blocked else "success"))
        outcomes.append((rid, attempt, done))
    if queued:
        return "vm", queued[0]
    if not all(done for _, _, done in outcomes):
        return "waiting", None
    if refused:
        return "blocked", hashlib.sha256(json.dumps([outcomes, sorted(refused)]).encode()).hexdigest()[:20]
    return "success", [rid for rid, _, _ in outcomes]


def reconcile(repo, branch, home, api, active, billing, run_vm):
    def get(path):
        return api(repo, path)

    def post(path, data):
        return api(repo, path, data, "POST")

    if not active(repo):
        return
    merge = current(repo, branch, get)
    if not merge:
        return

    def fresh():
        check(current(repo, branch, get) == merge and active(repo))

    folder = home / "postmerge" / repo.split("/")[1] / (branch + "-" + merge.sha)
    final = folder / "verified"
    if final.exists():
        return
    raw, existing = sources(merge, get)
    if not raw:
        return

    def generate(ref, pc):
        return {path: workflow(content, path == WORKFLOW, merge, ref, pc) for path, content in raw.items()}

    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    prefix = "stitch-pc/post-" + branch + "-" + merge.sha
    source = generate(prefix, False)
    hosted, ref = merge.sha, branch
    if not existing:
        # Managed PR-only projects lack a push run. GitHub gets the first attempt.
        check(not runs(get, merge.sha))
        ref = prefix
        hosted = create(merge, source, ref, folder / "hosted", get, post, fresh)
        if not hosted:
            return "hosted"

    def original():
        return inspect(merge, source, hosted, ref, get, billing)

    state, result = original()
    if state == "waiting":
        return state
    if state == "blocked":
        pc_ref = prefix + "-" + result
        files = generate(pc_ref, True)

        def eligible():
            check(original() == ("blocked", result))
            fresh()

        head = create(merge, files, pc_ref, folder / result, get, post, eligible)
        if not head:
            return "submitted"
        state, target = inspect(merge, files, head, pc_ref, get, billing, True)
        if state == "waiting":
            return state
        eligible()
        if state == "vm":
            run_vm(repo, target)
            # Complete the last job in this cycle instead of waiting behind new PRs.
            state, target = inspect(merge, files, head, pc_ref, get, billing, True)
            if state != "success":
                return "vm"
            check(get("/git/ref/heads/" + pc_ref)["object"]["sha"] == head)
            eligible()
        check(state == "success")
        result = target
    elif existing:
        # Native hosted evidence is already visible on the actual commit.
        return
    check(state == "success" and result)
    url = "https://github.com/" + repo + "/actions/runs/" + str(result[0])
    context = "Stitch post-merge / " + branch
    statuses = get("/commits/" + merge.sha + "/statuses?per_page=100")
    check(len(statuses) < 100)
    prior = next((s for s in statuses if s["context"] == context), None)
    fresh()
    if prior:
        check(
            prior["state"] == "success" and prior["target_url"] == url and prior["creator"]["login"] == OWNER
        )
    else:
        (folder / "reporting").touch(mode=0o600, exist_ok=False)
        status = post(
            "/statuses/" + merge.sha,
            {
                "state": "success",
                "context": context,
                "description": f"Verificación del merge #{merge.pr} completada",
                "target_url": url,
            },
        )
        check(status["state"] == "success" and status["context"] == context and status["target_url"] == url)
    final.write_text(json.dumps(result))
    return "verified"
