"""Run dispatcher cycles against an in-memory clock, with no external effects."""
import subprocess
import unittest
from unittest.mock import patch

import agent


class EndPoll(BaseException):
    pass


OUTAGE = object()


class ProductionPolling(unittest.TestCase):
    def run_cycles(self, requests, outcomes):
        actions = []
        request_stream = iter(requests)
        results = iter(outcomes)
        now = 0

        def queue(managed=False):
            nonlocal now
            if not managed:
                actions.append(("ordinary", now))
                return []
            item = next(request_stream, None)
            if not item:
                raise EndPoll
            now, merge = item
            if merge is OUTAGE:
                return {"fallback": [], "unavailable": True}
            return {"production": {"pr": 10, "merge": merge}} if merge else {}

        def step(release):
            actions.append((release["merge"], now))
            result = next(results)
            if isinstance(result, Exception):
                raise result
            return result

        with (
            patch("agent.queue", side_effect=queue),
            patch("agent.production_step", side_effect=step),
            patch("agent.postmerge_step", return_value=False),
            patch("agent.MANAGED", set()),
            patch("agent.NATIVE", set()),
            patch("agent.github_ready", return_value=True, create=True),
            patch("agent.time.monotonic", side_effect=lambda: now),
            patch("agent.time.sleep"),
            self.assertRaises(EndPoll),
        ):
            agent.main()
        return actions

    def test_capacity_and_transport_retry_on_normal_poll(self):
        errors = (
            RuntimeError("insufficient guest capacity"),
            subprocess.TimeoutExpired("ssh", 25),
            subprocess.CalledProcessError(1, "ssh"),
            OSError("unavailable"),
        )
        for error in errors:
            with self.subTest(error=error):
                events = self.run_cycles([(0, "a"), (12, "a"), (60, "a")], [error, "done"])
                self.assertEqual([t for name, t in events if name == "a"], [0, 60])

    def test_pause_and_new_release_clear_backoff_but_bad_evidence_waits(self):
        events = self.run_cycles(
            [(0, "a"), (60, "a"), (90, None), (100, "a"), (160, "b"), (800, "b"), (1060, "b")],
            [ValueError(), ValueError(), ValueError(), "done"],
        )
        self.assertEqual([e for e in events if e[0] != "ordinary"],
                         [("a", 0), ("a", 100), ("b", 160), ("b", 1060)])

    def test_projects_outage_keeps_the_backoff_for_bad_evidence(self):
        events = self.run_cycles(
            [(0, "a"), (60, "a"), (90, OUTAGE), (100, "a"), (900, "a")],
            [ValueError(), "done"],
        )
        self.assertEqual([e for e in events if e[0] != "ordinary"], [("a", 0), ("a", 900)])

    def test_fast_follow_up_after_progress_is_bounded_and_rechecks_pause(self):
        events = self.run_cycles(
            [(0, "a"), (8, "a"), (16, "a"), (24, None), (32, "a")],
            ["submitted", "vm", "vm", "done"],
        )
        self.assertEqual(events, [
            ("a", 0), ("a", 8), ("ordinary", 8), ("a", 16),
            ("ordinary", 24), ("a", 32), ("ordinary", 32),
        ])
