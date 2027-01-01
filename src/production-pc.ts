// Owner PC invokes this command only after checking billing and obtaining a
// completed Actions run. Re-read all evidence with the worker's own client.
import type { Database } from "bun:sqlite";
import { actionsRunUrl } from "./ci";
import { attemptJobsPath, checks } from "./ci-config";
import { GITHUB_OWNER } from "./config";
import { type API, github } from "./github";
import { refusedJobs } from "./pc-ci";
import { productionRequest } from "./pc-queue";
import { projectProfile, releaseRunner } from "./project-profiles";
import { fullName, openDatabase } from "./queue";
import { digest, mergeOf, samePull, validSha } from "./release-recovery";
import { Releases } from "./releases";

const repo = releaseRunner;
const store = ".github/workflows/checks.yml";
const smoke = ".github/workflows/post-deploy-smoke.yml";
const smokeName = "Post-deploy smoke";
const names = [...checks[repo], smokeName];
type Request = NonNullable<ReturnType<typeof productionRequest>>;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function validate(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified production evidence");
}

type PushRun = {
  id: number;
  run_attempt: number;
  head_branch: string;
  head_sha: string;
  event: string;
  path: string;
  head_repository: { full_name: string; private: boolean };
  actor: { login: string };
  triggering_actor: { login: string };
  status: string;
  conclusion: string;
};

function verifyPush(run: PushRun, sha: string, branch: string) {
  validate(
    run?.head_branch === branch &&
      run.head_sha === sha &&
      run.event === "push" &&
      run.head_repository?.full_name === fullName(repo) &&
      run.head_repository.private === true &&
      run.actor?.login === GITHUB_OWNER &&
      run.triggering_actor?.login === GITHUB_OWNER &&
      positive(run.id) &&
      positive(run.run_attempt) &&
      run.status === "completed",
  );
}

async function pushRuns(api: API, sha: string, branch: string) {
  const result = await api("actions/runs?event=push&head_sha=" + sha + "&per_page=100");
  validate(
    Array.isArray(result.workflow_runs) && result.total_count === result.workflow_runs.length,
  );
  const runs: PushRun[] = result.workflow_runs;
  for (const run of runs) verifyPush(run, sha, branch);
  return runs;
}

async function sourceBranch(api: API, q: Request) {
  const runs = await pushRuns(api, q.merge, "main");
  validate(runs.length === 2);
  const key: number[] = [];
  let refused = false;
  for (const path of [store, smoke]) {
    const run = runs.find((r) => r.path === path);
    validate(run);
    key.push(run.id, run.run_attempt);
    const jobs = await api(attemptJobsPath(run.id, run.run_attempt));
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
    "name: " +
    projectProfile(repo).verificationName +
    "\non:\n  push:\n    branches: [" +
    branch +
    "]\n";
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
  runner_name: string | null;
  runner_id: number | null;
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
type Evidence = "initial" | "failed" | "recheck";

export function verifyJobs(rows: Job[], run: number, head: string, expected: Evidence = "initial") {
  validate(
    Array.isArray(rows) &&
      rows.length === names.length &&
      new Set(rows.map((j) => j.runner_id)).size === names.length,
  );
  for (const name of names) {
    const job = rows.find((j) => j.name === name);
    validate(
      job?.run_id === run &&
        job.run_attempt === (expected === "recheck" ? 2 : 1) &&
        job.head_sha === head &&
        job.status === "completed" &&
        Array.isArray(job.steps) &&
        job.labels?.length === 1 &&
        job.labels[0] === "stitch-pc-" + run,
    );
    if (expected === "failed" && name === smokeName) {
      validate(
        job.conclusion === "skipped" &&
          (job.runner_id === null || job.runner_id === 0) &&
          (job.runner_name === null || job.runner_name === "") &&
          job.steps.length === 0,
      );
      continue;
    }
    validate(
      job.runner_id !== null &&
        positive(job.runner_id) &&
        /^stitch-[a-f0-9]{16}$/.test(job.runner_name ?? ""),
    );
    const passed = job.steps.filter((s) => s.conclusion === "success").map((s) => s.name);
    validate(passed.some((s) => s.startsWith("Run actions/checkout@")));
    const failed = job.steps.filter(
      (s) => s.conclusion !== "success" && s.conclusion !== "skipped",
    );
    if (expected === "failed" && name === "Verify") {
      validate(
        job.conclusion === "failure" &&
          failed.length === 1 &&
          failed[0].name === "Run bun run verify" &&
          failed[0].conclusion === "failure",
      );
    } else {
      validate(
        job.conclusion === "success" &&
          !failed.length &&
          steps[name].every((s) => passed.includes(s)),
      );
    }
  }
}

export async function verifyProductionRun(
  api: API,
  id: number,
  head: string,
  branch: string,
  recheckRun?: number,
) {
  const runs = await pushRuns(api, head, branch);
  const run = runs[0];
  validate(
    runs.length === 1 &&
      run.id === id &&
      run.path === store &&
      run.conclusion === "success" &&
      (run.run_attempt === 1 || (run.run_attempt === 2 && recheckRun === id)),
  );

  // The approval is tied to one failed run. Never combine evidence from two attempts.
  if (run.run_attempt === 2) {
    const first: PushRun = await api("actions/runs/" + id + "/attempts/1");
    verifyPush(first, head, branch);
    validate(
      first.id === id &&
        first.run_attempt === 1 &&
        first.path === store &&
        first.conclusion === "failure",
    );
    const previous = await api(attemptJobsPath(id, 1));
    validate(previous.total_count === names.length);
    verifyJobs(previous.jobs, id, head, "failed");
  }
  const jobs = await api(attemptJobsPath(id, run.run_attempt));
  validate(jobs.total_count === names.length);
  verifyJobs(jobs.jobs, id, head, run.run_attempt === 2 ? "recheck" : "initial");
  const url = actionsRunUrl(repo, { id });
  validate(url);
  if (run.run_attempt === 1) return url;

  // The second attempt must still be current after reading both sets of jobs.
  const latest = await pushRuns(api, head, branch);
  validate(
    latest.length === 1 &&
      latest[0].id === id &&
      latest[0].path === store &&
      latest[0].run_attempt === 2 &&
      latest[0].conclusion === "success",
  );
  return url + "/attempts/2";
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
  const pr = await api("pulls/" + q.pr);
  validate(
    samePull(x, pr) &&
      pr.merged === true &&
      pr.state === "closed" &&
      pr.merge_commit_sha === merge &&
      pr.base.repo.private === true &&
      pr.head.repo.private === true,
  );
  const branch = await sourceBranch(api, q);
  const ref = await api("branches/" + branch);
  validate(
    ref.commit.sha === head &&
      ref.commit.parents.length === 1 &&
      ref.commit.parents[0].sha === merge,
  );
  const source = await api("contents/" + store + "?ref=" + head);
  validate(
    approvedWorkflow(Buffer.from(source.content, "base64").toString(), branch, merge, q.main),
  );
  const ciUrl = await verifyProductionRun(api, id, head, branch, q.recheckRun);
  // A hosted retry during verification invalidates the old pair of attempts.
  validate((await sourceBranch(api, q)) === branch);
  const main = (await api("branches/main")).commit;
  validate(main.sha === merge && mergeOf(main, q.main, q.sha));
  db.transaction(() => {
    validate(
      JSON.stringify(current()) === JSON.stringify(q) &&
        JSON.stringify(r.listRecentPerRepo([repo], 1)[0]) === original &&
        !r.listActive([repo]).length,
    );
    x.ciUrl = ciUrl;
    r.save(x, "done", "PC · Store checks y Post-deploy smoke pasaron en el commit publicado.");
  }).immediate();
}

if (import.meta.main) {
  const [merge, head, id] = process.argv.slice(2);
  const db = openDatabase((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
    create: false,
    readwrite: true,
  });
  try {
    await complete(
      db,
      (process.env.ENABLED_REPOS ?? "").split(","),
      (process.env.RELEASE_REPOS ?? "").split(","),
      merge,
      head,
      Number(id),
    );
  } finally {
    db.close();
  }
}
