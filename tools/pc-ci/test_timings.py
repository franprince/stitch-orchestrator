import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import agent
import timings


class TimingTests(unittest.TestCase):
    def test_runner_failure_keeps_cleanup_and_no_config(self):
        output = io.StringIO()
        with patch.dict(agent.os.environ, STITCH_MONITORED="0", XDG_RUNTIME_DIR="/tmp"), patch.object(
            agent, "api", side_effect=[{"runner":{"id":7}, "encoded_jit_config":"SECRET"},
                                       {"runners":[]}]
        ) as api, patch.object(agent.subprocess, "run", side_effect=TimeoutError("SECRET")), redirect_stdout(output):
            with self.assertRaises(TimeoutError):
                agent.run_vm("owner/project", "stitch-pc-5")
        self.assertEqual(api.call_count, 2)
        self.assertNotIn("SECRET", output.getvalue())
        row, = timings.reports(json.dumps(dict(_SYSTEMD_INVOCATION_ID="a", MESSAGE=line))
                               for line in output.getvalue().splitlines())
        self.assertEqual(row["host"], "TimeoutError")
        self.assertIn("vm_s", row)
        self.assertNotIn("vm_overlap_s", row)

    def test_overlap_and_identity(self):
        def line(at, msg, unit="a"):
            return json.dumps(dict(_SYSTEMD_INVOCATION_ID=unit, MESSAGE=msg,
                                   __MONOTONIC_TIMESTAMP=at*1000000))

        def marker(at, phase):
            return line(at, "Stitch timing " + json.dumps(dict(
                runner="r", runner_id=7, at=at, wall=at, repo="o/r", target="stitch-direct-1",
                monitored=True, phase=phase, cores=1, mib=4000)))

        row, = timings.reports([marker(0,"jit"), marker(1,"prepare"), marker(2,"vm"),
                                line(3,"Stitch CI throttled package"), line(4,"Stitch CI throttled package"),
                                line(5,"Stitch CI resumed package","b"), line(6,"Stitch CI paused package"),
                                marker(8,"exit")])
        self.assertEqual(row["host"], "incomplete")
        self.assertEqual(row["vm_overlap_s"], {"throttled":3, "paused":2})
        job = dict(id=9, runner_id=8, runner_name="r", name="test",
                   created_at="1970-01-01T00:00:01Z", started_at="1970-01-01T00:00:03Z",
                   steps=[dict(name="test", started_at="1970-01-01T00:00:04Z",
                               completed_at="1970-01-01T00:00:07Z")])
        timings.enrich(row, [job])
        self.assertNotIn("job_id", row)
        timings.enrich(row, [job, dict(job, runner_id=7)])
        self.assertEqual(row["queue_s"], 2)
        self.assertEqual(row["steps"][0]["overlap_s"], {"throttled":2, "paused":1})

    def test_dashboard_omits_unstructured_output(self):
        from ci_logs import collect
        lines = [json.dumps(dict(MESSAGE=msg, __REALTIME_TIMESTAMP=1000)) for msg in (
            "Stitch CI paused package 83.0 C, load 4.00, available 20.0 GiB",
            "Queue unavailable ValueError SECRET", "untrusted output", "Processed o/r 1 2")]
        result = collect(lines, "unit")
        self.assertEqual(len(result["events"]), 2)
        self.assertNotIn("SECRET", str(result))
