import config from "./project-profiles.json";

export const controlProject = config.control;
export const deploymentProjects = config.deployments;
type Release = { description: string } & (
  | { kind: "jobs"; jobs: string[] }
  | { kind: "semantic" | "smoke"; files: string[] }
);
type Profile = {
  gate: "actions" | "checks";
  fallback: "pinned" | "discover";
  preparation: "verify" | "verified";
  jobs: string[];
  workflow: string;
  release?: Release;
  releaseRunner?: boolean;
  verificationName?: string;
  slug?: string;
  aliases?: string[];
};
function profile(value: (typeof config.projects)[keyof typeof config.projects]): Profile {
  const { gate, release, fallback, preparation } = value;
  if (fallback !== "pinned" && fallback !== "discover") throw Error("Invalid fallback strategy");
  if (preparation !== "verified" && preparation !== "verify")
    throw Error("Invalid project enrollment");
  if (gate !== "actions" && gate !== "checks") throw Error("Invalid CI gate");
  const { kind, description } = release;
  if (kind === "jobs" && "jobs" in release)
    return {
      ...value,
      gate,
      fallback,
      preparation,
      release: { description, kind, jobs: release.jobs },
    };
  if ((kind === "semantic" || kind === "smoke") && "files" in release)
    return {
      ...value,
      gate,
      fallback,
      preparation,
      release: { description, kind, files: release.files },
    };
  throw Error("Invalid release profile");
}

export const presets = new Map(
  Object.entries(config.projects).map(([key, value]) => [key, profile(value)]),
);
const registered = new Map<string, Profile>();
const defaults: Profile = {
  fallback: "discover",
  preparation: "verify",
  gate: "actions",
  jobs: ["Verify"],
  workflow: "ci.yml",
};
export function projectProfile(repo: string): Readonly<Profile> {
  return registered.get(repo) ?? presets.get(repo) ?? defaults;
}
export function resolveCI(repo: string, env: Record<string, string | undefined>) {
  const prefix = repo.toUpperCase().replaceAll("-", "_") + "_CI_";
  const base = presets.get(repo) ?? defaults;
  const gate = env[prefix + "GATE"] ?? base.gate;
  const workflow = env[prefix + "WORKFLOW"] ?? base.workflow;
  const jobs = env[prefix + "JOBS"]?.split(",").map((n) => n.trim()) ?? base.jobs;
  if (
    (gate !== "actions" && gate !== "checks") ||
    !/^[-\w]+\.ya?ml$/.test(workflow) ||
    jobs.some((j) => !j || j.length > 128)
  )
    throw Error("Configuración de CI inválida");
  const configured = { ...base, gate, workflow, jobs } satisfies Profile;
  const explicit = ["WORKFLOW", "JOBS", "GATE"].some((key) => env[prefix + key] !== undefined);
  // Configuring a gate or workflow leaves new imports on the default job.
  // Ranking needs a declared list even when merge checks use that default.
  const jobsConfigured = presets.has(repo) || env[prefix + "JOBS"] !== undefined;
  return { ...configured, explicit, inferred: !presets.has(repo) && !explicit, jobsConfigured };
}

export function configureCI(repo: string, env: Record<string, string | undefined>) {
  const configured = resolveCI(repo, env);
  registered.set(repo, configured);
  return configured;
}

// The workstation's signed retry protocol has one explicitly enrolled release
// target. Reject ambiguous configuration rather than broadening write access.
const runners = [...presets].filter(([, p]) => p.releaseRunner);
if (runners.length !== 1) throw Error("Expected one enrolled release runner");
export const releaseRunner = runners[0][0];
