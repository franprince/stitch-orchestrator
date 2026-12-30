"""Route private managed Loop checks. Only the dispatcher starts guests."""
import base64
import datetime
import re
import time

import agent
from enroll import WORKFLOW, VERIFY, TEMPLATE

NAME = "STITCH_PC_BILLING"
WINDOW = 3600
MANUAL = "pc:manual"


def timestamp(text):
    return int(datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp())


def refusal(repo, run, get, now):
    """Only a recent, correlated, unstarted hosted job can open the window."""
    created = timestamp(run["created_at"])
    if (not created <= now < created + WINDOW or run["conclusion"] != "failure"
            or run["path"] != WORKFLOW or run["event"] != "pull_request"
            or run["head_repository"]["private"] is not True
            or run["head_repository"]["full_name"] != repo or len(run["pull_requests"]) != 1
            or not run["head_branch"].startswith("stitch/")):
        return
    pr = run["pull_requests"][0]
    jobs = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (run["id"], run["run_attempt"]))
    if jobs["total_count"] != 1 or len(jobs["jobs"]) != 1:
        return
    q = dict(repo=repo, pr=pr["number"], branch=run["head_branch"], base=pr["base"]["sha"],
             head=run["head_sha"], workflow=WORKFLOW, loop=True, jobs=VERIFY,
             run=run["id"], attempt=run["run_attempt"], checkIds=[jobs["jobs"][0]["id"]])
    if agent.direct_run(q, run) and agent.rejected(q, run, jobs["jobs"], get):
        return created + WINDOW


def routes(directory):
    active = agent.projects(directory) & agent.projects(directory, "billingRouting")
    manual = active & agent.projects(directory, "pcOnly")
    # Previously verified imports can only lose a stale route while inactive.
    known = agent.projects(directory, "billingManaged") | active
    return {repo: (repo in active, repo in manual) for repo in sorted(known)}


def reconcile(repo, enabled, api, now, pc_only=False, current=None):
    def get(path):
        return api(repo, path)

    variables = get("/actions/variables?per_page=100")
    if len(variables["variables"]) != variables["total_count"]:
        raise ValueError("Incomplete Actions variables")
    entry = next((v for v in variables["variables"] if v["name"] == NAME), None)

    def write(value):
        info = get("")
        if (info["full_name"] != repo or info["private"] is not True or info["fork"]
                or info["archived"] or info["disabled"]):
            return
        if current and current() != (enabled, pc_only):
            return
        if value is None:
            api(repo, "/actions/variables/" + NAME, method="DELETE")
            return "github"
        data = {"name": NAME, "value": value}
        if entry:
            api(repo, "/actions/variables/" + NAME, data, "PATCH")
        else:
            api(repo, "/actions/variables", data, "POST")
        return "pc"

    manual = entry and entry["value"] == MANUAL
    if entry and not manual:
        match = re.fullmatch(r"pc:(\d+):(\d+)", entry["value"])
        if not match:
            raise ValueError("Unrecognized billing setting")
        if enabled and not pc_only and now < int(match[2]) <= now + WINDOW:
            return
    if not enabled:
        return write(None) if entry else None
    if pc_only:
        if manual:
            return
        base = get("/branches/develop")["commit"]["sha"]
        if base64.b64decode(get("/contents/" + WORKFLOW + "?ref=" + base)["content"]) != TEMPLATE:
            return
        return write(MANUAL)
    if entry:
        # Return to the hosted probe. A manual preference is not a refusal.
        return write(None)
    # Use the most recent completed PR run. Never resurrect an older refusal
    # after a hosted success, a real test failure or a PC run.
    runs = get("/actions/workflows/stitch-ci.yml/runs?event=pull_request&status=completed&per_page=1")
    if not runs["workflow_runs"]:
        return
    run = runs["workflow_runs"][0]
    until = refusal(repo, run, get, now)
    if not until:
        return
    base = get("/branches/develop")["commit"]["sha"]
    if (run["pull_requests"][0]["base"]["sha"] != base
            or base64.b64decode(get("/contents/" + WORKFLOW + "?ref=" + base)["content"]) != TEMPLATE):
        return
    return write(f"pc:{run['id']}:{until}")


def main():
    directory = routes(agent.queue(managed=True))
    failed = []
    for repo, (enabled, pc_only) in directory.items():
        agent.MANAGED.add(repo)
        try:
            def current():
                return routes(agent.queue(managed=True)).get(repo)

            result = reconcile(repo, enabled, agent.api, int(time.time()), pc_only, current)
            if result:
                print("Billing route", repo, result)
        except Exception as error:
            print("Billing route deferred", repo, type(error).__name__)
            failed.append(repo)
        finally:
            agent.MANAGED.discard(repo)
    if failed:
        raise RuntimeError("Billing route verification failed for " + ", ".join(failed))


if __name__ == "__main__":
    main()
