import { matchesRunPR, prRunsPath, runJobsPath } from "./ci-config";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import type { loopFallback } from "./managed-ci";
import { nativeRequest, nativeResult } from "./native-ci";
import { fullName } from "./queue";
import { oid } from "./review-patch";

export const orchestratorJobs = [
  ["ci.yml", "Verify"],
  ["container-release.yml", "Build and smoke test container"],
] as const;

// A green rollup can include skipped jobs. Require the actual jobs of the
// latest matching PR run in each workflow, even when GitHub reports clean.
export async function orchestratorCI(
  api: API,
  num: number,
  head: string,
  base: string,
  branch: string,
  fallback?: ReturnType<typeof loopFallback>,
) {
  if (!oid.test(base) || !oid.test(head)) return "ci_failed";
  const runs = await api(prRunsPath(head));
  if (!Array.isArray(runs?.workflow_runs) || runs.total_count !== runs.workflow_runs.length)
    return "ci_failed";
  const x = { repo: ownRepo, pr: num, head, base, branch };
  if (fallback && runs.workflow_runs.some((r: any) => r.head_repository?.private === true)) {
    const required = new Map<string, string[]>(
      orchestratorJobs.map(([file, name]) => [".github/workflows/" + file, [name]]),
    );
    const current = new Map<string, any>();
    for (const r of runs.workflow_runs)
      if (r.id > (current.get(r.path)?.id ?? 0)) current.set(r.path, r);
    if (current.size !== required.size || [...required.keys()].some((k) => !current.has(k)))
      return "ci_failed";
    const pc = await nativeRequest(api, x, [...current.values()], required, fallback.previous);
    fallback.save(pc);
    if (pc) return "checking";
  }
  const targets: { run: any; name: string }[] = [];
  for (const [workflow, name] of orchestratorJobs) {
    const run = runs.workflow_runs
      .filter((r: { path?: string }) => r.path === ".github/workflows/" + workflow)
      .sort((a: { id: number }, b: { id: number }) => b.id - a.id)[0];
    if (
      !Number.isSafeInteger(run?.id) ||
      run.id < 1 ||
      run.event !== "pull_request" ||
      run.head_repository?.full_name !== fullName(ownRepo) ||
      run.head_sha !== head ||
      run.head_branch !== branch ||
      !matchesRunPR(run, num, base, head)
    )
      return "ci_failed";
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(run.status))
      return "checking";
    if (run.status !== "completed" || run.conclusion !== "success") return "ci_failed";
    targets.push({ run, name });
  }
  const results = await Promise.all(
    targets.map(async ({ run, name }) => {
      const response = await api(runJobsPath(run.id));
      if (!Array.isArray(response?.jobs) || response.jobs.length !== response.total_count)
        return false;
      if (!(await nativeResult(api, x, run, response.jobs, fallback?.previous))) return false;
      const jobs = response.jobs.filter((j: { name?: string }) => j.name === name);
      return (
        jobs.length === 1 &&
        jobs[0].run_id === run.id &&
        jobs[0].head_sha === head &&
        jobs[0].status === "completed" &&
        jobs[0].conclusion === "success"
      );
    }),
  );
  return results.every(Boolean) ? "passed" : "ci_failed";
}

// Several browser scripts share global declarations. Compare both pinned
// configs in full so a PR cannot also weaken the CI checks that gate it.
export async function onlyBrowserGlobals(api: API, base: string, head: string) {
  if (!oid.test(base) || !oid.test(head)) return false;
  const read = async (sha: string) => {
    const file = await api("contents/biome.json?ref=" + sha);
    if (file.type !== "file" || file.encoding !== "base64" || !file.content)
      throw Error("Invalid config");
    const config = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
    for (const override of config.overrides) {
      if (override.includes?.length !== 1 || !/^src\/ui\/[\w-]+\.js$/.test(override.includes[0]))
        continue;
      const names = override.javascript?.globals;
      if (
        Array.isArray(names) &&
        names.every((n) => typeof n === "string" && /^[$A-Z_a-z][$\w]*$/.test(n))
      )
        delete override.javascript.globals;
    }
    return JSON.stringify(config);
  };
  const [before, after] = await Promise.all([read(base), read(head)]);
  return before === after;
}
