import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectConcurrency } from "./batch-limits";
import { changesRequested, reviewable, sourceScope, writablePR } from "./candidate";
import { createLimiter, mapWithConcurrency } from "./concurrency";
import type { Conflict, ConflictModels, Family } from "./conflict-model";
import { blobHash, readBlob } from "./equivalence";
import type { API } from "./github";
import { publishCorrection } from "./original-pr";
import { oid } from "./review-patch";

export type Target = { repo: string; num: number; sha: string };
type Entry = {
  mode: string;
  type: string;
  sha: string;
  path: string;
  size: number;
};
type Change = { path: string; mode: string; type: "blob" } & (
  | { sha: string | null }
  | { content: string }
);
export type Proposal = {
  branch: string;
  base: string;
  reportedBase?: string;
  baseTree: string;
  model: string;
  changes: Change[];
  blocks: (Conflict & { text: string })[];
};

export class ConflictError extends Error {}
const stale = "Cambió el PR o develop, o GitHub ya no confirma el conflicto. Actualizá el panel.";
// Local three-way merges need whole files. The model receives only conflict blocks and nearby lines.
const MiB = 1024 * 1024;
const maxFileBytes = 2 * MiB;
const maxInputBytes = 12 * MiB;
const maxContextBytes = 300_000;
const maxReplacementBytes = 128 * 1024;
const invalid = "El modelo no devolvió una solución completa y válida. No se modificó el PR.";
const markers = /^(?:<{7}|>{7}|\|{7}|={7})(?:\s|$)/m;

function checkScope(...args: Parameters<typeof sourceScope>) {
  const scope = sourceScope(...args);
  if (scope.status !== "ok") throw new ConflictError(scope.reason);
}

async function current(
  api: API,
  target: Target,
  expected?: Pick<Proposal, "branch" | "base" | "reportedBase">,
) {
  const { repo, num, sha } = target;
  const [requested, pr, develop] = await Promise.all([
    changesRequested(api, num),
    api("pulls/" + num),
    api("branches/develop"),
  ]);
  if (requested) throw new ConflictError(stale);
  if (
    !writablePR(pr, repo, num, sha) ||
    pr.mergeable !== false ||
    pr.mergeable_state !== "dirty" ||
    !oid.test(pr.base.sha) ||
    (expected &&
      (pr.head.ref !== expected.branch ||
        (pr.base.sha !== expected.base && pr.base.sha !== expected.reportedBase)))
  )
    throw new ConflictError(stale);
  // GitHub can flag a conflict while the PR still reports an older base.
  // Pin proposals and recheck them against the branch itself.
  const base = develop.commit?.sha;
  if (!oid.test(base) || (expected && base !== expected.base)) throw new ConflictError(stale);
  return { pr, base };
}

// Compare immutable trees, including modes, instead of replaying a possibly
// truncated patch. Never check out the repository or execute its merge drivers.
async function tree(api: API, ref: string) {
  const commit = await api("git/commits/" + ref);
  if (commit.sha !== ref || !oid.test(commit.tree.sha)) throw Error();
  const result = await api("git/trees/" + commit.tree.sha + "?recursive=1");
  if (result.truncated !== false || result.sha !== commit.tree.sha)
    throw new ConflictError(
      "GitHub no confirmó el árbol completo de " + ref.slice(0, 7) + ". Actualizá el panel.",
    );
  const entries = new Map<string, Entry>();
  for (const entry of result.tree) {
    if (entry.type !== "tree") entries.set(entry.path, entry);
  }
  return { sha: result.sha as string, entries };
}

function same(a?: Entry, b?: Entry) {
  return a?.mode === b?.mode && a?.sha === b?.sha;
}

function checkFileSize(path: string, size: number) {
  if (!Number.isSafeInteger(size) || size < 0)
    throw new ConflictError(`No se pudo verificar el tamaño de ${path}.`);
  if (size > maxFileBytes)
    throw new ConflictError(
      `${path} supera el límite local de ${maxFileBytes / MiB} MiB. Revisá el archivo manualmente.`,
    );
}

async function readVersion(api: API, entry: Entry) {
  const text = await readBlob(api, entry.sha, entry.size);
  if (text === undefined || Buffer.byteLength(text) !== entry.size)
    throw new ConflictError(
      `No se pudo verificar el contenido de ${entry.path} como texto UTF-8. Revisá el archivo en GitHub.`,
    );
  return text;
}

// Shorten optional context by whole lines. Never clip a conflict or the Git output.
function fitContext(blocks: Conflict[]) {
  for (const lines of [6, 3, 1, 0]) {
    if (Buffer.byteLength(JSON.stringify(blocks)) <= maxContextBytes) return;
    for (const block of blocks) {
      block.before = lines
        ? block.before
            .split("\n")
            .slice(-lines - 1)
            .join("\n")
        : "";
      block.after = block.after.split("\n", lines).join("\n");
    }
  }
  if (Buffer.byteLength(JSON.stringify(blocks)) > maxContextBytes)
    throw new ConflictError(
      `Los bloques en conflicto superan el límite de ${maxContextBytes} bytes. Resolvelos manualmente.`,
    );
}

// Git returns the conflict count as the exit status (capped at 127).
// Fixed filenames in a private directory keep PR data out of argv and paths.
async function mergeFile(path: string, pr: string, ancestor: string, develop: string) {
  for (const text of [pr, ancestor, develop]) {
    if (markers.test(text))
      throw new ConflictError(
        `${path} ya contiene marcadores de conflicto. Revisá el archivo manualmente.`,
      );
  }
  const cwd = await mkdtemp(join(tmpdir(), "stitch-merge-"));
  try {
    await Promise.all([
      writeFile(join(cwd, "pr"), pr),
      writeFile(join(cwd, "ancestor"), ancestor),
      writeFile(join(cwd, "develop"), develop),
    ]);
    const proc = Bun.spawn(["git", "merge-file", "-p", "--diff3", "pr", "ancestor", "develop"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
      timeout: 10000,
      stdin: "ignore",
      stderr: "ignore",
      stdout: "pipe",
    });
    const [count, bytes] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).arrayBuffer(),
    ]);
    if (count < 0 || count >= 127 || proc.signalCode)
      throw new ConflictError(`Git no pudo completar la combinación de ${path}.`);
    const text = new TextDecoder("utf8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    const parts = text.split(
      /^<<<<<<< pr\r?\n([\s\S]*?)^\|{7} ancestor\r?\n([\s\S]*?)^=======\r?\n([\s\S]*?)^>>>>>>> develop\r?\n/gm,
    );
    if (parts.length !== 1 + 4 * count || parts.some((p) => markers.test(p)))
      throw new ConflictError(
        `No se pudieron identificar todos los bloques en conflicto de ${path}. Revisá el archivo manualmente.`,
      );
    return parts;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function prepareConflict(
  api: API,
  target: Target,
  family: Family,
  models: ConflictModels,
  authorized: () => boolean,
): Promise<Proposal> {
  const { repo, sha } = target;
  const { pr, base } = await current(api, target);
  const reportedBase = pr.base.sha;
  const comparison = await api("compare/" + base + "..." + sha + "?per_page=1");
  const fork = comparison.merge_base_commit?.sha;
  if (comparison.base_commit?.sha !== base || !oid.test(fork))
    throw new ConflictError(
      "GitHub no confirmó la base de la comparación con develop. Actualizá el panel.",
    );
  checkScope(pr.changed_files, pr.additions + pr.deletions, comparison.files);
  // The merge base is already a proven ancestor of develop. For any other
  // lagging SHA, rule out a rewritten or unrelated branch before proceeding.
  if (reportedBase !== base && reportedBase !== fork) {
    const history = await api(`compare/${reportedBase}...${base}?per_page=1`);
    if (
      history.status !== "ahead" ||
      history.base_commit?.sha !== reportedBase ||
      history.merge_base_commit?.sha !== reportedBase
    )
      throw new ConflictError(stale);
    // A different merge base can change the diff even with the same file count.
    let lines = 0;
    for (const file of comparison.files) lines += file.additions + file.deletions;
    checkScope(pr.changed_files, lines, comparison.files);
  }
  const [original, head, develop] = await Promise.all(
    [fork, sha, base].map((ref) => tree(api, ref)),
  );
  const paths = new Set([...original.entries.keys(), ...head.entries.keys()]);
  const changed = [...paths].filter((p) => !same(original.entries.get(p), head.entries.get(p)));
  if (
    changed.length !== pr.changed_files ||
    changed.some((p) => !comparison.files.some((f: any) => f.filename === p))
  )
    throw new ConflictError(
      "Los archivos del PR no coinciden con la comparación de GitHub. Actualizá el panel.",
    );
  if (changed.some((p) => !reviewable(p)))
    throw new ConflictError("El PR incluye un archivo protegido. Requiere revisión manual.");

  const changes: Change[] = [];
  const blocks: Conflict[] = [];
  const pending: { path: string; parts: string[]; start: number }[] = [];
  const overlapping: { path: string; a?: Entry; b: Entry; c: Entry }[] = [];
  let inputBytes = 0;
  for (const path of changed) {
    const a = original.entries.get(path),
      b = head.entries.get(path),
      c = develop.entries.get(path);
    for (const entry of [a, b, c]) {
      if (entry && (entry.type !== "blob" || entry.mode !== "100644" || !oid.test(entry.sha)))
        throw new ConflictError(
          `No se pudo verificar ${path} como archivo regular sin permisos de ejecución.`,
        );
    }
    if (same(b, c)) continue;
    if (same(a, c)) {
      changes.push({ path, mode: "100644", type: "blob", sha: b?.sha ?? null });
      continue;
    }
    // A delete/modify or rename conflict needs a decision about file identity.
    if (!b || !c)
      throw new ConflictError(
        `${path} se eliminó en ${b ? "develop" : "el PR"} y se modificó en la otra rama. Decidí manualmente si conservarlo.`,
      );
    for (const entry of [a, b, c]) {
      if (!entry) continue;
      checkFileSize(path, entry.size);
      inputBytes += entry.size;
    }
    if (inputBytes > maxInputBytes)
      throw new ConflictError(
        `Las versiones que Git necesita combinar superan el límite total de ${maxInputBytes / MiB} MiB. Resolvé el PR manualmente.`,
      );
    overlapping.push({ path, a, b, c });
  }
  // Each file requires up to three blobs. Share the cap across files.
  const limitRead = createLimiter(inspectConcurrency);
  const merged = await mapWithConcurrency(
    overlapping,
    inspectConcurrency,
    async ({ path, a, b, c }) => {
      const [pr, ancestor, develop] = await Promise.all(
        [b, a, c].map((e) => (e ? limitRead(() => readVersion(api, e)) : "")),
      );
      const parts = await mergeFile(path, pr, ancestor, develop);
      // Every fourth part is fixed, even if the model deletes all conflicting lines.
      let fixedBytes = 0;
      for (let i = 0; i < parts.length; i += 4) fixedBytes += Buffer.byteLength(parts[i]);
      checkFileSize(path, fixedBytes);
      return { path, parts };
    },
  );
  for (const { path, parts } of merged) {
    pending.push({ path, parts, start: blocks.length });
    for (let i = 0; i + 4 < parts.length; i += 4) {
      blocks.push({
        id: blocks.length + 1,
        path,
        before: parts[i].split("\n").slice(-13).join("\n"),
        pr: parts[i + 1],
        ancestor: parts[i + 2],
        develop: parts[i + 3],
        after: parts[i + 4].split("\n", 12).join("\n"),
      });
    }
  }
  if (!blocks.length)
    throw new ConflictError(
      `Git no encontró bloques de texto en conflicto con develop (${base.slice(0, 7)}). Actualizá el panel y revisá el PR en GitHub.`,
    );
  fitContext(blocks);
  const revision = { branch: pr.head.ref, base, reportedBase };
  await current(api, target, revision);
  const { model, texts } = await models.resolve(repo, family, blocks, authorized).catch(() => {
    throw new ConflictError(
      "No se pudo obtener una propuesta válida. Revisá el acceso al modelo y el cupo de la API.",
    );
  });
  const resolved = blocks.map((block, i) => {
    let text = texts[i];
    if (
      typeof text !== "string" ||
      markers.test(text) ||
      /\0|\r(?!\n)/.test(text) ||
      Buffer.from(text).toString() !== text ||
      (text && !text.endsWith("\n"))
    )
      throw new ConflictError(invalid);
    if (block.pr.endsWith("\r\n") || block.develop.endsWith("\r\n"))
      text = text.replace(/\r?\n/g, "\r\n");
    return { ...block, text };
  });
  for (const { path, parts, start } of pending) {
    let content = parts[0];
    let replacementBytes = 0;
    for (let i = 4; i < parts.length; i += 4) {
      const text = resolved[start + i / 4 - 1].text;
      replacementBytes += Buffer.byteLength(text);
      if (replacementBytes > maxReplacementBytes) throw new ConflictError(invalid);
      content += text + parts[i];
    }
    checkFileSize(path, Buffer.byteLength(content));
    if (markers.test(content)) throw new ConflictError(invalid);
    if (blobHash(Buffer.from(content)) !== develop.entries.get(path)?.sha)
      changes.push({ path, mode: "100644", type: "blob", content });
  }
  if (!changes.length)
    throw new ConflictError("La propuesta dejaría el PR sin cambios frente a develop.");
  return {
    ...revision,
    baseTree: develop.sha,
    changes,
    model,
    blocks: resolved,
  };
}

// Check the actual diff against develop before moving a ref. A tree update
// must not drop a sibling path or silently publish a different replacement.
async function verifyCandidate(api: API, proposal: Proposal, commit: string) {
  const { base, changes } = proposal;
  const diff = await api("compare/" + base + "..." + commit + "?per_page=1");
  const expected = new Map(
    changes.map((change) => [
      change.path,
      "sha" in change ? change.sha : blobHash(Buffer.from(change.content)),
    ]),
  );
  if (
    diff.base_commit?.sha !== base ||
    diff.merge_base_commit?.sha !== base ||
    !Array.isArray(diff.files) ||
    diff.files.length !== expected.size
  )
    throw new ConflictError(invalid);
  let lines = 0;
  for (const file of diff.files) {
    const hash = expected.get(file.filename);
    if (hash === undefined || (hash === null ? file.status !== "removed" : file.sha !== hash))
      throw new ConflictError(invalid);
    expected.delete(file.filename);
    lines += file.additions + file.deletions;
  }
  checkScope(changes.length, lines, diff.files);
}

export async function applyConflict(api: API, target: Target, proposal: Proposal) {
  const { branch, base, baseTree, changes, model } = proposal;
  await current(api, target, proposal);
  const result = await api("git/trees", "POST", {
    base_tree: baseTree,
    tree: changes,
  });
  if (!oid.test(result.sha)) throw Error();
  const commit = await api("git/commits", "POST", {
    message: "Resolve develop conflicts for #" + target.num + "\n\nStitch model: " + model,
    tree: result.sha,
    parents: [target.sha, base],
  });
  if (
    !oid.test(commit.sha) ||
    commit.tree?.sha !== result.sha ||
    commit.parents?.length !== 2 ||
    commit.parents[0].sha !== target.sha ||
    commit.parents[1].sha !== base
  )
    throw Error();
  const checks = await Promise.allSettled([
    verifyCandidate(api, proposal, commit.sha),
    current(api, target, proposal),
  ]);
  for (const check of checks) {
    if (check.status === "rejected") throw check.reason;
  }
  // Only the final non-forced ref update is visible on the PR. A lost
  // response is ambiguous, so never retry it in the background.
  try {
    if (await publishCorrection(api, branch, commit.sha)) return commit.sha as string;
  } catch {}
}
