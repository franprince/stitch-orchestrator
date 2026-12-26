import os
import subprocess
import sys
import unittest
from unittest.mock import Mock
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

    def test_owner_only_accepts_its_own_projects(self):
        script = """import agent, native, postmerge
name = "team-1/demo"
assert agent.projects({"projects": [name, "franprince/demo", "team-1/../demo"]}) == {name}
assert native.PROJECT.fullmatch(name) and postmerge.PROJECT.fullmatch(name)
assert not agent.production_step({})
"""
        subprocess.run([sys.executable, "-B", "-c", script], cwd=a.HOME,
                       env={**os.environ, "GITHUB_OWNER": "team-1"}, check=True)
        invalid = subprocess.run([sys.executable, "-B", "-c", "import enroll"], cwd=a.HOME,
                                 env={**os.environ, "GITHUB_OWNER": "team/other"}, capture_output=True)
        self.assertNotEqual(invalid.returncode, 0)
        self.assertIn(b"Invalid GITHUB_OWNER", invalid.stderr)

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

    def release(self):
        self.q.update(branch="release/nightly-2026-12-18", head="a"*40,
                      base="b"*40, releaseDevelop="c"*40, jobs=sorted(a.STORE_JOBS),
                      checkIds=list(range(50,54)))
        self.pr["head"].update(ref=self.q["branch"], sha=self.q["head"])
        self.pr["base"].update(ref="main", sha=self.q["base"])
        self.pr["labels"] = []
        self.run.update(head_sha=self.q["head"], head_branch=self.q["branch"],
                        actor=dict(login=a.OWNER))
        for key, branch in [("base", "main"), ("releaseDevelop", "develop")]:
            self.data["/branches/"+branch] = {"commit": {"sha": self.q[key]}}
        for key in ("releaseDevelop", "head"):
            self.data["/contents/"+self.q["workflow"]+"?ref="+self.q[key]] = {
                "sha": "trusted",
                "content": a.base64.b64encode(b"github.base_ref == 'main' && startsWith(github.head_ref, 'release/')")}
        jobs = []
        for i, name in enumerate(self.q["jobs"]):
            jobs.append(dict(self.job, name=name, head_sha=self.q["head"], id=50+i))
            self.data["/check-runs/%d/annotations" % (50+i)] = [dict(self.notes[0])]
        self.data["/actions/runs/23/attempts/1/jobs?per_page=100"] = dict(total_count=4, jobs=jobs)

    def test_dependency_requires_bot_and_trusted_workflow(self):
        self.release()
        del self.q["releaseDevelop"]
        self.q.update(dependabot=True, branch="dependabot/bun/group")
        self.pr.update(user={"login":"dependabot[bot]", "id":49699333, "type":"Bot"})
        self.pr["head"]["ref"]=self.run["head_branch"]=self.q["branch"]
        self.pr["base"]["ref"]="develop"
        self.data["/branches/develop"]["commit"]["sha"]=self.q["base"]
        path="/contents/"+self.q["workflow"]+"?ref="
        for key in ("base","head"):
            self.data[path+self.q[key]]={"sha":"trusted","content":a.base64.b64encode(
                b"github.event.pull_request.user.id == 49699333")}
        self.assertEqual(a.decide(self.q,self.get),"label")
        for obj,key,value in [
                (self.pr["user"], "id", 1), (self.pr["user"], "login", "franprince"),
                (self.pr["base"], "ref", "main"),
                (self.q,"dependabot",False), (self.q,"jobs",["Verify"]),
                (self.data[path+self.q["head"]],"sha","different"),
                (self.data["/check-runs/50/annotations"][0],"message","Tests failed")]:
            with self.subTest(key=key, value=value):
                saved=obj[key]
                obj[key]=value
                self.assertIsNone(a.decide(self.q,self.get))
                obj[key]=saved
        self.pr["labels"].append(dict(name=a.LABEL))
        self.runs.append(dict(self.run,id=24,status="queued"))
        queued=[dict(self.queued, name=name,run_id=24,run_attempt=1,head_sha=self.q["head"])
                for name in self.q["jobs"]]
        self.data["/actions/runs/24/jobs?per_page=100"]=dict(total_count=4,jobs=queued)
        self.assertEqual(a.decide(self.q,self.get),"stitch-pc-24")
        queued[1]["labels"]=["self-hosted"]
        self.assertIsNone(a.decide(self.q,self.get))

    def test_release_checks_every_annotation_and_requires_pinned_workflow(self):
        self.release()
        self.assertEqual(a.decide(self.q,self.get),"label")
        for obj,key,value in [
                (self.data["/branches/develop"]["commit"], "sha", "d"*40),
                (self.data["/branches/main"]["commit"], "sha", "d"*40),
                (self.data["/contents/"+self.q["workflow"]+"?ref="+self.q["head"]],"sha","different"),
                (self.data["/check-runs/53/annotations"][0],"message","Tests failed"),
                (self.pr["base"],"ref","develop"), (self.pr["head"],"sha","d"*40),
                (self.run["actor"],"login","other"), (self.q,"branch","stitch/foo"),
                (self.q,"jobs",["Verify"]), (self.q,"repo","franprince/spoty-stats")]:
            with self.subTest(key=key, value=value):
                old = obj[key]
                obj[key] = value
                self.assertIsNone(a.decide(self.q,self.get))
                obj[key] = old

    def test_release_only_assigns_runners_to_the_four_matching_jobs(self):
        self.release()
        self.pr["labels"].append(dict(name=a.LABEL))
        self.runs.append(dict(self.run, id=24, status="queued"))
        queued = [dict(self.queued, name=name, run_id=24, run_attempt=1,
                       head_sha=self.q["head"]) for name in self.q["jobs"]]
        self.data["/actions/runs/24/jobs?per_page=100"] = dict(total_count=4, jobs=queued)
        self.assertEqual(a.decide(self.q,self.get),"stitch-pc-24")
        queued[0]["labels"]=["stitch-pc-25"]
        self.assertIsNone(a.decide(self.q,self.get))
        queued.pop(0)
        self.assertIsNone(a.decide(self.q,self.get))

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

    def test_decide_short_circuits_before_branch_fetch_without_stitch_ci(self):
        self.pr["labels"] = []
        seen = []

        def tracked_get(path):
            seen.append(path)
            return self.get(path)

        self.assertIsNone(a.decide(self.q, tracked_get))
        self.assertNotIn("/branches/develop", seen)

    def test_process_creates_label_with_description_and_deletes_before_touch_post(self):
        import pathlib
        import tempfile
        from unittest.mock import patch

        self.pr["labels"].append(dict(name=a.LABEL))
        events = []
        with tempfile.TemporaryDirectory() as d:
            receipt = pathlib.Path(d) / "dispatched" / "23-1"

            def request(repo, path, data=None, method="GET"):
                if method == "GET":
                    if path.startswith("/contents/"):
                        return {"content": a.base64.b64encode(b"format('stitch-pc-{0}', github.run_id)")}
                    if path.startswith("/labels?"):
                        return []
                    return self.get(path)
                events.append((method, path, data, receipt.exists()))
                return {}

            with (patch.object(a, "HOME", pathlib.Path(d)),
                  patch.object(a, "api", request),
                  patch.object(a, "queue", lambda: [self.q])):
                self.assertTrue(a.process(self.q))
                self.assertFalse(a.process(self.q))

            self.assertEqual(events, [
                ("POST", "/labels", {
                    "name": a.LABEL,
                    "color": "2451a4",
                    "description": "Reintento privado de CI tras bloqueo de facturación",
                }, False),
                ("DELETE", "/issues/9/labels/" + a.LABEL, None, False),
                ("POST", "/issues/9/labels", {"labels": [a.LABEL]}, True),
            ])

    def test_rejected_label_lists_and_short_circuit_annotation_reads(self):
        job = dict(self.job, labels=["ubuntu-24.04"])
        get = Mock(return_value=[{"annotation_level": "failure", "message": a.BILLING + " today."}])

        self.assertTrue(a.rejected(self.q, self.run, [job], get))
        get.assert_called_once_with("/check-runs/50/annotations")

        for changes in (
            {"conclusion": "cancelled"},
            {"runner_id": 1},
            {"runner_name": "stitch-1234"},
            {"steps": [{"name": "checkout"}]},
            {"labels": ["self-hosted"]},
        ):
            with self.subTest(changes=changes):
                get.reset_mock()
                self.assertFalse(a.rejected(self.q, self.run, [dict(job, **changes)], get))
                get.assert_not_called()

        for bad_notes in (
            [],
            [{"annotation_level": "warning", "message": a.BILLING}],
            [{"annotation_level": "failure", "message": "Tests failed"}],
            [
                {"annotation_level": "failure", "message": a.BILLING},
                {"annotation_level": "failure", "message": a.BILLING},
            ],
        ):
            with self.subTest(bad_notes=bad_notes):
                get = Mock(return_value=bad_notes)
                self.assertFalse(a.rejected(self.q, self.run, [job], get))
                get.assert_called_once_with("/check-runs/50/annotations")
