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
        guard = thermal.Supervisor()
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
        for reading in [(80, 1, 20), (70, 16, 20), (70, 1, 3.99)]:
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
        guard = thermal.Supervisor(limited=True)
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
                self.assertTrue(guard.paused)
            guard.tick(30, low)
            send.assert_called_with(launch.return_value.pid, signal.SIGCONT)

    @patch.dict(os.environ, {"STITCH_MONITORED": "1", "XDG_RUNTIME_DIR": tempfile.gettempdir()})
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
                guard = thermal.Supervisor()
                with patch("thermal.launch", return_value=agent) as launch:
                    for now in range(0, 61, 2):
                        guard.tick(now, COOL)
                    guard.tick(62, (79.9, 10, 12))
                    self.wait_for_state(pids, False)
                    guard.tick(64, (80, 1, 32))
                    self.wait_for_state(pids, True)
                    for now in range(66, 126, 2):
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
