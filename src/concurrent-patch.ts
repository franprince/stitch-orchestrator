import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maxBatchFiles } from "./batch-limits";
import { reviewable } from "./eligibility";
import { readBlob } from "./equivalence";
import type { API } from "./github";
import type { Patch } from "./review-patch";

const limit = 300_000;
const id = /^[a-f0-9]{40}$/;
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw Error("Comparación incompleta");
}

type Entry = { type: string; mode: string; path: string; sha: string; size: number };
async function entries(api: API, ref: string, paths: string[]) {
  const commit = await api("git/commits/" + ref);
  requireEvidence(commit.sha === ref && id.test(commit.tree?.sha));
  const result = await api("git/trees/" + commit.tree.sha + "?recursive=1");
  requireEvidence(
    result.sha === commit.tree.sha && result.truncated === false && Array.isArray(result.tree),
  );
  const selected = new Map<string, Entry>();
  const wanted = new Set(paths);
  for (const entry of result.tree as Entry[]) {
    if (!wanted.has(entry.path)) continue;
    requireEvidence(
      !selected.has(entry.path) &&
        entry.type === "blob" &&
        entry.mode === "100644" &&
        id.test(entry.sha) &&
        Number.isSafeInteger(entry.size) &&
        entry.size >= 0,
    );
    selected.set(entry.path, entry);
  }
  requireEvidence(selected.size === wanted.size);
  return paths.map((path) => selected.get(path)!);
}

// Fixed file names and isolated config keep PR data out of commands, filters
// and repository attributes. Git returns 1 for a successful diff with changes.
async function diff(before: string, after: string) {
  const cwd = await mkdtemp(join(tmpdir(), "stitch-compare-"));
  try {
    await writeFile(join(cwd, "before"), before);
    await writeFile(join(cwd, "after"), after);
    const result = spawnSync(
      "git",
      [
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--",
        "before",
        "after",
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          LANG: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CEILING_DIRECTORIES: tmpdir(),
        },
        maxBuffer: limit,
        timeout: 5000,
        encoding: "utf8",
      },
    );
    requireEvidence(result.status === 1 && !result.error && !result.stderr);
    const start = result.stdout.indexOf("\n@@ ");
    requireEvidence(
      start > 0 && result.stdout.endsWith("\n") && Buffer.byteLength(result.stdout) <= limit,
    );
    return result.stdout.slice(start + 1, -1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function concurrentPatch(
  api: API,
  fork: string,
  base: string,
  paths: string[],
  updates: Patch[],
) {
  const affected = updates.filter(
    (f) =>
      paths.includes(f.filename) || (f.previous_filename && paths.includes(f.previous_filename)),
  );
  const capped = updates.length === maxBatchFiles;
  if (!capped && affected.every((f) => f.patch !== undefined)) return affected;
  requireEvidence(paths.length > 0 && paths.length < maxBatchFiles && paths.every(reviewable));
  if (capped) requireEvidence(!affected.length);
  const missing = affected.filter((f) => f.patch === undefined);
  const file = missing[0];
  if (!capped)
    requireEvidence(
      missing.length === 1 &&
        file.status === "modified" &&
        !file.previous_filename &&
        affected.filter((f) => f.filename === file.filename).length === 1,
    );
  const needed = capped ? paths : [file.filename];
  const [left, right] = await Promise.all([entries(api, fork, needed), entries(api, base, needed)]);
  if (capped) {
    requireEvidence(
      left.every((entry, i) => entry.sha === right[i].sha && entry.size === right[i].size),
    );
    return [];
  }
  requireEvidence(file.sha === right[0].sha && left[0].sha !== right[0].sha);
  const [before, after] = await Promise.all(
    [left[0], right[0]].map(async (entry) => {
      requireEvidence(entry.size <= limit);
      const text = await readBlob(api, entry.sha, limit);
      requireEvidence(text !== undefined && Buffer.byteLength(text) === entry.size);
      return text;
    }),
  );
  const patch = await diff(before, after);
  return affected.map((f) => (f === file ? { ...f, patch } : f));
}
