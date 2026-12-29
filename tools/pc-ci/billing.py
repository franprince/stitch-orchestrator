"""Route private Bookmark Save Loop checks. Only the dispatcher starts guests."""
import base64
import datetime
import re
import time

import agent
from enroll import OWNER, WORKFLOW, VERIFY, TEMPLATE

REPO = OWNER + "/bookmark-save"
NAME = "STITCH_PC_BILLING"
WINDOW = 3600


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


def reconcile(enabled, api, now):
    def get(path):
        return api(REPO, path)

    variables = get("/actions/variables?per_page=100")
    if len(variables["variables"]) != variables["total_count"]:
        raise ValueError("Incomplete Actions variables")
    entry = next((v for v in variables["variables"] if v["name"] == NAME), None)
    if entry:
        match = re.fullmatch(r"pc:(\d+):(\d+)", entry["value"])
        if not match:
            raise ValueError("Unrecognized billing setting")
        if enabled and now < int(match[2]) <= now + WINDOW:
            return
        api(REPO, "/actions/variables/" + NAME, method="DELETE")
        return "github"
    if not enabled:
        return
    # Use the most recent completed PR run. Never resurrect an older refusal
    # after a hosted success, a real test failure or a PC run.
    runs = get("/actions/workflows/stitch-ci.yml/runs?event=pull_request&status=completed&per_page=1")
    if not runs["workflow_runs"]:
        return
    run = runs["workflow_runs"][0]
    until = refusal(REPO, run, get, now)
    if not until:
        return
    base = get("/branches/develop")["commit"]["sha"]
    if (run["pull_requests"][0]["base"]["sha"] != base
            or base64.b64decode(get("/contents/" + WORKFLOW + "?ref=" + base)["content"]) != TEMPLATE):
        return
    api(REPO, "/actions/variables", {"name": NAME, "value": f"pc:{run['id']}:{until}"}, "POST")
    return "pc"


def main():
    # Fixed repository even when paused, so a stale route can be cleared.
    directory = agent.queue(managed=True)
    agent.MANAGED.add(REPO)
    result = reconcile(REPO in directory.get("billingRouting", []), agent.api, int(time.time()))
    if result:
        print("Billing route", REPO, result)


if __name__ == "__main__":
    main()
