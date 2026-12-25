"""Run only inside tools/smoke-dashboard.sh. Replace Dokploy with disposable Docker containers."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ui_rollout as ui


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


class Local:
    def __init__(self, worker, network, image):
        self.worker = worker
        self.network = network
        self.image = image
        self.digest = "good"
        self.container = None
        self.rows = [dict(deploymentId="base", status="done")]
        self.probes = []

    def config(self):
        return self.digest, ""

    def history(self):
        return self.rows

    def select(self, old, new, previous):
        assert self.digest == old
        self.digest = new

    def deploy(self, digest, title, previous):
        assert digest == self.digest
        if self.container:
            docker("rm", "-f", self.container)
        origin = "http://worker:" + ("3180" if digest == "good" else "3189")
        self.container = docker("run", "-d", "--network", self.network, "--network-alias", "ui",
                                "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                                "-e", "STITCH_WORKER_ORIGIN=" + origin, self.image)
        self.rows.insert(0, dict(title=title, deploymentId=self.container, status="done"))

    def identity(self):
        return docker("inspect", "-f", "{{.State.StartedAt}}", self.worker)

    def inspect(self, digest):
        status = docker("exec", self.container, "bun", "-e", """
          for(let i=0;i<30;i++){
            const r=await fetch('http://127.0.0.1:3181/health').catch(()=>null);
            if(r){console.log(r.status);process.exit(0)}
            await Bun.sleep(100);
          }
          process.exit(1);
        """)
        self.probes.append(status)
        if status != "200":
            raise RuntimeError("Unhealthy UI")
        return self.identity(), self.digest


site = Local(*sys.argv[1:])
try:
    with tempfile.TemporaryDirectory() as temp, patch("ui_rollout.PROBES", 2), \
            patch("ui_rollout.time.sleep", lambda _: None):
        path = Path(temp) / "attempt.json"
        try:
            ui.rollout(site, path, dict(old="good", live="good", previous="base", worker=site.identity()),
                       "broken", "broken", lambda: True)
        except RuntimeError:
            if json.loads(path.read_text())["phase"] != "reverted":
                raise
        assert site.probes == ["503", "503", "200"], site.probes
        print("UI probes", site.probes, file=sys.stderr)
        print(site.container)
except BaseException:
    if site.container:
        docker("rm", "-f", site.container)
    raise
