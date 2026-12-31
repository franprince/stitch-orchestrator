"""Installed on the operator's PC. Hold the worker idle across a verified replacement."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import subprocess
import sys
import time
from typing import NamedTuple

HOME = Path(__file__).resolve().parent
sys.path.insert(0, str(HOME))
import ui_release as source
from ui_release import DIGEST, IMAGE, SHA, require
from ui_rollout import (CONTAINER, PROBES, TERMINAL, UI_IDLE, WORKER_IDLE, UnhealthyWorker,
                        WorkerAttempt, load_ui_attempt, load_worker_attempt as load_attempt,
                        prefetch, public_health, remote, save, wait_for)


class Candidate(NamedTuple):
    builds: tuple[str, ...]  # Latest backend merge, then equivalent builds in order.
    count: int


class NotStarted(ValueError):
    """Docker answered, and the new replica is missing or still starting."""


class Stalled(RuntimeError):
    """Docker reported no started replica for most of a window and at its end."""


def backend_input(path):
    # Keep in sync with the worker Dockerfile and .dockerignore. The separate
    # dashboard and the PC's own utilities cannot schedule a worker restart.
    if path in {"Dockerfile", "bun.lock", "package.json", ".dockerignore",
                "src/project-profiles.json", "src/release-template.md", "src/integration-template.md"}:
        return True
    if path in source.BUILD or path.endswith(".test.ts"):
        return False
    if path.startswith("src/review/"):
        return path != "src/review/preview.ts" and not path.startswith(
            ("src/review/pc/", "src/review/tools/", "src/review/ui/"))
    return bool(re.fullmatch(r"src/[^/]+[.]ts", path))


def candidate(history, live, tip):
    """Every intervening change is accounted for, even across a PC outage."""
    if live == tip:
        return None
    try:
        raw = history.git("log", "--first-parent", "-m", "--no-renames", "--name-only", "-z",
                          "--format=%x1e%H%x1f%P%x1f", f"{live}..{tip}")
    except subprocess.CalledProcessError as exc:
        raise ValueError("Worker outside develop history") from exc
    records = [record for record in raw.split("\x1e") if record]
    require(records, "Worker outside develop history")
    chain = []
    commits = []
    for record in records:
        sha, raw_parents, rest = record.split("\x1f", 2)
        parents = raw_parents.split()
        paths = [p for p in rest.lstrip("\0").lstrip("\n").rstrip("\0").split("\0") if p]
        chain.append(sha)
        commits.append((sha, parents, paths))
    require(commits[-1][1] and commits[-1][1][0] == live, "Worker outside develop history")
    count = 0
    builds = ()
    for index, (sha, parents, paths) in enumerate(commits):
        require(source.merged(sha, parents), "Unverified develop merge " + sha)
        ui = any(map(source.ui_input, paths))
        backend = any(backend_input(p) for p in paths)
        if (ui and backend) or "src/dashboard-http.ts" in paths or source.RELEASE in paths:
            return None  # Mixed contracts and changes to publication need manual coordination.
        if backend:
            if not count:
                builds = tuple(reversed(chain[:index + 1]))
            count += 1
    return Candidate(builds, count) if builds else None


def published(builds):
    """Only cancellations may fall forward within the verified first-parent chain."""
    for sha in builds:
        try:
            return (sha, *source.release(sha, worker=True))
        except source.Cancelled as cancelled:
            print(cancelled)
    raise ValueError("No completed push checks for the worker candidate " + builds[0])


class WorkerSite:
    def __init__(self):
        self.api = runpy.run_path(os.environ["DOKPLOY_CLI"])["client"]()
        self.target = {"applicationId": os.environ["WORKER_ID"]}
        self.service = os.environ["WORKER_SERVICE"]
        require(re.fullmatch(r"[a-z0-9][a-z0-9_-]+", self.service), "Invalid Swarm service")

    def config(self):
        app = self.api.call("application.one", **self.target)
        image = app["dockerImage"]
        digest = image.removeprefix(IMAGE + "@")
        require(app["applicationId"] == self.target["applicationId"] and app["name"] == "stitch-worker"
                and app["appName"] == self.service and app["environmentId"] == os.environ["ENV_ID"]
                and app["replicas"] == 1 and app["sourceType"] == "docker" and app["autoDeploy"] is False
                and app["branch"] == "develop" and DIGEST.fullmatch(digest)
                and image == IMAGE + "@" + digest, "Unexpected worker configuration")
        return digest

    def history(self):
        return self.api.call("deployment.all", **self.target)

    def check(self, digest, previous):
        rows = self.history()
        require(rows and rows[0]["deploymentId"] == previous and all(r["status"] in TERMINAL for r in rows)
                and self.config() == digest, "Intervening worker change")

    def replica(self, digest):
        result = remote(
            "ids=$(sudo -n docker ps -q --no-trunc --filter volume=stitch-orchestrator-state)\n"
            "set -- $ids\n"
            'if [ "$#" -eq 0 ]; then echo absent; exit 0; fi\n'
            '[ "$#" -eq 1 ] || exit 1\n'
            "sudo -n docker inspect -f '{{.Id}} {{.Config.Image}} {{.State.Health.Status}} "
            "{{index .Config.Labels \"org.opencontainers.image.revision\"}} "
            "{{index .Config.Labels \"com.docker.swarm.service.name\"}}' \"$1\"")
        if result == "absent":
            raise NotStarted("No running worker")
        container, image, health, revision, service = result.split()
        require(service == self.service and CONTAINER.fullmatch(container)
                and image == IMAGE + "@" + digest
                and SHA.fullmatch(revision), "Unexpected running worker")
        return container, revision, health

    def inspect(self, digest):
        container, revision, health = self.replica(digest)
        if health == "unhealthy":
            raise UnhealthyWorker("Docker reports an unhealthy worker")
        if health == "starting":
            raise NotStarted("Worker still starting")
        require(health == "healthy", "Worker health not ready")
        public_health()
        return container, revision

    def control(self, container, *args):
        require(CONTAINER.fullmatch(container)
                and all(re.fullmatch("[a-z0-9]+", a) for a in args), "Invalid worker command")
        return remote(f"sudo -n docker exec -u bun {container} bun --no-env-file "
                      "src/worker-rollout.ts " + " ".join(args))

    def select(self, old, new, previous):
        require(DIGEST.fullmatch(new), "Invalid worker digest")
        self.check(old, previous)
        self.api.call("application.update", {**self.target, "dockerImage": IMAGE + "@" + new})
        self.check(new, previous)

    def deploy(self, title):
        # Callers verify the target and record the attempt first. A failure
        # here is the only one that can leave a request in flight.
        self.api.call("application.deploy", {**self.target, "title": title})


def healthy(site, digest, sha, state):
    # Dokploy can be reachable while SSH or the public route is down. Only a
    # negative health report after the grace period authorizes a rollback.
    # A replica that Docker never reports as started is a separate verdict,
    # which lost connectivity or any other answer cannot produce.
    stalled = 0
    for attempt in range(PROBES):
        try:
            container, revision = site.inspect(digest)
            require(revision == sha, "Unexpected worker revision")
            require(site.control(container, "check", state["sha"], state["token"]) == "confirmed",
                    "Unconfirmed reservation")
            return container
        except UnhealthyWorker:
            if attempt == PROBES - 1:
                return None
        except NotStarted as exc:
            stalled += 1
            if attempt == PROBES - 1:
                raise (Stalled if stalled >= PROBES * 3 // 4 else RuntimeError)(
                    "Worker health unconfirmed, retrying reconciliation") from exc
        except Exception as exc:
            if attempt == PROBES - 1:
                raise RuntimeError("Worker health unconfirmed, retrying reconciliation") from exc
        time.sleep(5)


def finish(site, path, state, container, result):
    require(site.control(container, result, state["sha"], state["token"]) == result,
            "Could not release worker reservation")
    save(path, state, "aborted" if result == "abort" else result)


def recover(site, path, state: WorkerAttempt):
    """Before dispatch undo selection. After dispatch only reconcile the recorded title."""
    old, new, previous = state["old"], state["new"], state["previous"]
    title = "Stitch worker " + state["token"]
    if state["phase"] in {"accept", "accept_rollback"}:
        # A lost acknowledgement may mean the worker already resumed. Never
        # turn a later network error into a rollback over new project work.
        restored = state["phase"] == "accept_rollback"
        digest = old if restored else new
        site.check(digest, previous)
        container, revision = site.inspect(digest)
        require(revision == state["live" if restored else "sha"], "Worker changed after verification")
        site.check(digest, previous)
        finish(site, path, state, container, "reverted" if restored else "done")
        return
    if state["phase"] in {"reserve", "select"}:
        if state["phase"] == "select" and site.config() == new:
            site.select(new, old, previous)
        site.check(old, previous)
        # Swarm may have replaced the container while keeping the volume.
        # Abort only on the original image and revision, with the same token.
        container, revision, _ = site.replica(old)
        require(revision == state["live"], "Worker changed before abort")
        site.check(old, previous)
        finish(site, path, state, container, "abort")
        return
    if state["phase"] == "deploy":
        # One window is shorter than Docker's own health verdict. Confirm a
        # failed start with a second full window on the very next run, so an
        # outage of SSH or Dokploy in between starts the count again.
        stalled = state.pop("stalled", False)
        if stalled:
            save(path, state, "deploy")
        current, ok = wait_for(site, title, previous)
        require(current != previous, "Unconfirmed deployment, check history for " + title)
        site.check(new, current)
        try:
            container = healthy(site, new, state["sha"], state) if ok else None
        except Stalled:
            if not stalled:
                state["stalled"] = True
                save(path, state, "deploy")
                raise
            print("Worker never started", state["sha"], file=sys.stderr)
            container = None
        if container:
            site.check(new, current)
            state["previous"] = current
            save(path, state, "accept")
            finish(site, path, state, container, "done")
            print("Verified worker", state["sha"])
            return
        state["previous"] = previous = current
        save(path, state, "restore")
    if state["phase"] == "restore":
        if site.config() != old:
            site.select(new, old, previous)
        site.check(old, previous)
        save(path, state, "rollback")
        site.deploy(title + " rollback")
    require(state["phase"] == "rollback", "Unknown deployment phase")
    current, ok = wait_for(site, title + " rollback", previous)
    require(current != previous and ok, "Rollback unconfirmed")
    container = healthy(site, old, state["live"], state)
    require(container, "Rollback needs operator verification")
    site.check(old, current)
    # Once unlocked, the original worker may already be doing useful work.
    # Persist the verified rollback before the idempotent acknowledgement.
    state["previous"] = current
    save(path, state, "accept_rollback")
    finish(site, path, state, container, "reverted")
    raise RuntimeError("Restored previous healthy worker " + old)


def rollout(site, path, state, fresh):
    state["token"] = secrets.token_hex(16)
    container = state["container"]
    save(path, state, "reserve")
    result = site.control(container, "lock", state["sha"], state["token"])
    if result == "busy":
        save(path, state, "waiting")
        print("Waiting for worker", state["sha"])
        return
    require(result == "locked", "Unconfirmed idle reservation")
    try:
        if not fresh() or site.inspect(state["old"]) != (container, state["live"]):
            raise RuntimeError("Stale worker candidate")
        save(path, state, "select")
        site.select(state["old"], state["new"], state["previous"])
        require(fresh(), "Superseded before deployment")
        # Selecting the next image does not change the running replica. Swarm
        # may have replaced it independently while we verified the push.
        require(site.inspect(state["old"]) == (container, state["live"]), "Worker replica changed")
        require(site.control(container, "check", state["sha"], state["token"]) == "confirmed",
                "Unconfirmed reservation before deployment")
        # Dokploy resolves the configured image when it receives the POST.
        site.check(state["new"], state["previous"])
    except Exception:
        recover(site, path, state)
        raise
    save(path, state, "deploy")
    site.deploy("Stitch worker " + state["token"])
    recover(site, path, state)


def cleared_receipt(path):
    if not path.exists():
        return None
    try:
        state = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    if isinstance(state, dict):
        return state.get("container"), state.get("live")
    return None


def write_cleared(path, container, live):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps({"container": container, "live": live}))
    temp.replace(path)


def run(site, root, apply):
    path = root / "worker-attempt.json"
    cleared = root / "worker-cleared.json"
    last = load_attempt(path)
    panel = load_ui_attempt(root / "attempt.json")
    if last and last["phase"] not in WORKER_IDLE:
        require(apply, "Worker recovery pending")
        return recover(site, path, last)
    if panel and panel["phase"] not in UI_IDLE:
        print("Waiting for UI recovery")
        return
    old = site.config()
    rows = site.history()
    require(rows and rows[0]["status"] == "done" and all(r["status"] in TERMINAL for r in rows),
            "Worker deployment not settled")
    previous = rows[0]["deploymentId"]
    site.check(old, previous)
    container, live = site.inspect(old)
    tip = source.tip()
    change = None if tip == live else candidate(source.History(root / "history.git"), live, tip)
    if not change:
        print("Worker current" if tip == live else "Manual or no worker change", tip)
        if apply:
            needs_clear = (last is not None and last["phase"] in {"waiting", "aborted"}) \
                or cleared_receipt(cleared) != (container, live)
            if needs_clear and source.tip() == tip:
                site.control(container, "clear", live)
                write_cleared(cleared, container, live)
        return
    target = change.builds[0]
    if last and last["phase"] == "reverted" and last["live"] == live and last["candidate"] == target:
        print("Already reverted", last["sha"])
        return
    try:
        sha, new, key = published(change.builds)
    except source.PendingChecks:
        # A newer merge must not look like a lost controller. Workers that
        # predate this command reject it and keep the previous behaviour.
        if apply and last and last["phase"] in {"waiting", "aborted"} and last["live"] == live:
            # The queued image can be pruned while a later build is pending.
            # A failed pull must not keep the queue closed.
            prefetch(last["new"], last["sha"], cached=True)
            try:
                site.control(container, "seen", last["sha"], live)
            except Exception as exc:
                print("Worker heartbeat failed", exc, file=sys.stderr)
        raise
    require(old != new and source.tip() == tip, "Stale worker selection")
    print("Verified worker candidate", sha, new, change.count)
    if not apply:
        return
    cached = last is not None and last["phase"] == "waiting" and last["new"] == new
    prefetch(new, sha, cached=cached)

    def fresh():
        # A rerun can invalidate a skipped merge without moving develop.
        for skipped in change.builds:
            if skipped == sha:
                return source.verified_run(sha) == key and source.tip() == tip
            try:
                source.verified_run(skipped)
            except source.Cancelled:
                continue
            return False  # An earlier equivalent build is now eligible.
        return False

    require(fresh(), "Superseded during download")
    cleared.unlink(missing_ok=True)
    staged = site.control(container, "stage", sha, live, str(change.count))
    if staged in {"done", "reverted"}:
        return
    require(staged == "staged", "Unconfirmed worker queue")
    state = dict(old=old, live=live, new=new, sha=sha, candidate=target, previous=previous,
                 container=container)
    rollout(site, path, state, fresh)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    root = Path(os.environ.get("UI_STATE", HOME / "state"))
    root.mkdir(mode=0o700, exist_ok=True)
    # Install beside the UI timer so the two cannot replace services concurrently.
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            run(WorkerSite(), root, args.apply)
        except source.PendingChecks:
            print("Waiting for push checks")


if __name__ == "__main__":
    main()
