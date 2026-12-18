import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowed, changesRequested, eligible, sourceScope } from "./candidate";
import type { Conflict, ConflictModels, Family } from "./conflict-model";
import { blobHash, blobLimit, readBlob } from "./equivalence";
import type { API } from "./github";
import { publishCorrection } from "./original-pr";
import { oid } from "./review-patch";
import { rejectionLabel } from "./review-report";

export type Target = { repo: string; num: number; sha: string };
type Entry = {
  mode: string;
  type: string;
  sha: string;
  path: string;
  size: number;
};
type Change = { path: string; mode: string; type: "blob" } & (
  { sha: string | null } | { content: string }
);
export type Proposal = {
  branch: string;
  base: string;
  baseTree: string;
  model: string;
  changes: Change[];
  blocks: (Conflict & { text: string })[];
};

export class ConflictError extends Error {}
const stale =
  "Cambió el PR o develop, o GitHub ya no confirma el conflicto. Actualizá el panel.";
const manual =
  "El conflicto requiere una resolución manual. Revisá los archivos y los límites del proyecto.";
const invalid =
  "El modelo no devolvió una solución completa y válida. No se modificó el PR.";
const markers = /^(?:<{7}|>{7}|\|{7}|={7})(?:\s|$)/m;

async function current(
  api: API,
  target: Target,
  expected?: Pick<Proposal, "branch" | "base">,
) {
  const { repo, num, sha } = target;
  if (await changesRequested(api, num)) throw new ConflictError(stale);
  const pr = await api("pulls/" + num);
  if (
    pr.number !== num ||
    !eligible(pr, repo, sha) ||
    pr.merged !== false ||
    pr.auto_merge ||
    pr.labels.some(rejectionLabel) ||
    pr.mergeable !== false ||
    pr.mergeable_state !== "dirty" ||
    !oid.test(pr.base.sha) ||
    (expected &&
      (pr.head.ref !== expected.branch || pr.base.sha !== expected.base))
  )
    throw new ConflictError(stale);
  return pr;
}

// Compare immutable trees, including modes, instead of replaying a possibly
// truncated patch. Never check out the repository or execute its merge drivers.
async function tree(api: API, ref: string) {
  const commit = await api("git/commits/" + ref);
  if (commit.sha !== ref || !oid.test(commit.tree.sha)) throw Error();
  const result = await api("git/trees/" + commit.tree.sha + "?recursive=1");
  if (result.truncated !== false || result.sha !== commit.tree.sha)
    throw new ConflictError(manual);
  const entries = new Map<string, Entry>();
  for (const entry of result.tree) {
    if (entry.type !== "tree") entries.set(entry.path, entry);
  }
  return { sha: result.sha as string, entries };
}

function same(a?: Entry, b?: Entry) {
  return a?.mode === b?.mode && a?.sha === b?.sha;
}

// Git returns the conflict count as the exit status (capped at 127).
// Fixed filenames in a private directory keep PR data out of argv and paths.
async function mergeFile(pr: string, ancestor: string, develop: string) {
  const cwd = mkdtempSync(join(tmpdir(), "stitch-merge-"));
  try {
    for (const [name, text] of Object.entries({ pr, ancestor, develop })) {
      if (markers.test(text)) throw new ConflictError(manual);
      writeFileSync(join(cwd, name), text);
    }
    const proc = Bun.spawn(
      ["git", "merge-file", "-p", "--diff3", "pr", "ancestor", "develop"],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
        timeout: 10000,
        stdin: "ignore",
        stderr: "ignore",
        stdout: "pipe",
      },
    );
    const [count, bytes] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).arrayBuffer(),
    ]);
    if (count < 0 || count >= 127 || proc.signalCode)
      throw new ConflictError(manual);
    const text = new TextDecoder("utf8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    const parts = text.split(
      /^<<<<<<< pr\r?\n([\s\S]*?)^\|{7} ancestor\r?\n([\s\S]*?)^=======\r?\n([\s\S]*?)^>>>>>>> develop\r?\n/gm,
    );
    if (parts.length !== 1 + 4 * count || parts.some((p) => markers.test(p)))
      throw new ConflictError(manual);
    return parts;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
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
  const pr = await current(api, target);
  const base = pr.base.sha;
  const comparison = await api("compare/" + base + "..." + sha + "?per_page=1");
  const fork = comparison.merge_base_commit?.sha;
  if (
    comparison.base_commit?.sha !== base ||
    !oid.test(fork) ||
    sourceScope(
      repo,
      pr.changed_files,
      pr.additions + pr.deletions,
      comparison.files,
    ).status !== "ok"
  )
    throw new ConflictError(manual);
  const [original, head, develop] = await Promise.all(
    [fork, sha, base].map((ref) => tree(api, ref)),
  );
  const paths = new Set([...original.entries.keys(), ...head.entries.keys()]);
  const changed = [...paths].filter(
    (p) => !same(original.entries.get(p), head.entries.get(p)),
  );
  if (
    changed.length !== pr.changed_files ||
    changed.some(
      (p) =>
        !allowed(p, repo) ||
        !comparison.files.some((f: any) => f.filename === p),
    )
  )
    throw new ConflictError(manual);

  const changes: Change[] = [];
  const blocks: Conflict[] = [];
  const pending: { path: string; parts: string[]; start: number }[] = [];
  for (const path of changed) {
    const a = original.entries.get(path),
      b = head.entries.get(path),
      c = develop.entries.get(path);
    for (const entry of [a, b, c]) {
      if (
        entry &&
        (entry.type !== "blob" ||
          entry.mode !== "100644" ||
          !oid.test(entry.sha))
      )
        throw new ConflictError(manual);
    }
    if (same(b, c)) continue;
    if (same(a, c)) {
      changes.push({ path, mode: "100644", type: "blob", sha: b?.sha ?? null });
      continue;
    }
    // A delete/modify or rename conflict needs a decision about file identity.
    if (!b || !c || [a, b, c].some((e) => e && e.size > blobLimit))
      throw new ConflictError(manual);
    const texts = await Promise.all(
      [b, a, c].map((e) => (e ? readBlob(api, e.sha) : "")),
    );
    if (!texts.every((s): s is string => s !== undefined))
      throw new ConflictError(manual);
    const parts = await mergeFile(texts[0], texts[1], texts[2]);
    pending.push({ path, parts, start: blocks.length });
    for (let i = 0; i + 4 < parts.length; i += 4) {
      blocks.push({
        id: blocks.length + 1,
        path,
        before: parts[i].split("\n").slice(-13).join("\n"),
        pr: parts[i + 1],
        ancestor: parts[i + 2],
        develop: parts[i + 3],
        after: parts[i + 4].split("\n").slice(0, 12).join("\n"),
      });
    }
  }
  if (!blocks.length || Buffer.byteLength(JSON.stringify(blocks)) > 300000)
    throw new ConflictError(manual);
  const branch = pr.head.ref;
  await current(api, target, { branch, base });
  const { model, texts } = await models
    .resolve(repo, family, blocks, authorized)
    .catch(() => {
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
    for (let i = 4; i < parts.length; i += 4)
      content += resolved[start + i / 4 - 1].text + parts[i];
    if (markers.test(content) || Buffer.byteLength(content) > blobLimit)
      throw new ConflictError(invalid);
    if (blobHash(Buffer.from(content)) !== develop.entries.get(path)?.sha)
      changes.push({ path, mode: "100644", type: "blob", content });
  }
  if (!changes.length)
    throw new ConflictError(
      "La propuesta dejaría el PR sin cambios frente a develop.",
    );
  return {
    branch,
    base,
    baseTree: develop.sha,
    changes,
    model,
    blocks: resolved,
  };
}

// Check the actual diff against develop before moving a ref. A tree update
// must not drop a sibling path or silently publish a different replacement.
async function verifyCandidate(
  api: API,
  repo: string,
  proposal: Proposal,
  commit: string,
) {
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
    if (
      hash === undefined ||
      (hash === null ? file.status !== "removed" : file.sha !== hash)
    )
      throw new ConflictError(invalid);
    expected.delete(file.filename);
    lines += file.additions + file.deletions;
  }
  if (sourceScope(repo, changes.length, lines, diff.files).status !== "ok")
    throw new ConflictError(manual);
}

export async function applyConflict(
  api: API,
  target: Target,
  proposal: Proposal,
) {
  const { branch, base, baseTree, changes, model } = proposal;
  await current(api, target, proposal);
  const result = await api("git/trees", "POST", {
    base_tree: baseTree,
    tree: changes,
  });
  if (!oid.test(result.sha)) throw Error();
  const commit = await api("git/commits", "POST", {
    message:
      "Resolve develop conflicts for #" +
      target.num +
      "\n\nStitch model: " +
      model,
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
  await verifyCandidate(api, target.repo, proposal, commit.sha);
  await current(api, target, proposal);
  // Only the final non-forced ref update is visible on the PR. A lost
  // response is ambiguous, so never retry it in the background.
  try {
    if (await publishCorrection(api, branch, commit.sha))
      return commit.sha as string;
  } catch {}
}
