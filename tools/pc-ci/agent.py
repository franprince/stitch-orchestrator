"""Host-side dispatcher. No checkout, shell commands from PRs, or credentials in the guest."""
import base64
import hashlib
import json
import os
import pathlib
import re
import secrets
import subprocess
import tempfile
import time
from urllib.parse import urlencode

from profiles import BRANCHES, CONTROL, PROJECTS, RELEASE, RUNNER
import native
import production
import postmerge
import thermal_retry
from enroll import OWNER, PROJECT, SETUP, TEMPLATE, VERIFY, WORKFLOW, green, reconcile

HOME = pathlib.Path(__file__).resolve().parent
LABEL = "stitch-ci-pc"
REPOS = {OWNER + "/" + profile.get("slug", key) for key, profile in PROJECTS.items()}
RELEASE_REPO = OWNER + "/" + RUNNER
INTEGRATION = BRANCHES["integration"]
MANAGED = set()
NATIVE = set()
BILLING = ("The job was not started because recent account payments have failed "
           "or your spending limit needs to be increased.")
STORE_JOBS = set(RELEASE["jobs"])


def target_base(q):
    if "custom" in q:
        if (q["repo"] not in NATIVE or "releaseDevelop" in q
                or not all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base"))
                or not isinstance(q["custom"], list) or not 0 < len(q["custom"]) <= 12
                or sum(k in q for k in ("setup", "dependabot", "loop", "batch")) != 1
                or ".." in q["branch"]):
            return None
        for flow in q["custom"]:
            if (set(flow) != {"workflow", "jobs", "checkIds", "run", "attempt"}
                    or not native.PATH.fullmatch(flow["workflow"]) or flow["workflow"] == WORKFLOW
                    or not flow["jobs"] or not flow["checkIds"]
                    or not all(type(n) is int and n > 0 for n in (flow["run"], flow["attempt"], *flow["checkIds"]))):
                return None
        if q.get("setup") is True and q["branch"] == native.BRANCH:
            return "develop"
        if q.get("dependabot") is True and re.fullmatch(r"dependabot/[a-zA-Z0-9_./+-]+", q["branch"]):
            return "develop"
        if (q.get("loop") is True or q.get("batch") is True) and re.fullmatch(
                r"(?:stitch/|" + re.escape(INTEGRATION) + r")[a-zA-Z0-9_./+-]+", q["branch"]):
            return "develop"
        return None
    if q["repo"] in MANAGED:
        if (sum(key in q for key in ("setup", "dependabot", "loop")) != 1
                or q.get("workflow") != WORKFLOW or q["jobs"] != VERIFY or "releaseDevelop" in q
                or not all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base"))
                or ".." in q["branch"]):
            return None
        if q.get("setup") is True and q["branch"] == SETUP:
            return "develop"
        if q.get("dependabot") is True and re.fullmatch(r"dependabot/[a-zA-Z0-9_./+-]+", q["branch"]):
            return "develop"
        if q.get("loop") is True and re.fullmatch(r"stitch/[a-zA-Z0-9_./+-]+", q["branch"]):
            return "develop"
        return None
    if "setup" in q or "loop" in q:
        return None
    if "dependabot" in q:
        if (q["dependabot"] is True and "releaseDevelop" not in q
                and q["repo"] == RELEASE_REPO
                and q["workflow"] == ".github/workflows/checks.yml"
                and len(q["jobs"]) == 4 and set(q["jobs"]) == STORE_JOBS
                and re.fullmatch(r"dependabot/[a-zA-Z0-9_./+-]+", q["branch"])
                and ".." not in q["branch"]
                and all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base"))):
            return "develop"
        return None
    if "releaseDevelop" not in q:
        return "develop"
    if (q["repo"] == RELEASE_REPO
            and q["workflow"] == ".github/workflows/checks.yml"
            and len(q["jobs"]) == 4 and set(q["jobs"]) == STORE_JOBS
            and re.fullmatch(r"release/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*", q["branch"])
            and all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base", "releaseDevelop"))):
        return "main"
    return None


def trusted_release(q, get, *, pinned=False):
    # During rollout main still has the old workflow. Require the exact
    # reviewed workflow on the pinned develop commit and the release head.
    if not pinned and get("/branches/develop")["commit"]["sha"] != q["releaseDevelop"]:
        return False
    path = "/contents/" + q["workflow"] + "?ref="
    source = get(path + q["releaseDevelop"])
    candidate = get(path + q["head"])
    return (source["sha"] == candidate["sha"]
            and b"github.base_ref == 'main' && startsWith(github.head_ref, 'release/')" in
            base64.b64decode(source["content"]))


def trusted_dependency(q, get):
    path = "/contents/" + q["workflow"] + "?ref="
    source = get(path + q["base"])
    candidate = get(path + q["head"])
    return (source["sha"] == candidate["sha"]
            and b"github.event.pull_request.user.id == 49699333" in
            base64.b64decode(source["content"]))


def split_queues(managed, snapshot):
    results, errors = [], []
    for maintainer, name in ((False, "Projects"), (True, "Maintainer")):
        try:
            value = worker_queue(managed=managed, maintainer=maintainer, snapshot=snapshot)
            if managed or snapshot:
                if not isinstance(value, dict) or not isinstance(value.get("fallback", []), list):
                    raise ValueError("Invalid project directory")
            if not managed:
                offers = value.get("requests") if snapshot else value
                if not isinstance(offers, list) or not all(
                        isinstance(q, dict) and isinstance(q.get("repo"), str) for q in offers):
                    raise ValueError("Invalid PC offers")
            results.append(value)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
            if snapshot:
                # Let the polling loop fall back to managed and offers. Each
                # fallback read can still serve one volume if the other fails.
                raise
            print(name + " queue unavailable", flush=True)
            errors.append(exc)
            results.append({"unavailable": True} if managed else [])
    if len(errors) == 2:
        raise errors[0]
    return results


def queue(managed=False, snapshot=False, **operation):
    if os.environ.get("STITCH_SPLIT_WORKERS") != "1" or operation:
        return worker_queue(managed=managed, snapshot=snapshot, **operation)
    # Each volume owns its offers. Only the orchestrator's fallback membership
    # crosses into the projects directory. Never infer a pause from an outage.
    control = OWNER + "/" + CONTROL
    primary, other = split_queues(managed, snapshot)
    if managed or snapshot:
        members = [r for r in primary.get("fallback", []) if r != control]
        if control in other.get("fallback", []):
            members.append(control)
        directory = {**primary, "fallback": members}
        if managed:
            return directory
        primary, other = primary["requests"], other["requests"]
    offers = ([q for q in primary if q["repo"] != control]
              + [q for q in other if q["repo"] == control and "groupOffer" not in q])
    return {**directory, "requests": offers} if snapshot else offers


def worker_queue(managed=False, completion=None, ack=None, recover=None, decline=None, group=None,
                 maintainer=False, snapshot=False):
    host = os.environ.get("STITCH_SSH")
    volume = "stitch-maintainer-state" if maintainer else "stitch-orchestrator-state"
    remote = (f'set -eu; id=$(sudo -n docker ps -q -f volume={volume}); '
              'test "$(echo "$id" | wc -l)" -eq 1 && test -n "$id"; '
              'sudo -n docker exec "$id" bun src/')
    if group is not None:
        operation, key = group
        if operation not in ("claim-group", "release-group") or not re.fullmatch("[a-f0-9]{64}", key):
            raise ValueError("Invalid group request")
        remote += "pc-queue.ts " + operation + " " + key
    elif recover is not None:
        hosted, pc = recover
        if type(hosted) is not int or type(pc) is not int or not 0 < hosted < pc:
            raise ValueError("Invalid release runs")
        remote += "release-runner.ts %d %d" % (hosted, pc)
    elif decline is not None:
        if not re.fullmatch("[a-f0-9]{64}", decline):
            raise ValueError("Invalid thermal inspection")
        remote += "pc-queue.ts decline-thermal " + decline
    elif ack is not None:
        if not re.fullmatch("[a-f0-9]{64}", ack):
            raise ValueError("Invalid Loop request")
        remote += "loop-checks.ts " + ack
    elif completion:
        merge, head, run = completion
        if not all(re.fullmatch("[a-f0-9]{40}", sha) for sha in (merge, head)) or type(run) is not int or run <= 0:
            raise ValueError("Invalid production result")
        remote += "production-pc.ts %s %s %d" % completion
    elif snapshot:
        remote += "pc-queue.ts snapshot"
    else:
        remote += "pc-queue.ts managed" if managed else "pc-queue.ts offers"
    if not host:
        raise ValueError("Missing SSH target")
    output = subprocess.check_output(
        ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
         "-oConnectTimeout=8", "-oForwardAgent=no", "--", host, remote], timeout=90 if completion or recover else 25)
    if recover is not None:
        return json.loads(output) is True
    if not completion and ack is None and decline is None:
        return json.loads(output)


def _read_snapshot():
    data = queue(snapshot=True)
    if not isinstance(data, dict):
        raise ValueError("Invalid queue snapshot")
    return data


def projects(result=None, key="projects"):
    if result is None:
        result = queue(managed=True)
    if not isinstance(result, dict):
        return set()
    return {name for name in result.get(key, [])
            if isinstance(name, str) and PROJECT.fullmatch(name)
            and (key == "fallback" or (name not in REPOS and name != OWNER + "/" + CONTROL))}


def member(repo):
    return repo in MANAGED and repo in projects()


def active(repo):
    return repo in NATIVE and repo in projects(key="fallback")


def api(repo, path="", data=None, method="GET"):
    if repo not in REPOS and repo not in MANAGED and repo not in NATIVE:
        raise ValueError("Outside configured projects")
    args = ["gh", "api", "--hostname", "github.com", "-X", method, "repos/" + repo + path]
    if data is not None:
        args.extend(["--input", "-"])
    result = subprocess.run(args, input=json.dumps(data).encode() if data else None,
                            capture_output=True, timeout=35, check=False)
    if result.returncode:
        # Never log response bodies or the encoded runner config.
        raise RuntimeError("GitHub request failed: " + method + " " + path.split("?")[0])
    return json.loads(result.stdout) if result.stdout else None


def same_run(q, run):
    return (run["head_sha"] == q["head"] and run["head_branch"] == q["branch"]
            and run["event"] == "pull_request" and run["path"] == q["workflow"]
            and run["head_repository"]["full_name"] == q["repo"]
            and run["head_repository"]["private"] is True
            and any(p["number"] == q["pr"] and p["head"]["sha"] == q["head"]
                    and p["base"]["sha"] == q["base"] and p["base"]["ref"] == target_base(q)
                    for p in run["pull_requests"]))


def current(q, pr):
    if q.get("setup") and pr["user"]["login"] != OWNER:
        return False
    if (q["repo"] in MANAGED or "custom" in q) and (pr.get("requested_reviewers") or pr.get("requested_teams")
            or any(label["name"].lower() in ("hold","blocked","do-not-merge","do not merge","wip","ignore","invalid") for label in pr["labels"])):
        return False
    if q.get("dependabot"):
        user = pr.get("user", {})
        if (user.get("login") != "dependabot[bot]" or user.get("id") != 49699333
                or user.get("type") != "Bot" or pr.get("requested_reviewers") or pr.get("requested_teams")):
            return False
    return (pr["number"] == q["pr"] and pr["state"] == "open" and not pr["draft"]
            and not pr["merged"] and not pr["auto_merge"]
            and pr["base"]["sha"] == q["base"] and pr["base"]["ref"] == target_base(q)
            and pr["head"]["sha"] == q["head"] and pr["head"]["ref"] == q["branch"]
            and all(pr[x]["repo"]["full_name"] == q["repo"]
                    and pr[x]["repo"]["private"] is True for x in ("head", "base")))


def rejected(q, run, jobs, get):
    if (not same_run(q, run) or run["id"] != q["run"] or run["run_attempt"] != q["attempt"]
            or run["status"] != "completed" or run["conclusion"] != "failure"):
        return False
    ids = []
    seen = []
    for job in jobs:
        if job["conclusion"] == "skipped" and job["name"] not in q["jobs"]:
            continue
        if (job["run_id"] != q["run"] or job["head_sha"] != q["head"]
                or job["run_attempt"] != q["attempt"]):
            return False
        seen.append(job["name"])
        if job["conclusion"] == "success":
            continue
        if (job["conclusion"] != "failure" or job["runner_id"] != 0 or job["runner_name"]
                or job["steps"] != [] or job["labels"] not in (["ubuntu-latest"], ["ubuntu-24.04"])):
            return False
        notes = get("/check-runs/%d/annotations" % job["id"])
        if len(notes) != 1 or notes[0]["annotation_level"] != "failure" or not notes[0]["message"].startswith(BILLING):
            return False
        ids.append(job["id"])
    return bool(ids) and sorted(ids) == sorted(q["checkIds"]) and sorted(seen) == sorted(q["jobs"])


def direct_run(q, run, attempt=1):
    actor = run.get("actor") or {}
    return (q["repo"] in MANAGED and q.get("loop") is True
            and q["branch"].startswith("stitch/") and same_run(q, run)
            and len(run["pull_requests"]) == 1 and run["run_attempt"] == attempt
            and (actor.get("login") == OWNER or
                 (actor.get("login") == "google-labs-stitch[bot]" and actor.get("id") == 315546542)))


def thermal_receipt(q):
    return HOME / "dispatched" / ("thermal-%d" % q["thermal"]["run"])


def thermal_target(q, history, content, get):
    """Reprove the first PC assignment before retry, pickup and confirmation."""
    latest = history[0]
    failed = q["thermal"]
    attempt = latest["run_attempt"]
    if (q.get("loop") is not True or q["repo"] not in MANAGED or q["repo"] in REPOS
            or target_base(q) != "develop" or not same_run(q, latest)
            or len(latest["pull_requests"]) != 1 or latest["id"] != failed["run"]
            or any(type(failed[k]) is not int or failed[k] <= 0 for k in ("run", "job", "until"))
            or attempt not in (1, 2) or (attempt == 2 and latest["triggering_actor"]["login"] != OWNER)):
        return
    if q.get("direct"):
        if (content != TEMPLATE or not direct_run(q, latest, attempt)
                or q["run"] != latest["id"] or q["checkIds"] != [failed["job"]] or q["attempt"] != 1):
            return
        target = "stitch-direct-%d" % latest["id"]
    else:
        if (len(history) < 2 or history[1]["id"] != q["run"] or latest["actor"]["login"] != OWNER
                or latest["id"] <= q["run"] or len(q["checkIds"]) != 1):
            return
        jobs = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (q["run"], q["attempt"]))
        if jobs["total_count"] != 1 or len(jobs["jobs"]) != 1 or not rejected(q, history[1], jobs["jobs"], get):
            return
        target = "stitch-pc-%d" % latest["id"]
    proof = thermal_retry.proven(HOME, q, target, get)
    return target if proof else proof


def thermal_action(q, history, content, get):
    latest = history[0]
    target = thermal_target(q, history, content, get)
    if target is None:
        return
    receipt = thermal_receipt(q)
    if latest["run_attempt"] == 1:
        if (latest["status"] == "completed" and latest["conclusion"] == "failure"
                and not receipt.exists() and time.time() * 1000 < q["thermal"]["until"]):
            if target:
                return "thermal-retry"
            if re.fullmatch("[a-f0-9]{64}", q.get("thermalId", "")):
                return "thermal-declined"
        return
    if not target or latest["status"] != "queued" or not receipt.is_file():
        return
    data = get("/actions/runs/%d/attempts/2/jobs?per_page=100" % latest["id"])
    if data["total_count"] != 1 or len(data["jobs"]) != 1:
        return
    job = data["jobs"][0]
    if (job["status"] == "queued" and job["runner_id"] in (0, None) and not job.get("runner_name")
            and job["run_id"] == latest["id"] and job["run_attempt"] == 2 and job["labels"] == [target]
            and job["name"] == VERIFY[0] and job["head_sha"] == q["head"]
            and job["id"] > 0 and job["id"] != q["thermal"]["job"]):
        return target


def matching_pr_runs(q, get):
    query = urlencode({"event": "pull_request", "head_sha": q["head"], "per_page": 100})
    runs = get("/actions/runs?" + query)
    if runs["total_count"] != len(runs["workflow_runs"]):
        return []
    matches = (run for run in runs["workflow_runs"]
               if run["path"] == q["workflow"] and run["head_branch"] == q["branch"])
    return sorted(matches, key=lambda run: run["id"], reverse=True)


def decide(q, get):
    repo = q["repo"]
    base = target_base(q)
    if not base or (base == "develop" and not q.get("dependabot") and not q.get("setup") and not q["branch"].startswith(("stitch/", INTEGRATION))):
        return
    if (repo not in REPOS and repo not in MANAGED and not ("custom" in q and repo in NATIVE)) or get("")["private"] is not True:
        return
    pr = get("/pulls/%d" % q["pr"])
    if (not current(q, pr) or pr["mergeable"] is not True
            or (q["branch"].startswith("stitch/") and not q.get("loop") and "stitch-ci" not in {x["name"] for x in pr["labels"]})
            or get("/branches/" + base)["commit"]["sha"] != q["base"]):
        return
    if "custom" in q:
        if any(q[k] != v for k,v in q["custom"][0].items()):
            return
        try:
            return native.decision(q, get, LABEL in {x["name"] for x in pr["labels"]}, rejected)
        except (KeyError, ValueError, TypeError, IndexError):
            return
    matches = matching_pr_runs(q, get)
    if not matches or not same_run(q, matches[0]):
        return
    latest = matches[0]
    if "thermal" not in q and latest["id"] != q["run"] and latest["status"] not in ("queued", "in_progress", "waiting", "pending"):
        return
    original = next((r for r in matches if r["id"] == q["run"]), None)
    if not original:
        return
    if repo in MANAGED:
        path = "/contents/" + WORKFLOW + "?ref="
        candidate = get(path + q["head"])
        content = base64.b64decode(candidate["content"])
        # Keep the initial template and Bookmark rollout eligible.
        if hashlib.sha256(content).hexdigest() not in postmerge.MANAGED:
            return
        if q.get("setup"):
            if original["actor"]["login"] != OWNER:
                return
        elif get(path + q["base"])["sha"] != candidate["sha"]:
            return
        if "thermal" in q:
            return thermal_action(q, matches, content, get)
        if q.get("direct"):
            # This job was queued by the pinned selector. Never relabel it or
            # start a different run on the authority of a stale queue entry.
            if (content != TEMPLATE or latest != original or not direct_run(q, latest)
                    or latest["status"] not in ("queued", "pending") or q["attempt"] != 1):
                return
            target = "stitch-direct-%d" % latest["id"]
            payload = get("/actions/runs/%d/jobs?per_page=100" % latest["id"])
            if payload["total_count"] != 1 or len(payload["jobs"]) != 1:
                return
            job = payload["jobs"][0]
            if (job["status"] == "queued" and job["labels"] == [target] and job["runner_id"] in (None, 0)
                    and not job.get("runner_name") and job["run_id"] == latest["id"] and job["run_attempt"] == 1
                    and job["head_sha"] == q["head"] and job["name"] == VERIFY[0]
                    and [job["id"]] == q["checkIds"]):
                return target
            return
    elif q.get("dependabot") and not trusted_dependency(q, get):
        return
    if base == "main" and (original["actor"]["login"] != OWNER or not trusted_release(q, get)):
        return
    jobs = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (q["run"], q["attempt"]))
    if len(jobs["jobs"]) != jobs["total_count"] or not rejected(q, original, jobs["jobs"], get):
        return
    labels = {x["name"] for x in pr["labels"]}
    if latest["id"] == q["run"]:
        return "label"
    if (LABEL not in labels or latest["id"] < q["run"] or latest["run_attempt"] != 1
            or latest["actor"]["login"] != OWNER):
        return
    target = "stitch-pc-%d" % latest["id"]
    queued = get("/actions/runs/%d/jobs?per_page=100" % latest["id"])
    if (repo in MANAGED or base == "main" or q.get("dependabot")) and (
            queued["total_count"] != len(queued["jobs"])
            or sorted(j["name"] for j in queued["jobs"]) != sorted(q["jobs"])
            or any(j["run_id"] != latest["id"] or j["run_attempt"] != 1
                   or j["head_sha"] != q["head"] or j["labels"] != [target]
                   for j in queued["jobs"])):
        return
    if any(j["head_sha"] == q["head"] and j["name"] in q["jobs"]
           and j["status"] == "queued" and j["labels"] == [target] for j in queued["jobs"]):
        return target


def timing(name, phase, **fields):
    try:
        print("Stitch timing", json.dumps(dict(runner=name, phase=phase, at=time.monotonic(),
                                               wall=time.time(), **fields)), flush=True)
    except OSError:
        pass  # Reporting must never change runner cleanup or retry behavior.


def run_vm(repo, target):
    monitored = os.environ.get("STITCH_MONITORED") == "1"
    if monitored:
        import thermal
        thermal.capacity()  # Defer before registering a JIT runner.
    name = "stitch-" + secrets.token_hex(8)
    timing(name, "jit", repo=repo, target=target, monitored=monitored)
    try:
        dispatch_vm(repo, target, monitored, name)
    except Exception as exc:
        timing(name, "end", host=type(exc).__name__)
        raise
    timing(name, "end", host="returned")


def dispatch_vm(repo, target, monitored, name):
    if monitored:
        import thermal
    response = api(repo, "/actions/runners/generate-jitconfig", {
        "name": name, "runner_group_id": 1, "labels": [target], "work_folder": "_work",
    }, "POST")
    runner_id = response["runner"]["id"]
    timing(name, "prepare", runner_id=runner_id)
    try:
        with tempfile.NamedTemporaryFile(dir=os.environ.get("XDG_RUNTIME_DIR")) as disk:
            config = response["encoded_jit_config"].encode("ascii")
            disk.write(config.ljust(((len(config)+511)//512)*512, b"\0"))
            disk.flush()
            env = {"PATH": "/usr/bin:/bin", "TMPDIR": str(HOME)}
            if monitored:
                cores, mib = thermal.capacity()
                env.update(STITCH_CPUS=str(cores), STITCH_MIB=str(mib))
                print("Stitch CI VM", repo, target, cores, "vCPU", mib, "MiB", flush=True)
            trace = None
            if monitored and repo in MANAGED and re.fullmatch(r"stitch-(?:direct|pc)-[0-9]+", target):
                trace = thermal.trace_offset()
            # No host mounts, host sockets, SSH agent, gh token or forwarded ports.
            timing(name, "vm", cores=cores if monitored else 4, mib=mib if monitored else 6144)
            subprocess.run([str(HOME / "vm.sh"), "-drive",
                            "file=base.qcow2,if=virtio,format=qcow2,snapshot=on",
                            "-drive", "file=" + disk.name + ",format=raw,if=virtio,readonly=on",
                            "-serial", "null"], check=True, cwd=HOME,
                           env=env, timeout=3900)
            timing(name, "exit")
            if trace is not None:
                thermal_retry.record(HOME, repo, target, runner_id, name, thermal.stops_since(trace))
    finally:
        timing(name, "cleanup")
        # JIT runners normally disappear on completion. Clean up an unused registration.
        runners = api(repo, "/actions/runners?per_page=100")["runners"]
        if any(r["id"] == runner_id and r["name"] == name and not r["busy"] for r in runners):
            api(repo, "/actions/runners/%d" % runner_id, method="DELETE")


def process(q, eligible=None):
    if "disconnectRun" in q:
        return False
    if "recoveryRun" in q:
        return process_release(q, recovery=True)
    repo = q["repo"]
    if q.get("setup") and not eligible:
        return False
    action = decide(q, lambda path: api(repo, path))
    if action == "label" and (HOME / "dispatched" / ("%d-%d" % (q["run"], q["attempt"]))).exists():
        return False
    if not action or not (eligible() if eligible else q in queue()):
        return False
    if "custom" in q and not active(repo):
        return False
    if repo in MANAGED and not eligible and not member(repo):
        return False
    if not current(q, api(repo, "/pulls/%d" % q["pr"])):
        return False
    if action == "thermal-declined":
        if decide(q, lambda path: api(repo, path)) != action:
            return False
        if os.environ.get("STITCH_SPLIT_WORKERS") == "1" and repo == OWNER + "/" + CONTROL:
            worker_queue(decline=q["thermalId"], maintainer=True)
        else:
            queue(decline=q["thermalId"])
        return True
    if action == "thermal-retry":
        import thermal
        if not thermal.retry_ready():
            return False
        thermal.capacity()
        # The request may have expired or the branch advanced during proof.
        if (decide(q, lambda path: api(repo, path)) != action or q not in queue()
                or time.time() * 1000 >= q["thermal"]["until"] or not thermal.retry_ready()):
            return False
        receipt = thermal_receipt(q)
        receipt.parent.mkdir(mode=0o700, exist_ok=True)
        receipt.touch(exist_ok=False)
        api(repo, "/actions/runs/%d/rerun" % q["thermal"]["run"], method="POST")
        return True
    if action == "label":
        content = api(repo, "/contents/" + q["workflow"] + "?ref=" + (q["head"] if q.get("setup") else q.get("releaseDevelop", q["base"])))
        if b"format('stitch-pc-{0}', github.run_id)" not in base64.b64decode(content["content"]):
            return False
        # A corrected head may retain the previous attempt's label.
        # Reserve the original run before the write, including on ambiguous replies.
        sent = HOME / "dispatched"
        sent.mkdir(mode=0o700, exist_ok=True)
        receipt = sent / ("%d-%d" % (q["run"], q["attempt"]))
        if receipt.exists():
            return False
        labels = api(repo, "/labels?per_page=100")
        if not any(label["name"] == LABEL for label in labels):
            api(repo, "/labels", {"name": LABEL, "color": "2451a4",
                "description": "Reintento privado de CI tras bloqueo de facturación"}, "POST")
        path = "/issues/%d/labels" % q["pr"]
        pr = api(repo, "/pulls/%d" % q["pr"])
        if not current(q, pr):
            return False
        if "custom" in q and not (eligible() if eligible else q in queue()):
            return False
        if any(label["name"] == LABEL for label in pr["labels"]):
            api(repo, path + "/" + LABEL, method="DELETE")
        receipt.touch(exist_ok=False)
        api(repo, path, {"labels": [LABEL]}, "POST")
    elif q.get("groupOffer"):
        token = queue(group=("claim-group", q["groupOffer"]))
        if not isinstance(token, str) or not re.fullmatch("[a-f0-9]{64}", token):
            return False
        try:
            run_vm(repo, action)
        finally:
            queue(group=("release-group", token))
    elif q.get("loop") and q["branch"].startswith("stitch/integration-"):
        # An older worker does not support atomic pickup.
        return False
    else:
        run_vm(repo, action)
    return True


DISCONNECT = "The self-hosted runner lost communication with the server."
RELEASE_TIMEOUTS = {"Verify": 10, "Security audit": 5, "Integration tests": 15, "Container image": 15}


def release_steps(job):
    # GitHub can leave steps pending after a job timeout until the runner rejoins.
    timeout = job["conclusion"] == "cancelled"
    return (all(step["conclusion"] in ("success", "skipped", "cancelled")
                or (timeout and step["conclusion"] is None and step["status"] in ("in_progress", "pending"))
                for step in job["steps"])
            and (not timeout or any(step["conclusion"] == "success" for step in job["steps"])))


def release_jobs(run, get, attempt):
    """Pin every job to a single PC attempt. Never combine results across attempts."""
    jobs = production.jobs(dict(run, run_attempt=attempt), STORE_JOBS, get)
    if len({job["id"] for job in jobs}) != len(jobs):
        return
    target = "stitch-pc-%d" % run["id"]
    disconnected = timed_out = queued = False
    for job in jobs:
        if job["labels"] != [target] or type(job["id"]) is not int or job["id"] <= 0:
            return
        if (job["status"] == "queued" and job["conclusion"] is None
                and job["runner_id"] in (None, 0) and not job.get("runner_name") and not job.get("steps")):
            queued = True
            continue
        if (job["status"] != "completed" or not job["steps"] or job["runner_id"] <= 0
                or not re.fullmatch(r"stitch-[0-9a-f]{16}", job["runner_name"])
                or not release_steps(job)):
            return
        if job["conclusion"] == "success":
            continue
        if attempt != 1 or job["conclusion"] not in ("failure", "cancelled"):
            return
        notes = get("/check-runs/%d/annotations" % job["id"])
        if len(notes) != 1 or notes[0]["annotation_level"] != "failure":
            return
        message = notes[0]["message"]
        if job["conclusion"] == "failure" and message.startswith(DISCONNECT):
            disconnected = True
        elif (job["conclusion"] == "cancelled" and
              message == "The job has exceeded the maximum execution time of %dm0s" % RELEASE_TIMEOUTS[job["name"]]):
            timed_out = True
        else:
            return
    if attempt == 1 and not disconnected:
        return
    if run["run_attempt"] == 1 and run["conclusion"] == "cancelled" and not timed_out:
        return
    return "queued" if queued else "complete"


def release_current(q, get):
    pr = get("/pulls/%d" % q["pr"])
    return (current(q, pr) and pr["mergeable"] is True
            and LABEL in {label["name"] for label in pr["labels"]}
            and get("/branches/main")["commit"]["sha"] == q["base"])


def release_runs(q, get, pc):
    matches = matching_pr_runs(q, get)
    if len(matches) < 2 or [r["id"] for r in matches[:2]] != [pc, q["run"]]:
        return
    latest, original = matches[:2]
    if not all(same_run(q, r) and r["actor"]["login"] == OWNER and r["triggering_actor"]["login"] == OWNER
               and len(r["pull_requests"]) == 1 for r in (original, latest)):
        return
    if (original["run_attempt"] == q["attempt"] and original["status"] == "completed"
            and original["conclusion"] == "failure" and latest["run_attempt"] in (1, 2)):
        return latest, original


def release_action(q, get, pc, recovery):
    if not release_current(q, get) or not trusted_release(q, get, pinned=True):
        return
    pair = release_runs(q, get, pc)
    if not pair:
        return
    latest, original = pair
    if not rejected(q, original, production.jobs(original, STORE_JOBS, get), get):
        return
    first = release_jobs(latest, get, 1)
    if not first:
        return
    moved = get("/branches/develop")["commit"]["sha"] != q["releaseDevelop"]
    pending = latest["status"] in ("queued", "in_progress") and latest["conclusion"] is None
    if latest["run_attempt"] == 2:
        if (recovery and not moved and first == "complete" and pending
                and release_jobs(latest, get, 2) == "queued"):
            return "vm"
        return
    if first == "queued" and pending and not recovery:
        return "recover" if moved else "vm"
    if (first == "complete" and latest["status"] == "completed"
            and latest["conclusion"] in ("failure", "cancelled")):
        if not recovery:
            return "recover"
        if not moved:
            return "rerun"


def process_release(q, recovery=False):
    """Only the worker may convert an observed disconnect into permission to rerun."""
    repo = q["repo"]
    pc = q["recoveryRun" if recovery else "disconnectRun"]
    if (repo != production.REPO or target_base(q) != "main"
            or ("disconnectRun" in q and "recoveryRun" in q)
            or not all(type(n) is int and n > 0 for n in (pc, q["run"], q["attempt"], q["pr"]))
            or pc <= q["run"]):
        return False
    folder = HOME / "dispatched"
    receipt = folder / ("recovery-%d" % pc)
    if not (folder / ("%d-%d" % (q["run"], q["attempt"]))).is_file():
        return False
    def get(path):
        return api(repo, path)
    try:
        action = release_action(q, get, pc, recovery)
    except (KeyError, ValueError, TypeError, IndexError):
        return False
    if not action:
        return False
    if recovery and q not in queue():
        return False
    if not release_current(q, get):
        return False
    if action == "recover":
        return queue(managed=True).get("releaseRecovery") == q and queue(recover=(q["run"], pc))
    if get("/branches/develop")["commit"]["sha"] != q["releaseDevelop"]:
        return False
    # Another rerun or a newer workflow supersedes our evidence.
    pair = release_runs(q, get, pc)
    if not pair:
        return False
    latest, _ = pair
    if action == "rerun":
        if (latest["run_attempt"] != 1 or latest["status"] != "completed"
                or latest["conclusion"] not in ("failure", "cancelled")
                or release_jobs(latest, get, 1) != "complete"):
            return False
        try:
            receipt.touch(exist_ok=False)
        except FileExistsError:
            return False
        api(repo, "/actions/runs/%d/rerun" % pc, method="POST")
        return True
    if (action == "vm" and receipt.is_file() == recovery and latest["run_attempt"] == (2 if recovery else 1)
            and latest["status"] in ("queued", "in_progress") and latest["conclusion"] is None):
        # A failed release does not keep the worker busy. Re-read its offer
        # after the final GitHub checks, immediately before starting the VM.
        if not recovery and queue(managed=True).get("releaseRecovery") != q:
            return False
        run_vm(repo, "stitch-pc-%d" % pc)
        return True
    return False


def production_request():
    directory = queue(managed=True)
    # A withdrawn request stops the step. An unreachable worker only delays it.
    if directory.get("unavailable"):
        raise OSError("Projects queue unavailable")
    return directory.get("production")


def production_step(q):
    # The pinned production workflows are specific to the original deployment.
    if production.REPO != RELEASE_REPO:
        return False
    return production.process(q, HOME, api, BILLING,
                              production_request, run_vm,
                              lambda request, head, run: queue(completion=(request["merge"], head, run)))


def postmerge_step(schedule):
    now = time.monotonic()
    due = [(repo, branch) for repo in sorted(NATIVE - {postmerge.SEPARATE})
           for branch in postmerge.BRANCHES if schedule.get((repo, branch), 0) <= now]
    if not due:
        return False
    key = min(due, key=lambda pair: schedule.get(pair, 0))
    repo, branch = key
    schedule[key] = now + 900
    try:
        result = postmerge.reconcile(repo, branch, HOME, api, active, BILLING, run_vm)
        if result:
            print("Post-merge CI", repo, branch, result, flush=True)
            if result in ("hosted", "submitted", "waiting", "vm"):
                schedule[key] = time.monotonic() + 8
                return True
    except Exception as exc:
        print("Post-merge deferred", repo, branch, type(exc).__name__, flush=True)
    return bool(due[1:])



def loop_check(request, get, *, pull=None):
    """Verify only the pinned Loop workflow. Refuse partial or unrelated results."""
    q = dict(request, loop=True, workflow=WORKFLOW, jobs=VERIFY)
    if (q["repo"] not in MANAGED or target_base(q) != "develop"
            or not re.fullmatch("[0-9a-f]{64}", q["id"])):
        return
    pr = pull if pull is not None else get("/pulls/%d" % q["pr"])
    hosted = "hosted" in q
    if hosted and (q["hosted"] is not True or "original" in q or "refresh" in q
                   or q.get("attempt") != 1):
        return
    # A refresh can still show the base of the previous run on the PR.
    # Bind that snapshot to the latest run below. Confirmation stays exact.
    snapshot = pr["base"]["sha"]
    expected = dict(q, base=snapshot) if "refresh" in q else q
    if (not current(expected, pr) or pr["mergeable"] is not True
            or get("/branches/develop")["commit"]["sha"] != q["base"]):
        return
    path = "/contents/" + WORKFLOW + "?ref="
    candidate = get(path + q["head"])
    if (hashlib.sha256(base64.b64decode(candidate["content"])).hexdigest() not in postmerge.MANAGED
            or get(path + q["base"])["sha"] != candidate["sha"]):
        return
    runs = get("/actions/runs?" + urlencode(dict(event="pull_request", head_sha=q["head"], per_page=100)))
    if len(runs["workflow_runs"]) != runs["total_count"]:
        return
    history = sorted((r for r in runs["workflow_runs"] if r["path"] == WORKFLOW),
                     key=lambda r: r["id"], reverse=True)
    if not history or history[0]["status"] != "completed":
        return
    latest = history[0]
    if "refresh" in q:
        old = latest["pull_requests"]
        if len(old) == 1 and latest["id"] == q["refresh"]:
            base = old[0]["base"]["sha"]
            if (base != q["base"] and re.fullmatch("[0-9a-f]{40}", base)
                    and snapshot in (base, q["base"]) and same_run(dict(q, base=base), latest)):
                return "refresh"
        return
    original = {} if hosted else q["original"]
    retry = original.get("thermal")
    if (not same_run(q, latest) or latest["id"] != q["run"] or latest["run_attempt"] != (2 if retry else 1)
            or latest["conclusion"] != "success" or pr["mergeable_state"] != "clean"):
        return
    direct = original.get("direct") is True
    if hosted:
        if not direct_run(q, latest):
            return
    elif retry:
        previous = dict(q, **original)
        if (not thermal_target(previous, history, base64.b64decode(candidate["content"]), get)
                or not thermal_receipt(previous).is_file() or retry["job"] == q["job"]):
            return
    elif direct:
        if (not direct_run(q, latest) or original["run"] != latest["id"]
                or original["checkIds"] != [q["job"]] or original["attempt"] != 1
                or base64.b64decode(candidate["content"]) != TEMPLATE):
            return
    elif (len(history) < 2 or latest["actor"]["login"] != OWNER
            or history[1]["id"] != original["run"] or original["run"] >= latest["id"]
            or len(original["checkIds"]) != 1):
        return
    jobs = get("/actions/runs/%d/jobs?per_page=100" % latest["id"])
    if jobs["total_count"] != 1 or len(jobs["jobs"]) != 1:
        return
    job = jobs["jobs"][0]
    expected = "ubuntu-24.04" if hosted else ("stitch-direct-%d" if direct else "stitch-pc-%d") % latest["id"]
    if (job["id"] != q["job"] or job["labels"] != [expected]
            or not green(latest, job, direct=direct)):
        return

    # Earlier bases may also have billing refusals. Prove every failed
    # check individually, and require the current pair's exact check IDs.
    path = "/commits/" + q["head"]
    status = get(path + "/status?per_page=100")
    if hosted and (status.get("sha") != q["head"]
                   or status.get("state") != ("success" if status["statuses"] else "pending")):
        return
    if status["total_count"] != len(status["statuses"]) or any(s["state"] != "success" for s in status["statuses"]):
        return
    checks = get(path + "/check-runs?filter=all&per_page=100")
    items = checks["check_runs"]
    if (checks["total_count"] != len(items) or len(set(c["id"] for c in items)) != len(items)
            or any(c["status"] != "completed" or c["head_sha"] != q["head"] for c in items)
            or q["job"] not in {c["id"] for c in items if c["conclusion"] == "success"}):
        return
    if any(c["conclusion"] not in ("success", "failure") for c in items):
        return
    failed = {c["id"] for c in items if c["conclusion"] == "failure"}
    if retry:
        # GitHub may omit superseded attempts. Only the proven timeout is exempt.
        failed.discard(retry["job"])
    if not hosted and not direct and not failed.issuperset(original["checkIds"]):
        return
    # No earlier refusal or replacement may excuse a failed hosted check.
    for run in ([] if hosted else history[1:]):
        if run["conclusion"] != "failure":
            continue
        payload = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (run["id"], run["run_attempt"]))
        if payload["total_count"] != 1 or len(payload["jobs"]) != 1:
            return
        refused = payload["jobs"][0]["id"]
        if run["id"] == original["run"]:
            previous = dict(q, **original)
        else:
            if len(run["pull_requests"]) != 1:
                return
            previous = dict(q, base=run["pull_requests"][0]["base"]["sha"],
                            run=run["id"], attempt=run["run_attempt"], checkIds=[refused])
        if refused not in failed or not rejected(previous, run, payload["jobs"], get):
            return
        failed.remove(refused)
    if not failed and get("/branches/develop")["commit"]["sha"] == q["base"]:
        return "confirm"


def process_loop(request):
    repo = request["repo"]
    if not re.fullmatch("[0-9a-f]{64}", request["id"]):
        return False
    receipt = HOME / "dispatched" / ("refresh-" + request["id"])
    if "refresh" in request and receipt.exists():
        return False
    action = loop_check(request, lambda path: api(repo, path))
    if not action:
        return False

    def offered():
        directory = queue(managed=True)
        return repo in projects(directory) and request in directory.get("loopChecks", [])

    if not offered():
        return False
    if action == "confirm":
        queue(ack=request["id"])
        return True
    # Trigger the ordinary hosted workflow once per new base. Only the
    # existing verified billing path can request a runner.
    receipt.parent.mkdir(mode=0o700, exist_ok=True)
    if receipt.exists():
        return False
    label = "stitch-ci"
    exists = any(entry["name"] == label for entry in api(repo, "/labels?per_page=100"))
    pr = api(repo, "/pulls/%d" % request["pr"])
    if loop_check(request, lambda path: api(repo, path), pull=pr) != "refresh" or not offered():
        return False
    if not exists:
        api(repo, "/labels", {"name": label, "color": "2451a4"}, "POST")
    path = "/issues/%d/labels" % request["pr"]
    receipt.touch(exist_ok=False)
    if any(entry["name"] == label for entry in pr["labels"]):
        api(repo, path + "/" + label, method="DELETE")
    api(repo, path, {"labels": [label]}, "POST")
    return True


def main():
    previous_production = None
    production_due = 0
    follow_up = False
    next_check = {}
    merged = {}
    control = OWNER + "/" + CONTROL
    split = os.environ.get("STITCH_SPLIT_WORKERS") == "1"
    prefer_maintainer = False
    while True:
        delay = 60
        try:
            def apply_directory(snap):
                managed_names = projects(snap)
                MANAGED.clear()
                MANAGED.update(managed_names)
                NATIVE.clear()
                NATIVE.update(projects(snap, "fallback"))
                return snap, managed_names

            def refresh():
                snap = _read_snapshot()
                if not isinstance(snap.get("requests"), list):
                    raise ValueError("Invalid queue snapshot")
                return apply_directory(snap)

            pending = None
            try:
                directory, names = refresh()
                pending = directory["requests"]
            except Exception:
                directory = queue(managed=True)
                if not isinstance(directory, dict):
                    raise ValueError("Invalid managed queue response")
                directory, names = apply_directory(directory)
            stale = False
            failed = directory.get("releaseRecovery")
            if failed and next_check.get("releaseRecovery", 0) <= time.monotonic():
                next_check["releaseRecovery"] = time.monotonic() + 120
                stale = True
                try:
                    if process_release(failed):
                        print("Runner release recovery", failed["pr"], failed["disconnectRun"], flush=True)
                        next_check["releaseRecovery"] = time.monotonic() + 5
                        delay = 8
                except Exception as exc:
                    next_check["releaseRecovery"] = time.monotonic() + 60
                    print("Release recovery deferred", type(exc).__name__, flush=True)
            release = directory.get("production")
            # An unreachable projects worker is not a pause. Keep the backoff.
            if release != previous_production and not directory.get("unavailable"):
                # Paused requests disappear from the live directory.
                previous_production = release
                production_due = 0
                follow_up = False
            if release and production_due <= time.monotonic():
                stale = True
                try:
                    result = production_step(release)
                    print("Runner production", release["pr"], result, flush=True)
                    production_due = time.monotonic() + 5
                    delay = 8
                    # Re-read controls once after progress, then give other queues a turn.
                    if result in ("submitted", "vm") and not follow_up:
                        follow_up = True
                        time.sleep(delay)
                        continue
                except Exception as exc:
                    transient = isinstance(exc, (RuntimeError, OSError, subprocess.SubprocessError))
                    production_due = time.monotonic() + (60 if transient else 900)
                    print("Production verification deferred", type(exc).__name__, flush=True)
                follow_up = False
            for check in directory.get("loopChecks", []):
                stale = True
                try:
                    if process_loop(check):
                        print("Loop CI", check["repo"], check["pr"], flush=True)
                        delay = 8
                except Exception as exc:
                    print("Loop verification deferred", type(exc).__name__, flush=True)
            if pending is None:
                pending = queue()
            elif stale:
                try:
                    directory, names = refresh()
                    pending = directory["requests"]
                except Exception:
                    pending = queue()
            if not isinstance(pending, list):
                raise ValueError("Invalid requests queue response")
            # A successful CI pickup gives the other volume first choice next
            # cycle. Keep the order within each volume and skip idle offers.
            if split and prefer_maintainer:
                pending.sort(key=lambda q: q["repo"] != control)
            for q in pending:
                try:
                    if process(q):
                        prefer_maintainer = q["repo"] != control
                        print("Processed", q["repo"], q["pr"], q["run"], flush=True)
                        delay = 8
                        break
                except Exception as exc:
                    print("Deferred request", type(exc).__name__, flush=True)
            else:
                # Never starve real CI requests behind setup work.
                # The enrolled release runner already has a dedicated four-job release and dependency route.
                candidates = names | (NATIVE - {RELEASE_REPO, OWNER + "/" + CONTROL})
                due = [r for r in candidates if next_check.get(r, 0) <= time.monotonic()]
                if due:
                    repo = min(due, key=lambda r: next_check.get(r, 0))
                    next_check[repo] = time.monotonic() + 900
                    try:
                        status = reconcile(repo, HOME, api, member, process) if repo in names else None
                        if not status and repo in NATIVE:
                            status = native.reconcile(repo, HOME, api, active, process)
                        if status == "pending":
                            next_check[repo] = time.monotonic() + 12
                            delay = 15
                        if status:
                            print("Managed CI", repo, status, flush=True)
                    except Exception as exc:
                        print("Enrollment deferred", repo, type(exc).__name__, flush=True)
            # One tip per cycle, even with a sustained stream of PR work.
            if postmerge_step(merged):
                delay = min(delay, 12)
        except Exception as exc:
            print("Queue unavailable", type(exc).__name__, flush=True)
        time.sleep(delay)


if __name__ == "__main__":
    main()
