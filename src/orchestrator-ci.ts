import { matchesRunPR } from "./ci-config";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import { fullName } from "./queue";
import { oid } from "./review-patch";

const required = [
  ["ci.yml", "Verify"],
  ["container-release.yml", "Build and smoke test container"],
] as const;

const runList = (head: string) =>
  "actions/runs?event=pull_request&head_sha=" + head + "&per_page=100";

// A green rollup can include skipped jobs. Require the actual jobs of the
// latest matching PR run in each workflow, even when GitHub reports clean.
export async function orchestratorCI(
  api: API,
  num: number,
  head: string,
  base: string,
  branch: string,
) {
  if (!oid.test(base) || !oid.test(head)) return "ci_failed";
  const runs = await api(runList(head));
  if (!Array.isArray(runs?.workflow_runs) || runs.total_count !== runs.workflow_runs.length)
    return "ci_failed";
  for (const [workflow, name] of required) {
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
    const response = await api("actions/runs/" + run.id + "/jobs?per_page=100");
    if (!Array.isArray(response?.jobs) || response.jobs.length !== response.total_count)
      return "ci_failed";
    const jobs = response.jobs.filter((j: { name?: string }) => j.name === name);
    if (
      jobs.length !== 1 ||
      jobs[0].run_id !== run.id ||
      jobs[0].head_sha !== head ||
      jobs[0].status !== "completed" ||
      jobs[0].conclusion !== "success"
    )
      return "ci_failed";
  }
  return "passed";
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
