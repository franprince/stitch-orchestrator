"""Optional Linux supervisor for the Stitch CI service on Intel coretemp hosts."""
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import tempfile
import time

INTERVAL = 2
COOLDOWN = 60
THROTTLE_C = 76
PAUSE_C = 80
RESUME_C = 70
BURST_PERIOD = .5
BURST_SECONDS = .1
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
    if temp >= THROTTLE_C or mib < 2048 or load >= cpus:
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
    # A single cool reading is insufficient during recovery. The supervisor
    # permits allocations only after continuous headroom, including at JIT time.
    gate = os.environ.get("STITCH_CAPACITY_FD")
    if result is None or not gate or os.pread(int(gate), 1, 0) != b"1":
        print("Stitch CI waiting for capacity: %.1f C, load %.2f, available %.1f GiB" % reading,
              flush=True)
        raise RuntimeError("insufficient guest capacity")
    return result


# Bytes 0 and 1 of the private supervisor descriptor are the normal and
# retry admission flags. The rest holds complete stop intervals, in UTC.
INTERVAL_RECORD = struct.Struct("!dd")


def retry_ready():
    gate = os.environ.get("STITCH_CAPACITY_FD")
    return bool(gate and os.pread(int(gate), 2, 0) == b"11")


def trace_offset():
    return max(2, os.fstat(int(os.environ["STITCH_CAPACITY_FD"])).st_size)


def stops_since(offset):
    fd = int(os.environ["STITCH_CAPACITY_FD"])
    data = os.pread(fd, max(0, trace_offset() - offset), offset)
    return list(INTERVAL_RECORD.iter_unpack(data))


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


def launch(gate):
    # vm.sh execs QEMU in the agent's group. The monitor must stay outside it.
    return subprocess.Popen([sys.executable, "-Bu", str(Path(__file__).with_name("agent.py"))],
                            start_new_session=True, pass_fds=(gate,),
                            env={**os.environ, "STITCH_MONITORED": "1",
                                 "STITCH_CAPACITY_FD": str(gate)})


def sleep_until(deadline):
    remaining = deadline - time.monotonic()
    if remaining > 0:
        time.sleep(remaining)


class Supervisor:
    def __init__(self, gate, limited=False):
        self.gate = gate
        self.limited = limited
        self.agent = None
        self.state = "waiting to start"
        self.cool_since = None
        self.last = None
        self.report_at = 0
        self.hot_start = None
        self.stable_since = None

    def record(self, now, reading):
        # Lost telemetry or a gap cannot prove continuous thermal suspension.
        if self.last is not None and now - self.last >= 2 * INTERVAL:
            self.hot_start = self.stable_since = None
        if reading is None or reading[0] >= THROTTLE_C or reading[2] < 1:
            self.stable_since = None
        elif self.stable_since is None:
            self.stable_since = now
        ready = self.stable_since is not None and now - self.stable_since >= COOLDOWN
        os.pwrite(self.gate, b"1" if ready else b"0", 1)
        if self.agent is None or reading is None:
            self.hot_start = None
        elif reading[0] >= PAUSE_C:
            if self.hot_start is None:
                self.hot_start = (now, time.time())
        elif self.hot_start is not None:
            start, wall = self.hot_start
            self.hot_start = None
            end = time.time()
            if now - start >= INTERVAL and abs((end - wall) - (now - start)) < 1:
                data = INTERVAL_RECORD.pack(wall, end)
                os.pwrite(self.gate, data, os.fstat(self.gate).st_size)

    def tick(self, now, reading):
        self.record(now, reading)
        if self.last is not None and now - self.last >= 2 * INTERVAL:
            self.cool_since = None
        self.last = now
        if reading is None:
            status = "host telemetry unavailable"
            safe, ready = False, False
        else:
            temp, load, memory = reading
            status = "package %.1f C, load %.2f, available %.1f GiB" % reading
            if self.state == "running" and temp < THROTTLE_C:
                return
            # A paused guest already owns its memory. Only charge new allocations
            # at dispatch. A one-CPU service can resume with less thermal headroom.
            safe = temp < PAUSE_C and memory >= 1
            ready = safe and temp < (THROTTLE_C if self.limited else RESUME_C)

        if self.agent is not None:
            if self.state == "running":
                os.pwrite(self.gate, b"0", 0)
            # Repeat STOP to catch a concurrent fork. Never signal the host session.
            os.killpg(self.agent.pid, signal.SIGSTOP)
        if not ready:
            self.cool_since = None
        elif self.cool_since is None:
            self.cool_since = now
        elif now - self.cool_since >= (2 * INTERVAL if self.limited else COOLDOWN):
            os.pwrite(self.gate, b"1", 0)
            if self.agent is None:
                self.agent = launch(self.gate)
                action = "started"
            else:
                os.killpg(self.agent.pid, signal.SIGCONT)
                action = "resumed"
            self.state = "running"
            self.cool_since = None
            print("Stitch CI", action, status, flush=True)
            return
        state = "waiting to start" if self.agent is None else "throttled" if safe else "paused"
        if self.state != state or now >= self.report_at:
            self.state = state
            print("Stitch CI", state, status, flush=True)
            self.report_at = now + 300

    def wait(self):
        # Keep guest networking responsive without allowing a full interval
        # of CPU work. Never make up missed bursts after a monitor delay.
        if self.state == "throttled":
            for i in range(int(INTERVAL / BURST_PERIOD)):
                start = self.last + i * BURST_PERIOD
                sleep_until(start)
                if time.monotonic() >= start + BURST_SECONDS:
                    continue
                try:
                    os.killpg(self.agent.pid, signal.SIGCONT)
                    sleep_until(start + BURST_SECONDS)
                finally:
                    os.killpg(self.agent.pid, signal.SIGSTOP)
        sleep_until(self.last + INTERVAL)


def monitor(gate):
    limit = quota(service_group())
    supervisor = Supervisor(gate, limited=limit is not None and 0 < limit <= 1)
    while True:
        # On failure systemd cleans up the entire cgroup before restarting.
        if supervisor.agent is not None and supervisor.agent.poll() is not None:
            raise SystemExit("Stitch CI agent exited")
        try:
            reading = sample()
        except (OSError, ValueError, StopIteration, IndexError):
            reading = None
        supervisor.tick(time.monotonic(), reading)
        supervisor.wait()


if __name__ == "__main__":
    # Anonymous shared state. Only the dispatcher inherits this descriptor.
    with tempfile.TemporaryFile() as gate:
        monitor(gate.fileno())
