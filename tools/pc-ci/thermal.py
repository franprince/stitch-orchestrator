"""Optional Linux supervisor for the Stitch CI service on Intel coretemp hosts."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

INTERVAL = 2
COOLDOWN = 60
PAUSE_C = 80
RESUME_C = 70


def hottest_package(hwmon=Path("/sys/class/hwmon")):
    temperatures = []
    for name in hwmon.glob("hwmon*/name"):
        if name.read_text().strip() != "coretemp":
            continue
        for label in name.parent.glob("temp*_label"):
            if label.read_text().startswith("Package id "):
                sensor = label.with_name(label.name.replace("_label", "_input"))
                value = int(sensor.read_text())
                if value <= 0:
                    raise ValueError("invalid package temperature")
                temperatures.append(value)
    return max(temperatures) / 1000


def sample():
    memory = next(int(line.split()[1]) for line in Path("/proc/meminfo").read_text().splitlines()
                  if line.startswith("MemAvailable:"))
    return hottest_package(), os.getloadavg()[0], memory / 1048576


def launch():
    # vm.sh execs QEMU in the agent's group. The monitor must stay outside it.
    return subprocess.Popen([sys.executable, "-Bu", str(Path(__file__).with_name("agent.py"))],
                            start_new_session=True)


class Supervisor:
    def __init__(self):
        self.agent = None
        self.paused = True
        self.cool_since = None
        self.last = None
        self.report_at = 0

    def tick(self, now, reading):
        if self.last is not None and now - self.last > 2 * INTERVAL:
            self.cool_since = None
        self.last = now
        if reading is None:
            status = "host telemetry unavailable"
            hot, ready = True, False
        else:
            temp, load, memory = reading
            status = "package %.1f C, load %.2f, available %.1f GiB" % reading
            hot = temp >= PAUSE_C
            ready = temp < RESUME_C and load < 6 and memory >= 16

        if not self.paused and not hot:
            return
        if not self.paused:
            self.paused = True
            self.report_at = 0
        if self.agent is not None:
            # Repeat STOP to catch a concurrent fork. Never signal the host session.
            os.killpg(self.agent.pid, signal.SIGSTOP)
        if not ready:
            self.cool_since = None
        elif self.cool_since is None:
            self.cool_since = now
        elif now - self.cool_since >= COOLDOWN:
            if self.agent is None:
                self.agent = launch()
                action = "started"
            else:
                os.killpg(self.agent.pid, signal.SIGCONT)
                action = "resumed"
            self.paused = False
            self.cool_since = None
            print("Stitch CI", action, status, flush=True)
            return
        if now >= self.report_at:
            print("Stitch CI", "paused" if self.agent else "waiting to start", status, flush=True)
            self.report_at = now + 300


def main():
    supervisor = Supervisor()
    while True:
        # On failure systemd cleans up the entire cgroup before restarting.
        if supervisor.agent is not None and supervisor.agent.poll() is not None:
            raise SystemExit("Stitch CI agent exited")
        try:
            reading = sample()
        except (OSError, ValueError, StopIteration, IndexError):
            reading = None
        supervisor.tick(time.monotonic(), reading)
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
