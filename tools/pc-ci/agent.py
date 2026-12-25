"""Host-side dispatcher. No checkout, shell commands from PRs, or credentials in the guest."""
import base64
import concurrent.futures
import hashlib
import http.client
import json
import os
import pathlib
import re
import secrets
import ssl
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlencode

import native
import production
import postmerge
from enroll import OWNER, SETUP, VERIFY, WORKFLOW, green, reconcile

HOME = pathlib.Path(__file__).resolve().parent
LABEL = "stitch-ci-pc"
REPOS = {OWNER + "/" + repo for repo in (
    "asaichi-coffee", "nihongo-renshuu", "spoty-stats", "video-downloader-plugin"
)}
MANAGED = set()
NATIVE = set()
BILLING = ("The job was not started because recent account payments have failed "
           "or your spending limit needs to be increased.")
STORE_JOBS = {"Verify", "Security audit", "Integration tests", "Container image"}
MAX_WORKERS = 6

_TOKEN = None
_TOKEN_LOCK = threading.Lock()
_HTTP_LOCAL = threading.local()
_SSL_CONTEXT = ssl.create_default_context()


def map_concurrent(fn, items, max_workers=MAX_WORKERS):
    items = list(items)
    if len(items) <= 1:
        return [fn(item) for item in items]
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(max_workers, len(items))) as pool:
        return list(pool.map(fn, items))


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
                r"(?:stitch/|claude/stitch-)[a-zA-Z0-9_./+-]+", q["branch"]):
            return "develop"
        return None
    if q["repo"] in MANAGED:
        if (sum(key in q for key in ("setup", "dependabot", "loop")) != 1
                or q.get("workflow") != WORKFLOW or q["jobs"] != VERIFY or "releaseDevelop" in q
                or not all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base"))
                or ".." in q["branch"]):
            return None
        if q.get("setup") is True and q["branch"] == SETUP and "dependabot" not in q:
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
                and q["repo"] == OWNER + "/asaichi-coffee"
                and q["workflow"] == ".github/workflows/checks.yml"
                and len(q["jobs"]) == 4 and set(q["jobs"]) == STORE_JOBS
                and re.fullmatch(r"dependabot/[a-zA-Z0-9_./+-]+", q["branch"])
                and ".." not in q["branch"]
                and all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base"))):
            return "develop"
        return None
    if "releaseDevelop" not in q:
        return "develop"
    if (q["repo"] == OWNER + "/asaichi-coffee"
            and q["workflow"] == ".github/workflows/checks.yml"
            and len(q["jobs"]) == 4 and set(q["jobs"]) == STORE_JOBS
            and re.fullmatch(r"release/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*", q["branch"])
            and all(re.fullmatch("[0-9a-f]{40}", q[k]) for k in ("head", "base", "releaseDevelop"))):
        return "main"
    return None


def trusted_release(q, get, verified=None):
    # During rollout main still has the old workflow. Require the exact
    # reviewed workflow on the pinned develop commit and the release head.
    if get("/branches/develop")["commit"]["sha"] != q["releaseDevelop"]:
        return False
    path = "/contents/" + q["workflow"] + "?ref="
    source = get(path + q["releaseDevelop"])
    candidate = get(path + q["head"])
    raw = base64.b64decode(source["content"])
    ok = (source["sha"] == candidate["sha"]
          and b"github.base_ref == 'main' && startsWith(github.head_ref, 'release/')" in raw)
    if ok and verified is not None:
        verified[q["workflow"]] = raw
    return ok


def trusted_dependency(q, get, verified=None):
    path = "/contents/" + q["workflow"] + "?ref="
    source = get(path + q["base"])
    candidate = get(path + q["head"])
    raw = base64.b64decode(source["content"])
    ok = (source["sha"] == candidate["sha"]
          and b"github.event.pull_request.user.id == 49699333" in raw)
    if ok and verified is not None:
        verified[q["workflow"]] = raw
    return ok


def ssh_control_path():
    root = pathlib.Path(os.environ.get("XDG_RUNTIME_DIR") or str(HOME))
    ctl_dir = root / "stitch-ssh"
    if len(str(ctl_dir)) + 42 > 100:
        ctl_dir = pathlib.Path(tempfile.gettempdir()) / ("stitch-ssh-%d" % os.getuid())
    ctl_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(ctl_dir, 0o700)
    return str(ctl_dir / "%C")


def _discard_ssh_master(host, ctl_path):
    try:
        subprocess.run(
            ["ssh", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
             "-oForwardAgent=no", "-oControlPath=" + ctl_path,
             "-O", "exit", "--", host],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=5, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def queue(managed=False, completion=None, ack=None, snapshot=False):
    host = os.environ.get("STITCH_SSH")
    remote = ('set -eu; id=$(sudo -n docker ps -q -f volume=stitch-orchestrator-state); '
              'test "$(echo "$id" | wc -l)" -eq 1 && test -n "$id"; '
              'sudo -n docker exec "$id" bun src/')
    if ack is not None:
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
        remote += "pc-queue.ts managed" if managed else "pc-queue.ts"
    if not host:
        raise ValueError("Missing SSH target")
    ctl_path = ssh_control_path()
    try:
        output = subprocess.check_output(
            ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
             "-oConnectTimeout=8", "-oForwardAgent=no",
             "-oServerAliveInterval=5", "-oServerAliveCountMax=3",
             "-oControlMaster=auto", "-oControlPersist=90s",
             "-oControlPath=" + ctl_path,
             "--", host, remote], timeout=90 if completion else 25)
    except subprocess.TimeoutExpired:
        _discard_ssh_master(host, ctl_path)
        raise
    if not completion and ack is None:
        return json.loads(output)


def _read_snapshot():
    try:
        data = queue(snapshot=True)
    except TypeError:
        # Preserve compatibility with call sites or tests stubbing 0-arg queue().
        data = queue()
    if isinstance(data, list):
        return {"requests": data}
    return data


def projects(result=None, key="projects"):
    if result is None:
        result = queue(managed=True)
    if not isinstance(result, dict):
        return set()
    return {name for name in result.get(key, [])
            if isinstance(name, str) and re.fullmatch("franprince/[a-z0-9][a-z0-9-]{0,99}", name)
            and (key == "fallback" or (name not in REPOS and name != OWNER + "/stitch-orchestrator"))}


def member(repo):
    return repo in MANAGED and repo in projects()


def active(repo):
    return repo in NATIVE and repo in projects(key="fallback")


def _fetch_token():
    result = subprocess.run(
        ["gh", "auth", "token", "--hostname", "github.com"],
        capture_output=True, text=True, timeout=15, check=False,
    )
    token = (result.stdout or "").strip()
    if result.returncode or not token:
        raise RuntimeError("GitHub token unavailable")
    return token


def _get_token(failed=None):
    global _TOKEN
    with _TOKEN_LOCK:
        if _TOKEN is None or (failed is not None and _TOKEN == failed):
            _TOKEN = _fetch_token()
        return _TOKEN


def _make_connection():
    return http.client.HTTPSConnection("api.github.com", timeout=35, context=_SSL_CONTEXT)


def _get_connection():
    conn = getattr(_HTTP_LOCAL, "conn", None)
    if conn is not None:
        return conn, True
    conn = _make_connection()
    _HTTP_LOCAL.conn = conn
    return conn, False


def _close_connection():
    conn = getattr(_HTTP_LOCAL, "conn", None)
    if conn is not None:
        _HTTP_LOCAL.conn = None
        try:
            conn.close()
        except Exception:
            pass


def api(repo, path="", data=None, method="GET"):
    if repo not in REPOS and repo not in MANAGED and repo not in NATIVE:
        raise ValueError("Outside configured projects")
    redacted = "GitHub request failed: " + method + " " + path.split("?")[0]
    url = "/repos/" + repo + path
    body = json.dumps(data).encode("utf-8") if data is not None else None
    refreshed = False
    reconnected = False
    try:
        token = _get_token()
    except RuntimeError:
        raise RuntimeError(redacted) from None
    while True:
        headers = {
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "stitch-pc-ci",
            "Connection": "keep-alive",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn, reused = _get_connection()
        try:
            conn.request(method, url, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
        except (http.client.RemoteDisconnected, http.client.BadStatusLine,
                BrokenPipeError, ConnectionResetError):
            _close_connection()
            if method == "GET" and reused and not reconnected:
                reconnected = True
                continue
            # Never log response bodies, tokens, or the encoded runner config.
            raise RuntimeError(redacted) from None
        except (http.client.HTTPException, OSError):
            _close_connection()
            raise RuntimeError(redacted) from None
        if getattr(resp, "will_close", False):
            _close_connection()
        if resp.status == 401 and not refreshed:
            refreshed = True
            try:
                token = _get_token(failed=token)
            except RuntimeError:
                raise RuntimeError(redacted) from None
            continue
        if 200 <= resp.status < 300:
            try:
                return json.loads(raw) if raw else None
            except ValueError:
                raise RuntimeError(redacted) from None
        if resp.status >= 500:
            _close_connection()
        # Never log response bodies or the encoded runner config.
        raise RuntimeError(redacted)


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
        ids.append(job["id"])
    if not ids or sorted(ids) != sorted(q["checkIds"]) or sorted(seen) != sorted(q["jobs"]):
        return False
    for notes in map_concurrent(lambda jid: get("/check-runs/%d/annotations" % jid), ids):
        if len(notes) != 1 or notes[0]["annotation_level"] != "failure" or not notes[0]["message"].startswith(BILLING):
            return False
    return True


def decide(q, get, verified=None):
    repo = q["repo"]
    base = target_base(q)
    if not base or (base == "develop" and not q.get("dependabot") and not q.get("setup") and not q["branch"].startswith(("stitch/", "claude/stitch-"))):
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
            return native.decision(q, get, LABEL in {x["name"] for x in pr["labels"]}, rejected, verified=verified)
        except (KeyError, ValueError, TypeError, IndexError):
            return
    query = urlencode({"event": "pull_request", "head_sha": q["head"], "per_page": 100})
    runs = get("/actions/runs?" + query)
    if runs["total_count"] != len(runs["workflow_runs"]):
        return
    matches = sorted([r for r in runs["workflow_runs"] if r["path"] == q["workflow"]
                      and r["head_branch"] == q["branch"]], key=lambda x: x["id"], reverse=True)
    if not matches or not same_run(q, matches[0]):
        return
    latest = matches[0]
    if latest["id"] != q["run"] and latest["status"] not in ("queued", "in_progress", "waiting", "pending"):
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
        if verified is not None:
            verified[WORKFLOW] = content
    elif q.get("dependabot") and not trusted_dependency(q, get, verified):
        return
    if base == "main" and (original["actor"]["login"] != OWNER or not trusted_release(q, get, verified)):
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


def run_vm(repo, target):
    name = "stitch-" + secrets.token_hex(8)
    response = api(repo, "/actions/runners/generate-jitconfig", {
        "name": name, "runner_group_id": 1, "labels": [target], "work_folder": "_work",
    }, "POST")
    runner_id = response["runner"]["id"]
    try:
        with tempfile.NamedTemporaryFile(dir=os.environ.get("XDG_RUNTIME_DIR")) as disk:
            config = response["encoded_jit_config"].encode("ascii")
            disk.write(config.ljust(((len(config)+511)//512)*512, b"\0"))
            disk.flush()
            # No host mounts, host sockets, SSH agent, gh token or forwarded ports.
            subprocess.run([str(HOME / "vm.sh"), "-drive",
                            "file=base.qcow2,if=virtio,format=qcow2,snapshot=on",
                            "-drive", "file=" + disk.name + ",format=raw,if=virtio,readonly=on",
                            "-serial", "null"], check=True, cwd=HOME,
                           env={"PATH": "/usr/bin:/bin", "TMPDIR": str(HOME)}, timeout=3900)
    finally:
        # JIT runners normally disappear on completion. Clean up an unused registration.
        runners = api(repo, "/actions/runners?per_page=100")["runners"]
        if any(r["id"] == runner_id and r["name"] == name and not r["busy"] for r in runners):
            api(repo, "/actions/runners/%d" % runner_id, method="DELETE")


def _still_eligible(q, eligible):
    repo = q["repo"]
    if eligible is not None:
        if not eligible():
            return False
        if "custom" in q and not active(repo):
            return False
        return True
    snap = _read_snapshot()
    if q not in snap.get("requests", []):
        return False
    if "custom" in q:
        if "fallback" in snap:
            if repo not in NATIVE or repo not in projects(snap, "fallback"):
                return False
        elif not active(repo):
            return False
    if repo in MANAGED:
        if "projects" in snap:
            if repo not in projects(snap):
                return False
        elif not member(repo):
            return False
    return True


def process(q, eligible=None):
    repo = q["repo"]
    if q.get("setup") and not eligible:
        return False
    verified = {}
    action = decide(q, lambda path: api(repo, path), verified=verified)
    if not action:
        return False
    if action == "label":
        sent = HOME / "dispatched"
        receipt = sent / ("%d-%d" % (q["run"], q["attempt"]))
        if receipt.exists():
            return False
        raw = verified.get(q["workflow"])
        if raw is None:
            content = api(repo, "/contents/" + q["workflow"] + "?ref=" + (q["head"] if q.get("setup") else q.get("releaseDevelop", q["base"])))
            raw = base64.b64decode(content["content"])
        if b"format('stitch-pc-{0}', github.run_id)" not in raw:
            return False
        labels = api(repo, "/labels?per_page=100")
        if not any(label["name"] == LABEL for label in labels):
            if not _still_eligible(q, eligible) or not current(q, api(repo, "/pulls/%d" % q["pr"])):
                return False
            api(repo, "/labels", {"name": LABEL, "color": "2451a4",
                "description": "Reintento privado de CI tras bloqueo de facturación"}, "POST")
        if not _still_eligible(q, eligible):
            return False
        pr = api(repo, "/pulls/%d" % q["pr"])
        if not current(q, pr):
            return False
        # A corrected head may retain the previous attempt's label.
        # Reserve the original run before the write, including on ambiguous replies.
        sent.mkdir(mode=0o700, exist_ok=True)
        if receipt.exists():
            return False
        path = "/issues/%d/labels" % q["pr"]
        if any(label["name"] == LABEL for label in pr["labels"]):
            api(repo, path + "/" + LABEL, method="DELETE")
        receipt.touch(exist_ok=False)
        api(repo, path, {"labels": [LABEL]}, "POST")
    else:
        if not _still_eligible(q, eligible) or not current(q, api(repo, "/pulls/%d" % q["pr"])):
            return False
        run_vm(repo, action)
    return True


def production_step(q, cache=None):
    return production.process(q, HOME, api, BILLING,
                              lambda: queue(managed=True).get("production"), run_vm,
                              lambda request, head, run: queue(completion=(request["merge"], head, run)),
                              cache=cache)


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



def loop_check(request, get):
    """Verify only the pinned Loop workflow. Refuse partial or unrelated results."""
    q = dict(request, loop=True, workflow=WORKFLOW, jobs=VERIFY)
    if (q["repo"] not in MANAGED or target_base(q) != "develop"
            or not re.fullmatch("[0-9a-f]{64}", q["id"])):
        return
    pr = get("/pulls/%d" % q["pr"])
    if (not current(q, pr) or pr["mergeable"] is not True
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
            if base != q["base"] and same_run(dict(q, base=base), latest):
                return "refresh"
        return
    if (not same_run(q, latest) or latest["id"] != q["run"] or latest["run_attempt"] != 1
            or latest["actor"]["login"] != OWNER or latest["conclusion"] != "success"
            or pr["mergeable_state"] != "clean" or len(history) < 2):
        return
    original = q["original"]
    if (history[1]["id"] != original["run"] or original["run"] >= latest["id"]
            or len(original["checkIds"]) != 1):
        return
    jobs = get("/actions/runs/%d/jobs?per_page=100" % latest["id"])
    if jobs["total_count"] != 1 or len(jobs["jobs"]) != 1:
        return
    job = jobs["jobs"][0]
    if (job["id"] != q["job"] or job["labels"] != ["stitch-pc-%d" % latest["id"]]
            or not green(latest, job)):
        return

    # Earlier bases may also have billing refusals. Prove every failed
    # check individually, and require the current pair's exact check IDs.
    path = "/commits/" + q["head"]
    status = get(path + "/status?per_page=100")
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
    if not failed.issuperset(original["checkIds"]):
        return
    for run in history[1:]:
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
    action = loop_check(request, lambda path: api(repo, path))
    if not action:
        return False
    directory = queue(managed=True)
    if repo not in projects(directory) or request not in directory.get("loopChecks", []):
        return False
    if action == "confirm":
        queue(ack=request["id"])
        return True
    # Trigger the ordinary hosted workflow once per new base. Only the
    # existing verified billing path can request a runner.
    folder = HOME / "dispatched"
    folder.mkdir(mode=0o700, exist_ok=True)
    receipt = folder / ("refresh-" + request["id"])
    if receipt.exists():
        return False
    label = "stitch-ci"
    if not any(entry["name"] == label for entry in api(repo, "/labels?per_page=100")):
        api(repo, "/labels", {"name": label, "color": "2451a4"}, "POST")
    pr = api(repo, "/pulls/%d" % request["pr"])
    if not current(request, pr) or pr["mergeable"] is not True:
        return False
    path = "/issues/%d/labels" % request["pr"]
    receipt.touch(exist_ok=False)
    if any(entry["name"] == label for entry in pr["labels"]):
        api(repo, path + "/" + label, method="DELETE")
    api(repo, path, {"labels": [label]}, "POST")
    return True


def main():
    next_check = {}
    merged = {}
    production_cache = {}
    while True:
        delay = 60
        try:
            directory = _read_snapshot()
            names = projects(directory)
            MANAGED.clear()
            MANAGED.update(names)
            NATIVE.clear()
            NATIVE.update(projects(directory, "fallback"))
            release = directory.get("production")
            if release and next_check.get("production", 0) <= time.monotonic():
                # Bound repeated checks for a real failure. Keep other queues moving.
                next_check["production"] = time.monotonic() + 900
                try:
                    if release.get("merge") not in production_cache:
                        production_cache.clear()
                    result = production_step(release, cache=production_cache)
                    print("Asaichi production", release["pr"], result, flush=True)
                    next_check["production"] = time.monotonic() + 5
                    delay = 8
                except Exception as exc:
                    print("Production verification deferred", type(exc).__name__, flush=True)
            for check in directory.get("loopChecks", []):
                try:
                    if process_loop(check):
                        print("Loop CI", check["repo"], check["pr"], flush=True)
                        delay = 8
                except Exception as exc:
                    print("Loop verification deferred", type(exc).__name__, flush=True)
            for q in directory.get("requests", []):
                try:
                    if process(q):
                        print("Processed", q["repo"], q["pr"], q["run"], flush=True)
                        delay = 8
                        break
                except Exception as exc:
                    print("Deferred request", type(exc).__name__, flush=True)
            else:
                # Never starve real CI requests behind setup work.
                # Asaichi already has a dedicated four-job release and dependency route.
                candidates = names | (NATIVE - {OWNER + "/asaichi-coffee", OWNER + "/stitch-orchestrator"})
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
