import { expect, test } from "bun:test";
import { buildNotes, comparison, renderNotes } from "./release-notes";
import { fullName } from "./queue";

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
