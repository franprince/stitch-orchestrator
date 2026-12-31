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

    def test_parse_timing(self):
        valid = 'Stitch timing {"runner":"stitch-0123456789abcdef","phase":"vm","at":1}'
        self.assertEqual(timings.parse_timing(valid),
                         {"runner": "stitch-0123456789abcdef", "phase": "vm", "at": 1})
        for bad in (
            None,
            123,
            "Stitch CI started",
            "Stitch timing not-json",
            "Stitch timing []",
            "Stitch timing null",
            'Stitch timing {"runner":"r"}',
            'Stitch timing {"phase":"vm"}',
            'Stitch timing {"runner":1,"phase":"vm"}',
            'Stitch timing {"runner":"r","phase":null}',
        ):
            self.assertIsNone(timings.parse_timing(bad))

    def test_ci_logs_collect_parses_timing_lines(self):
        from ci_logs import collect

        lines = [json.dumps({"MESSAGE": msg, "__REALTIME_TIMESTAMP": 2000}) for msg in (
            'Stitch timing {"runner":"stitch-0123456789abcdef","phase":"vm"}',
            'Stitch timing {"runner":"stitch-0123456789abcdef","phase":"other"}',
            'Stitch timing {"runner":"bad-runner","phase":"vm"}',
            "Stitch timing not-json",
            'Stitch timing {"runner":123,"phase":"vm"}',
        )]
        result = collect(lines, "unit")
        self.assertEqual(result["events"], [[2, "stitch-0123456789abcdef · vm"]])

    def test_ci_logs_collect_skips_timing_events_with_invalid_timestamp(self):
        from ci_logs import collect

        valid_msg = 'Stitch timing {"runner":"stitch-0123456789abcdef","phase":"vm"}'
        lines = [
            json.dumps({"MESSAGE": valid_msg}),
            json.dumps({"MESSAGE": valid_msg, "__REALTIME_TIMESTAMP": None}),
            json.dumps({"MESSAGE": valid_msg, "__REALTIME_TIMESTAMP": "not-a-number"}),
            json.dumps({"MESSAGE": valid_msg, "__REALTIME_TIMESTAMP": 4000}),
            json.dumps({"MESSAGE": "Processed o/r 1 2", "__REALTIME_TIMESTAMP": 5000}),
        ]
        result = collect(lines, "unit")
        self.assertEqual(result["events"], [[5, "Processed o/r 1 2"], [4, "stitch-0123456789abcdef · vm"]])

    def test_run_jobs_path(self):
        self.assertEqual(
            timings.run_jobs_path({"repo": "owner/repo.name", "target": "stitch-pc-42"}),
            "repos/owner/repo.name/actions/runs/42/jobs?filter=all&per_page=100",
        )
        self.assertEqual(
            timings.run_jobs_path({"repo": "owner/repo", "target": "stitch-direct-99"}),
            "repos/owner/repo/actions/runs/99/jobs?filter=all&per_page=100",
        )
        for bad in (
            {"repo": "owner/repo", "target": "ubuntu-latest"},
            {"repo": "owner/repo/extra", "target": "stitch-pc-42"},
            {"repo": "owner/repo", "target": None},
            {"repo": None, "target": "stitch-pc-42"},
            {},
        ):
            self.assertIsNone(timings.run_jobs_path(bad))

    def test_fetch_run_jobs_flattens_and_handles_errors(self):
        pages = json.dumps([{"jobs": [{"id": 1}]}, {"jobs": [{"id": 2}, {"id": 3}]}]).encode()
        with patch.object(timings.subprocess, "check_output", return_value=pages) as run:
            jobs = timings.fetch_run_jobs("repos/o/r/actions/runs/1/jobs?filter=all&per_page=100",
                                          timeout=10, stderr=timings.subprocess.DEVNULL)
        self.assertEqual(jobs, [{"id": 1}, {"id": 2}, {"id": 3}])
        run.assert_called_once_with(
            ["gh", "api", "--hostname", "github.com", "--paginate", "--slurp",
             "repos/o/r/actions/runs/1/jobs?filter=all&per_page=100"],
            timeout=10, stderr=timings.subprocess.DEVNULL,
        )
        for effect in (
            OSError("missing gh"),
            timings.subprocess.TimeoutExpired(["gh"], 10),
            b"not-json",
            b"null",
            b'{"jobs": []}',
            b"[null]",
            b"[{}]",
            b'[{"jobs": null}]',
            b'[{"jobs": "bad"}]',
        ):
            if isinstance(effect, Exception):
                mock_ctx = patch.object(timings.subprocess, "check_output", side_effect=effect)
            else:
                mock_ctx = patch.object(timings.subprocess, "check_output", return_value=effect)
            with mock_ctx:
                self.assertEqual(timings.fetch_run_jobs("repos/o/r/actions/runs/1/jobs"), [])

    def test_ci_logs_actions_budget_guard_and_truncation(self):
        import ci_logs

        def job_row(idx, runner_id=100):
            row = {
                "repo": "o/r",
                "target": f"stitch-pc-{idx}",
                "runner": f"stitch-{idx:016x}",
                "vm_epoch": 0,
                "vm_s": 10,
                "_events": [(1, "paused")],
            }
            if runner_id is not None:
                row["runner_id"] = runner_id
            return row

        rows = [
            job_row(0, runner_id=None),  # skipped before budget
            job_row(1, runner_id=11),    # already concluded in cache
            job_row(2, runner_id=12),    # query 1: enriched & truncated
            job_row(3, runner_id=13),    # query 2: malformed payload (TypeError)
            job_row(4, runner_id=14),    # query 3: enriched
            job_row(5, runner_id=15),    # skipped: budget exhausted
        ]
        cache = {rows[1]["runner"]: {"job_id": 101, "conclusion": "success", "job": "cached", "steps": []}}
        long_name = "x" * 200
        long_steps = [{"name": "s" * 200, "conclusion": "success",
                       "started_at": "1970-01-01T00:00:01Z", "completed_at": "1970-01-01T00:00:02Z"}
                      for _ in range(90)]
        responses = [
            json.dumps([{"jobs": [{
                "id": 202, "runner_id": 12, "runner_name": rows[2]["runner"],
                "name": long_name, "conclusion": "success", "steps": long_steps,
            }]}]).encode(),
            b"[null]",
            json.dumps([{"jobs": [{
                "id": 404, "runner_id": 14, "runner_name": rows[4]["runner"],
                "name": "ok", "conclusion": "failure", "steps": [],
            }]}]).encode(),
        ]
        data = {"jobs": rows}
        with patch.object(timings.subprocess, "check_output", side_effect=responses) as run:
            ci_logs.actions(data, cache)
        self.assertEqual(run.call_count, 3)
        for call in run.call_args_list:
            self.assertEqual(call.kwargs["timeout"], 10)
            self.assertEqual(call.kwargs["stderr"], ci_logs.subprocess.DEVNULL)
        self.assertNotIn("job_id", rows[0])
        self.assertEqual(rows[1]["job_id"], 101)
        self.assertEqual(rows[2]["job_id"], 202)
        self.assertEqual(len(rows[2]["job"]), 160)
        self.assertEqual(len(rows[2]["steps"]), 80)
        self.assertEqual(len(rows[2]["steps"][0]["name"]), 160)
        self.assertEqual(cache[rows[2]["runner"]]["job_id"], 202)
        self.assertNotIn("job_id", rows[3])
        self.assertEqual(rows[4]["job_id"], 404)
        self.assertNotIn("job_id", rows[5])
        self.assertTrue(all("_events" not in r for r in rows))

    def test_timings_main_actions_enriches_caches_and_handles_type_error(self):
        def marker(runner, runner_id, target, phase, at):
            return json.dumps({
                "_SYSTEMD_INVOCATION_ID": "u1",
                "MESSAGE": "Stitch timing " + json.dumps({
                    "runner": runner, "runner_id": runner_id, "at": at, "wall": at,
                    "repo": "o/r", "target": target, "monitored": False, "phase": phase,
                }),
            })

        journal = "\n".join([
            marker("r1", 1, "stitch-pc-10", "jit", 1),
            marker("r1", 1, "stitch-pc-10", "prepare", 2),
            marker("r2", 2, "stitch-pc-10", "jit", 3),
            marker("r2", 2, "stitch-pc-10", "prepare", 4),
            marker("r3", 3, "stitch-direct-20", "jit", 5),
            marker("r3", 3, "stitch-direct-20", "prepare", 6),
        ]).encode()
        run10 = json.dumps([{"jobs": [{
            "id": 1001, "runner_id": 1, "runner_name": "r1",
            "name": "verify", "conclusion": "success", "steps": [],
        }]}]).encode()
        run20 = b"[null]"  # previously raised uncaught TypeError in timings.main

        output = io.StringIO()
        with patch("sys.argv", ["timings.py", "--actions"]), patch.object(
            timings.subprocess, "check_output", side_effect=[journal, run10, run20]
        ) as run, redirect_stdout(output):
            timings.main()
        # 1 journalctl call + 2 gh api calls (run 10 cached across r1 and r2, run 20 for r3)
        self.assertEqual(run.call_count, 3)
        parsed = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(len(parsed), 3)
        self.assertEqual(parsed[0]["job_id"], 1001)
        self.assertNotIn("actions", parsed[0])
        self.assertEqual(parsed[1]["actions"], "unavailable")
        self.assertEqual(parsed[2]["actions"], "unavailable")
        self.assertTrue(all("_events" not in r for r in parsed))

