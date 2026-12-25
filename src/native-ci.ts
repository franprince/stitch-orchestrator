import { createHash } from "node:crypto";
import { matchesRunPR } from "./ci-config";
import { createLimiter, mapWithConcurrency } from "./concurrency";
import type { Dependency } from "./dependency-review";
import type { API } from "./github";
import { type NativeFlow, type PCRequest, refusedJobs } from "./pc-ci";
import { fullName } from "./queue";

// SHA-256 of the exact runs-on expressions emitted by tools/pc-ci/native.py.
// Pin the routing policy only. Project jobs and steps stay in the base workflow.
const selectors = new Set([
  "65877035f41515e8714eaf03fffa1e42882a63c7e912d1e107df5a4655a2e4c6",
  "71e3224325087a57473236e597b264fbd7c2fb254ab9ddefcf441d5fa8cdde9c",
]);
const path = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
const pending = new Set(["pending", "queued", "waiting", "in_progress", "requested"]);
const ciReadConcurrency = 8;

export type WorkflowDefinition = {
  routed: boolean;
  names: string[];
  ignored: Set<string>;
  dependent: Set<string>;
};

export type NativeCIMemo = {
  definitions: Map<string, Promise<WorkflowDefinition | undefined>>;
  runJobs: Map<string, Promise<any>>;
  limit: <T>(fn: () => Promise<T>) => Promise<T>;
};

export function createNativeCIMemo(concurrency = ciReadConcurrency): NativeCIMemo {
  return {
    definitions: new Map(),
    runJobs: new Map(),
    limit: createLimiter(concurrency),
  };
}

export function runJobsKey(runId: number, attempt: number) {
  return `${runId}:${attempt}`;
}

export function fetchRunJobs(
  api: API,
  runId: number,
  attempt: number,
  jobsPath: string,
  memo?: NativeCIMemo,
): Promise<any> {
  const read = () => (memo ? memo.limit(() => api(jobsPath)) : api(jobsPath));
  if (!memo) return read();
  const key = runJobsKey(runId, attempt);
  let cached = memo.runJobs.get(key);
  if (!cached) {
    cached = read();
    cached.catch(() => {
      if (memo.runJobs.get(key) === cached) memo.runJobs.delete(key);
    });
    memo.runJobs.set(key, cached);
  }
  return cached;
}

async function loadDefinition(
  api: API,
  x: Dependency,
  workflow: string,
  limit?: NativeCIMemo["limit"],
): Promise<WorkflowDefinition | undefined> {
  const prefix = "contents/" + workflow + "?ref=";
  const read = (ref: string) => (limit ? limit(() => api(prefix + ref)) : api(prefix + ref));
  const [sourceResult, headResult] = await Promise.allSettled([read(x.base), read(x.head)]);
  if (sourceResult.status === "rejected") throw sourceResult.reason;
  const source = sourceResult.value;
  if (
    source?.type !== "file" ||
    source.encoding !== "base64" ||
    !source.sha ||
    !source.content ||
    source.content.length > 200000
  )
    return;
  if (headResult.status === "rejected") throw headResult.reason;
  const head = headResult.value;
  if (head?.type !== "file" || source.sha !== head.sha) return;
  const config = Bun.YAML.parse(Buffer.from(source.content, "base64").toString()) as any;
  if (
    !config?.jobs ||
    !config.on ||
    typeof config.on !== "object" ||
    Object.hasOwn(config.on, "pull_request_target")
  )
    return;
  const names: string[] = [],
    ignored = new Set<string>(),
    dependent = new Set<string>();
  let routed =
    Array.isArray(config.on.pull_request?.types) &&
    config.on.pull_request.types.includes("labeled");
  for (const [id, job] of Object.entries(config.jobs) as [string, any][]) {
    const name = job.name ?? id;
    const condition = String(job.if ?? "")
      .trim()
      .replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
    if (
      /^github\.event_name\s*==\s*'push'(?:\s*&&\s*github\.ref\s*==\s*'refs\/heads\/[\w./-]+')?$/.test(
        condition,
      )
    ) {
      ignored.add(name);
      continue;
    }
    if (
      typeof name !== "string" ||
      job.environment ||
      job.uses ||
      !Array.isArray(job.steps) ||
      !job.steps.length
    )
      return;
    // The host independently reconstructs the exact selector and matrix. Never
    // evaluate Actions expressions in the worker or trust a matching job name.
    const runner = job["runs-on"];
    if (
      typeof runner !== "string" ||
      !selectors.has(createHash("sha256").update(runner).digest("hex"))
    )
      routed = false;
    if (job.needs && !job.strategy?.matrix) dependent.add(name);
    if (!job.strategy?.matrix && !name.includes("$")) names.push(name);
  }
  return { routed, names, ignored, dependent };
}

export function definition(
  api: API,
  x: Dependency,
  workflow: string,
  memo?: NativeCIMemo,
): Promise<WorkflowDefinition | undefined> {
  if (!path.test(workflow)) return Promise.resolve(undefined);
  if (!memo) return loadDefinition(api, x, workflow);
  let cached = memo.definitions.get(workflow);
  if (!cached) {
    cached = loadDefinition(api, x, workflow, memo.limit);
    cached.catch(() => {
      if (memo.definitions.get(workflow) === cached) memo.definitions.delete(workflow);
    });
    memo.definitions.set(workflow, cached);
  }
  return cached;
}

export async function pushOnly(
  api: API,
  x: Dependency,
  workflow: string,
  job: string,
  memo?: NativeCIMemo,
) {
  return (await definition(api, x, workflow, memo))?.ignored.has(job) === true;
}

// A label triggers all eligible workflows. Keep their original attempts together
// across polls, including while one runner finishes before the others start.
export async function nativeRequest(
  api: API,
  x: Dependency,
  runs: any[],
  required: Map<string, readonly string[]>,
  previous?: PCRequest,
  memo?: NativeCIMemo,
): Promise<PCRequest | undefined> {
  if (
    !runs.length ||
    runs.length > 12 ||
    !runs.every(
      (r) =>
        path.test(r.path) &&
        Number.isSafeInteger(r.id) &&
        r.id > 0 &&
        Number.isSafeInteger(r.run_attempt) &&
        r.run_attempt > 0 &&
        r.head_repository?.private === true &&
        r.head_repository.full_name === fullName(x.repo) &&
        r.event === "pull_request" &&
        r.head_branch === x.branch &&
        r.head_sha === x.head &&
        matchesRunPR(r, x.pr, x.base, x.head),
    )
  )
    return;
  if (
    previous?.custom &&
    (runs.some((r) => pending.has(r.status)) ||
      (runs.some((r) =>
        previous.custom?.some(
          (f) => f.workflow === r.path && f.run === r.id && f.attempt === r.run_attempt,
        ),
      ) &&
        runs.some((r) => previous.custom?.some((f) => f.workflow === r.path && r.id > f.run))))
  ) {
    const saved = previous.custom;
    if (
      runs.length === saved.length &&
      runs.every((r) =>
        saved.some(
          (f) =>
            r.path === f.workflow &&
            ((r.id === f.run && r.run_attempt === f.attempt) ||
              (r.id > f.run && r.run_attempt === 1 && r.actor?.login === "franprince")),
        ),
      )
    )
      return {
        run: previous.run,
        attempt: previous.attempt,
        checkIds: previous.checkIds,
        custom: saved,
      };
    return;
  }
  if (!runs.every((r) => r.status === "completed" && r.conclusion === "failure")) return;
  const cache = memo ?? createNativeCIMemo();
  const jobResults = await mapWithConcurrency(runs, ciReadConcurrency, (run) =>
    Promise.resolve()
      .then(() =>
        fetchRunJobs(
          api,
          run.id,
          run.run_attempt,
          "actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100",
          cache,
        ),
      )
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
  );
  let defCount = 0;
  for (const settled of jobResults) {
    if (!settled.ok) break;
    const result = settled.value;
    if (
      !Array.isArray(result?.jobs) ||
      result.total_count !== result.jobs.length ||
      !result.jobs.some((j: any) => j.conclusion === "failure" && j.runner_id === 0)
    )
      break;
    defCount++;
  }
  const specResults = await mapWithConcurrency(runs.slice(0, defCount), ciReadConcurrency, (run) =>
    Promise.resolve()
      .then(() => definition(api, x, run.path, cache))
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
  );
  const custom: NativeFlow[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    const settledJob = jobResults[i];
    if (!settledJob.ok) throw settledJob.error;
    const result = settledJob.value;
    if (
      !Array.isArray(result?.jobs) ||
      result.total_count !== result.jobs.length ||
      !result.jobs.some((j: any) => j.conclusion === "failure" && j.runner_id === 0)
    )
      return;
    const settledSpec = specResults[i];
    if (!settledSpec.ok) throw settledSpec.error;
    const spec = settledSpec.value;
    if (!spec?.routed) return;
    const jobs: string[] = [];
    for (const j of result.jobs) {
      if (
        j.status !== "completed" ||
        j.run_id !== run.id ||
        j.run_attempt !== run.run_attempt ||
        j.head_sha !== x.head
      )
        return;
      if (spec.ignored.has(j.name) && j.conclusion === "skipped") continue;
      if (
        typeof j.name !== "string" ||
        !j.name ||
        j.name === "Await integration" ||
        j.name.length > 200 ||
        jobs.includes(j.name)
      )
        return;
      jobs.push(j.name);
    }
    if (
      !jobs.length ||
      jobs.length > 64 ||
      [...spec.names, ...(required.get(run.path) ?? [])].some((name) => !jobs.includes(name))
    )
      return;
    // A dependent job never starts after billing rejects its prerequisite.
    // Keep it mandatory on the new run, even though it has no billing annotation.
    const attempted = jobs.filter(
      (name) =>
        !spec.dependent.has(name) ||
        !result.jobs.some((j: any) => j.name === name && j.conclusion === "skipped"),
    );
    const pc = refusedJobs(result, x.repo, x.head, run, attempted);
    if (!pc) return;
    custom.push({ ...pc, workflow: run.path, jobs: jobs.sort() });
  }
  custom.sort((a, b) => a.workflow.localeCompare(b.workflow));
  const { run, attempt, checkIds } = custom[0];
  return { run, attempt, checkIds, custom };
}

export function needsNativeDefinition(
  run: any,
  jobs: any[],
  prior?: PCRequest,
): "yes" | "no" | "reject" {
  const saved = prior?.custom?.find((f) => f.workflow === run.path);
  if (!jobs.some((j) => j?.labels?.some((v: string) => v.startsWith("stitch-pc-"))))
    return saved ? "reject" : "no";
  if (
    run.run_attempt !== 1 ||
    run.actor?.login !== "franprince" ||
    run.head_repository?.private !== true ||
    (saved && saved.run >= run.id)
  )
    return "reject";
  return "yes";
}

export async function nativeResult(
  api: API,
  x: Dependency,
  run: any,
  jobs: any[],
  prior?: PCRequest,
  memo?: NativeCIMemo,
) {
  const check = needsNativeDefinition(run, jobs, prior);
  if (check === "no") return true;
  if (check === "reject") return false;
  const label = "stitch-pc-" + run.id;
  const saved = prior?.custom?.find((f) => f.workflow === run.path);
  const spec = await definition(api, x, run.path, memo);
  if (!spec?.routed) return false;
  const actual = jobs.filter((j) => !(j.conclusion === "skipped" && spec.ignored.has(j.name)));
  const names = new Set(actual.map((j) => j.name));
  if (!actual.length || names.size !== actual.length || spec.names.some((n) => !names.has(n)))
    return false;
  if (saved && (names.size !== saved.jobs.length || saved.jobs.some((n) => !names.has(n))))
    return false;
  if (!saved && run.conclusion === "success") return false;
  return actual.every(
    (j) =>
      j.labels?.length === 1 &&
      j.labels[0] === label &&
      (j.conclusion === "failure" ||
        j.steps?.some(
          (s: { name: string; conclusion: string }) =>
            s.conclusion === "success" &&
            s.name &&
            !["Set up job", "Complete job"].includes(s.name) &&
            !s.name.startsWith("Post "),
        )),
  );
}
