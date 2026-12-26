import { workflows } from "./ci-config";
import type { FailedJob, RetryCursor } from "./dependency-ci";
import { type DependencyFile, failureKey } from "./dependency-diagnosis";
import { type Dependency, diagnosisFor, subject } from "./dependency-review";
import type { API } from "./github";
import { fingerprint, type LoopEffects } from "./loop-effects";
import { managedWorkflow } from "./managed-ci";
import { singlePRWorkflow } from "./onboard";
import { prepareLabel, requestCI } from "./original-pr";

type Evidence = { signature: string; transient: boolean; proof: string };
// Download and screen failed step logs once per attempt. No raw logs,
// patches or generated file contents are persisted. Re-read before acting.
export async function observeFailure(
  api: API,
  effects: LoopEffects,
  x: Dependency,
  patch: string,
  files: DependencyFile[],
  jobs: FailedJob[],
) {
  const attempt = failureKey(x, patch, jobs);
  const key = subject(x);
  const kind = "dependency-evidence";
  let cached = effects.receipt(x.repo, kind, key, attempt);
  let evidence: Awaited<ReturnType<typeof diagnosisFor>> | undefined;
  if (!cached) {
    evidence = await diagnosisFor(api, effects, x, files, jobs);
    const { signature, transient, proof } = evidence;
    await effects.once(x.repo, kind, key, attempt, async () =>
      JSON.stringify({ signature, transient, proof }),
    );
    cached = effects.receipt(x.repo, kind, key, attempt);
  }
  if (!cached?.result) throw Error("Missing diagnostic evidence");
  const { signature, transient, proof }: Evidence = JSON.parse(cached.result);
  const revision = effects.receipt(x.repo, "dependency-diagnosis", key, attempt)
    ? attempt
    : fingerprint(x.base, x.head, x.branch, patch, signature);
  return { attempt, revision, signature, proof, transient, created: cached.created, evidence };
}

const revisionFor = (x: Dependency, n: number) => fingerprint(x.base, x.head, x.branch, n);
export function retryFloor(effects: LoopEffects, x: Dependency) {
  const cursors: RetryCursor[] = [];
  for (const n of [1, 2]) {
    const r = effects.receipt(x.repo, "dependency-retry", subject(x), revisionFor(x, n));
    if (r?.result)
      for (const job of JSON.parse(r.result) as Omit<RetryCursor, "created">[])
        cursors.push({ ...job, created: r.created });
  }
  return cursors;
}

async function supportsLabel(api: API, x: Dependency, jobs: FailedJob[]) {
  if (Object.hasOwn(workflows, x.repo) && !jobs.every((j) => j.workflow === managedWorkflow))
    return (
      jobs.every((j) => j.workflow === ".github/workflows/" + workflows[x.repo]) &&
      (await singlePRWorkflow(api, x.repo, x.base)) === "direct"
    );
  // Stitch itself and imports must declare labeled PR events at the trusted base.
  for (const path of new Set(jobs.map((j) => j.workflow))) {
    const file = await api("contents/" + path + "?ref=" + x.base);
    if (file.encoding !== "base64" || !file.content) return false;
    const flow = Bun.YAML.parse(Buffer.from(file.content, "base64").toString()) as {
      on?: { pull_request?: { types?: string[] }; pull_request_target?: unknown };
    };
    const types = flow?.on?.pull_request?.types;
    if (
      !Array.isArray(types) ||
      !types.includes("labeled") ||
      Object.hasOwn(flow.on ?? {}, "pull_request_target")
    )
      return false;
  }
  return true;
}

// Request fresh hosted CI. The worker cannot select a runner. If GitHub
// refuses to start it, the PC must independently prove billing again.
export async function retryDependency(
  api: API,
  effects: LoopEffects,
  x: Dependency,
  jobs: FailedJob[],
  seen: { created: number; transient: boolean },
  verify: () => Promise<{ number: number; labels: { name: string }[] } | undefined>,
  fresh: () => Promise<unknown> = verify,
): Promise<
  | { state: "waiting" }
  | { state: "unresolved"; reason: "retry_exhausted" | "ci_failed" | "pr_or_base_changed" }
> {
  const key = subject(x);
  const first = effects.receipt(x.repo, "dependency-retry", key, revisionFor(x, 1));
  const n = first ? 2 : 1;
  const revision = revisionFor(x, n);
  if ((first && !seen.transient) || effects.receipt(x.repo, "dependency-retry", key, revision))
    return { state: "unresolved", reason: "retry_exhausted" };
  if (Date.now() - seen.created < (first ? 5 : 1) * 60_000) return { state: "waiting" };
  if (!(await supportsLabel(api, x, jobs))) return { state: "unresolved", reason: "ci_failed" };
  const live = await verify();
  if (!live) return { state: "unresolved", reason: "pr_or_base_changed" };
  // Reserve the previous run IDs before changing labels. A lost response
  // cannot replay a POST or allow the prior checks to count as fresh.
  let reserved = false;
  await effects.once(x.repo, "dependency-retry", key, revision, async () => {
    reserved = true;
    return JSON.stringify(jobs.map(({ workflow, run, attempt }) => ({ workflow, run, attempt })));
  });
  if (reserved)
    await effects.once(x.repo, "dependency-dispatch", key, revision, async () => {
      await prepareLabel(api, live);
      if (!(await fresh()) || !(await requestCI(api, x.pr))) throw Error("Unconfirmed CI retry");
      return "stitch-ci";
    });
  return { state: "waiting" };
}
