import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import thermal

COOL = (69, 5.9, 16)


class ThermalTests(unittest.TestCase):
    def setUp(self):
        gate = tempfile.TemporaryFile()
        self.addCleanup(gate.close)
        self.gate = gate.fileno()

    def test_package_selection_and_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(ValueError):
                thermal.hottest_package(root)
            for i, temp in enumerate([61000, 82000]):
                chip = root / f"hwmon{i}"
                chip.mkdir()
                (chip / "name").write_text("coretemp\n")
                (chip / "temp1_label").write_text(f"Package id {i}\n")
                (chip / "temp1_input").write_text(str(temp))
                (chip / "temp2_label").write_text("Core 1")
                (chip / "temp2_input").write_text("91000")
            self.assertEqual(thermal.hottest_package(root), 82)
            for invalid in ["0", "-1", "bad"]:
                (chip / "temp1_input").write_text(invalid)
                with self.assertRaises(ValueError):
                    thermal.hottest_package(root)
            (chip / "temp1_input").unlink()
            with self.assertRaises(OSError):
                thermal.hottest_package(root)

    @patch("thermal.launch")
    def test_startup_needs_continuous_headroom(self, launch):
        guard = thermal.Supervisor(self.gate)
        for now, bad in enumerate([None, (70, 1, 20), (60, 1, .99)]):
            guard.tick(now * 4, COOL)
            guard.tick(now * 4 + 2, bad)
            self.assertIsNone(guard.cool_since)
        guard.tick(16, COOL)
        for now in range(100, 160, 2):
            guard.tick(now, COOL)
        launch.assert_not_called()
        guard.tick(160, COOL)
        launch.assert_called_once()

    def test_adaptive_guests_leave_headroom(self):
        self.assertEqual(thermal.size((60, 1, 32), 16, None, None), (4, 6144))
        self.assertEqual(thermal.size((60, 1, 6), 16, 1, None), (1, 3072))
        self.assertEqual(thermal.size((60, 1, 5.9), 16, 4, None), (1, 2560))
        self.assertEqual(thermal.size((60, 1, 4), 16, 4, None), (1, 2048))
        self.assertEqual(thermal.size((60, 14, 32), 16, None, None), (2, 6144))
        self.assertEqual(thermal.size((72, 1, 32), 16, None, 4700), (1, 4096))
        for reading in [(76, 1, 20), (80, 1, 20), (70, 16, 20), (70, 1, 3.99)]:
            self.assertIsNone(thermal.size(reading, 16, 1, None))
        self.assertIsNone(thermal.size(COOL, 8, 1, 2559))

    def test_service_limits(self):
        with tempfile.TemporaryDirectory() as tmp:
            group = Path(tmp)
            for key, value in [("cpu.max", "100000 100000"), ("memory.current", 256),
                               ("memory.high", 8192), ("memory.max", 10240)]:
                (group / key).write_text(str(value if isinstance(value, str) else value * thermal.MIB))
            self.assertEqual(thermal.service_memory(group), 7936)
            self.assertEqual(thermal.quota(group), 1)
            (group / "cpu.max").write_text("max 100000")
            (group / "memory.high").write_text("max")
            self.assertIsNone(thermal.quota(group))
            self.assertEqual(thermal.service_memory(group), 9984)

    @patch("thermal.launch")
    def test_limited_dispatcher_resumes_without_reserving_another_vm(self, launch):
        guard = thermal.Supervisor(self.gate, limited=True)
        low = (75, 11, 1.5)
        for now, reading in enumerate([low, low, None, low, low, (76, 11, 5), low, low]):
            guard.tick(now * 2, reading)
        launch.assert_not_called()
        guard.tick(16, low)
        launch.assert_called_once()
        with patch("os.killpg") as send:
            guard.tick(18, (80, 1, 20))
            send.assert_called_with(launch.return_value.pid, signal.SIGSTOP)
            for now in (20, 22, 26, 28):
                guard.tick(now, low)
                self.assertEqual(guard.state, "throttled")
            guard.tick(30, low)
            send.assert_called_with(launch.return_value.pid, signal.SIGCONT)

    @patch("thermal.sample", return_value=COOL)
    @patch("thermal.service_group", return_value=None)
    @patch("os.sched_getaffinity", return_value=set(range(8)))
    @patch("subprocess.Popen")
    @patch("os.killpg")
    def test_dispatch_gate_stays_closed_between_bursts_until_fully_cool(
            self, send, launch, affinity, group, sample):
        guard = thermal.Supervisor(self.gate, limited=True)
        for now in range(0, 5, 2):
            guard.tick(now, COOL)
        self.assertEqual(launch.call_args.kwargs["pass_fds"], (self.gate,))
        with patch.dict(os.environ, launch.call_args.kwargs["env"]):
            guard.tick(6, (75, 1, 16))
            send.assert_not_called()
            self.assertEqual(guard.state, "running")
            with self.assertRaises(RuntimeError):
                thermal.capacity()
            for now, reading in [(8, (76, 1, 16)), (10, COOL), (12, COOL),
                                 (14, (80, 1, 16)), (16, COOL), (18, COOL)]:
                guard.tick(now, reading)
                # The dispatcher may see a transient cool sample during a burst.
                with self.assertRaises(RuntimeError):
                    thermal.capacity()
            guard.tick(20, COOL)
            self.assertEqual(guard.state, "running")
            for now in range(22, 76, 2):
                guard.tick(now, COOL)
                with self.assertRaises(RuntimeError):
                    thermal.capacity()
            guard.tick(76, COOL)
            self.assertEqual(thermal.capacity(), (2, 6144))
            # A gap in telemetry invalidates admission even if the agent
            # remains responsive. An unavailable sensor also resets it.
            guard.tick(80, COOL)
            with self.assertRaises(RuntimeError):
                thermal.capacity()
            guard.tick(82, None)
            for now in range(84, 144, 2):
                guard.tick(now, COOL)
                with self.assertRaises(RuntimeError):
                    thermal.capacity()
            guard.tick(144, COOL)
            self.assertEqual(thermal.capacity(), (2, 6144))
            launch.assert_called_once()

    @patch("thermal.launch")
    def test_bounded_bursts_through_long_warm_period_and_hard_stops(self, launch):
        guard = thermal.Supervisor(self.gate, limited=True)
        for now in range(0, 5, 2):
            guard.tick(now, COOL)
        clock = 6
        events = []

        def sleep(seconds):
            nonlocal clock
            clock += seconds

        def record(pid, sig):
            self.assertEqual(pid, launch.return_value.pid)
            events.append((round(clock, 3), sig))

        with patch("thermal.time.monotonic", lambda: clock), patch("thermal.time.sleep", sleep), \
                patch("os.killpg", record):
            for now in range(6, 606, 2):
                events.clear()
                guard.tick(clock, (79, 1, 16))
                guard.wait()
                self.assertEqual(clock, now + 2)
                self.assertEqual(events, [(now, signal.SIGSTOP)] + [
                    event for t in (now, now + .5, now + 1, now + 1.5)
                    for event in [(t, signal.SIGCONT), (t + .1, signal.SIGSTOP)]])
            for reading in [(80, 1, 16), (84, 1, 16), None, (79, 1, .99)]:
                events.clear()
                before = clock
                guard.tick(clock, reading)
                guard.wait()
                self.assertEqual(events, [(before, signal.SIGSTOP)])
                self.assertEqual(clock, before + 2)
            for _ in range(2):
                guard.tick(clock, COOL)
                guard.wait()
                self.assertEqual(guard.state, "throttled")
            guard.tick(clock, COOL)
            self.assertEqual(guard.state, "running")
            self.assertEqual(events[-1], (clock, signal.SIGCONT))
        launch.assert_called_once()

    @patch("thermal.launch")
    @patch("os.killpg")
    def test_missed_or_interrupted_bursts_do_not_leave_group_running(self, send, launch):
        guard = thermal.Supervisor(self.gate, limited=True)
        for now in range(0, 5, 2):
            guard.tick(now, COOL)
        guard.tick(6, (78, 0, 8))
        with patch("thermal.time.monotonic", return_value=9):
            guard.wait()
        send.assert_called_once_with(launch.return_value.pid, signal.SIGSTOP)
        with patch("thermal.time.monotonic", return_value=6), \
                patch("thermal.time.sleep", side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                guard.wait()
        self.assertEqual([c.args[1] for c in send.call_args_list],
                         [signal.SIGSTOP, signal.SIGCONT, signal.SIGSTOP])

    @patch.dict(os.environ, {"STITCH_MONITORED": "1", "STITCH_CAPACITY_FD": "7",
                             "XDG_RUNTIME_DIR": tempfile.gettempdir()})
    @patch("thermal.capacity")
    @patch("subprocess.run")
    def test_jit_checks_before_registration_and_launch(self, run, capacity):
        import agent
        with patch("agent.api") as api:
            capacity.side_effect = RuntimeError
            with self.assertRaises(RuntimeError):
                agent.run_vm("repo", "job")
            api.assert_not_called()
            for second in (RuntimeError(), (1, 3072)):
                api.reset_mock()
                api.side_effect = [{"runner": {"id": 9}, "encoded_jit_config": "dummy"},
                                   {"runners": []}]
                capacity.side_effect = [(2, 4096), second]
                if isinstance(second, Exception):
                    with self.assertRaises(RuntimeError):
                        agent.run_vm("repo", "job")
                    run.assert_not_called()
                    self.assertEqual(api.call_count, 2)
                else:
                    agent.run_vm("repo", "job")
                    env = run.call_args.kwargs["env"]
                    self.assertEqual(env["STITCH_CPUS"], "1")
                    self.assertEqual(env["STITCH_MIB"], "3072")
                    self.assertNotIn("STITCH_MONITORED", env)
                    self.assertNotIn("STITCH_CAPACITY_FD", env)

    def wait_for_state(self, pids, stopped):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            states = [Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
                      for pid in pids]
            if all(s == "T" if stopped else s in ("R", "S") for s in states):
                return
            time.sleep(.01)
        self.fail(f"unexpected process states {states}")

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses Linux process state")
    def test_running_agent_and_guest_pause_and_resume_together(self):
        # Only disposable sleepers. No VM, network or changes to the host sensor.
        command = [sys.executable, "-c", "import subprocess,time; "
                   "p=subprocess.Popen(['sleep','60']); print(p.pid,flush=True); "
                   "time.sleep(60)"]
        with subprocess.Popen(command, start_new_session=True, stdout=subprocess.PIPE) as agent:
            try:
                pids = [agent.pid, int(agent.stdout.readline())]
                guard = thermal.Supervisor(self.gate)
                with patch("thermal.launch", return_value=agent) as launch:
                    for now in range(0, 61, 2):
                        guard.tick(now, COOL)
                    guard.tick(62, (75.9, 10, 12))
                    self.wait_for_state(pids, False)
                    guard.tick(64, (80, 1, 32))
                    self.wait_for_state(pids, True)
                    guard.tick(66, (79.9, 1, 32))
                    # Advance a virtual clock only after Linux has scheduled
                    # both processes, independent of load on the test host.
                    states = []
                    with patch("thermal.time") as clock:
                        clock.monotonic.return_value = 66

                        def check_state(seconds):
                            stopped = seconds > .2
                            self.wait_for_state(pids, stopped)
                            states.append(stopped)
                            clock.monotonic.return_value += seconds

                        clock.sleep.side_effect = check_state
                        guard.wait()
                    self.assertEqual(states, [False, True] * 4)
                    for now in range(68, 126, 2):
                        guard.tick(now, COOL)
                    guard.tick(126, None)
                    for now in range(128, 188, 2):
                        guard.tick(now, COOL)
                    self.wait_for_state(pids, True)
                    guard.tick(188, COOL)
                    self.wait_for_state(pids, False)
                    guard.tick(190, None)
                    self.wait_for_state(pids, True)
                    launch.assert_called_once()
            finally:
                os.killpg(agent.pid, signal.SIGKILL)
