"""Shared stdlib-only verification, receipt-locking, and billing-refusal helpers."""
import re
from urllib.parse import urlencode

SHA = re.compile("[a-f0-9]{40}")


def private_repo(repo, info, *, reject_fork=False):
    return info["full_name"] == repo and info["private"] is True and (not reject_fork or not info["fork"])


def billing_refusal(job, get, billing, labels):
    if (job["conclusion"] != "failure" or job["runner_id"] != 0 or job["runner_name"]
            or job["steps"] != [] or job["labels"] not in labels):
        return False
    notes = get(f"/check-runs/{job['id']}/annotations")
    return len(notes) == 1 and notes[0]["annotation_level"] == "failure" and notes[0]["message"].startswith(billing)


def push_runs(get, sha, check):
    response = get("/actions/runs?" + urlencode({"event": "push", "head_sha": sha, "per_page": 100}))
    check(len(response["workflow_runs"]) == response["total_count"])
    return response["workflow_runs"]


def push_run_matches(run, repo, branch, head, owner, *, reject_fork=False, first_attempt=False):
    return (all(type(run[k]) is int and run[k] > 0 for k in ("id", "run_attempt"))
            and run["head_sha"] == head and run["head_branch"] == branch and run["event"] == "push"
            and private_repo(repo, run["head_repository"], reject_fork=reject_fork)
            and run["actor"]["login"] == run["triggering_actor"]["login"] == owner
            and (not first_attempt or run["run_attempt"] == 1))


def attempt_jobs(run, expected, get, check, *, complete=True, attempt=None, path=None):
    rid = run["id"]
    run_attempt = run["run_attempt"] if attempt is None else attempt
    data = get(path or f"/actions/runs/{rid}/attempts/{run_attempt}/jobs?per_page=100")
    rows = data["jobs"]
    expected_names = set(expected)
    names = {j["name"] for j in rows}
    check(len(names) == len(rows) == data["total_count"]
          and (names == expected_names if complete else names <= expected_names)
          and all(j["run_id"] == rid and j["run_attempt"] == run_attempt and j["head_sha"] == run["head_sha"]
                  for j in rows))
    return rows


def create_commit(base_sha, files, message, get, post, check=None):
    commit = get("/git/commits/" + base_sha)
    if check is not None:
        check(commit["sha"] == base_sha)
    tree = post("/git/trees", {
        "base_tree": commit["tree"]["sha"],
        "tree": [{"path": path, "mode": "100644", "type": "blob", "content": content}
                 for path, content in files.items()],
    })
    return post("/git/commits", {"message": message, "tree": tree["sha"], "parents": [base_sha]})["sha"]


def reserve_ref(branch, receipt, get, post, check, build, guard):
    check(not get("/git/matching-refs/heads/" + branch))
    head = build()
    check(SHA.fullmatch(head))
    guard()
    with receipt.open("x") as f:
        f.write(head)
    post("/git/refs", {"ref": "refs/heads/" + branch, "sha": head})
    return head


def check_parent(head, parent_sha, get, check):
    check([p["sha"] for p in get("/git/commits/" + head)["parents"]] == [parent_sha])
