"""Installed separately from CI. The only writes are digest selection and deployment of stitch-ui."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import sys
import time
from typing import Optional, TypedDict

HOME = Path(__file__).resolve().parent
sys.path.insert(0, str(HOME))
import ui_release as source
from ui_release import DIGEST, IMAGE, SHA, require

PROBES = 20
TERMINAL = {"done", "error", "failed", "cancelled", "canceled"}
INSPECT = """
worker=$(sudo -n docker ps -q --filter volume=stitch-orchestrator-state)
ui=$(sudo -n docker ps -q --filter label=com.docker.compose.service=stitch-ui)
sudo -n docker inspect -f '{{.Id}}:{{.State.StartedAt}}:{{.RestartCount}} {{.State.Health.Status}}' "$worker"
sudo -n docker inspect -f '{{.Config.Image}} {{.State.Health.Status}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "com.docker.compose.project"}}' "$ui"
"""


def remote(command):
    return source.run("ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                      "-oConnectTimeout=8", "-oForwardAgent=no", "--", os.environ["STITCH_SSH"],
                      "set -eu\n" + command).strip()


def prefetch(digest, sha, *, cached=False):
    """Use the VPS Docker login for GHCR. Never send credentials to Compose."""
    require(DIGEST.fullmatch(digest) and SHA.fullmatch(sha), "Invalid image reference")
    image = IMAGE + "@" + digest
    # A pending worker image can be pruned while its projects finish.
    probe = f"sudo -n docker image inspect {image} >/dev/null 2>&1 || " if cached else ""
    revision = remote(
        f"{probe}sudo -n docker pull {image} >/dev/null\n"
        "sudo -n docker image inspect -f '{{index .Config.Labels \"org.opencontainers.image.revision\"}}' "
        + image)
    require(revision == sha, "Unexpected downloaded image revision")
    print("Verified image on VPS", sha)


class UnhealthyWorker(ValueError):
    """The worker explicitly reported a failed health check."""


def public_health():
    connection = http.client.HTTPSConnection("stitch.franprince.dev", timeout=6)
    try:
        for index, (path, status) in enumerate((("/dashboard", 200), ("/dashboard/data", 401), ("/health", 200))):
            try:
                connection.request("GET", path)
                response = connection.getresponse()
            except (http.client.HTTPException, ConnectionError):
                if index == 0:
                    raise
                connection.close()
                connection = http.client.HTTPSConnection("stitch.franprince.dev", timeout=6)
                connection.request("GET", path)
                response = connection.getresponse()
            body = response.read()
            if path == "/health" and response.status in (200, 503):
                healthy = json.loads(body)["healthy"]
                if healthy is False:
                    raise UnhealthyWorker("Unhealthy worker")
                require(healthy is True, "Unknown worker health")
            require(response.status == status, "Unexpected response on " + path)
            if path == "/dashboard":
                require(response.getheader("X-Stitch-UI") == "standalone", "Worker fallback")
    finally:
        connection.close()


class Production:
    def __init__(self):
        self.api = runpy.run_path(os.environ["DOKPLOY_CLI"])["client"]()
        self.target = {"composeId": os.environ["UI_ID"]}
        self.project = os.environ["UI_PROJECT"]
        self.compose = (HOME / "dokploy-ui.yml").read_text().strip()
        self.origin = "STITCH_WORKER_ORIGIN=http://" + os.environ["WORKER_SERVICE"] + ":3180"

    def config(self):
        service = self.api.call("compose.one", **self.target)
        require(service["composeId"] == self.target["composeId"] and service["name"] == "stitch-ui"
                and service["appName"] == self.project and service["environmentId"] == os.environ["ENV_ID"]
                and service["sourceType"] == "raw" and service["autoDeploy"] is False
                and service["composeFile"].strip() == self.compose, "Unexpected Compose target or file")
        env = service["env"]
        matches = re.findall(r"^STITCH_UI_DIGEST=(sha256:[0-9a-f]{64})$", env, re.M)
        require(len(matches) == 1 and [line for line in env.splitlines() if line and
                not line.startswith("STITCH_UI_DIGEST=")] == [self.origin]
                and env.count("STITCH_UI_DIGEST=") == 1, "Unexpected Compose variables")
        return matches[0], env

    def history(self):
        return self.api.call("deployment.allByCompose", **self.target)

    def select(self, old, new, previous_id):
        require(DIGEST.fullmatch(new), "Invalid UI digest")
        digest, env = self.config()
        rows = self.history()
        require(digest == old and rows[0]["deploymentId"] == previous_id
                and all(r["status"] in TERMINAL for r in rows), "Concurrent UI change")
        self.api.call("compose.update", {**self.target, "env": env.replace(old, new)})

    def deploy(self, digest, title, previous_id):
        require(self.config()[0] == digest and self.history()[0]["deploymentId"] == previous_id,
                "UI changed before deployment")
        self.api.call("compose.deploy", {**self.target, "title": title})

    def inspect(self, digest):
        result = remote(INSPECT)
        worker, health, image, ui_health, revision, project = result.split()
        require(health == ui_health == "healthy" and image == IMAGE + "@" + digest
                and SHA.fullmatch(revision) and project == self.project, "Unexpected container state")
        public_health()
        return worker, revision

    def baseline(self):
        app = self.api.call("application.one", applicationId=os.environ["WORKER_ID"])
        require(app["applicationId"] == os.environ["WORKER_ID"] and app["name"] == "stitch-worker"
                and app["appName"] == os.environ["WORKER_SERVICE"] and app["replicas"] == 1
                and app["environmentId"] == os.environ["ENV_ID"] and app["autoDeploy"] is False
                and app["applicationStatus"] == "done", "Unexpected worker")
        old = self.config()[0]
        worker, live = self.inspect(old)
        rows = self.history()
        require(rows and rows[0]["status"] == "done" and all(r["status"] in TERMINAL for r in rows),
                "UI deployment not settled")
        return dict(old=old, worker=worker, live=live, previous=rows[0]["deploymentId"])


def wait_for(site, title, previous):
    for _ in range(120):
        latest = site.history()[0]
        if latest["deploymentId"] != previous:
            require(latest["title"] == title, "Another deployment superseded the request")
            if latest["status"] in TERMINAL:
                print(title, latest["deploymentId"], latest["status"], file=sys.stderr)
                return latest["deploymentId"], latest["status"] == "done"
        time.sleep(5)
    if latest["deploymentId"] == previous:
        return previous, False
    raise RuntimeError("Deployment pending, check Dokploy history for " + title)


def ready(site, digest, sha, worker):
    for _ in range(PROBES):
        try:
            if site.inspect(digest) == (worker, sha):
                return True
        except Exception:
            pass  # Traefik and container health can lag the Compose job.
        time.sleep(5)
    return False


# The flock serializes live processes. These journals extend that exclusion
# through a crash until the owning timer has reconciled its last request.
UI_IDLE = {"aborted", "done", "reverted", "manual"}
WORKER_IDLE = {"waiting", "aborted", "done", "reverted"}


def read_attempt(path):
    if not path.exists():
        return {}
    state = json.loads(path.read_text())
    require(isinstance(state, dict) and isinstance(state.get("phase"), str),
            "Invalid deployment journal " + path.name)
    return state


class WorkerAttempt(TypedDict):
    phase: str
    previous: str
    old: str
    new: str
    live: str
    sha: str
    candidate: str
    token: str
    container: str


CONTAINER = re.compile("[a-f0-9]{64}")
WORKER_RECOVERY = {"reserve", "select", "deploy", "restore", "rollback", "accept", "accept_rollback"}


def valid_digest_change(state):
    return state["old"] != state["new"] and all(DIGEST.fullmatch(state[k]) for k in ("old", "new"))


def load_worker_attempt(path) -> Optional[WorkerAttempt]:
    state = read_attempt(path)
    if not state:
        return None
    # Before equivalent builds, the selected revision was always the candidate.
    state.setdefault("candidate", state.get("sha"))
    require(state["phase"] in WORKER_IDLE | WORKER_RECOVERY
            and all(isinstance(state.get(k), str) and state[k] for k in WorkerAttempt.__required_keys__)
            and all(SHA.fullmatch(state[k]) for k in ("live", "sha", "candidate"))
            and state["live"] not in (state["sha"], state["candidate"])
            and valid_digest_change(state) and CONTAINER.fullmatch(state["container"])
            and re.fullmatch("[a-f0-9]{32}", state["token"])
            and ("stalled" not in state or (state["phase"] == "deploy" and state["stalled"] is True)),
            "Invalid worker attempt")
    return state


def load_ui_attempt(path):
    state = read_attempt(path)
    if not state:
        return state
    # The timer writes a short receipt for manual changes and for a digest
    # already serving. A recovery always needs the complete deployment identity.
    require(all(isinstance(state.get(k), str) and SHA.fullmatch(state[k]) for k in ("sha", "tip")),
            "Invalid UI attempt")
    if state["phase"] in {"manual", "done"} and set(state) == {"phase", "sha", "tip"}:
        return state
    require(state["phase"] in {"select", "deploy", "restore", "rollback", "aborted", "done", "reverted"}
            and all(isinstance(state.get(k), str) and state[k]
                    for k in ("previous", "worker", "live", "old", "new", "token"))
            and SHA.fullmatch(state["live"])
            and valid_digest_change(state) and re.fullmatch("[a-f0-9]{16}", state["token"])
            and re.fullmatch(r"[a-f0-9]{64}:[^\s]+:[0-9]+", state["worker"]),
            "Invalid UI attempt")
    return state


def save(path, state, phase):
    state["phase"] = phase
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(state))
    temp.replace(path)


def advance(site, path, state, fresh):
    """Persist intent before every POST. On restart reconcile by title, never resubmit."""
    old, new, previous = state["old"], state["new"], state["previous"]
    title = "Stitch UI " + state["token"]
    if state["phase"] == "select":
        if site.config()[0] == old:
            save(path, state, "aborted")
            raise RuntimeError("No confirmed digest change")
        require(site.config()[0] == new, "Intervening manual UI change")
        if fresh():
            save(path, state, "deploy")
            try:
                site.deploy(new, title, previous)
            except Exception:
                print("Checking history after uncertain request", title)
        else:
            site.select(new, old, previous)
            save(path, state, "aborted")
            raise RuntimeError("Restored digest before dispatch")
    if state["phase"] == "deploy":
        current, ok = wait_for(site, title, previous)
        if current == previous:
            # Lost response with no deployment ID. Never submit another job blindly.
            if site.config()[0] == new:
                site.select(new, old, previous)
            raise RuntimeError("Unconfirmed deployment, check Dokploy history for " + title)
        if ok and ready(site, new, state["sha"], state["worker"]):
            save(path, state, "done")
            print("Verified UI and unchanged worker", new)
            return
        state["previous"] = previous = current
        save(path, state, "restore")
    if state["phase"] == "restore":
        if site.config()[0] != old:
            site.select(new, old, previous)
        save(path, state, "rollback")
        site.deploy(old, title + " rollback", previous)
    if state["phase"] == "rollback":
        _, ok = wait_for(site, title + " rollback", previous)
        require(ok and ready(site, old, state["live"], state["worker"]),
                "Rollback needs operator verification")
        save(path, state, "reverted")
        raise RuntimeError("Restored and verified previous UI " + old)


def rollout(site, path, baseline, sha, new, fresh):
    require(fresh(), "Stale release")
    state = dict(baseline, sha=sha, new=new, token=secrets.token_hex(8))
    save(path, state, "select")
    site.select(state["old"], new, state["previous"])
    advance(site, path, state, fresh)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    root = Path(os.environ.get("UI_STATE", HOME / "state"))
    root.mkdir(mode=0o700, exist_ok=True)
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = root / "attempt.json"
        state = load_ui_attempt(path)
        worker = load_worker_attempt(root / "worker-attempt.json")
        site = Production()
        if state and state["phase"] not in UI_IDLE:
            require(args.apply, "Pending UI recovery")
            return advance(site, path, state, lambda: False)
        if worker and worker["phase"] not in WORKER_IDLE:
            print("Waiting for worker recovery")
            return
        tip = source.tip()
        if args.apply and state.get("tip") == tip:
            return
        history = source.History(root / "history.git")
        sha = history.latest_ui(tip)
        if args.apply and state.get("sha") == sha and state["phase"] in {"done", "reverted", "manual"}:
            save(path, dict(state, tip=tip), state["phase"])
            return
        print("Latest UI change", sha, "on develop", tip)
        if not history.dashboard(sha):
            print("Manual or no dashboard change", sha)
            if args.apply:
                save(path, {"sha": sha, "tip": tip}, "manual")
            else:
                print("Healthy baseline", site.baseline()["live"])
            return
        try:
            digest, key = source.release(sha)
        except source.PendingChecks as pending:
            print("Waiting for push checks", sha, pending)
            return
        baseline = site.baseline()
        if baseline["old"] == digest:
            require(baseline["live"] == sha, "Unexpected UI revision")
            if args.apply:
                save(path, {"sha": sha, "tip": tip}, "done")
            return
        require(history.compatible(baseline["live"], sha), "Pending mixed UI change, deploy manually")
        print("Verified UI candidate", sha, digest)
        if args.apply:
            def fresh():
                return source.verified_run(sha) == key and source.tip() == tip
            require(source.tip() == tip, "Stale release before pull")
            prefetch(digest, sha)
            rollout(site, path, dict(baseline, tip=tip), sha, digest, fresh)


if __name__ == "__main__":
    main()
