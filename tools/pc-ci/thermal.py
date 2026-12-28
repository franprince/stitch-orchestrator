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
MIB = 1024 * 1024


def service_group():
    for entry in Path("/proc/self/cgroup").read_text().splitlines():
        if entry.startswith("0::/"):
            suffix = entry[4:]
            if ".." in Path(suffix).parts:
                raise ValueError("unavailable cgroup")
            return Path("/sys/fs/cgroup") / suffix


def quota(group):
    if group is None or not (group / "cpu.max").exists():
        return None
    amount, period = (group / "cpu.max").read_text().split()
    if amount != "max":
        return int(amount) / int(period)


def service_memory(group):
    if group is None:
        return None
    limits = []
    for name in ("memory.high", "memory.max"):
        path = group / name
        if path.exists():
            value = path.read_text().strip()
            if value != "max":
                limits.append(int(value))
    if limits:
        return (min(limits) - int((group / "memory.current").read_text())) // MIB


def size(reading, cpus, limit, remaining):
    temp, load, memory = reading
    # Leave half for the host, and space for QEMU and the dispatcher in the unit.
    mib = min(6144, int(memory * 1024 / 2))
    if remaining is not None:
        mib = min(mib, remaining - 512)
    mib = mib // 512 * 512
    if temp >= PAUSE_C or mib < 2048 or load >= cpus:
        return None
    cores = min(4, max(1, int(cpus - load)), mib // 1536)
    if limit is not None:
        cores = min(cores, max(1, int(limit)))
    if temp >= RESUME_C:
        cores = 1
    return cores, mib


def capacity():
    group = service_group()
    reading = sample()
    result = size(reading, len(os.sched_getaffinity(0)), quota(group), service_memory(group))
    if result is None:
        print("Stitch CI waiting for capacity: %.1f C, load %.2f, available %.1f GiB" % reading,
              flush=True)
        raise RuntimeError("insufficient guest capacity")
    return result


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
                            start_new_session=True, env={**os.environ, "STITCH_MONITORED": "1"})


class Supervisor:
    def __init__(self, limited=False):
        self.limited = limited
        self.agent = None
        self.paused = True
        self.cool_since = None
        self.last = None
        self.report_at = 0

    def tick(self, now, reading):
        if self.last is not None and now - self.last >= 2 * INTERVAL:
            self.cool_since = None
        self.last = now
        if reading is None:
            status = "host telemetry unavailable"
            hot, ready = True, False
        else:
            temp, load, memory = reading
            status = "package %.1f C, load %.2f, available %.1f GiB" % reading
            hot = temp >= PAUSE_C
            # A paused guest already owns its memory. Only charge new allocations
            # at dispatch. A one-CPU service can resume with less thermal headroom.
            ready = temp < (76 if self.limited else RESUME_C) and memory >= 1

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
        elif now - self.cool_since >= (2 * INTERVAL if self.limited else COOLDOWN):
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
    limit = quota(service_group())
    supervisor = Supervisor(limited=limit is not None and 0 < limit <= 1)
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
