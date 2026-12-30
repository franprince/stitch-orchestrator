import { expect, test } from "bun:test";
import { inspectSource, reviewable, sourceScope } from "./candidate";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { classify, Metrics, summarize } from "./metrics";
import { fullName, Queue } from "./queue";
import { prepareReview } from "./review/primary-review";
import { batchExclusion, integrationReview } from "./review/review-model";
import { route } from "./review-patch";
import { type Batch, resultError } from "./worker";

const repo = "spoty-stats";
const sha = "a".repeat(40),
  base = "b".repeat(40);
const files = Array.from({ length: 113 }, (_, n) => ({
  filename: "src/components/Part" + n + ".tsx",
  status: "modified",
  patch: "@@ -1 +1 @@\n-before\n+after",
  additions: 1,
  deletions: 1,
}));
const pull = {
  number: 298,
  state: "open",
  draft: false,
  created_at: "2026-01-01T00:00:00Z",
  title: "Large UI change",
  base: { ref: "develop", sha: base },
  head: { ref: "stitch/test", sha, repo: { full_name: fullName(repo) } },
  changed_files: 113,
  additions: 113,
  deletions: 113,
};

test("a complete 2534-line PR passes individual review and result validation", async () => {
  const file = {
    ...files[0],
    additions: 2533,
    patch: "@@ -1 +1,2533 @@\n-before\n" + Array(2533).fill("+after").join("\n"),
  };
  const api = async (path: string) =>
    path.includes("/files")
      ? [file]
      : { ...pull, changed_files: 1, additions: file.additions, deletions: file.deletions };
  const { item } = await inspectSource(api, repo, pull.number, sha);
  expect(item?.lines).toBe(2534);
  const source = { repo, base_sha: base, item: item!, files: [file], concurrent: [] };
  expect(route(source).reasons).toContain("large-diff");
  expect(() =>
    route({ ...source, files: [{ ...file, patch: file.patch.slice(0, -7) }] }),
  ).toThrow();
  const oversized = { ...file, patch: file.patch.replace("before", "x".repeat(300_000)) };
  expect(() => route({ ...source, files: [oversized] })).toThrow("Diff demasiado grande");
  const small = { paths: ["src/other.ts"], lines: 10 };
  expect(batchExclusion([], item!)).toBeUndefined();
  for (const [first, next] of [
    [item!, small],
    [small, item!],
  ]) {
    expect(batchExclusion([first], next)?.reason).toContain("individual");
  }
  const batch: Batch = {
    repo,
    id: "solo",
    base_sha: base,
    state: "awaiting",
    attempt: 1,
    started: Date.now(),
    items: [item!],
    review: integrationReview({ items: [item!], attempt: 1 }),
  };
  expect(batch.review?.model).toBe("opus");
  const commit = {
    parents: [{ sha: base }],
    commit: { message: "Stitch-Result: solo ok" },
    files: [file],
    stats: { total: 2534 },
  };
  expect(resultError(batch, commit)).toBeUndefined();
  for (const total of [undefined, null, -1, 1.5, "2534", Number.MAX_SAFE_INTEGER + 1]) {
    expect(resultError(batch, { ...commit, stats: { total } })).toContain("inválid");
  }
  expect(resultError(batch, { ...commit, files: [{ ...file, patch: undefined }] })).toContain(
    "incompleto",
  );
});

test("REST pagination verifies all paths and the head before an isolated large review", async () => {
  for (const variant of ["ok", "missing", "duplicate", "protected", "new head"]) {
    let reads = 0;
    const api = async (path: string) => {
      if (path === "pulls/298")
        return variant === "new head" && reads++
          ? { ...pull, head: { ...pull.head, sha: base } }
          : pull;
      if (path === "pulls/298/files?per_page=100") return files.slice(0, 100);
      if (path === "pulls/298/files?per_page=100&page=2") {
        const tail = files.slice(100);
        if (variant === "missing") tail.pop();
        if (variant === "duplicate") tail[0] = files[0];
        if (variant === "protected") tail[0] = { ...tail[0], filename: "src/auth/secret.ts" };
        return tail;
      }
      if (path.startsWith("pulls?")) return [pull];
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path === "branches/develop") return { commit: { sha: base } };
      throw Error(path);
    };
    const { item } = await inspectSource(api, repo, 298);
    if (variant !== "ok") {
      expect(item).toBeUndefined();
      continue;
    }
    const worker = new ApprovedWorker(new Queue(), () => api);
    expect((await worker.plan(repo))?.items).toEqual([item!]);
    expect(item?.paths).toHaveLength(113);
    expect(route({ repo, base_sha: base, item: item!, files, concurrent: [] }).reasons).toContain(
      "many-files",
    );
    expect(integrationReview({ items: [item!], attempt: 1 }).model).toBe("opus");
  }
});

test("GraphQL only combines pages of the same PR revision and checks protected files in the tail", async () => {
  for (const variant of ["ok", "new head", "new base", "protected"]) {
    const m = new Metrics(new Queue().db);
    const page = (start: number, end: number) =>
      files.slice(start, end).map((f) => ({ path: f.filename, changeType: "MODIFIED" }));
    const p = {
      number: 298,
      headRefOid: sha,
      baseRefOid: base,
      headRefName: pull.head.ref,
      baseRefName: "develop",
      updatedAt: pull.created_at,
      title: pull.title,
      state: "OPEN",
      isDraft: false,
      additions: 113,
      deletions: 113,
      commits: { totalCount: 1 },
      labels: { nodes: [] },
      reviews: { totalCount: 0 },
      files: {
        nodes: page(0, 100),
        totalCount: 113,
        pageInfo: { hasNextPage: true, endCursor: "tail" },
      },
    };
    let calls = 0;
    await m.sync(repo, (async (_: string, opts: RequestInit) => {
      const { variables } = JSON.parse(String(opts.body));
      if (++calls === 1)
        return Response.json({
          data: {
            repository: {
              pullRequests: { nodes: [p], pageInfo: { hasNextPage: false } },
            },
          },
        });
      expect(variables).toEqual({ repo, num: 298, cursor: "tail" });
      const nodes = page(100, 113);
      if (variant === "protected") nodes.at(-1)!.path = "src/auth/secret.ts";
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: variant === "new head" ? base : sha,
              baseRefOid: variant === "new base" ? sha : base,
              files: {
                nodes,
                totalCount: 113,
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      });
    }) as unknown as typeof fetch);
    expect(calls).toBe(2);
    const [row] = m.rowsForRepos([repo]);
    expect(row.scope?.status).toBe(
      variant === "ok" ? "ok" : variant === "protected" ? "sensitive" : "waiting",
    );
    if (variant === "ok") expect(row.preliminary?.files).toBe(113);
  }
});

test("a diff can be evaluated without a filename or language exception", () => {
  for (const path of [
    "specs/2026-12-20-database/plan.md",
    "tests/server/fixtures/database.ts",
    "tests/visual/capture.py",
    "ui/PaymentReturnLink.test.tsx",
    "lib/AuthModal.vue",
    "src/auth/login.ts",
    "app/SessionTokens.kt",
    "new dir/商品.rs",
  ]) {
    expect(sourceScope(1, 3, [{ filename: path }]).status).toBe("ok");
  }
  for (const path of [
    "specs/../spec.md",
    "/etc/passwd",
    ".github/workflows/test.yml",
    "docs/scripts/ejemplo.md",
    "tests/secrets.test.ts",
    "web/manifest.json",
    "web/vite.config.ts",
    "secrets/prod.json",
    "build/Dockerfile",
    "apps/deployment/service.yaml",
    "src/.env.production",
    "nested/package.json",
    "apps/web/.npmrc",
  ])
    expect(reviewable(path)).toBeFalse();
});

test("numeric template documentation stays pinned and redacted through review and integration", async () => {
  const filename = "apps/backend/.env.example";
  const file = {
    filename,
    sha: "c".repeat(40),
    status: "modified",
    additions: 2,
    deletions: 0,
    patch:
      "@@ -1,2 +1,4 @@ DATABASE_URL=example\n # existing\n+# Optional max concurrent image transcodes (1–8, default 2).\n+# IMAGE_TRANSCODE_CONCURRENCY=2\n SERVICE_URL=example",
  };
  const api = async (path: string) =>
    path.includes("/files") ? [file] : { ...pull, changed_files: 1, additions: 2, deletions: 0 };
  const { item } = await inspectSource(api, repo, 298);
  expect(item?.exampleBlobs).toEqual({ [filename]: file.sha });
  const summary = (path: string) =>
    summarize(
      {
        number: 298,
        headRefOid: sha,
        baseRefName: "develop",
        state: "OPEN",
        isDraft: false,
        files: { nodes: [{ path, changeType: "MODIFIED" }], totalCount: 1 },
        additions: 2,
        deletions: 0,
        labels: { nodes: [] },
        reviews: { totalCount: 0 },
        commits: { totalCount: 1 },
      },
      repo,
    );
  const planned = new Map([
    [repo + ":298:" + sha, { status: "eligible", source: "worker" } as const],
  ]);
  expect(classify([summary(filename)], [])[0].scope?.status).toBe("sensitive");
  expect(classify([summary(filename)], [], planned)[0].scope?.status).toBe("ok");
  expect(classify([summary(".env")], [], planned)[0].scope?.status).toBe("sensitive");
  expect(classify([{ ...summary(filename), sha: base }], [], planned)[0].scope?.status).toBe(
    "sensitive",
  );
  const source = { repo, base_sha: base, item: item!, files: [file], concurrent: [] };
  const evidence = prepareReview(source).evidence;
  expect(evidence).not.toContain("DATABASE_URL");
  expect(evidence).not.toContain("SERVICE_URL");
  expect(evidence).not.toContain("IMAGE_TRANSCODE");
  expect(evidence).not.toContain("Optional max");
  expect(JSON.parse(evidence).files[0].patch).toBe(
    "@@ -1,2 +1,4 @@\n …\n+# …\n+# …_CONCURRENCY=2\n …",
  );
  expect(evidence).toContain(file.sha);
  expect(() => prepareReview({ ...source, concurrent: [{ ...file }] })).toThrow();
  const batch: Batch = {
    repo,
    id: "example",
    base_sha: base,
    state: "awaiting",
    attempt: 1,
    started: Date.now(),
    items: [item!],
    review: integrationReview({ items: [item!], attempt: 1 }),
  };
  const commit = {
    parents: [{ sha: base }],
    commit: { message: "Stitch-Result: example ok" },
    files: [file],
    stats: { total: 2 },
  };
  expect(resultError(batch, commit)).toBeUndefined();
  expect(resultError(batch, { ...commit, files: [{ ...file, sha: base }] })).toBeString();
  expect(
    resultError({ ...batch, items: [{ ...item!, exampleBlobs: undefined }] }, commit),
  ).toBeString();
  for (const variant of [
    { status: "added" },
    { deletions: 1 },
    { sha: "" },
    { previous_filename: "public.txt" },
    { filename: ".env" },
    { filename: ".github/.env.example" },
    { filename: "secrets/.env.example" },
    { patch: file.patch.replace("+# IMAGE", "+IMAGE") },
    { patch: file.patch.replace("IMAGE", "SECRET") },
    { patch: file.patch.replace("=2", "=arbitrary") },
    { patch: file.patch.replace("Optional", "token") },
    { patch: file.patch.replace("+# Optional", "-# Optional") },
    { patch: file.patch.replace("+1,4", "+1,6") },
  ]) {
    const bad = { ...file, ...variant };
    expect(sourceScope(1, 2, [bad]).status).toBe("sensitive");
    expect(() => prepareReview({ ...source, files: [bad] })).toThrow();
    expect(resultError(batch, { ...commit, files: [bad] })).toBeString();
  }
});
