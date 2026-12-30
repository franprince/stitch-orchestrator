"""Bounded, read-only PC observations. Never relay arbitrary service output."""
import json
import os
from pathlib import Path
import re
import subprocess
import time

from timings import enrich, reports

HOME = Path(__file__).resolve().parent
EVENT = re.compile(
    r"Stitch CI (?:started|resumed|throttled|paused|waiting to start|waiting for capacity:)"
    r" (?:package [\d.]+ C, load [\d.]+, available [\d.]+ GiB|host telemetry unavailable)"
    r"|Stitch CI VM [\w.-]+/[\w.-]+ stitch-(?:pc|direct)-\d+ \d+ vCPU \d+ MiB"
    r"|Processed [\w.-]+/[\w.-]+ \d+ \d+"
    r"|Loop CI [\w.-]+/[\w.-]+ \d+"
    r"|(?:Queue unavailable|Deferred request|Production verification deferred) \w{1,40}"
    r"|GitHub unavailable\. Check login and connectivity\. Retrying in \d+s\."
)


def collect(lines, unit):
    events = []
    for line in lines:
        entry = json.loads(line)
        msg = entry.get("MESSAGE")
        if isinstance(msg, str) and msg.startswith("Stitch timing "):
            try:
                record = json.loads(msg[14:])
                name, phase = record["runner"], record["phase"]
                if (re.fullmatch(r"stitch-[0-9a-f]{16}", name)
                        and phase in ("jit", "prepare", "vm", "exit", "cleanup", "end")):
                    events.append([int(entry["__REALTIME_TIMESTAMP"]) // 1000, f"{name} · {phase}"])
            except (ValueError, KeyError, TypeError):
                continue
        elif isinstance(msg, str) and EVENT.fullmatch(msg):
            events.append([int(entry["__REALTIME_TIMESTAMP"]) // 1000, msg])
    rows = list(reports(lines, unit))[-30:]
    return dict(updated=int(time.time()*1000), events=events[-150:][::-1], jobs=rows[::-1])


def actions(data, cache):
    remaining = 3
    for row in data["jobs"]:
        key = row["runner"]
        run = re.fullmatch(r"stitch-(?:pc|direct)-(\d+)", row["target"])
        if not run or not row.get("runner_id") or not re.fullmatch(r"[\w.-]+/[\w.-]+", row["repo"]):
            continue
        previous = cache.get(key, {})
        if remaining and not previous.get("conclusion"):
            remaining -= 1
            path = f'repos/{row["repo"]}/actions/runs/{run[1]}/jobs?filter=all&per_page=100'
            try:
                pages = subprocess.check_output(
                    ["gh", "api", "--hostname", "github.com", "--paginate", "--slurp", path],
                    timeout=10, stderr=subprocess.DEVNULL)
                enriched = row.copy()
                enrich(enriched, [j for page in json.loads(pages) for j in page["jobs"]])
                if "job_id" in enriched:
                    previous = {k:v for k,v in enriched.items() if k not in row}
                    previous["steps"] = previous["steps"][:80]
                    for step in previous["steps"]:
                        step["name"] = step["name"][:160]
                    previous["job"] = previous["job"][:160]
                    cache[key] = previous
            except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError):
                pass
        row.update(previous)
    for row in data["jobs"]:
        row.pop("_events", None)


def write(path, content):
    tmp = path.with_suffix(".tmp")
    tmp.write_bytes(content)
    tmp.replace(path)


def main():
    os.umask(0o077)
    lines = subprocess.check_output(["journalctl", "--user", "-u", "stitch-ci.service",
                                     "--since", "24 hours ago", "-n", "12000", "-o", "json",
                                     "--output-fields=MESSAGE,_SYSTEMD_INVOCATION_ID"]).splitlines()
    unit = subprocess.check_output(["systemctl", "--user", "show", "stitch-ci.service",
                                    "-p", "InvocationID", "--value"], text=True).strip()
    data = collect(lines, unit)
    path = HOME / "ci-cache.json"
    cache = json.loads(path.read_text()) if path.exists() else {}
    actions(data, cache)
    write(path, json.dumps({r["runner"]:cache[r["runner"]] for r in data["jobs"]
                            if r["runner"] in cache}).encode())
    while len(body := json.dumps(data).encode()) > 500000:
        data["jobs"].pop()
    html = subprocess.check_output([str(Path.home()/".bun/bin/bun"), "--no-env-file",
                                    str(HOME/"ci-log.ts")], input=body, timeout=10)
    write(HOME/"ci.html", html)
    if os.getenv("STITCH_SEND_CI_LOGS") == "1":
        remote = ('set -eu; id=$(sudo -n docker ps -q -f volume=stitch-orchestrator-state); '
                  'test "$(echo "$id" | wc -l)" -eq 1; test -n "$id"; '
                  'sudo -n docker exec -i "$id" bun src/ci-log.ts receive')
        subprocess.run(["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                        "-oForwardAgent=no", "-oConnectTimeout=8", "--", os.environ["STITCH_SSH"],
                        remote], input=body, check=True, timeout=20)


if __name__ == "__main__":
    main()
