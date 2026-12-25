// Owner PC invokes this command only after checking billing and obtaining a
// completed Actions run. Re-read all evidence with the worker's own client.
import { Database } from "bun:sqlite";
import { actionsRunUrl } from "./ci";
import { checks } from "./ci-config";
import { type API, github } from "./github";
import { refusedJobs } from "./pc-ci";
import { productionRequest } from "./pc-queue";
import { fullName } from "./queue";
import { digest, mergeOf, samePull, validSha } from "./release-recovery";
import { Releases } from "./releases";

const repo = "asaichi-coffee";
const store = ".github/workflows/checks.yml";
const smoke = ".github/workflows/post-deploy-smoke.yml";
const smokeName = "Post-deploy smoke";
const names = [...checks[repo], smokeName];
type Request = NonNullable<ReturnType<typeof productionRequest>>;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function validate(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified Asaichi production evidence");
}

async function pushRuns(api: API, sha: string, branch: string) {
  const result = await api("actions/runs?event=push&head_sha=" + sha + "&per_page=100");
  validate(
    Array.isArray(result.workflow_runs) && result.total_count === result.workflow_runs.length,
  );
  for (const run of result.workflow_runs) {
    validate(
      run.head_branch === branch &&
        run.head_sha === sha &&
        run.event === "push" &&
        run.head_repository?.full_name === fullName(repo) &&
        run.head_repository.private === true &&
        run.actor?.login === "franprince" &&
        run.triggering_actor?.login === "franprince" &&
        positive(run.id) &&
        positive(run.run_attempt) &&
        run.status === "completed",
    );
  }
  return result.workflow_runs;
}

async function sourceBranch(api: API, q: Request) {
  const runs = await pushRuns(api, q.merge, "main");
  validate(runs.length === 2);
  const key: number[] = [];
  let refused = false;
  const matched = [store, smoke].map((path) => {
    const run = runs.find((r: { path: string }) => r.path === path);
    validate(run);
    key.push(run.id, run.run_attempt);
    return { path, run };
  });
  const jobLists = await Promise.all(
    matched.map(({ run }) =>
      api("actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100"),
    ),
  );
  for (let i = 0; i < matched.length; i++) {
    const { path, run } = matched[i];
    const jobs = jobLists[i];
    const required = path === store ? checks[repo] : [smokeName];
    validate(jobs.total_count === required.length && jobs.jobs.length === required.length);
    if (run.conclusion === "success") {
      for (const name of required) {
        const job = jobs.jobs.find((j: { name: string }) => j.name === name);
        validate(
          job?.run_id === run.id &&
            job.run_attempt === run.run_attempt &&
            job.head_sha === q.merge &&
            job.conclusion === "success" &&
            job.steps?.length &&
            job.runner_id,
        );
      }
    } else {
      validate(run.conclusion === "failure" && refusedJobs(jobs, repo, q.merge, run, required));
      refused = true;
    }
  }
  validate(refused);
  return "stitch-pc/production-" + key.join("-");
}

// Pin the complete generated definition, including all commands, runner guards,
// job dependencies and checkouts. Only the release-specific IDs may vary.
export function approvedWorkflow(text: string, branch: string, merge: string, base: string) {
  const prefix =
    "name: Asaichi production verification\non:\n  push:\n    branches: [" + branch + "]\n";
  if (!text.startsWith(prefix) || !validSha(merge) || !validSha(base)) return false;
  const body = text.slice(prefix.length);
  if (
    body.split("          ref: " + merge + "\n").length !== 6 ||
    !body.includes("MIGRATION_BASE: " + base + "\n")
  )
    return false;
  return (
    digest(body.replaceAll(merge, "MERGE").replaceAll(base, "BASE")) ===
    "a49c2294414b282426cf9db9e2a2c01318029f79d24f7d3f69777f29deb5c0e8"
  );
}

type Job = {
  name: string;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  status: string;
  conclusion: string;
  runner_name: string;
  runner_id: number;
  labels: string[];
  steps: { name: string; conclusion: string }[];
};
const steps: Record<string, string[]> = {
  Verify: ["Run bun run verify"],
  "Security audit": ["Run bun run audit:security"],
  "Integration tests": [
    "Run bun run --cwd apps/backend db:migrate",
    "Run bun run test:integration",
  ],
  "Container image": [
    "Smoke test container image",
    "Validate observability Compose file",
    ...["victoriametrics", "vector", "blackbox", "backup", "grafana"].map(
      (s) => "Build observability " + s + " image (PC)",
    ),
  ],
  [smokeName]: [
    "Validate target origin",
    "Wait for deployment readiness",
    "Run post-deploy smoke suite",
  ],
};
export function verifyJobs(rows: Job[], run: number, head: string) {
  validate(
    rows.length === names.length && new Set(rows.map((j) => j.runner_id)).size === names.length,
  );
  for (const name of names) {
    const job = rows.find((j) => j.name === name);
    validate(
      job?.run_id === run &&
        job.run_attempt === 1 &&
        job.head_sha === head &&
        job.status === "completed" &&
        job.conclusion === "success" &&
        positive(job.runner_id) &&
        /^stitch-[a-f0-9]{16}$/.test(job.runner_name) &&
        job.labels.length === 1 &&
        job.labels[0] === "stitch-pc-" + run,
    );
    const passed = job.steps.filter((s) => s.conclusion === "success").map((s) => s.name);
    validate(
      passed.some((s) => s.startsWith("Run actions/checkout@")) &&
        steps[name].every((s) => passed.includes(s)),
    );
  }
}

export async function complete(
  db: Database,
  enabled: string[],
  publish: string[],
  merge: string,
  head: string,
  id: number,
  api: API = github(repo),
) {
  const current = () => productionRequest(db, enabled, publish);
  const q = current();
  validate(q && q.merge === merge && validSha(head) && positive(id));
  const r = new Releases(db);
  const x = r.listRecentPerRepo([repo], 1)[0];
  validate(x?.merge === merge && x.version === q.version && x.state === "failed");
  const original = JSON.stringify(x);
  const [pr, branch, source, jobs] = await Promise.all([
    api("pulls/" + q.pr),
    sourceBranch(api, q),
    api("contents/" + store + "?ref=" + head),
    api("actions/runs/" + id + "/attempts/1/jobs?per_page=100"),
  ]);
  validate(
    samePull(x, pr) &&
      pr.merged === true &&
      pr.state === "closed" &&
      pr.merge_commit_sha === merge &&
      pr.base.repo.private === true &&
      pr.head.repo.private === true,
  );
  validate(
    approvedWorkflow(Buffer.from(source.content, "base64").toString(), branch, merge, q.main),
  );
  validate(jobs.total_count === names.length);
  verifyJobs(jobs.jobs, id, head);
  const [runs, ref] = await Promise.all([pushRuns(api, head, branch), api("branches/" + branch)]);
  const run = runs[0];
  validate(
    runs.length === 1 &&
      run.id === id &&
      run.run_attempt === 1 &&
      run.path === store &&
      run.conclusion === "success",
  );
  validate(
    ref.commit.sha === head &&
      ref.commit.parents.length === 1 &&
      ref.commit.parents[0].sha === merge,
  );
  // A hosted retry during verification invalidates the old pair of attempts.
  const [freshBranch, mainRef] = await Promise.all([sourceBranch(api, q), api("branches/main")]);
  validate(freshBranch === branch);
  const main = mainRef.commit;
  validate(main.sha === merge && mergeOf(main, q.main, q.sha));
  db.transaction(() => {
    validate(
      JSON.stringify(current()) === JSON.stringify(q) &&
        JSON.stringify(r.listRecentPerRepo([repo], 1)[0]) === original &&
        !r.listActive([repo]).length,
    );
    x.ciUrl = actionsRunUrl(repo, run);
    r.save(x, "done", "PC · Store checks y Post-deploy smoke pasaron en el commit publicado.");
  }).immediate();
}

if (import.meta.main) {
  const [merge, head, id] = process.argv.slice(2);
  const db = new Database((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
    create: false,
    readwrite: true,
  });
  await complete(
    db,
    (process.env.ENABLED_REPOS ?? "").split(","),
    (process.env.RELEASE_REPOS ?? "").split(","),
    merge,
    head,
    Number(id),
  );
}
