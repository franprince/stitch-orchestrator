import pathlib
import tempfile
import unittest
from unittest.mock import Mock, patch

import agent
import production as p


class Production(unittest.TestCase):
    def setUp(self):
        self.q = dict(repo=p.REPO, pr=353, branch="release/nightly", merge="a"*40,
                      sha="b"*40, main="c"*40, version="nightly")
        repo = dict(full_name=p.REPO, private=True)
        self.pr = dict(number=353, state="closed", merged=True, merge_commit_sha="a"*40,
                       base=dict(repo=repo, ref="main"), head=dict(repo=repo, sha="b"*40, ref="release/nightly"))
        self.main = dict(sha="a"*40, parents=[dict(sha="c"*40), dict(sha="b"*40)])
        self.data = {"/pulls/353": self.pr, "/branches/main": {"commit": self.main}}
        self.runs = []
        self.jobs = []
        self.notes = []
        for n, path in enumerate(p.JOBS, 1):
            actor = {"login": "franprince"}
            self.runs.append(dict(id=n, run_attempt=2, status="completed", conclusion="failure",
                                  actor=actor, triggering_actor=actor, head_repository=repo,
                                  path=path, head_branch="main", head_sha="a"*40, event="push"))
            jobs = []
            for name in p.JOBS[path]:
                i = len(self.jobs)+1
                job = dict(id=i, run_id=n, run_attempt=2, head_sha="a"*40, name=name,
                           runner_id=0, runner_name="", labels=["ubuntu-latest"],
                           steps=[], conclusion="failure")
                note = dict(annotation_level="failure", message=agent.BILLING)
                self.notes.append(note)
                self.data["/check-runs/%d/annotations" % i] = [note]
                jobs.append(job)
                self.jobs.append(job)
            self.data["/actions/runs/%d/attempts/2/jobs?per_page=100" % n] = dict(
                total_count=len(jobs), jobs=jobs)
        self.data["/actions/runs?event=push&head_sha="+"a"*40+"&per_page=100"] = dict(
            total_count=2, workflow_runs=self.runs)

    def check(self):
        return p.evidence(self.q, self.data.__getitem__, agent.BILLING)

    def test_two_full_attempts_and_every_annotation(self):
        self.assertEqual(self.check(), "stitch-pc/production-1-2-2-2")
        for note in self.notes:
            with patch.dict(note, message="Test failure"), self.assertRaises(ValueError):
                self.check()
        for job in self.jobs:
            for field, value in (("runner_id", 1), ("steps", [1]), ("run_attempt", 1),
                                 ("conclusion", "skipped"), ("head_sha", "d"*40)):
                with patch.dict(job, {field: value}), self.assertRaises(ValueError):
                    self.check()

    def test_release_identity(self):
        for row, field, value in [(self.pr, "merged", False), (self.pr["head"], "ref", "main"),
                                  (self.pr["base"]["repo"], "private", False),
                                  (self.main, "sha", "f"*40), (self.main, "parents", []),
                                  (self.runs[0], "event", "pull_request"),
                                  (self.runs[1], "head_branch", "develop"),
                                  (self.runs[0], "path", p.SMOKE)]:
            with patch.dict(row, {field:value}), self.assertRaises(ValueError):
                self.check()

    def test_unknown_source_and_lost_write(self):
        with self.assertRaises(ValueError):
            p.definition(self.q, self.check(), lambda _: {"content": "bm8="})
        writes = []
        def api(repo, path, data=None, method="GET"):
            if path.startswith("/git/matching-refs/"):
                return []
            if method == "POST":
                writes.append(path)
                raise TimeoutError()
            return self.data[path]
        with tempfile.TemporaryDirectory() as home, patch.object(p, "prepare", return_value="d"*40):
            def call(live):
                return p.process(self.q, pathlib.Path(home), api, agent.BILLING, live,
                                 self.fail, self.fail)
            with self.assertRaises(ValueError):
                call(lambda: None)
            with self.assertRaises(TimeoutError):
                call(lambda: self.q)
            with patch.object(p, "inspect_run", return_value=("vm", "stitch-pc-3")):
                with self.assertRaises(ValueError):
                    call(lambda: None)
            self.assertEqual(writes, ["/git/refs"])

    def test_foreign_runner_input_rejected(self):
        with self.assertRaises(ValueError):
            agent.queue(completion=("a"*40, "x;bad", 1))
        with self.assertRaises(ValueError):
            p.pending(dict(id=1, head_sha="a"*40), Mock(return_value=dict(total_count=2, jobs=[])))

    def test_definition_reuses_cached_blobs_keyed_by_merge(self):
        import base64
        import hashlib

        store_raw = (
            b"name: Checks\non:\n  push:\n    branches: [main]\njobs:\n"
            + b"".join(
                (
                    f"  {job}:\n"
                    "    if: >-\n      github.event_name == 'push'\n"
                    "    concurrency:\n      group: test\n"
                    "    runs-on: ubuntu-latest\n"
                    "    timeout-minutes: 10\n"
                    "    steps:\n"
                    "      - uses: actions/checkout@1111111111111111111111111111111111111111\n"
                    "        with:\n          ref: main\n"
                ).encode()
                for job in ("verify", "audit", "integration", "docker")
            )
            + b"    env:\n      MIGRATION_BASE: ${{ github.event.pull_request.base.sha || github.event.before }}\n"
        )
        smoke_raw = (
            b"name: Smoke\non:\n  push:\n    branches: [main]\njobs:\n"
            b"  smoke:\n"
            b"    if: >-\n      github.event_name == 'push'\n"
            b"    concurrency:\n      group: smoke\n"
            b"    runs-on: ubuntu-latest\n"
            b"    timeout-minutes: 10\n"
            b"    steps:\n"
            b"      - uses: actions/checkout@1111111111111111111111111111111111111111\n"
        )
        sources = {
            p.STORE: hashlib.sha256(store_raw).hexdigest(),
            p.SMOKE: hashlib.sha256(smoke_raw).hexdigest(),
        }
        reads = []

        def get(path):
            reads.append(path)
            raw = store_raw if p.STORE in path else smoke_raw
            return {"content": base64.b64encode(raw).decode()}

        cache = {}
        with patch.object(p, "SOURCES", sources):
            first = p.definition(self.q, "stitch-pc/production-1-2-2-2", get, cache=cache)
            second = p.definition(self.q, "stitch-pc/production-1-2-2-2", get, cache=cache)
            self.assertEqual(first, second)
            self.assertEqual(len(reads), 2)
            # A different merge SHA fetches fresh blobs.
            other = dict(self.q, merge="e" * 40)
            p.definition(other, "stitch-pc/production-1-2-2-2", get, cache=cache)
            self.assertEqual(len(reads), 4)

