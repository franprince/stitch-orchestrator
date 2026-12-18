import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildNotes, comparison, renderNotes } from "./release-notes";
import { fullName } from "./queue";
import { ReviewControls } from "./quota";

const repo = "nihongo-renshuu";
const main = "a".repeat(40),
  dev = "b".repeat(40),
  synced = "e".repeat(40);
const x = { repo, main, dev, sha: dev, version: "nightly-2026-12-17" };
const commit = (sha: string, title: string, ...parents: string[]) => ({
  sha,
  commit: { message: title },
  parents: parents.map((sha) => ({ sha })),
});
const range = (...commits: any[]) => ({
  commits,
  ahead_by: commits.length,
  behind_by: 0,
  files: [],
});
const owner = { full_name: fullName(repo) };
const id = "9".repeat(32);
const batch = {
  number: 257,
  title: "feat: integrate Stitch #248, #249",
  merged: true,
  merge_commit_sha: dev,
  base: { repo: owner, ref: "develop" },
  head: { repo: owner, ref: "claude/stitch-" + id },
  body:
    "Stitch batch " +
    id +
    "\r\nReview · opus\r\n\r\n#248 " +
    "1".repeat(40) +
    "\r\n#249 " +
    "2".repeat(40),
};
const source = (n: number) => ({
  number: n,
  head: {
    ref: "stitch/example",
    sha: (n === 248 ? "1" : "2").repeat(40),
    repo: owner,
  },
  title: n === 248 ? "feat: Japanese speech" : "fix: retry",
  body:
    n === 248
      ? "## Notas de versión\r\nSe ofrece audio si hay una voz japonesa.\r\n## Test\r\nprivado"
      : "## Summary\n\nRetry once.\n\n## Extra\nprivado",
});
const merged = range(commit(dev, "Stitch-Result: " + id + " ok (#257)", main));

test("Stitch sources are attributed once to the batch, with explicit notes and isolated context", async () => {
  const n = await buildNotes(
    x,
    async (path) =>
      path === "pulls/257" ? batch : source(Number(path.split("/")[1])),
    merged,
  );
  expect(n.changes.map((c) => [c.pr, c.batch, c.section])).toEqual([
    [248, 257, "Funcionalidades"],
    [249, 257, "Correcciones"],
  ]);
  expect(n.commits.length).toBe(1);
  const body = renderNotes(x, n);
  expect(body).toContain("Se ofrece audio si hay una voz japonesa.");
  expect(body).toContain("Contexto del PR original · Retry once.");
  expect(body).not.toContain("privado");
  expect(body).toContain("/pull/248) mediante [#257]");
  expect(body).not.toContain("{{");
});
test("release notes attribute all five PRs only when every recorded SHA matches", async () => {
  const numbers = [248, 249, 250, 251, 252];
  const body = [
    "Stitch batch " + id,
    "",
    ...numbers.map((n) => "#" + n + " " + source(n).head.sha),
  ].join("\n");
  async function notes(text: string) {
    return buildNotes(
      x,
      async (path) =>
        path === "pulls/257"
          ? { ...batch, body: text }
          : source(Number(path.split("/")[1])),
      merged,
    );
  }
  const full = await notes(body);
  expect(full.changes.map((c) => c.pr)).toEqual(numbers);
  expect(full.changes.every((c) => c.batch === 257)).toBeTrue();
  const stale = await notes(body.slice(0, -1) + "f");
  expect(stale.changes.map((c) => c.pr)).toEqual([257]);
});
test("stale or untrusted references do not attribute an unrelated change", async () => {
  for (const replacement of [
    { ...batch, merged: false },
    { ...batch, merge_commit_sha: main },
    { ...batch, base: { ref: "main", repo: owner } },
  ]) {
    const n = await buildNotes(x, async () => replacement, merged);
    expect(n.changes[0].pr).toBeUndefined();
  }
  for (const replacement of [
    undefined,
    { ...source(249), head: { ...source(249).head, sha: main } },
    source(248),
  ]) {
    const n = await buildNotes(
      x,
      async (path) => {
        if (path === "pulls/257") return batch;
        if (path === "pulls/248") return source(248);
        if (!replacement) throw Error("GET pulls/249 HTTP 404");
        return replacement;
      },
      merged,
    );
    expect(n.changes.map((c) => c.pr)).toEqual([257]);
  }
});
test("the audit log includes side branches and reconciliation, while the change list follows develop", async () => {
  const candidate = { ...x, sha: synced };
  const side = Array.from({ length: 100 }, (_, i) =>
    commit(i.toString(16).padStart(40, "0"), "side " + i, main),
  );
  const integration = commit(
    dev,
    "Merge pull request #12 from franprince/task",
    main,
    side.at(-1)!.sha,
  );
  const sync = commit(synced, "Merge main into release/example", dev, main);
  const paths: string[] = [];
  const n = await buildNotes(candidate, async (path) => {
    paths.push(path);
    if (path === "pulls/12")
      return {
        ...batch,
        number: 12,
        head: { ref: "task" },
        title: "fix: repair",
        body: null,
      };
    if (path.endsWith("page=1"))
      return {
        ...range(...side),
        ahead_by: 102,
        files: [
          {
            filename: "lib/b.ts",
            previous_filename: "a.ts",
            status: "renamed",
            additions: 8,
            deletions: 1,
          },
        ],
      };
    return { ahead_by: 102, commits: [integration, sync] };
  });
  expect(paths).toEqual([
    comparison(main, synced),
    comparison(main, synced, 2),
    "pulls/12",
  ]);
  expect(n.changes.map((c) => c.pr)).toEqual([12]);
  expect(n.commits.length).toBe(102);
  const body = renderNotes(candidate, n);
  expect(body).toContain("a.ts → lib/b.ts (+8 / −1)");
  expect(body).toContain("102 commits · 1 archivo · +8 / −1 líneas");
  expect(body).toContain(main + "..." + synced);
  expect(body).toContain("side 99");
  expect(body).toContain("Merge main into release/example");
});
test("missing or duplicate pages and wrong heads cannot produce a partial changelog", async () => {
  const first = { ...merged, ahead_by: 2 };
  for (const page of [{ ...first, commits: [] }, first]) {
    await expect(buildNotes(x, async () => page, first)).rejects.toThrow();
  }
  await expect(
    buildNotes({ ...x, sha: synced }, async () => merged),
  ).rejects.toThrow();
});
test("untrusted subjects are escaped and large notes retain the pinned range and checks", async () => {
  const candidate = { ...x, repo: "brave-video-downloader" };
  const data = range(
    commit(
      dev,
      "fix: @user closes #88 [click](https://example.org) <img> 👋",
      main,
    ),
  );
  const n = await buildNotes(candidate, async () => data);
  const body = renderNotes(candidate, n);
  for (const unsafe of [
    "@user",
    "closes #88",
    "[click]",
    "<img>",
    "https://example.org",
    "brave-video-downloader",
  ])
    expect(body).not.toContain(unsafe);
  expect(body).toContain("&#64;user closes &#35;88");
  expect(body).toContain("video-downloader-plugin");
  const files = Array.from({ length: 300 }, (_, i) => ({
    filename: i + "界".repeat(80) + "/file",
    additions: 1,
    deletions: 0,
    status: "added",
  }));
  const huge = await buildNotes(candidate, async () => ({ ...data, files }));
  expect(huge.capped).toBeTrue();
  expect(huge.stats).not.toContain("+300");
  const compact = renderNotes(candidate, huge);
  expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(60000);
  expect(compact).toContain("300 o más archivos");
  expect(compact).toContain("supera el espacio");
  expect(compact).toContain("&#64;user");
  expect(compact).toContain(main + "..." + dev);
  expect(compact).toContain("Publish Koma");
  expect(compact.match(/<details>/g)?.length).toBe(
    compact.match(/<\/details>/g)?.length,
  );
});

test("out-of-order async resolution preserves exact spine and source ordering with bounded concurrency", async () => {
  const count = 16;
  const commits: any[] = [];
  let parent = main;
  const prs = new Map<number, any>();
  const expectedOrder: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const sha = (i + 1).toString(16).padStart(40, "0");
    const batchNum = 1000 + i;
    const srcA = 2000 + i * 2;
    const srcB = 2000 + i * 2 + 1;
    const shaA = (srcA).toString(16).padStart(40, "0");
    const shaB = (srcB).toString(16).padStart(40, "0");
    const batchId = i.toString(16).padStart(32, "0");
    commits.push(commit(sha, "Stitch-Result: " + batchId + " ok (#" + batchNum + ")", parent));
    parent = sha;
    prs.set(batchNum, {
      number: batchNum,
      title: "feat: batch " + i,
      merged: true,
      merge_commit_sha: sha,
      base: { repo: owner, ref: "develop" },
      head: { repo: owner, ref: "claude/stitch-" + batchId },
      body: "Stitch batch " + batchId + "\n\n#" + srcA + " " + shaA + "\n#" + srcB + " " + shaB,
    });
    prs.set(srcA, {
      number: srcA,
      head: { ref: "stitch/src-" + srcA, sha: shaA, repo: owner },
      title: "feat: source " + srcA,
      body: null,
    });
    prs.set(srcB, {
      number: srcB,
      head: { ref: "stitch/src-" + srcB, sha: shaB, repo: owner },
      title: "fix: source " + srcB,
      body: null,
    });
    expectedOrder.push([srcA, batchNum], [srcB, batchNum]);
  }
  const head = commits.at(-1)!.sha;
  const candidate = { ...x, dev: head, sha: head };
  let active = 0;
  let peak = 0;
  const n = await buildNotes(
    candidate,
    async (path) => {
      active++;
      if (active > peak) peak = active;
      try {
        const num = Number(path.split("/")[1]);
        // Resolve earlier PRs slower than later PRs to force out-of-order completion.
        const delay = (count * 3 - (num % (count * 3))) % 15;
        await Bun.sleep(delay);
        return prs.get(num);
      } finally {
        active--;
      }
    },
    range(...commits),
  );
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(n.changes.map((c) => [c.pr, c.batch])).toEqual(expectedOrder);
});

test("duplicate pull request lookups are deduplicated within a single buildNotes call but not cached across calls", async () => {
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const sha3 = "3".repeat(40);
  const commits = [
    commit(sha1, "feat: first (#257)", main),
    commit(sha2, "feat: second (#257)", sha1),
    commit(sha3, "feat: third (#257)", sha2),
  ];
  const candidate = { ...x, dev: sha3, sha: sha3 };
  const calls: string[] = [];
  let titleVersion = 1;
  const api = async (path: string) => {
    calls.push(path);
    await Bun.sleep(5);
    return {
      ...batch,
      head: { repo: owner, ref: "feature/plain" },
      merge_commit_sha: sha1,
      title: "feat: version " + titleVersion,
      body: null,
    };
  };
  const firstRun = await buildNotes(candidate, api, range(...commits));
  expect(calls).toEqual(["pulls/257"]);
  expect(firstRun.changes[0].title).toBe("feat: version 1");
  // sha2 and sha3 do not match merge_commit_sha, so they fall back to direct commits.
  expect(firstRun.changes[1].pr).toBeUndefined();
  expect(firstRun.changes[2].pr).toBeUndefined();

  titleVersion = 2;
  const secondRun = await buildNotes(candidate, api, range(...commits));
  expect(calls).toEqual(["pulls/257", "pulls/257"]);
  expect(secondRun.changes[0].title).toBe("feat: version 2");
});

test("remaining compare pages are fetched concurrently while preserving commit order and validation", async () => {
  const total = 205;
  const allCommits: any[] = [];
  let parent = main;
  for (let i = 0; i < total; i++) {
    const sha = (i + 1).toString(16).padStart(40, "0");
    allCommits.push(commit(sha, "chore: commit " + i, parent));
    parent = sha;
  }
  const head = allCommits.at(-1)!.sha;
  const candidate = { ...x, dev: head, sha: head };
  let activeCompare = 0;
  let peakCompare = 0;
  const n = await buildNotes(candidate, async (path) => {
    if (path.startsWith("compare/")) {
      const page = Number(path.split("&page=")[1]);
      if (page > 1) {
        activeCompare++;
        if (activeCompare > peakCompare) peakCompare = activeCompare;
      }
      try {
        // Resolve page 3 faster than page 2 to verify deterministic page ordering.
        await Bun.sleep(page === 2 ? 15 : 5);
        const start = (page - 1) * 100;
        const slice = allCommits.slice(start, start + 100);
        return {
          ahead_by: total,
          behind_by: 0,
          files: [],
          commits: slice,
        };
      } finally {
        if (page > 1) activeCompare--;
      }
    }
    throw Error("unexpected path " + path);
  });
  expect(peakCompare).toBe(2);
  expect(n.commits.map((c) => c.sha)).toEqual(allCommits.map((c) => c.sha));
  expect(n.changes.map((c) => c.sha)).toEqual(allCommits.map((c) => c.sha));
});

test("non-404 errors and ReviewControls.guard pause errors reject buildNotes without returning partial notes", async () => {
  const count = 12;
  const commits: any[] = [];
  let parent = main;
  for (let i = 0; i < count; i++) {
    const sha = (i + 1).toString(16).padStart(40, "0");
    commits.push(commit(sha, "feat: change (#" + (500 + i) + ")", parent));
    parent = sha;
  }
  const head = commits.at(-1)!.sha;
  const candidate = { ...x, dev: head, sha: head };
  const data = range(...commits);

  // Non-404 error (HTTP 500) rejects cleanly and halts queued fetches.
  let callsOn500 = 0;
  await expect(
    buildNotes(
      candidate,
      async (path) => {
        callsOn500++;
        await Bun.sleep(5);
        if (path === "pulls/502") throw Error("GET pulls/502 HTTP 500");
        return {
          number: Number(path.split("/")[1]),
          merged: false,
        };
      },
      data,
    ),
  ).rejects.toThrow("HTTP 500");
  expect(callsOn500).toBeLessThan(count);

  // ReviewControls.guard() pause error rejects cleanly and halts queued fetches.
  const db = new Database(":memory:");
  const controls = new ReviewControls(db);
  let callsOnPause = 0;
  const guarded = controls.guard(repo, async (path) => {
    callsOnPause++;
    if (callsOnPause === 1) {
      controls.change(
        new URLSearchParams({ action: "stop", scope: repo, revision: "0" }),
        [repo],
        [repo],
      );
    }
    await Bun.sleep(5);
    return { number: Number(path.split("/")[1]), merged: false };
  });
  await expect(buildNotes(candidate, guarded, data)).rejects.toThrow(
    "Orquestador en pausa",
  );
  expect(callsOnPause).toBeLessThan(count);
});
