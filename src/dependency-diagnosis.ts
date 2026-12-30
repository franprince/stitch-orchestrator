import { mapWithConcurrency } from "./concurrency";
import type { FailedJob } from "./dependency-ci";
import type { Dependency } from "./dependency-review";
import { sensitivePatch } from "./eligibility";
import type { API } from "./github";
import { fingerprint } from "./review/receipts";
import { oid } from "./review-patch";

export type DependencyFile = { filename: string; patch: string; sha?: string };
type Conflict = { name: string; wanted: string; available: string };
type Fix = { path: string; contents: string };
export const failureKey = (x: Dependency, patch: string, jobs: FailedJob[]) =>
  fingerprint(x.base, x.head, x.branch, patch, jobs);

// Keep CI logs local. Report a closed vocabulary of diagnostics and
// package identities, never arbitrary command output or environment values.
function diagnostics(log: string, files: DependencyFile[]) {
  const text = Bun.stripANSI(log);
  const transient =
    /ECONNRESET|ETIMEDOUT|EAI_AGAIN|temporary failure|network (?:error|timeout)|ECONNREFUSED|ENETUNREACH|socket hang up|bad gateway|gateway timeout|(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)[: ]+(?:429|502|503|504)\b|rate limit exceeded|service unavailable|failed to fetch|could not resolve host|job was not started/i.test(
      text,
    );
  const outdated =
    /frozen.lockfile.*(?:outdated|out.of.date)|lock file needs to be updated|lock file is not up to date|lockfile (?:had changes|would be modified|needs to be updated|is out of date)|ERR_PNPM_OUTDATED_LOCKFILE|package.json and package-lock.json .*in sync/i.test(
      text,
    );
  const conflicts = new Map<string, Conflict>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length - 2; i++) {
    if (!lines[i].endsWith("ERROR: unable to select packages:")) continue;
    const pkg = lines[i + 1].match(
      /\s([a-z][a-z0-9+_.-]{0,63})-(\d{1,3}\.\d{1,3})\.\d{1,5}-r\d+:$/,
    );
    const world = lines[i + 2].match(
      /\sbreaks: world\[([a-z][a-z0-9+_.-]{0,63})~(\d{1,3}\.\d{1,3})\]$/,
    );
    if (pkg && world && pkg[1] === world[1]) {
      const conflict = { name: pkg[1], wanted: world[2], available: pkg[2] };
      conflicts.set(fingerprint(conflict), conflict);
    }
  }
  // Match compiler and runtime incompatibilities only to a demonstrated
  // version change. A generic test failure cannot justify closing a PR.
  const incompatible = new Set<string>();
  for (const file of files) {
    if (!/(^|\/)package\.json$/.test(file.filename)) continue;
    const before = new Map<string, string>();
    for (const line of file.patch.split("\n")) {
      const dep = line.match(/^([+-])\s*"([@\w./-]{1,100})":\s*"[~^]?(\d+\.\d+\.\d+)",?\s*$/);
      if (!dep) continue;
      const [, sign, name, version] = dep;
      if (sign === "-") {
        before.set(name, version);
        continue;
      }
      if (!before.has(name) || before.get(name) === version) continue;
      const compiler = text.includes(
        "error TS2305: Module '\"" + name + "\"' has no exported member ",
      );
      const engine = text.includes(
        "Not compatible with your version of node/npm: " + name + "@" + version + "\n",
      );
      if (compiler || engine) incompatible.add(name);
    }
  }
  return {
    transient,
    outdated,
    conflicts: [...conflicts.values()].slice(0, 5),
    incompatible: [...incompatible].slice(0, 5),
    dependencyConflict:
      /ERESOLVE unable to resolve dependency tree|ERR_PNPM_PEER_DEP_ISSUES|unsupported engine|incompatible peer dependencies|failed to select a version for|ResolutionImpossible|version solving failed/i.test(
        text,
      ),
    testFailure: /AssertionError|[1-9]\d* failed|Tests failed/i.test(text),
  };
}

async function readFile(api: API, path: string, ref: string, expected?: string) {
  const file = await api("contents/" + path + "?ref=" + ref);
  if (
    file?.type !== "file" ||
    !oid.test(file.sha) ||
    (expected && expected !== file.sha) ||
    file.encoding !== "base64" ||
    typeof file.content !== "string" ||
    !file.content ||
    file.content.length > 350000
  )
    return;
  const bytes = Buffer.from(file.content, "base64");
  const text = bytes.toString();
  if (!Buffer.from(text).equals(bytes) || text.includes("\0")) return;
  return text;
}

type Build = {
  name?: string;
  steps?: { name?: string; uses?: string; with?: { file?: string; push?: boolean } }[];
};
// Resolve a failed build through the trusted workflow, even in a group
// updating several Dockerfiles. Never take a path from log text.
async function buildInput(api: API, x: Dependency, job: FailedJob, files: DependencyFile[]) {
  if (job.steps.length !== 1 || files.some((f) => f.filename.startsWith(".github/"))) return;
  const source = await readFile(api, job.workflow, x.base);
  if (!source) return;
  const config = Bun.YAML.parse(source) as { jobs?: Record<string, Build> };
  const jobs = Object.entries(config?.jobs ?? {}).filter(([id, j]) => (j.name ?? id) === job.name);
  if (jobs.length !== 1) return;
  const steps = jobs[0][1].steps?.filter((s) => s.name === job.steps[0].name);
  if (
    steps?.length !== 1 ||
    !/^docker\/build-push-action@[a-f0-9]{40}$/.test(steps[0].uses ?? "") ||
    steps[0].with?.push !== false
  )
    return;
  const path = steps[0].with.file?.replace(/^\.\//, "");
  const file = files.find((f) => f.filename === path);
  if (!file || !/(^|\/)Dockerfile(?:\.[\w-]+)?$/.test(file.filename) || !oid.test(file.sha ?? ""))
    return;
  const edits = file.patch.split("\n").filter((l) => /^[+-]/.test(l));
  if (
    edits.length !== 2 ||
    !edits.every((l) =>
      /^[+-]FROM (?:docker\.io\/library\/)?alpine:\d+\.\d+(?:\.\d+)?@sha256:[a-f0-9]{64}$/.test(l),
    )
  )
    return;
  return file;
}

function apkFix(text: string, conflict: Conflict) {
  const { name, wanted, available } = conflict;
  const [major, minor] = wanted.split(".").map(Number);
  if (
    !/^[a-z][a-z0-9+_.-]{0,63}$/.test(name) ||
    !/^\d{1,3}\.\d{1,3}$/.test(wanted) ||
    available !== major + "." + (minor + 1)
  )
    return;
  const pin = "'" + name + "~" + wanted + "'";
  const lines = text.split("\n");
  const matches = lines.filter(
    (l) => /^RUN apk add --no-cache /.test(l) && l.split(/\s+/).includes(pin),
  );
  if (matches.length !== 1 || text.split(pin).length !== 2 || sensitivePatch(matches[0])) return;
  return text.replace(pin, "'" + name + "~" + available + "'");
}

export async function diagnosis(
  api: API,
  x: Dependency,
  files: DependencyFile[],
  jobs: FailedJob[],
  fixed: boolean,
  regenerated: boolean,
) {
  const results = await mapWithConcurrency(jobs, 4, async (job) => {
    const log = await api("actions/jobs/" + job.id + "/logs");
    if (typeof log !== "string" || !log) throw Error("No verified CI diagnostic");
    // GitHub timestamps step boundaries to whole seconds. Ignore output
    // from successful steps and from other images in the same grouped PR.
    const window = log.split("\n").filter((line) => {
      const time = Date.parse(line.slice(0, 35).split(" ")[0]);
      return job.steps.some((s) => time >= s.start && time < s.end + 1000);
    });
    if (!window.length) throw Error("Missing failed step evidence");
    const issue = diagnostics(window.join("\n") + "\n", files);
    const conflict = issue.conflicts.length === 1 ? issue.conflicts[0] : undefined;
    const input = conflict && (await buildInput(api, x, job, files));
    let attributed = false;
    let jobFix: Fix | undefined;
    if (input && conflict) {
      const text = await readFile(api, input.filename, x.head, input.sha);
      if (
        text
          ?.split("\n")
          .some(
            (l) =>
              l.startsWith("RUN apk add --no-cache ") &&
              l.split(/\s+/).includes("'" + conflict.name + "~" + conflict.wanted + "'"),
          )
      ) {
        attributed = true;
        const contents = apkFix(text, conflict);
        if (contents && !fixed) jobFix = { path: input.filename, contents };
      }
    }
    return {
      finding: { job: job.id, ...issue, ...(input ? { dockerfile: input.filename } : {}) },
      fix: jobFix,
      canClose: attributed || issue.incompatible.length > 0,
    };
  });
  const findings = results.map((r) => r.finding);
  let fix: Fix | undefined;
  let canClose = false;
  for (const r of results) {
    if (r.fix) fix = r.fix;
    if (r.canClose) canClose = true;
  }
  const uncertain = findings.some((f) => f.transient);
  if (uncertain || jobs.length !== 1) fix = undefined;
  const regenerate =
    !regenerated && !fix && !uncertain && findings.some((f) => f.outdated || f.dependencyConflict)
      ? files.find((f) =>
          /(^|\/)(package\.json|bun\.lock|yarn\.lock|package-lock\.json|pnpm-lock\.yaml|Cargo\.(toml|lock)|pyproject\.toml|requirements[\w.-]*\.txt|poetry\.lock|uv\.lock|composer\.(json|lock))$/.test(
            f.filename,
          ),
        )?.filename
      : undefined;
  const context = {
    findings,
    fix: fix
      ? { action: "adjust-apk-pin", path: fix.path }
      : regenerate
        ? { action: "regenerate", path: regenerate }
        : undefined,
    canClose: canClose && !uncertain && !fix && !regenerate && jobs.length === 1,
  };
  if (sensitivePatch(JSON.stringify(context))) throw Error("Sensitive diagnostic");
  // Job IDs, timestamps and runner order change on a rerun. Bind the review
  // decision to what failed, while retaining the exact attempt for every write.
  const signals = findings
    .map(({ job: _, ...finding }, i) => {
      const { workflow, name, steps } = jobs[i];
      return fingerprint(workflow, name, steps.map((s) => s.name).sort(), finding);
    })
    .sort();
  const transient = findings.every(
    (f) =>
      f.transient &&
      !f.outdated &&
      !f.dependencyConflict &&
      !f.incompatible.length &&
      !f.conflicts.length &&
      !f.testFailure,
  );
  return {
    context,
    fix,
    proof: fingerprint(context, fix),
    signature: fingerprint(signals, context.fix, context.canClose, fix),
    transient,
  };
}
