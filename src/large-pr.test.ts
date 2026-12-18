import { expect, test } from "bun:test";
import { inspectSource, sourceScope, allowed } from "./candidate";
import { Metrics } from "./metrics";
import { Queue, fullName } from "./queue";
import { integrationReview, inspectionOnly } from "./review-model";
import { route } from "./review-patch";
import { Worker } from "./worker";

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

test("REST pagination verifies all paths and the head before an isolated large review", async () => {
  for (const variant of [
    "ok",
    "missing",
    "duplicate",
    "protected",
    "new head",
  ]) {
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
        if (variant === "protected")
          tail[0] = { ...tail[0], filename: "src/auth/secret.ts" };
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
    const worker = new Worker(new Queue(), () => api);
    expect((await worker.plan(repo))?.items).toEqual([item!]);
    expect(item?.paths).toHaveLength(113);
    expect(
      route({ repo, base_sha: base, item: item!, files, concurrent: [] })
        .reasons,
    ).toContain("many-files");
    expect(integrationReview({ items: [item!], attempt: 1 }).model).toBe(
      "opus",
    );
  }
});

test("GraphQL only combines pages of the same PR revision and checks protected files in the tail", async () => {
  for (const variant of ["ok", "new head", "new base", "protected"]) {
    const m = new Metrics(new Queue().db);
    const page = (start: number, end: number) =>
      files
        .slice(start, end)
        .map((f) => ({ path: f.filename, changeType: "MODIFIED" }));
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
      variant === "ok"
        ? "ok"
        : variant === "protected"
          ? "sensitive"
          : "waiting",
    );
    if (variant === "ok") expect(row.preliminary?.files).toBe(113);
  }
});

test("large fixture changes and specs can proceed without extending access to production data or scripts", () => {
  const paths = [
    "tests/server/backups.test.ts",
    "tests/server/fixtures/database.ts",
    "tests/ui/fixture.tsx",
  ];
  const scope = (paths: string[]) =>
    sourceScope(
      repo,
      paths.length,
      2357,
      paths.map((filename) => ({ filename })),
    );
  expect(scope(paths).status).toBe("ok");
  expect(inspectionOnly({ paths, lines: 2357 })).toBeFalse();
  expect(scope([...paths, "src/server/app.ts"]).status).toBe("inspection");
  expect(scope([...paths, "src/server/backups/files.ts"]).status).toBe(
    "sensitive",
  );
  for (const path of paths) expect(allowed(path, repo)).toBeTrue();
  expect(
    allowed(
      "specs/2026-11-12-configurator-and-checkout/spec.md",
      "asaichi-coffee",
    ),
  ).toBeTrue();
  for (const path of [
    "specs/../spec.md",
    "specs/task.ts",
    "specs/2026-01-01-ui/script.ts",
    "apps/backend/src/db/migrations/update.sql",
    "apps/frontend/src/features/operations/AdminPage.tsx",
  ])
    expect(allowed(path, "asaichi-coffee")).toBeFalse();
  expect(allowed("tests/visual/capture.py", repo)).toBeTrue();
  expect(allowed("tests/visual/other.py", repo)).toBeFalse();
});
