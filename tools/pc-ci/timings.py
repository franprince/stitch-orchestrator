"""Read local runner timings. Optional Actions enrichment runs outside dispatch."""
import argparse
from datetime import datetime
import json
import re
import subprocess
import time


def parse_timing(msg):
    if not isinstance(msg, str) or not msg.startswith("Stitch timing "):
        return None
    try:
        event = json.loads(msg[14:])
        if not isinstance(event, dict):
            return None
        if not isinstance(event["runner"], str) or not isinstance(event["phase"], str):
            return None
        return event
    except (ValueError, KeyError, TypeError):
        return None


def run_jobs_path(row):
    target, repo = row.get("target"), row.get("repo")
    if not isinstance(target, str) or not isinstance(repo, str):
        return None
    run = re.fullmatch(r"stitch-(?:pc|direct)-(\d+)", target)
    if not run or not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        return None
    return f"repos/{repo}/actions/runs/{run[1]}/jobs?filter=all&per_page=100"


def fetch_run_jobs(path, *, timeout=30, stderr=None):
    try:
        pages = subprocess.check_output(
            ["gh", "api", "--hostname", "github.com", "--paginate", "--slurp", path],
            timeout=timeout, stderr=stderr)
        data = json.loads(pages)
        if not isinstance(data, list):
            return []
        jobs = []
        for page in data:
            if not isinstance(page, dict) or not isinstance(page["jobs"], list):
                return []
            jobs.extend(page["jobs"])
        return jobs
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError):
        return []


def windows(events, start, end):
    totals = {"throttled": 0, "paused": 0}
    state = "running"  # VM admission requires the supervisor's open gate.
    cursor = start
    for at, next_state in events + [(end, "end")]:
        if at > end:
            at = end
        if state in totals:
            totals[state] += max(0, at - cursor)
        if at == end:
            break
        cursor, state = max(start, at), next_state
    return {key: round(value, 3) for key, value in totals.items()}


def reports(lines, current_unit=None):
    transitions, jobs = {}, {}
    for line in lines:
        entry = json.loads(line)
        unit = entry.get("_SYSTEMD_INVOCATION_ID")
        msg = entry.get("MESSAGE")
        if not unit or not isinstance(msg, str):
            continue
        change = re.match(r"Stitch CI (paused|throttled|resumed|started) ", msg)
        if change:
            transitions.setdefault(unit, []).append(
                (int(entry["__MONOTONIC_TIMESTAMP"]) / 1e6, change[1]))
        event = parse_timing(msg)
        if event is not None:
            jobs.setdefault((unit, event["runner"]), {})[event["phase"]] = event
    for (unit, name), phases in jobs.items():
        if "jit" not in phases:
            continue
        first = phases["jit"]
        if "vm" in phases and "end" not in phases and "cleanup" not in phases:
            phases["vm"]["live"] = True
        row = dict(repo=first["repo"], target=first["target"], runner=name,
                   started=datetime.fromtimestamp(first["wall"]).astimezone().isoformat(),
                   host=phases.get("end", {}).get("host", "incomplete"))
        times = {k: v["at"] for k, v in phases.items()}
        for key, following in [("jit","prepare"), ("prepare","vm"), ("vm","exit"),
                               ("exit","cleanup"), ("cleanup","end"), ("total","end")]:
            start = "jit" if key == "total" else key
            if start in times and following in times:
                row[("post_vm" if key == "exit" else key) + "_s"] = round(times[following] - times[start], 3)
        if "prepare" in phases:
            row["runner_id"] = phases["prepare"]["runner_id"]
        if "vm" in phases:
            vm = phases["vm"]
            if vm.get("live") and unit == current_unit:
                times["exit"] = time.monotonic()
                row["host"] = "running"
            row.update(cores=vm["cores"], mib=vm["mib"], vm_epoch=vm["wall"])
            end = times.get("exit", times.get("cleanup"))
            if end is not None:
                row["vm_s"] = round(end - times["vm"], 3)
                if first["monitored"]:
                    row["vm_overlap_s"] = windows(transitions.get(unit, []), times["vm"], end)
                    row["_events"] = [(at - times["vm"] + vm["wall"], state)
                                      for at, state in transitions.get(unit, []) if at <= end]
        yield row


def seconds(a, b):
    if a and b:
        return (datetime.fromisoformat(b.replace("Z", "+00:00")) -
                datetime.fromisoformat(a.replace("Z", "+00:00"))).total_seconds()


def epoch(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def enrich(row, jobs):
    matches = [j for j in jobs if j.get("runner_name") == row["runner"]
               and j.get("runner_id") == row.get("runner_id") and row.get("runner_id")]
    if len(matches) != 1:
        return
    job = matches[0]
    start = job.get("started_at")
    row.update(job=job["name"], job_id=job["id"], attempt=job.get("run_attempt"),
               conclusion=job.get("conclusion"), queue_s=seconds(job.get("created_at"), start),
               job_s=seconds(start, job.get("completed_at")),
               steps=[dict(name=s["name"], result=s.get("conclusion") or s.get("status"),
                           duration_s=seconds(s.get("started_at"), s.get("completed_at")))
                      for s in job.get("steps", [])])
    if start and "vm_epoch" in row:
        delta = epoch(start) - row["vm_epoch"]
        row["vm_to_job_s"] = round(delta, 1) if delta >= 0 else None


    if "_events" in row:
        for step, raw in zip(row["steps"], job.get("steps", [])):
            if step["duration_s"] is not None and step["result"] != "skipped":
                begin, end = epoch(raw["started_at"]), epoch(raw["completed_at"])
                if row["vm_epoch"] - 1 <= begin <= end <= row["vm_epoch"] + row["vm_s"] + 1:
                    step["overlap_s"] = windows(row["_events"], begin, end)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", default="24 hours ago")
    parser.add_argument("--actions", action="store_true")
    args = parser.parse_args()
    data = subprocess.check_output(["journalctl", "--user", "-u", "stitch-ci.service",
                                    "-o", "json", "--since", args.since])
    cache = {}
    for row in reports(data.splitlines()):
        path = run_jobs_path(row) if args.actions else None
        if path:
            if path not in cache:
                cache[path] = fetch_run_jobs(path)
            enrich(row, cache[path])
            if "job_id" not in row:
                row["actions"] = "unavailable"
        row.pop("_events", None)
        print(json.dumps(row))


if __name__ == "__main__":
    main()
