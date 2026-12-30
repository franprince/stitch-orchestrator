"""Route ordinary private PR checks to an isolated runner after verified billing refusal.

Only edit known YAML nodes. Never execute, template or check out a project on the PC.
"""

import base64
import copy
import itertools
import json
import re

import yaml

from enroll import OWNER, PROJECT, WORKFLOW, proposal

from profiles import BRANCHES

BRANCH = BRANCHES["native"]
PATH = re.compile(r"\.github/workflows/[\w.-]+\.ya?ml", re.ASCII)
UBUNTU = ("ubuntu-latest", "ubuntu-24.04")
def guard(include_automation):
    branches = ["startsWith(github.head_ref, 'stitch/')"]
    if include_automation:
        branches.append("startsWith(github.head_ref, '" + BRANCHES["integration"] + "')")
    branches.append(
        "(startsWith(github.head_ref, 'dependabot/') && github.event.pull_request.user.id == 49699333 "
        "&& github.event.pull_request.user.login == 'dependabot[bot]')"
    )
    if include_automation:
        branches.append("(github.head_ref == '" + BRANCH + "' && github.event.pull_request.user.login == github.repository_owner)")
    return (
        "github.event_name == 'pull_request' && github.event.action == 'labeled' "
        "&& github.event.label.name == 'stitch-ci-pc' && github.event.repository.private == true "
        "&& github.actor == github.repository_owner && github.base_ref == 'develop' "
        "&& github.event.pull_request.head.repo.full_name == github.repository "
        "&& (" + " || ".join(branches) + ")"
    )


GUARD = guard(True)
LABEL_GUARD = (
    "github.event.action != 'labeled' || (github.event_name == 'pull_request' "
    "&& github.base_ref == 'develop' && github.event.pull_request.head.repo.full_name == github.repository "
    "&& (github.event.label.name == 'stitch-ci' || (" + GUARD + ")))"
)
PUSH = re.compile(r"github\.event_name\s*==\s*'push'(?:\s*&&\s*github\.ref\s*==\s*'refs/heads/[\w./-]+')?")
IGNORED_LABEL_NAME = re.compile(
    r"^\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*&&\s*github\.event\.action\s*==\s*'labeled'\s*"
    r"&&\s*github\.event\.label\.name\s*!=\s*'stitch-ci'"
    r"(?:\s*&&\s*github\.event\.label\.name\s*!=\s*'stitch-ci-pc')?\s*"
    r"&&\s*'Ignore unrelated label'\s*\|\|\s*'([^'$]+)'\s*\}\}$"
)
PREFIX = "$" + "{{ "


def selector(host, include_automation=True):
    return PREFIX + guard(include_automation) + " && format('stitch-pc-{0}', github.run_id) || '" + host + "' }}"


# Both forms require the same owner, private repository, PR and label checks.
# Never widen an existing restricted runner to include extra branches.
SELECTORS = {selector(host, automation) for host in UBUNTU for automation in (False, True)}


def check(value):
    if not value:
        raise ValueError("Unsupported or ambiguous PR workflow")


def mapping(node):
    check(isinstance(node, yaml.MappingNode))
    return {k.value: v for k, v in node.value}


def parse(text):
    # BaseLoader preserves 'on' and never constructs Python objects from tags.
    check(len(text) <= 128000 and "\r" not in text)
    for tok in yaml.scan(text, Loader=yaml.BaseLoader):
        check(not isinstance(tok, (yaml.AnchorToken, yaml.AliasToken, yaml.TagToken, yaml.DirectiveToken)))
    node = yaml.compose(text, Loader=yaml.BaseLoader)

    def validate(n, depth=0):
        check(depth < 48)
        if isinstance(n, yaml.MappingNode):
            keys = [k.value for k, _ in n.value]
            check(len(keys) == len(set(keys)) and "<<" not in keys)
            for _, child in n.value:
                validate(child, depth + 1)
        if isinstance(n, yaml.SequenceNode):
            for child in n.value:
                validate(child, depth + 1)

    validate(node)
    return yaml.load(text, Loader=yaml.BaseLoader), mapping(node)


def names(job, key):
    name = job.get("name", key)
    if name == (
        PREFIX + "startsWith(github.head_ref, 'stitch/') && github.event.label.name != 'stitch-ci' "
        "&& github.event.label.name != 'stitch-ci-pc' && 'Await integration' || 'Verify' }}"
    ):
        name = "Verify"
    else:
        matched = IGNORED_LABEL_NAME.fullmatch(name)
        if matched:
            name = matched.group(1).strip()
    matrix = job.get("strategy", {}).get("matrix")
    if not matrix:
        check(name and "$" not in name)
        return [name]
    check(isinstance(matrix, dict) and not {"include", "exclude"}.intersection(matrix))
    check(
        all(
            isinstance(axis, list) and axis and all(isinstance(v, str) and "$" not in v for v in axis)
            for axis in matrix.values()
        )
    )
    result = []
    for values in itertools.product(*matrix.values()):
        check(len(result) < 64)
        label = name
        if "name" in job:
            for var, value in zip(matrix, values):
                label = re.sub(r"\$\{\{\s*matrix\." + re.escape(var) + r"\s*\}\}", lambda _: value, label)
        else:
            label += " (" + ", ".join(values) + ")"
        check("$" not in label)
        result.append(label)
    return result


def adapt(raw):
    """Return (patched bytes, required job names, push-only names) or None for unrelated events."""
    text = raw.decode("utf-8")
    config, root = parse(text)
    events = config["on"]
    if isinstance(events, str):
        events = [events]
    check(isinstance(events, (dict, list)) and events and "pull_request_target" not in events)
    if "pull_request" not in events:
        return None
    check(set(events) <= {"push", "pull_request", "workflow_dispatch", "schedule"})
    expected = copy.deepcopy(config)
    opts = events.get("pull_request") or {} if isinstance(events, dict) else {}
    check(isinstance(opts, dict))
    branches = opts.get("branches")
    if branches and set(branches) <= {"main", "master"}:
        return None
    check(set(opts) <= {"branches", "types"} and (not branches or "develop" in branches))
    types = opts.get("types", ["opened", "synchronize", "reopened"])
    check(isinstance(types, list) and {"opened", "synchronize", "reopened"} <= set(types))
    edits = []

    def replace(node, value):
        start, end = node.start_mark.index, node.end_mark.index
        edits.append((start, start + len(text[start:end].rstrip()), value))

    added = "labeled" not in types
    if added:
        opts = {**opts, "types": types + ["labeled"]}
        if isinstance(events, list):
            # Preserve other shorthand events as null (BaseLoader reads an empty value as '').
            expected["on"] = {k: opts if k == "pull_request" else "null" for k in events}
            replace(root["on"], json.dumps({k: opts if k == "pull_request" else None for k in events}))
        else:
            expected["on"]["pull_request"] = opts
            replace(mapping(root["on"])["pull_request"], " " + json.dumps(opts))
    required, ignored = [], []
    nodes = mapping(root["jobs"])
    for key, job in config["jobs"].items():
        condition = job.get("if", "").strip()
        if condition.startswith("$" + "{{") and condition.endswith("}}"):
            condition = condition[3:-2].strip()
        if PUSH.fullmatch(condition):
            ignored.extend(names(job, key))
            continue
        check(job.get("steps") and not any(k in job for k in ("uses", "environment", "secrets")))
        check(not re.search(r"\bsecrets\s*[.\[]", json.dumps([config.get("env"), job]), re.I))
        permissions = job.get("permissions", config.get("permissions", {}))
        check(
            permissions == "read-all"
            or isinstance(permissions, dict)
            and all(v in ("read", "none") for v in permissions.values())
        )
        check(
            not job.get("continue-on-error")
            and not any(step.get("continue-on-error") for step in job["steps"])
        )
        required.extend(names(job, key))
        fields = mapping(nodes[key])
        current = job["runs-on"]
        if current in SELECTORS:
            check(not added)
            continue
        if current not in UBUNTU:
            # Earlier built-in workflows supported Stitch branches only.
            old = GUARD.split(" || (startsWith(github.head_ref, 'dependabot/")[0]
            hosts = [
                h
                for h in UBUNTU
                if current == PREFIX + old + ") && format('stitch-pc-{0}', github.run_id) || '" + h + "' }}"
            ]
            check(len(hosts) == 1)
            current = hosts[0]
        check(isinstance(fields["runs-on"], yaml.ScalarNode))
        new = expected["jobs"][key]
        new["runs-on"] = selector(current)
        replace(fields["runs-on"], json.dumps(new["runs-on"]))
        if added:
            # Don't turn every unrelated label into a new CI event.
            guard = LABEL_GUARD
            if condition:
                check("github.event.action" not in condition and "github.event.label" not in condition)
                guard = "(" + condition + ") && (" + guard + ")"
            new["if"] = PREFIX + guard + " }}"
            value = json.dumps(new["if"])
            if "if" in fields:
                replace(fields["if"], value)
            else:
                check(not nodes[key].flow_style)
                pos = nodes[key].start_mark
                edits.append((pos.index, pos.index, "if: " + value + "\n" + " " * pos.column))
    check(0 < len(required) <= 64 and len(set(required + ignored)) == len(required + ignored))
    check(all(0 < len(n) <= 200 and n not in ("Await integration", "Ignore unrelated label") for n in required))
    # Validate the entire result, including unchanged jobs, actions, triggers and permissions.
    for start, end, value in sorted(edits, reverse=True):
        text = text[:start] + value + text[end:]
    check(parse(text)[0] == expected)
    return text.encode(), sorted(required), sorted(ignored)


def file_at(get, path, ref):
    f = get("/contents/" + path + "?ref=" + ref)
    check(f["type"] == "file" and f["encoding"] == "base64" and f["sha"])
    return f["sha"], base64.b64decode(f["content"])


def plan(get, base):
    tree = get("/git/trees/" + base + "?recursive=1")
    check(tree["truncated"] is False)
    routes, changes = {}, {}
    for entry in tree["tree"]:
        path = entry["path"]
        if not path.startswith(".github/workflows/") or not path.endswith((".yml", ".yaml")):
            continue
        if path == WORKFLOW:
            return {}, {}
        check(
            PATH.fullmatch(path)
            and entry["type"] == "blob"
            and entry["mode"] == "100644"
            and 0 < entry["size"] <= 128000
        )
        sha, source = file_at(get, path, base)
        check(sha == entry["sha"])
        result = adapt(source)
        if result:
            updated, required, ignored = result
            downstream = {
                j.get("name", key)
                for key, j in parse(updated.decode())[0]["jobs"].items()
                if j.get("needs") and not j.get("strategy", {}).get("matrix")
            }
            routes[path] = (required, ignored, downstream)
            if source != updated:
                changes[path] = updated
    check(len(routes) <= 12)
    return routes, changes


def jobs_for(get, run):
    result = get("/actions/runs/%d/attempts/%d/jobs?per_page=100" % (run["id"], run["run_attempt"]))
    check(0 < result["total_count"] == len(result["jobs"]))
    return result["jobs"]


def required_jobs(run, jobs, contract, pending=False):
    names, ignored, _ = contract
    actual = {}
    for j in jobs:
        check(
            j["head_sha"] == run["head_sha"]
            and j["run_id"] == run["id"]
            and j["run_attempt"] == run["run_attempt"]
        )
        if j["name"] in ignored:
            check(j["status"] == "completed" and j["conclusion"] == "skipped")
            continue
        check(j["name"] in names and j["name"] not in actual)
        actual[j["name"]] = j
    check(pending or sorted(actual) == names)
    return list(actual.values())


def complete(run, jobs, contract):
    if run["status"] != "completed" or run["conclusion"] != "success":
        return False
    return all(
        j["status"] == "completed"
        and j["conclusion"] == "success"
        and j["runner_id"] > 0
        and j["labels"] in ([h] for h in (*UBUNTU, "stitch-pc-%d" % run["id"]))
        and any(
            s["conclusion"] == "success"
            and s["name"] not in ("Set up job", "Complete job")
            and not s["name"].startswith("Post ")
            for s in j["steps"]
        )
        for j in required_jobs(run, jobs, contract)
    )


def grouped(q, get, routes):
    result = get("/actions/runs?event=pull_request&head_sha=" + q["head"] + "&per_page=100")
    check(result["total_count"] == len(result["workflow_runs"]))
    groups = {path: [] for path in routes}
    for r in result["workflow_runs"]:
        check(
            r["path"] in groups
            and r["event"] == "pull_request"
            and r["head_sha"] == q["head"]
            and r["head_branch"] == q["branch"]
            and r["head_repository"]["full_name"] == q["repo"]
            and r["head_repository"]["private"] is True
            and r["run_attempt"] >= 1
            and any(
                p["number"] == q["pr"]
                and p["base"]["sha"] == q["base"]
                and p["base"]["ref"] == "develop"
                and p["head"]["sha"] == q["head"]
                for p in r["pull_requests"]
            )
        )
        groups[r["path"]].append(r)
    return {path: sorted(rows, key=lambda r: r["id"]) for path, rows in groups.items()}


def decision(q, get, labeled, rejected):
    """One label fans out to all workflows. Validate all originals before releasing any VM."""
    routes, changes = plan(get, q["base"])
    check(routes and bool(changes) == bool(q.get("setup")))
    if not q.get("setup"):
        # A sibling workflow must not be able to claim this registration.
        def workflows_at(sha):
            entries = get("/contents/.github/workflows?ref=" + sha)
            check(isinstance(entries, list) and 0 < len(entries) < 1000)
            return sorted((f["path"], f["type"], f["sha"]) for f in entries)

        check(workflows_at(q["base"]) == workflows_at(q["head"]))
    flows = {f["workflow"]: f for f in q["custom"]}
    check(len(flows) == len(q["custom"]) and routes.keys() == flows.keys())
    groups = grouped(q, get, routes)
    retried = False
    target = None
    for path, contract in routes.items():
        flow = flows[path]
        check(sorted(flow["jobs"]) == contract[0])
        _, candidate = file_at(get, path, q["head"])
        expected = changes[path] if path in changes else file_at(get, path, q["base"])[1]
        check(candidate == expected)
        rows = groups[path]
        original = next((r for r in rows if r["id"] == flow["run"]), None)
        check(original and (not q.get("setup") or original["actor"]["login"] == OWNER))
        jobs = required_jobs(original, jobs_for(get, original), contract)
        check(all(j["status"] == "completed" for j in jobs))
        # A prerequisite refused before execution can leave downstream jobs
        # skipped. All jobs remain mandatory on the retry.
        attempted = [j for j in jobs if not (j["conclusion"] == "skipped" and j["name"] in contract[2])]
        check(rejected({**q, **flow, "jobs": [j["name"] for j in attempted]}, original, attempted, get))
        latest = rows[-1]
        if latest == original:
            continue
        retried = True
        check(labeled and latest["run_attempt"] == 1 and latest["actor"]["login"] == OWNER)
        label = "stitch-pc-%d" % latest["id"]
        if latest["status"] == "completed":
            check(latest["conclusion"] in ("failure", "success"))
            continue
        check(latest["status"] in ("queued", "pending", "waiting", "in_progress", "requested"))
        result = get("/actions/runs/%d/jobs?per_page=100" % latest["id"])
        check(result["total_count"] == len(result["jobs"]))
        queued = required_jobs(latest, result["jobs"], contract, pending=True)
        check(all(j["labels"] == [label] for j in queued))
        if not target and any(j["status"] == "queued" for j in queued):
            target = label
    return target if retried else "label"


def reconcile(repo, home, api, member, dispatch):
    """Commit only mechanical edits as one tree and verify the exact proposal on every pass."""
    if not PROJECT.fullmatch(repo) or not member(repo):
        return

    def get(path):
        return api(repo, path)

    def post(path, body):
        check(member(repo) and get("/branches/develop")["commit"]["sha"] == base)
        return api(repo, path, body, "POST")

    info = get("")
    if (
        info["full_name"] != repo
        or not info["private"]
        or info["fork"]
        or info["archived"]
        or info["disabled"]
        or info["default_branch"] not in ("develop", "main")
    ):
        return
    root = home / "native"
    root.mkdir(mode=0o700, exist_ok=True)
    receipt = root / (repo.split("/")[1] + ".json")
    if receipt.with_suffix(".merge").exists():
        return
    base = get("/branches/develop")["commit"]["sha"]
    check(re.fullmatch("[a-f0-9]{40}", base))
    routes, changes = plan(get, base)
    if not changes:
        return
    if not receipt.exists():
        if get("/git/matching-refs/heads/" + BRANCH) or get("/pulls?state=all&head=" + OWNER + ":" + BRANCH):
            return
        parent = get("/git/commits/" + base)
        check(parent["sha"] == base)
        tree = post(
            "/git/trees",
            {
                "base_tree": parent["tree"]["sha"],
                "tree": [
                    dict(path=p, mode="100644", type="blob", content=b.decode()) for p, b in changes.items()
                ],
            },
        )
        commit = post(
            "/git/commits",
            dict(
                message="ci: enable isolated retries for existing PR checks", parents=[base], tree=tree["sha"]
            ),
        )
        head = commit["sha"]
        check(re.fullmatch("[a-f0-9]{40}", head))
        receipt.touch(mode=0o600, exist_ok=False)
        post("/git/refs", {"ref": "refs/heads/" + BRANCH, "sha": head})
        check(get("/branches/" + BRANCH)["commit"]["sha"] == head)
        pr = post(
            "/pulls",
            dict(
                base="develop",
                head=BRANCH,
                title="ci: enable private PC fallback for PR checks",
                body="Keep existing checks. Route verified billing refusals to isolated single-job runners. Require fresh CI before merge.",
            ),
        )
        receipt.write_text(json.dumps(dict(head=head, base=base, pr=pr["number"])))
        return "pending"

    if not receipt.stat().st_size:
        return
    saved = json.loads(receipt.read_text())
    if saved["base"] != base:
        return
    q = dict(repo=repo, branch=BRANCH, **saved, setup=True)
    path = "/pulls/%d" % saved["pr"]

    def current():
        pr = get(path)
        return (
            proposal(pr, repo, base, q["head"], BRANCH, len(changes))
            and not get(path + "/reviews")
            and not get(path + "/comments")
            and not get("/issues/%d/comments" % q["pr"])
            and get("/branches/develop")["commit"]["sha"] == base
            and member(repo)
        )

    if not current():
        return
    files = get(path + "/files")
    check(
        len(files) == len(changes)
        and {f["filename"] for f in files if f["status"] == "modified"} == changes.keys()
    )
    for p, expected in changes.items():
        check(file_at(get, p, q["head"])[1] == expected)
    groups = grouped(q, get, routes)
    if not all(groups.values()):
        return "pending"
    latest = {p: rows[-1] for p, rows in groups.items()}
    check(all(r["actor"]["login"] == OWNER for r in latest.values()))
    if all(r["conclusion"] == "success" for r in latest.values()):
        check(all(complete(r, jobs_for(get, r), routes[p]) for p, r in latest.items()))
        if get(path)["mergeable_state"] == "clean" and groups == grouped(q, get, routes) and current():
            receipt.with_suffix(".merge").touch(mode=0o600, exist_ok=False)
            check(api(repo, path + "/merge", dict(sha=q["head"], merge_method="merge"), "PUT")["merged"])
            return "merged"
        return "pending"
    if all(rows[0]["conclusion"] == "failure" for rows in groups.values()):
        custom = []
        for p, rows in groups.items():
            r = rows[0]
            jobs = required_jobs(r, jobs_for(get, r), routes[p])
            custom.append(
                dict(
                    workflow=p,
                    jobs=routes[p][0],
                    run=r["id"],
                    attempt=r["run_attempt"],
                    checkIds=[j["id"] for j in jobs if j["conclusion"] == "failure"],
                )
            )
        if dispatch(dict(q, custom=custom, **custom[0]), current):
            return "pending"
    if any(r["status"] != "completed" for r in latest.values()):
        return "pending"
