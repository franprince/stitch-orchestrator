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
        for now, bad in enumerate([None, (70, 1, 20), (60, 6, 20), (60, 1, 15)]):
            guard.tick(now * 4, COOL)
            guard.tick(now * 4 + 2, bad)
            self.assertIsNone(guard.cool_since)
        guard.tick(16, COOL)
        for now in range(100, 160, 2):
            guard.tick(now, COOL)
        launch.assert_not_called()
        guard.tick(160, COOL)
        launch.assert_called_once()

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
