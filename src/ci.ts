import { fullName, type Repo } from "./queue";
import type { API } from "./github";
export const checks: Record<Repo, string[]> = {
  "nihongo-renshuu": ["Verify"],
  "spoty-stats": ["verify"],
  "asaichi-coffee": [
    "Verify",
    "Integration tests",
    "Security audit",
    "Container image",
  ],
  "brave-video-downloader": ["Koma tests"],
};
export const workflows: Partial<Record<Repo, string>> = {
  "nihongo-renshuu": "ci.yml",
  "brave-video-downloader": "ci.yml",
  "asaichi-coffee": "checks.yml",
  "spoty-stats": "deployment-persistence.yml",
};
export type GateResult = {
  state: "waiting" | "green" | "failed" | "blocked";
  detail?: string;
  runUrl?: string;
};
export function actionsRunUrl(
  repo: Repo,
  run?: { id?: number; html_url?: string },
) {
  const prefix = "https://github.com/" + fullName(repo) + "/actions/runs/";
  if (typeof run?.html_url === "string" && run.html_url.startsWith(prefix)) {
    const suffix = run.html_url.slice(prefix.length);
    if (/^\d+(?:\/job\/\d+)?$/.test(suffix)) return run.html_url;
  }
  if (
    typeof run?.id === "number" &&
    Number.isSafeInteger(run.id) &&
    run.id > 0
  ) {
    return prefix + run.id;
  }
  return undefined;
}
export async function actionsGate(
  x: { repo: Repo; sha?: string; start: number; branch: string },
  api: API,
): Promise<GateResult> {
  const list = await api(
    "actions/runs?event=pull_request&head_sha=" + x.sha + "&per_page=100",
  );
  if (list.total_count > 100)
    return {
      state: "blocked",
      detail: "Demasiadas ejecuciones de Actions (>100).",
    };
  const workflow = workflows[x.repo];
  const matching = list.workflow_runs.filter(
    (r: any) =>
      r.event === "pull_request" &&
      r.head_sha === x.sha &&
      r.head_branch === x.branch &&
      r.path === ".github/workflows/" + workflow &&
      Date.parse(r.created_at) >= x.start - 60000,
  );
  const run = matching.sort((a: any, b: any) => b.id - a.id)[0];
  const runUrl = actionsRunUrl(x.repo, run);
  if (!run || run.status !== "completed") return { state: "waiting", runUrl };
  if (run.conclusion === "failure") {
    let failing: string[] = [];
    if (run.id) {
      try {
        const jobs = await api("actions/runs/" + run.id + "/jobs?per_page=100");
        failing = (jobs?.jobs ?? [])
          .filter((j: any) =>
            [
              "failure",
              "timed_out",
              "action_required",
              "startup_failure",
            ].includes(j.conclusion),
          )
          .map((j: any) => j.name)
          .filter((n: any) => typeof n === "string" && n);
      } catch {}
    }
    const detail = failing.length
      ? `Falló el workflow ${workflow} en ${failing.length === 1 ? "el job " + failing[0] : "los jobs " + failing.join(", ")}.`
      : `Falló el workflow ${workflow}.`;
    return { state: "failed", detail, runUrl };
  }
  if (run.conclusion !== "success")
    return {
      state: "blocked",
      detail: `El workflow ${workflow} terminó con estado ${run.conclusion || "desconocido"}.`,
      runUrl,
    };
  const jobs = await api("actions/runs/" + run.id + "/jobs?per_page=100");
  const allJobs = jobs?.jobs ?? [];
  if (!checks[x.repo].length)
    return {
      state: "blocked",
      detail: "No hay checks requeridos configurados.",
      runUrl,
    };
  const missing: string[] = [];
  for (const name of checks[x.repo]) {
    const passed = allJobs.some(
      (j: any) =>
        j.name === name && j.conclusion === "success" && j.head_sha === x.sha,
    );
    if (!passed) {
      const seen = allJobs.find(
        (j: any) => j.name === name && j.head_sha === x.sha,
      );
      missing.push(
        seen?.conclusion ? `${name} (${seen.conclusion})` : `${name} (ausente)`,
      );
    }
  }
  return missing.length
    ? {
        state: "blocked",
        detail: `Faltan checks requeridos en ${workflow}: ${missing.join(", ")}.`,
        runUrl,
      }
    : { state: "green", runUrl };
}
