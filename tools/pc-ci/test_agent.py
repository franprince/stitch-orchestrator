import unittest
import agent as a


class Fallback(unittest.TestCase):
    def setUp(self):
        repo = {"full_name": "franprince/asaichi-coffee", "private": True}
        self.q = dict(repo=repo["full_name"], pr=9, head="abc", base="def",
                      workflow=".github/workflows/checks.yml", run=23, attempt=1,
                      checkIds=[50], jobs=["Verify"], branch="stitch/foo")
        self.pr = dict(number=9, auto_merge=None, state="open", draft=False, merged=False, mergeable=True,
                       head=dict(repo=repo, sha="abc", ref="stitch/foo"),
                       base=dict(repo=repo, sha="def", ref="develop"),
                       labels=[dict(name="stitch-ci")])
        self.run = dict(id=23, status="completed", conclusion="failure", head_repository=repo,
                        event="pull_request", path=self.q["workflow"], run_attempt=1,
                        head_sha="abc", head_branch="stitch/foo", pull_requests=[self.pr])
        self.job = dict(id=50, run_id=23, name="Verify", head_sha="abc", run_attempt=1,
                        conclusion="failure", runner_id=0, runner_name="", steps=[], labels=["ubuntu-latest"])
        self.notes = [dict(annotation_level="failure", message=a.BILLING)]
        self.runs = [self.run]
        self.queued = dict(name="Verify", head_sha="abc", status="queued", labels=["stitch-pc-24"])
        self.data = {"": repo, "/pulls/9": self.pr, "/branches/develop": {"commit": {"sha": "def"}},
                     "/actions/runs/23/attempts/1/jobs?per_page=100": dict(jobs=[self.job], total_count=1),
                     "/check-runs/50/annotations": self.notes,
                     "/actions/runs/24/jobs?per_page=100": dict(jobs=[self.queued])}

    def get(self, path):
        if path.startswith("/actions/runs?"):
            return dict(workflow_runs=self.runs, total_count=len(self.runs))
        return self.data[path]

    def test_one_retry_only(self):
        self.assertEqual(a.decide(self.q, self.get), "label")
        self.pr["labels"].append(dict(name=a.LABEL))
        self.assertEqual(a.decide(self.q, self.get), "label")
        self.runs.append(dict(self.run, id=24, status="queued", actor=dict(login=a.OWNER)))
        self.assertEqual(a.decide(self.q, self.get), "stitch-pc-24")
        self.queued["labels"] = ["self-hosted"]
        self.assertIsNone(a.decide(self.q, self.get))
        self.queued["labels"] = ["stitch-pc-24"]
        self.runs[-1]["status"] = "completed"
        self.assertIsNone(a.decide(self.q, self.get))

    def test_no_duplicate_write_after_lost_receipt(self):
        import tempfile
        import pathlib
        from unittest.mock import patch
        writes = []
        def request(repo, path, data=None, method="GET"):
            if method == "POST":
                writes.append(path)
                raise TimeoutError("lost response")
            if path.startswith("/contents/"):
                return {"content": a.base64.b64encode(b"format('stitch-pc-{0}', github.run_id)")}
            if path.startswith("/labels?"):
                return [{"name": a.LABEL}]
            return self.get(path)
        with tempfile.TemporaryDirectory() as d, patch.object(a, "HOME", pathlib.Path(d)), patch.object(a, "api", request), patch.object(a,"queue",lambda:[self.q]):
            with self.assertRaises(TimeoutError):
                a.process(self.q)
            self.assertFalse(a.process(self.q))
            self.assertEqual(writes, ["/issues/9/labels"])

    def test_no_test_failure_or_other_infrastructure_error(self):
        for patch in [dict(steps=["lint"]), dict(runner_id=10), dict(labels=["stitch-pc-23"]),
                      dict(conclusion="cancelled"), dict(run_attempt=2), dict(name="Other")]:
            with self.subTest(patch=patch):
                saved = self.job.copy()
                self.job.update(patch)
                self.assertIsNone(a.decide(self.q, self.get))
                self.job.update(saved)
        self.notes[0]["message"] = "Tests failed"
        self.assertIsNone(a.decide(self.q, self.get))

    def test_no_public_repo_fork_or_stale_retry(self):
        for obj, field, value in [(self.data[""],"private",False),
                                  (self.pr["head"],"repo",dict(full_name="fork/repo",private=True)),
                                  (self.pr["head"],"sha","different"),
                                  (self.pr["base"],"sha","stale"),
                                  (self.run,"event","push"),
                                  (self.run,"path","release.yml"),
                                  (self.pr,"draft",True)]:
            with self.subTest(field=field):
                original=obj[field]
                obj[field]=value
                self.assertIsNone(a.decide(self.q,self.get))
                obj[field]=original
