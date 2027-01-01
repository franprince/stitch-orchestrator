import { checks, inferredCI, workflows } from "./ci-config";
import { GITHUB_OWNER } from "./config";
import type { API } from "./github";
import { configureCI, controlProject, projectProfile } from "./project-profiles";
import { builtins, fullName, type Pull, type Repo, slug, targets } from "./queue";
import { reservedReviewName } from "./review/contract";

type Env = Record<string, string | undefined>;

export function projectName(raw: string) {
  const trimmed = raw.trim();
  const prefix = GITHUB_OWNER + "/";
  const github = "https://github.com/";
  const path = trimmed.startsWith(github) ? trimmed.slice(github.length) : trimmed;
  if (trimmed.startsWith(github) && !path.startsWith(prefix))
    throw Error("Nombre de proyecto no válido");
  const name = (path.startsWith(prefix) ? path.slice(prefix.length) : path).replace(/\/$/, "");
  if (
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(name) ||
    reservedReviewName(name) ||
    name in Object.prototype ||
    name === controlProject
  )
    throw Error("Nombre de proyecto no válido");
  return Object.keys(builtins).find((r) => slug(r) === name) ?? name;
}

export function register(raw: string, env: Env = process.env) {
  const repo = projectName(raw);
  const { workflow, jobs, inferred } = configureCI(repo, env);
  targets[repo] = "develop";
  if (inferred) inferredCI.add(repo);
  else inferredCI.delete(repo);
  workflows[repo] = workflow;
  checks[repo] = jobs;
  return repo;
}

export { routinesReady } from "./review/manual";
export const singleLabel = "stitch-ci";
const singleGuard =
  "!startsWith(github.head_ref, 'stitch/') || (github.event.action == 'labeled' " +
  "&& github.event.label.name == '" +
  singleLabel +
  "' && github.base_ref == 'develop' " +
  "&& github.event.pull_request.head.repo.full_name == github.repository)";
const verifyName =
  "$" +
  "{{ startsWith(github.head_ref, 'stitch/') && github.event.label.name != 'stitch-ci' && 'Await integration' || 'Verify' }}";

const pcGuard = singleGuard.replace(
  "github.event.label.name == 'stitch-ci'",
  "(github.event.label.name == 'stitch-ci' || (github.event.label.name == 'stitch-ci-pc' && github.event.repository.private == true && github.actor == github.repository_owner))",
);
const pcVerifyName = verifyName.replace(
  "!= 'stitch-ci'",
  "!= 'stitch-ci' && github.event.label.name != 'stitch-ci-pc'",
);
// The release route keeps the ordinary label on develop. Match the
// complete expression, including both restrictions on the PC-only route.
const releaseGuard = [
  "(github.event.action != 'labeled' && !startsWith(github.head_ref, 'stitch/')) || (github.event.action == 'labeled'",
  "&& github.event.pull_request.head.repo.full_name == github.repository",
  "&& ((github.event.label.name == 'stitch-ci' && github.base_ref == 'develop')",
  "|| (github.event.label.name == 'stitch-ci-pc' && github.event.repository.private == true",
  "&& github.actor == github.repository_owner",
  "&& (github.base_ref == 'develop'",
  "|| (github.base_ref == 'main' && startsWith(github.head_ref, 'release/'))))))",
].join(" ");

// The private job runs the full suite. On public repositories the app job
// keeps the same required name and the container job also has to pass.
const matrixName = `\${{ matrix.script == 'test:containers' && 'Deployment containers' || 'verify' }}`;
const matrixScripts = `\${{ fromJSON(github.event.repository.private && '["ci"]' || '["ci:app","test:containers"]') }}`;

// Accept the explicit PR guards used in the projects, never evaluate Actions expressions.
export function inspectWorkflow(text: string, required?: string[]) {
  const config = Bun.YAML.parse(text) as any;
  const events = config?.on;
  if (!events) throw Error("CI sin eventos");
  const has = (e: string) =>
    typeof events === "string"
      ? events === e
      : Array.isArray(events)
        ? events.includes(e)
        : Object.hasOwn(events, e);
  if (has("pull_request_target")) throw Error("Inspeccionar pull_request_target");
  const trigger = events.pull_request;
  const branches = trigger?.branches;
  if (
    !has("pull_request") ||
    (Array.isArray(branches) &&
      branches.length &&
      branches.every((b: string) => ["main", "master"].includes(b)))
  ) {
    if (required) throw Error("Falta CI para PRs a develop");
    return;
  }
  const labeled =
    Array.isArray(trigger?.types) &&
    trigger.types.length === 4 &&
    ["opened", "synchronize", "reopened", "labeled"].every((t) => trigger.types.includes(t));
  if (
    required &&
    (!Array.isArray(branches) ||
      !branches.includes("develop") ||
      trigger.paths ||
      trigger["paths-ignore"] ||
      (trigger.types && !labeled))
  )
    throw Error("CI incompleto para develop");
  const jobs = Object.entries(config.jobs || {});
  const names: string[] = [];
  for (const [id, job] of jobs as [string, any][]) {
    const cond = String(job.if || "")
      .trim()
      .replace(/\s*\n\s*/g, " ")
      .replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
    if (/^github\.event_name\s*==\s*'push'(?:\s*&&[^|]+)?$/.test(cond)) continue;
    // Some projects skip unrelated label events before evaluating the Stitch gate.
    const guard = cond.replace(
      "(github.event.action != 'labeled' && !startsWith(github.head_ref, 'stitch/')) ||",
      "!startsWith(github.head_ref, 'stitch/') ||",
    );
    if (
      labeled
        ? guard !== singleGuard && guard !== pcGuard && cond !== releaseGuard
        : !/^!\s*startsWith\(\s*github\.head_ref\s*,\s*'stitch\/'\s*\)$/.test(cond)
    )
      throw Error("El CI debe omitir stitch/ en todos los jobs de PR");
    const matrix = job.strategy?.matrix;
    if (
      labeled &&
      guard === pcGuard &&
      id === "verify" &&
      job.name === matrixName &&
      matrix?.script === matrixScripts &&
      Object.keys(matrix).length === 1
    ) {
      names.push(id);
      continue;
    }
    names.push(
      labeled && job.name === (guard === pcGuard ? pcVerifyName : verifyName)
        ? "Verify"
        : (job.name ?? id),
    );
  }
  if (required?.some((job) => !names.includes(job))) throw Error("Los jobs de CI no coinciden");
  return labeled;
}

// Detect the capability on the pinned, trusted base. Older projects keep
// their integration PR until their own workflow supports the label event.
export async function singlePRWorkflow(api: API, repo: Repo, base: string) {
  const file = await api("contents/.github/workflows/" + workflows[repo] + "?ref=" + base);
  if (file.encoding !== "base64" || !file.content) return "invalid";
  const text = Buffer.from(file.content, "base64").toString();
  if (!text.includes(singleLabel)) return "legacy";
  try {
    return inspectWorkflow(text, checks[repo]) ? "direct" : "invalid";
  } catch {
    return "invalid";
  }
}

async function verifyCI(api: API, repo: string, ref: string) {
  const file = workflows[repo]!;
  const dir = ".github/workflows";
  const list = await api("contents/" + dir + "?ref=" + ref);
  if (!Array.isArray(list) || list.length >= 1000 || !list.some((f) => f.name === file))
    throw Error("Falta el workflow configurado");
  for (const f of list.filter((f) => /\.ya?ml$/i.test(f.name))) {
    if (!/^[\w.-]+$/.test(f.name) || f.type !== "file") throw Error("Workflow no válido");
    const result = await api("contents/" + dir + "/" + f.name + "?ref=" + ref);
    if (result.encoding !== "base64" || !result.content) throw Error("No se pudo leer el workflow");
    try {
      inspectWorkflow(
        Buffer.from(result.content, "base64").toString(),
        f.name === file ? checks[repo] : undefined,
      );
    } catch (e) {
      throw Error(
        e instanceof Error &&
          e.message.length < 90 &&
          /^(CI |Falta |Los jobs|El CI |Inspeccionar )/.test(e.message)
          ? e.message
          : "Revisar YAML de CI",
      );
    }
  }
  if ((await api("actions/workflows/" + file)).state !== "active")
    throw Error("Workflow de CI inactivo");
}

const ownStitch = (r: Repo, p: Pull & { state?: string }) =>
  p.state === "open" &&
  p.base.ref === "main" &&
  p.head.repo?.full_name === fullName(r) &&
  p.head.ref.startsWith("stitch/") &&
  Number.isSafeInteger(p.number) &&
  /^[a-f0-9]{40}$/.test(p.head.sha);

export async function retarget(r: Repo, api: API) {
  const sources = new Map<number, Pull>();
  // Collect the full result before mutating the paginated query.
  for (let page = 1; ; page++) {
    const rows = await api("pulls?state=open&base=main&per_page=100&page=" + page);
    if (!Array.isArray(rows)) throw Error("Respuesta de PRs inválida");
    for (const p of rows) if (ownStitch(r, p)) sources.set(p.number, p);
    if (rows.length < 100) break;
  }
  const moved: number[] = [];
  for (const p of sources.values()) {
    const path = "pulls/" + p.number;
    const current = await api(path);
    if (
      !ownStitch(r, current) ||
      p.head.sha !== current.head.sha ||
      p.head.ref !== current.head.ref ||
      p.number !== current.number
    )
      continue;
    const updated = await api(path, "PATCH", { base: "develop" });
    if (updated.base.ref !== "develop" || updated.head.sha !== p.head.sha)
      throw Error("Verificar cambio de base del PR");
    moved.push(p.number);
  }
  return moved;
}

export async function prepareRepository(repo: Repo, api: API) {
  if (projectProfile(repo).preparation === "verified" || !Object.hasOwn(targets, repo))
    throw Error("Se requiere un proyecto nuevo");
  const info = await api("");
  if (
    info.full_name !== fullName(repo) ||
    info.fork ||
    info.archived ||
    info.disabled ||
    !["main", "develop"].includes(info.default_branch)
  )
    throw Error("Verificar propietario, estado y rama inicial");
  const main = (await api("branches/main")).commit.sha;
  const refs = await api("git/matching-refs/heads/develop");
  const dev = refs.find((ref: any) => ref.ref === "refs/heads/develop");
  const sha = dev ? dev.object.sha : main;
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("SHA inválido");
  await verifyCI(api, repo, sha);
  if (!dev) await api("git/refs", "POST", { ref: "refs/heads/develop", sha });
  if ((await api("branches/develop")).commit.sha !== sha)
    throw Error("Cambió develop durante el alta");
  if (info.default_branch !== "develop") {
    try {
      const result = await api("", "PATCH", { default_branch: "develop" });
      if (result.default_branch !== "develop") throw Error();
    } catch {
      throw Error("Completar el cambio de rama con bun run onboard " + repo);
    }
  }
  return retarget(repo, api);
}
