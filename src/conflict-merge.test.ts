import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { inspectConcurrency, maxBatchLines } from "./batch-limits";
import { applyConflict, ConflictError, prepareConflict } from "./conflict-merge";
import { type API, conflictAPI } from "./github";
import { ownRepo } from "./loop-api";
import { fullName } from "./queue";
import { type Conflict, ConflictModels } from "./review/conflict-model";

const MiB = 1024 * 1024;
const fork = "1".repeat(40),
  base = "2".repeat(40),
  sha = "3".repeat(40);
const tree = "4".repeat(40),
  result = "5".repeat(40);
const target = { repo: ownRepo, num: 18, sha };
const branch = "stitch/demo/fix";
const path = "src/component.ts";
const entry = (path: string, sha: string) => ({
  type: "blob",
  mode: "100644",
  path,
  sha,
});

function setup() {
  const blobs = new Map<string, { sha: string; size: number; encoding: string; content: string }>();
  function blob(content: string) {
    const size = Buffer.byteLength(content);
    const sha = createHash("sha1")
      .update("blob " + size + "\0" + content)
      .digest("hex");
    blobs.set(sha, {
      sha,
      size,
      encoding: "base64",
      content: Buffer.from(content).toString("base64"),
    });
    return sha;
  }
  const original = entry(path, blob("head\none\na\nb\nc\nd\ntwo\nx\ny\nz\nend\n"));
  const source = entry(path, blob("head\nONE\na\nb\nc\nd\nTWO\nx\ny\nz\nfrom PR\n"));
  const dev = entry(path, blob("head\nuno\na\nb\nc\nd\ndos\nx\ny\nz\nend\n"));
  const other = entry("src/other.ts", blob("original"));
  const added = entry("src/new.ts", blob("new"));
  const unrelated = entry("src/unrelated.ts", blob("develop only"));
  const trees: Record<string, ReturnType<typeof entry>[]> = {
    [fork]: [original, other],
    [sha]: [source, added],
    [base]: [dev, other, unrelated],
  };
  const pull = {
    number: 18,
    state: "open",
    draft: false,
    merged: false,
    auto_merge: null,
    mergeable: false,
    mergeable_state: "dirty",
    labels: [],
    head: { sha, ref: branch, repo: { full_name: fullName(ownRepo) } },
    base: { ref: "develop", sha: base },
    additions: 4,
    deletions: 4,
    changed_files: 3,
  };
  const state = {
    develop: base,
    history: "ahead",
    additions: 3,
    reviews: [] as unknown[],
    writes: [] as { path: string; body: any }[],
    texts: ["ONE + uno\n", "TWO + dos\n"],
    blocks: [] as Conflict[],
    missing: false,
    truncated: false,
    uncertain: false,
    wrongBlob: false,
    afterComparison: () => {},
    beforeUpdate: () => {},
  };
  const api: API = async (route, method = "GET", body: any) => {
    if (method !== "GET") {
      state.writes.push({ path: route, body });
      if (route === "git/trees") return { sha: tree };
      if (route === "git/commits") {
        state.beforeUpdate();
        return {
          sha: result,
          tree: { sha: tree },
          parents: [{ sha }, { sha: base }],
        };
      }
      if (route === "git/refs/heads/" + branch && !state.uncertain)
        return { ref: "refs/heads/" + branch, object: { sha: result } };
      throw Error("unconfirmed");
    }
    if (route === "pulls/18") return pull;
    if (route === "branches/develop") return { name: "develop", commit: { sha: state.develop } };
    if (route.startsWith("pulls/18/reviews?")) return state.reviews;
    if (route === `compare/${pull.base.sha}...${base}?per_page=1`)
      return {
        status: state.history,
        base_commit: { sha: pull.base.sha },
        merge_base_commit: { sha: pull.base.sha },
      };
    if (route === "compare/" + base + "..." + result + "?per_page=1")
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        files: [
          {
            filename: added.path,
            sha: added.sha,
            status: "added",
            additions: 1,
            deletions: 0,
          },
          {
            filename: other.path,
            status: "removed",
            additions: 0,
            deletions: 1,
          },
          {
            filename: path,
            status: "modified",
            additions: 3,
            deletions: 3,
            sha: state.wrongBlob
              ? result
              : blob("head\nONE + uno\na\nb\nc\nd\nTWO + dos\nx\ny\nz\nfrom PR\n"),
          },
        ],
      };
    for (const ref of [base, fork]) {
      if (route !== `compare/${ref}...${sha}?per_page=1`) continue;
      state.afterComparison();
      return {
        base_commit: { sha: ref },
        merge_base_commit: { sha: fork },
        files: [
          { filename: source.path, additions: state.additions, deletions: 3 },
          { filename: other.path, additions: 0, deletions: 1 },
          { filename: added.path, additions: 1, deletions: 0 },
        ],
      };
    }
    if (route.startsWith("git/commits/")) {
      const id = route.split("/")[2];
      return { sha: id, tree: { sha: id } };
    }
    if (route.startsWith("git/trees/")) {
      const id = route.split("/")[2].split("?")[0];
      const tree = trees[id].map((e) => ({ size: blobs.get(e.sha)?.size, ...e }));
      return { sha: id, tree, truncated: state.truncated };
    }
    if (route.startsWith("git/blobs/")) return state.missing ? {} : blobs.get(route.split("/")[2]);
    throw Error("Unexpected " + route);
  };
  const models = new ConflictModels({}, fetch);
  models.resolve = async (repo, family, blocks) => {
    expect(repo).toBe(ownRepo);
    expect(family).toBe("luna");
    state.blocks = blocks;
    return { model: "gpt-6-luna", texts: state.texts };
  };
  const prepare = () => prepareConflict(api, target, "luna", models, () => true);
  return { api, prepare, state, pull, source, added, other, trees, blob };
}

test("real git diff3 limits the model to conflicting lines and keeps independent edits from both branches", async () => {
  const { api, prepare, state, added, other } = setup();
  const proposal = await prepare();
  expect(state.writes).toEqual([]);
  expect(state.blocks).toMatchObject([
    { id: 1, path, pr: "ONE\n", ancestor: "one\n", develop: "uno\n" },
    { id: 2, path, pr: "TWO\n", ancestor: "two\n", develop: "dos\n" },
  ]);
  expect(JSON.stringify(state.blocks)).not.toContain("unrelated");
  expect(await applyConflict(api, target, proposal)).toBe(result);
  expect(state.writes).toEqual([
    {
      path: "git/trees",
      body: {
        base_tree: base,
        tree: [
          { ...other, sha: null },
          added,
          {
            type: "blob",
            mode: "100644",
            path,
            content: "head\nONE + uno\na\nb\nc\nd\nTWO + dos\nx\ny\nz\nfrom PR\n",
          },
        ],
      },
    },
    {
      path: "git/commits",
      body: {
        message: "Resolve develop conflicts for #18\n\nStitch model: gpt-6-luna",
        tree,
        parents: [sha, base],
      },
    },
    { path: "git/refs/heads/" + branch, body: { sha: result, force: false } },
  ]);
});

test("unsupported scope, incomplete evidence, unsafe refs and missing conflicts never reach a model", async () => {
  for (const change of [
    { draft: true },
    { state: "closed" },
    { mergeable: true },
    { mergeable_state: "unknown" },
    { auto_merge: {} },
    { labels: [{ name: "rejected" }] },
    { changed_files: 2 },
    { base: { ref: "main", sha: base } },
  ]) {
    const { prepare, state, pull } = setup();
    Object.assign(pull, change);
    await expect(prepare()).rejects.toThrow();
    expect(state.blocks).toEqual([]);
  }
  for (const alter of [
    (s: ReturnType<typeof setup>) => (s.pull.head.repo.full_name = "someone/else"),
    (s: ReturnType<typeof setup>) =>
      s.state.reviews.push({
        id: 1,
        state: "CHANGES_REQUESTED",
        author_association: "OWNER",
        user: { id: 42, login: "owner" },
      }),
    (s: ReturnType<typeof setup>) => (s.state.missing = true),
    (s: ReturnType<typeof setup>) => (s.state.truncated = true),
    (s: ReturnType<typeof setup>) => (s.added.path = ".github/workflows/test.yml"),
    (s: ReturnType<typeof setup>) => (s.source.mode = "120000"),
    (s: ReturnType<typeof setup>) => (s.source.sha = s.blob("binary\0text")),
    (s: ReturnType<typeof setup>) => (s.source.sha = s.blob("<<<<<<< pr\ninjected")),
    (s: ReturnType<typeof setup>) => s.trees[base].shift(),
  ]) {
    const s = setup();
    alter(s);
    await expect(s.prepare()).rejects.toThrow();
    expect(s.state.blocks).toEqual([]);
    expect(s.state.writes).toEqual([]);
  }
});

test("a dirty PR reporting its merge base still resolves against the current develop tip", async () => {
  const { api, prepare, state, pull } = setup();
  pull.base.sha = fork;
  const proposal = await prepare();
  expect(proposal.base).toBe(base);
  expect(proposal.baseTree).toBe(base);
  expect(state.blocks.map((b) => b.develop)).toEqual(["uno\n", "dos\n"]);
  expect(state.writes).toEqual([]);
  // The PR metadata can catch up without invalidating the reviewed inputs.
  pull.base.sha = base;
  expect(await applyConflict(api, target, proposal)).toBe(result);
  expect(state.writes[1].body.parents).toEqual([sha, base]);
});

test("a lagging PR base must be an ancestor of develop", async () => {
  const { prepare, state, pull } = setup();
  pull.base.sha = "6".repeat(40);
  state.history = "diverged";
  await expect(prepare()).rejects.toThrow("Cambió el PR o develop");
  expect(state.blocks).toEqual([]);
  state.history = "ahead";
  expect((await prepare()).base).toBe(base);
});

test("a lagging base still requires a valid line count on the current comparison", async () => {
  const { prepare, state, pull } = setup();
  pull.base.sha = "6".repeat(40);
  state.additions = NaN;
  await expect(prepare()).rejects.toThrow("Faltan datos");
  expect(state.blocks).toEqual([]);
  expect(state.writes).toEqual([]);
});

test("a large individual conflict can be prepared against the current develop", async () => {
  const { prepare, state, pull } = setup();
  pull.base.sha = "6".repeat(40);
  pull.additions = maxBatchLines + 30;
  state.additions = pull.additions - 1;
  expect((await prepare()).base).toBe(base);
  expect(state.blocks).toHaveLength(2);
  expect(state.writes).toEqual([]);
});

test("moving develop invalidates a proposal even if the PR metadata stays frozen", async () => {
  const { api, prepare, state, pull } = setup();
  pull.base.sha = fork;
  const proposal = await prepare();
  state.develop = "7".repeat(40);
  await expect(applyConflict(api, target, proposal)).rejects.toThrow("Cambió el PR o develop");
  expect(state.writes).toEqual([]);
  state.develop = base;
  state.beforeUpdate = () => {
    state.develop = "7".repeat(40);
  };
  await expect(applyConflict(api, target, proposal)).rejects.toThrow("Cambió el PR o develop");
  expect(state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);
});

test("moving develop during preparation stops the metered request", async () => {
  const { prepare, state, pull } = setup();
  pull.base.sha = fork;
  state.afterComparison = () => {
    state.develop = "7".repeat(40);
  };
  await expect(prepare()).rejects.toThrow("Cambió el PR o develop");
  expect(state.blocks).toEqual([]);
  expect(state.writes).toEqual([]);
});

test("a dirty PR without textual conflicts prompts a refresh instead of blaming project limits", async () => {
  const { prepare, state, trees } = setup();
  // GitHub still reports dirty, but develop no longer edits the PR's file.
  trees[base][0] = trees[fork][0];
  await expect(prepare()).rejects.toThrow(/Git no encontró.*Actualizá/);
  expect(state.blocks).toEqual([]);
  expect(state.writes).toEqual([]);
});

test("conflict diagnostics distinguish incomplete evidence, protected changes and limits", async () => {
  const incomplete = setup();
  incomplete.pull.changed_files++;
  await expect(incomplete.prepare()).rejects.toThrow(
    "listado de archivos de GitHub está incompleto",
  );

  const protectedChange = setup();
  protectedChange.added.path = ".github/workflows/test.yml";
  await expect(protectedChange.prepare()).rejects.toThrow("flujos de trabajo protegidos");

  const large = setup();
  large.pull.additions = maxBatchLines;
  large.added.path = "src/server/large.ts";
  await expect(large.prepare()).rejects.toThrow("inspección antes del merge");

  const oversized = setup();
  Object.assign(oversized.source, { size: 2 * MiB + 1 });
  await expect(oversized.prepare()).rejects.toThrow(`${path} supera el límite local de 2 MiB`);

  const deleted = setup();
  deleted.trees[base].shift();
  await expect(deleted.prepare()).rejects.toThrow(`${path} se eliminó en develop`);

  for (const { state } of [incomplete, protectedChange, large, oversized, deleted]) {
    expect(state.blocks).toEqual([]);
    expect(state.writes).toEqual([]);
  }
});

test("rejects incomplete solutions, markers and changed inputs, even immediately before publication", async () => {
  const { api, prepare, state, pull } = setup();
  const proposal = await prepare();
  for (const text of [
    "bad\0\n",
    "missing newline",
    "<<<<<<< pr\n",
    "=======\n",
    "x".repeat(132000) + "\n",
  ]) {
    state.texts[0] = text;
    await expect(prepare()).rejects.toThrow();
  }
  pull.base.sha = fork;
  await expect(applyConflict(api, target, proposal)).rejects.toThrow();
  pull.base.sha = base;
  pull.head.sha = fork;
  await expect(applyConflict(api, target, proposal)).rejects.toThrow();
  pull.head.sha = sha;
  expect(state.writes).toHaveLength(0);
  state.beforeUpdate = () => {
    pull.head.ref = "stitch/elsewhere";
  };
  await expect(applyConflict(api, target, proposal)).rejects.toThrow();
  expect(state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);
});

test("an unconfirmed branch update is attempted only once", async () => {
  const { api, prepare, state } = setup();
  state.uncertain = true;
  expect(await applyConflict(api, target, await prepare())).toBeUndefined();
  expect(state.writes.filter((w) => w.path.startsWith("git/refs/"))).toHaveLength(1);
});

test("an unexpected blob in the generated tree prevents publication", async () => {
  const { api, prepare, state } = setup();
  state.wrongBlob = true;
  await expect(applyConflict(api, target, await prepare())).rejects.toThrow();
  expect(state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);
});

test("the manual client cannot merge, force-push, or target anything except the checked Stitch branch", async () => {
  const previous = process.env.GITHUB_TOKEN;
  try {
    process.env.GITHUB_TOKEN = "fixture";
    const calls: string[] = [];
    const { pull } = setup();
    const api = conflictAPI(ownRepo, 18, (async (url: string) => {
      calls.push(url);
      return Response.json(pull);
    }) as unknown as typeof fetch);
    const ref = "git/refs/heads/" + branch;
    const body = { sha: result, force: false };
    await expect(api(ref, "PATCH", body)).rejects.toThrow();
    await api("pulls/18");
    await api("branches/develop");
    await expect(api("branches/main")).rejects.toThrow();
    await expect(api("branches/develop", "PATCH", body)).rejects.toThrow();
    await expect(api("pulls/18/merge", "PUT", { sha })).rejects.toThrow();
    await expect(api("git/refs/heads/develop", "PATCH", body)).rejects.toThrow();
    await expect(api(ref + "x", "PATCH", body)).rejects.toThrow();
    await expect(api(ref, "PATCH", { ...body, force: true })).rejects.toThrow();
    await api(ref, "PATCH", body);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEndWith("/" + ref);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
});

function setupMultiFile(
  count: number,
  options?: {
    payloadBytes?: number;
    blobDelay?: (fileIndex: number, sha: string) => number;
    alterFile?: (
      fileIndex: number,
      contents: { ancestor: string; pr: string; develop: string },
    ) => { ancestor: string; pr: string; develop: string };
  },
) {
  const blobs = new Map<string, object>();
  const shaToFile = new Map<string, number>();
  const line = "x".repeat(79) + "\n";
  const pad = options?.payloadBytes
    ? line.repeat(Math.max(1, Math.floor(options.payloadBytes / 80)))
    : "";
  function blob(content: string, fileIndex?: number) {
    const size = Buffer.byteLength(content);
    const h = createHash("sha1")
      .update("blob " + size + "\0" + content)
      .digest("hex");
    blobs.set(h, {
      sha: h,
      size,
      encoding: "base64",
      content: Buffer.from(content).toString("base64"),
    });
    if (fileIndex !== undefined) shaToFile.set(h, fileIndex);
    return { sha: h, size };
  }
  const cleanOriginal = entry("src/clean.ts", blob("clean-base\n").sha);
  const cleanHead = entry("src/clean.ts", blob("clean-pr\n").sha);
  const identicalBase = entry("src/identical.ts", blob("same-base\n").sha);
  const identicalBoth = entry("src/identical.ts", blob("same-both\n").sha);

  const forkEntries: (ReturnType<typeof entry> & { size?: number })[] = [
    cleanOriginal,
    identicalBase,
  ];
  const headEntries: (ReturnType<typeof entry> & { size?: number })[] = [cleanHead, identicalBoth];
  const baseEntries: (ReturnType<typeof entry> & { size?: number })[] = [
    cleanOriginal,
    identicalBoth,
  ];
  const files: { filename: string; additions: number; deletions: number }[] = [
    { filename: "src/clean.ts", additions: 1, deletions: 1 },
    { filename: "src/identical.ts", additions: 1, deletions: 1 },
  ];
  const conflictPaths: string[] = [];
  for (let i = 0; i < count; i++) {
    const p = `src/file-${String(i).padStart(2, "0")}.ts`;
    conflictPaths.push(p);
    const raw = {
      ancestor: `head-${i}\n${pad}base-${i}\nend\n`,
      pr: `head-${i}\n${pad}pr-${i}\nend\n`,
      develop: `head-${i}\n${pad}dev-${i}\nend\n`,
    };
    const contents = options?.alterFile ? options.alterFile(i, raw) : raw;
    const a = blob(contents.ancestor, i);
    const b = blob(contents.pr, i);
    const c = blob(contents.develop, i);
    forkEntries.push({ ...entry(p, a.sha), size: a.size });
    headEntries.push({ ...entry(p, b.sha), size: b.size });
    baseEntries.push({ ...entry(p, c.sha), size: c.size });
    files.push({ filename: p, additions: 1, deletions: 1 });
  }
  const trees: Record<string, (ReturnType<typeof entry> & { size?: number })[]> = {
    [fork]: forkEntries,
    [sha]: headEntries,
    [base]: baseEntries,
  };
  const pull = {
    number: 18,
    state: "open",
    draft: false,
    merged: false,
    auto_merge: null,
    mergeable: false,
    mergeable_state: "dirty",
    labels: [],
    head: { sha, ref: branch, repo: { full_name: fullName(ownRepo) } },
    base: { ref: "develop", sha: base },
    additions: files.length,
    deletions: files.length,
    changed_files: files.length,
  };
  const activeByFile = new Map<number, number>();
  const metrics = {
    blobCalls: 0,
    maxActiveFiles: 0,
    activeBlobs: 0,
    maxActiveBlobs: 0,
    fetchedFiles: new Set<number>(),
    blocks: [] as Conflict[],
  };
  const api: API = async (route) => {
    if (route === "pulls/18") return pull;
    if (route === "branches/develop") return { name: "develop", commit: { sha: base } };
    if (route.startsWith("pulls/18/reviews?")) return [];
    if (route === `compare/${base}...${sha}?per_page=1`)
      return { base_commit: { sha: base }, merge_base_commit: { sha: fork }, files };
    if (route.startsWith("git/commits/")) {
      const id = route.split("/")[2];
      return { sha: id, tree: { sha: id } };
    }
    if (route.startsWith("git/trees/")) {
      const id = route.split("/")[2].split("?")[0];
      return { sha: id, tree: trees[id], truncated: false };
    }
    if (route.startsWith("git/blobs/")) {
      metrics.blobCalls++;
      metrics.maxActiveBlobs = Math.max(metrics.maxActiveBlobs, ++metrics.activeBlobs);
      const blobSha = route.split("/")[2];
      const fileIndex = shaToFile.get(blobSha);
      if (fileIndex !== undefined) {
        metrics.fetchedFiles.add(fileIndex);
        activeByFile.set(fileIndex, (activeByFile.get(fileIndex) ?? 0) + 1);
        if (activeByFile.size > metrics.maxActiveFiles) metrics.maxActiveFiles = activeByFile.size;
      }
      try {
        const delay =
          fileIndex !== undefined && options?.blobDelay ? options.blobDelay(fileIndex, blobSha) : 0;
        if (delay > 0) await Bun.sleep(delay);
        return blobs.get(blobSha);
      } finally {
        metrics.activeBlobs--;
        if (fileIndex !== undefined) {
          const remaining = (activeByFile.get(fileIndex) ?? 1) - 1;
          if (remaining <= 0) activeByFile.delete(fileIndex);
          else activeByFile.set(fileIndex, remaining);
        }
      }
    }
    throw Error("Unexpected " + route);
  };
  const models = new ConflictModels({}, fetch);
  models.resolve = async (_repo, _family, blocks) => {
    metrics.blocks = blocks;
    return {
      model: "gpt-6-luna",
      texts: blocks.map((b) => `resolved-${b.id}-${b.path}\n`),
    };
  };
  const prepare = () => prepareConflict(api, target, "luna", models, () => true);
  return { prepare, metrics, trees, conflictPaths, headEntries, baseEntries };
}

test("large compatible edits stay local and only a small conflict in another large file reaches the model", async () => {
  const pad = "unchanged line\n".repeat(60000);
  const { prepare, metrics, conflictPaths } = setupMultiFile(2, {
    alterFile: (i) =>
      i === 0
        ? {
            ancestor: "start\n" + pad + "end\n",
            pr: "PR only\n" + pad + "end\n",
            develop: "start\n" + pad + "develop only\n",
          }
        : {
            ancestor: pad + "base\n" + pad,
            pr: pad + "pr\n" + pad,
            develop: pad + "dev\n" + pad,
          },
  });
  const proposal = await prepare();
  expect(metrics.blocks).toEqual([
    {
      id: 1,
      path: conflictPaths[1],
      before: "unchanged line\n".repeat(12),
      pr: "pr\n",
      ancestor: "base\n",
      develop: "dev\n",
      after: "unchanged line\n".repeat(12).trimEnd(),
    },
  ]);
  expect(proposal.changes.slice(1)).toMatchObject([
    { path: conflictPaths[0], content: "PR only\n" + pad + "develop only\n" },
    { path: conflictPaths[1], content: pad + `resolved-1-${conflictPaths[1]}\n` + pad },
  ]);
});

test("shortens oversized optional context without truncating the merged file", async () => {
  const longLine = "字".repeat(105000) + "\n";
  const { prepare, metrics } = setupMultiFile(1, {
    alterFile: () => ({
      ancestor: longLine + "base\n",
      pr: longLine + "pr\n",
      develop: longLine + "dev\n",
    }),
  });
  const proposal = await prepare();
  expect(metrics.blocks).toMatchObject([
    { before: "", pr: "pr\n", ancestor: "base\n", develop: "dev\n" },
  ]);
  expect(proposal.changes[1]).toMatchObject({ content: longLine + "resolved-1-src/file-00.ts\n" });
});

test("rejects oversized conflicts across files before inference, counting UTF-8 bytes", async () => {
  const { prepare, metrics } = setupMultiFile(2, {
    alterFile: (_i, contents) => ({ ...contents, pr: "head\n" + "字".repeat(51000) + "\nend\n" }),
  });
  await expect(prepare()).rejects.toThrow("300000 bytes");
  expect(metrics.blocks).toEqual([]);
});

test("rejects excess aggregate reads and mismatched tree sizes before inference", async () => {
  const large = setupMultiFile(3);
  for (const entries of Object.values(large.trees)) {
    for (const file of entries) if (file.size !== undefined) file.size = 2 * MiB;
  }
  await expect(large.prepare()).rejects.toThrow("12 MiB");
  expect(large.metrics.blobCalls).toBe(0);
  const mismatch = setupMultiFile(1);
  mismatch.headEntries[2].size = 1;
  await expect(mismatch.prepare()).rejects.toThrow("src/file-00.ts");
  expect(mismatch.metrics.blocks).toEqual([]);
});

test("bounds clean merge output before inference and reconstructed files after replacement", async () => {
  const line = "x".repeat(1024 * 1024) + "\n";
  const clean = setupMultiFile(2, {
    alterFile: (i, contents) =>
      i
        ? contents
        : {
            ancestor: "start\nmiddle\nend\n",
            pr: line + "middle\nend\n",
            develop: "start\nmiddle\n" + line,
          },
  });
  await expect(clean.prepare()).rejects.toThrow("src/file-00.ts supera el límite local");
  expect(clean.metrics.blocks).toEqual([]);

  const pad = "abc\n".repeat(MiB / 2 - 1);
  const conflict = setupMultiFile(1, {
    alterFile: () => ({ ancestor: pad + "a\n", pr: pad + "b\n", develop: pad + "c\n" }),
  });
  await expect(conflict.prepare()).rejects.toThrow("src/file-00.ts supera el límite local");
  expect(conflict.metrics.blocks).toHaveLength(1);
});

test("prepareConflict bounds concurrency and preserves deterministic blocks and changes order when readBlob resolves out of order", async () => {
  const fileCount = inspectConcurrency + 3;
  // Reverse-staggered delays so later files finish fetching before earlier ones.
  const { prepare, metrics, conflictPaths } = setupMultiFile(fileCount, {
    blobDelay: (i) => (fileCount - i) * 6,
  });
  const proposal = await prepare();
  expect(metrics.maxActiveFiles).toBeGreaterThan(1);
  expect(metrics.maxActiveFiles).toBeLessThanOrEqual(inspectConcurrency);
  expect(metrics.maxActiveBlobs).toBe(inspectConcurrency);
  expect(metrics.activeBlobs).toBe(0);
  expect(metrics.blocks.map((b) => b.id)).toEqual(
    Array.from({ length: fileCount }, (_, i) => i + 1),
  );
  expect(metrics.blocks.map((b) => b.path)).toEqual(conflictPaths);
  expect(proposal.blocks.map((b) => b.id)).toEqual(
    Array.from({ length: fileCount }, (_, i) => i + 1),
  );
  expect(proposal.blocks.map((b) => b.path)).toEqual(conflictPaths);
  expect(proposal.changes.map((c) => c.path)).toEqual(["src/clean.ts", ...conflictPaths]);
});

test("prepareConflict validates modes, delete/modify and local size limits before fetching any blobs", async () => {
  const oversized = setupMultiFile(3);
  oversized.headEntries[oversized.headEntries.length - 1].size = 2 * MiB + 1;
  await expect(oversized.prepare()).rejects.toThrow(
    `src/file-02.ts supera el límite local de 2 MiB`,
  );
  expect(oversized.metrics.blobCalls).toBe(0);

  const deleted = setupMultiFile(3);
  deleted.baseEntries.pop();
  await expect(deleted.prepare()).rejects.toThrow("src/file-02.ts se eliminó en develop");
  expect(deleted.metrics.blobCalls).toBe(0);

  const badMode = setupMultiFile(3);
  badMode.headEntries[badMode.headEntries.length - 1].mode = "100755";
  await expect(badMode.prepare()).rejects.toThrow(
    "No se pudo verificar src/file-02.ts como archivo regular sin permisos de ejecución.",
  );
  expect(badMode.metrics.blobCalls).toBe(0);
});

test("concurrent ConflictError rejections clean up temporary directories and stop scheduling remaining files", async () => {
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("stitch-merge-")));
  const { prepare, metrics } = setupMultiFile(inspectConcurrency + 3, {
    blobDelay: (i) => (i === 1 ? 2 : 25),
    alterFile: (i, contents) =>
      i === 1 ? { ...contents, pr: "<<<<<<< pr\ninjected\n" } : contents,
  });
  let caught: unknown;
  try {
    await prepare();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConflictError);
  expect((caught as Error).message).toContain(
    "src/file-01.ts ya contiene marcadores de conflicto.",
  );
  // Files beyond the initial concurrency wave must not be started after the failure.
  expect(metrics.fetchedFiles.has(inspectConcurrency + 2)).toBe(false);
  const after = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("stitch-merge-")));
  expect([...after].filter((n) => !before.has(n))).toEqual([]);
});

test("async filesystem merge keeps the event loop responsive during multi-file preparation", async () => {
  const { prepare } = setupMultiFile(8, { payloadBytes: 64 * 1024 });
  // A fast filesystem may finish before a fixed timer expires. Check that
  // control reaches another event loop turn while preparation is pending.
  let yielded = false;
  const turn = setImmediate(() => {
    yielded = true;
  });
  try {
    const proposal = await prepare();
    expect(proposal.blocks).toHaveLength(8);
    expect(yielded).toBeTrue();
  } finally {
    clearImmediate(turn);
  }
});

test("applyConflict() checks pulls/:num after reviews complete and aborts publication if the PR closes during the wait", async () => {
  const { api, prepare, pull, state } = setup();
  const proposal = await prepare();
  let postVerify = false;
  let reviewsCompleted = false;
  let prCheckedAfterReviews = false;
  let markReviewsStarted!: () => void;
  const reviewsStarted = new Promise<void>((resolve) => {
    markReviewsStarted = resolve;
  });
  let releaseReviews!: () => void;
  const reviewsGate = new Promise<void>((resolve) => {
    releaseReviews = resolve;
  });

  const wrapped: API = async (route, method, body) => {
    if (route === `compare/${base}...${result}?per_page=1`) {
      const res = await api(route, method, body);
      postVerify = true;
      return res;
    }
    if (postVerify && (method === undefined || method === "GET")) {
      if (route.startsWith("pulls/18/reviews?")) {
        markReviewsStarted();
        await reviewsGate;
        const res = await api(route, method, body);
        reviewsCompleted = true;
        return res;
      }
      if (route === "pulls/18") {
        prCheckedAfterReviews = reviewsCompleted;
        return structuredClone(await api(route, method, body));
      }
    }
    return api(route, method, body);
  };

  const applyPromise = applyConflict(wrapped, target, proposal);
  await reviewsStarted;
  await Bun.sleep(0);
  pull.state = "closed";
  releaseReviews();

  await expect(applyPromise).rejects.toThrow("Cambió el PR o develop");
  expect(prCheckedAfterReviews).toBe(true);
  expect(state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);
});

test("applyConflict() checks current() after verifyCandidate() completes and rejects if develop moves during verification", async () => {
  const { api, prepare, state } = setup();
  const proposal = await prepare();
  let postCommit = false;
  let verifyFinished = false;
  let currentStartedBeforeVerifyFinished = false;
  let currentCallsAfterVerify = 0;
  let reviewsCompletedAfterVerify = false;
  let prCompletedAfterVerify = false;
  let prCheckedAfterReviews = false;
  let developCheckedAfterBoth = false;
  const wrapped: API = async (route, method, body) => {
    if (method === "POST" && route === "git/commits") {
      const res = await api(route, method, body);
      postCommit = true;
      return res;
    }
    if (postCommit && route === `compare/${base}...${result}?per_page=1`) {
      await Bun.sleep(15);
      state.develop = "7".repeat(40);
      verifyFinished = true;
      return api(route, method, body);
    }
    if (
      postCommit &&
      (method === undefined || method === "GET") &&
      route.startsWith("pulls/18/reviews?")
    ) {
      if (!verifyFinished) currentStartedBeforeVerifyFinished = true;
      else currentCallsAfterVerify++;
      const res = await api(route, method, body);
      reviewsCompletedAfterVerify = true;
      return res;
    }
    if (postCommit && (method === undefined || method === "GET") && route === "pulls/18") {
      if (!verifyFinished) currentStartedBeforeVerifyFinished = true;
      else currentCallsAfterVerify++;
      prCheckedAfterReviews = reviewsCompletedAfterVerify;
      const res = await api(route, method, body);
      prCompletedAfterVerify = true;
      return res;
    }
    if (postCommit && (method === undefined || method === "GET") && route === "branches/develop") {
      if (!verifyFinished) currentStartedBeforeVerifyFinished = true;
      else currentCallsAfterVerify++;
      developCheckedAfterBoth = reviewsCompletedAfterVerify && prCompletedAfterVerify;
      return api(route, method, body);
    }
    return api(route, method, body);
  };
  await expect(applyConflict(wrapped, target, proposal)).rejects.toThrow("Cambió el PR o develop");
  expect(currentStartedBeforeVerifyFinished).toBe(false);
  expect(currentCallsAfterVerify).toBe(3);
  expect(prCheckedAfterReviews).toBe(true);
  expect(developCheckedAfterBoth).toBe(true);
  expect(state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);

  // When both verifyCandidate() and current() would reject, verifyCandidate()
  // still takes precedence and prevents branch publication.
  const dual = setup();
  const dualProposal = await dual.prepare();
  dual.state.wrongBlob = true;
  dual.state.beforeUpdate = () => {
    dual.state.develop = "7".repeat(40);
  };
  let caught: unknown;
  try {
    await applyConflict(dual.api, target, dualProposal);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConflictError);
  expect((caught as Error).message).toContain(
    "El modelo no devolvió una solución completa y válida.",
  );
  expect(dual.state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);
});

test("applyConflict() checks branches/develop after review and PR validations and aborts publication if develop advances during the wait", async () => {
  for (const delayedRoute of ["pulls/18/reviews?", "pulls/18"] as const) {
    const { api, prepare, state } = setup();
    const proposal = await prepare();
    let postVerify = false;
    let reviewsCompleted = false;
    let prCompleted = false;
    let developCheckedAfterBoth = false;
    let markDelayedStarted!: () => void;
    const delayedStarted = new Promise<void>((resolve) => {
      markDelayedStarted = resolve;
    });
    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });

    const wrapped: API = async (route, method, body) => {
      if (route === `compare/${base}...${result}?per_page=1`) {
        const res = await api(route, method, body);
        postVerify = true;
        return res;
      }
      if (postVerify && (method === undefined || method === "GET")) {
        if (route.startsWith("pulls/18/reviews?")) {
          if (delayedRoute === "pulls/18/reviews?") {
            markDelayedStarted();
            await delayedGate;
          }
          const res = await api(route, method, body);
          reviewsCompleted = true;
          return res;
        }
        if (route === "pulls/18") {
          if (delayedRoute === "pulls/18") {
            markDelayedStarted();
            await delayedGate;
          }
          const res = await api(route, method, body);
          prCompleted = true;
          return res;
        }
        if (route === "branches/develop") {
          developCheckedAfterBoth = reviewsCompleted && prCompleted;
          return api(route, method, body);
        }
      }
      return api(route, method, body);
    };

    const applyPromise = applyConflict(wrapped, target, proposal);
    await delayedStarted;
    await Bun.sleep(0);
    state.develop = "7".repeat(40);
    releaseDelayed();

    await expect(applyPromise).rejects.toThrow("Cambió el PR o develop");
    expect(developCheckedAfterBoth).toBe(true);
    expect(state.writes.map((w) => w.path)).toEqual(["git/trees", "git/commits"]);
  }
});
