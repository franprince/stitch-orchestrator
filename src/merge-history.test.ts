import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { MergeHistory } from "./merge-history";
import { Metrics } from "./metrics";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { Worker } from "./worker";

function merged(number: number, stamp = number) {
  const mergedAt = new Date(1700000000000 + stamp * 1000).toISOString();
  return {
    number,
    state: "MERGED",
    title: "Fix " + number,
    mergedAt,
    updatedAt: mergedAt,
    headRefName: "feature/change",
    baseRefName: "release/next",
    author: { login: "dev" },
    mergeCommit: { oid: "a".repeat(40) },
    isCrossRepository: true,
  };
}
const params = (query: string) => new URLSearchParams(query);
const page = (nodes: unknown[], cursor: string | null = null) =>
  Response.json({
    data: {
      repository: {
        pullRequests: { nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor } },
      },
    },
  });

test("GitHub merges include forks, bots and other branches without adding them to Stitch's PR inventory", async () => {
  const metrics = new Metrics(new Database(":memory:"));
  const nodes = [
    { ...merged(1), updatedAt: merged(100).updatedAt },
    {
      ...merged(2),
      author: { login: "dependabot[bot]" },
      headRefName: "dependabot/npm/pkg",
      baseRefName: "main",
      isCrossRepository: false,
    },
    { ...merged(3), state: "CLOSED", mergedAt: null },
    { ...merged(4), state: "OPEN", mergedAt: null },
    { ...merged(5), author: null, mergeCommit: null, headRefName: "stitch/cross-repo" },
  ];
  await metrics.sync("repo", (async (_url, init) => {
    const query = JSON.parse(String(init?.body)).query;
    expect(query).toContain("mergedAt");
    expect(query).toContain("mergeCommit{oid}");
    return page(nodes);
  }) as typeof fetch);
  expect(metrics.rows()).toEqual([]);
  const history = metrics.merges.list(["repo"]);
  expect(history.pending).toEqual([]);
  expect(history.items.map((m) => m.num)).toEqual([5, 2, 1]);
  expect(history.items[0]).toMatchObject({ sha: null, author: null });
  expect(
    metrics.merges.list(["repo"], params("q=@dependabot&base=main")).items.map((m) => m.num),
  ).toEqual([2]);
  expect(
    metrics.merges.list(["repo"], params("base=release/next&order=old")).items.map((m) => m.num),
  ).toEqual([1, 5]);
});

test("existing repositories resume bounded history reads across failures, pauses and restarts", async () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE fetched(repo TEXT PRIMARY KEY,stamp TEXT)");
  db.run("INSERT INTO fetched VALUES(?,?)", ["repo", new Date().toISOString()]);
  const metrics = new Metrics(db);
  const cursors: string[] = [];
  let fail = false;
  const request = (async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (!query.includes("query Merges"))
      return page([{ ...merged(11), title: "Current", updatedAt: new Date().toISOString() }]);
    cursors.push(variables.after ?? "start");
    if (fail) return new Response("", { status: 503 });
    return variables.after
      ? page([merged(8), merged(11)])
      : page([merged(10), merged(9)], "second");
  }) as typeof fetch;
  await metrics.refresh(["repo"], undefined, request);
  expect(metrics.merges.list(["repo"])).toMatchObject({ total: 3, pending: ["repo"] });
  fail = true;
  await metrics.refresh(["repo"], undefined, request);
  expect(metrics.syncStatuses()[0].state).toBe("ok");
  expect(metrics.merges.list(["repo"])).toMatchObject({ total: 3, pending: ["repo"] });
  const next = new Metrics(db);
  await next.refresh(["repo"], () => true, request);
  fail = false;
  await next.refresh(["repo"], undefined, request);
  await next.refresh(["repo"], undefined, request);
  expect(cursors).toEqual(["start", "second", "second"]);
  const history = next.merges.list(["repo"]);
  expect(history.pending).toEqual([]);
  expect(history.items.map((m) => m.num)).toEqual([11, 10, 9, 8]);
  expect(history.items[0].title).toBe("Current");
});

test("merge history applies project and exact PR scope before paging, even with equal timestamps", () => {
  const merges = new MergeHistory(new Database(":memory:"));
  merges.save(
    "first",
    Array.from({ length: 13 }, (_, n) => merged(n + 1, 1)),
  );
  merges.save("second", [merged(1, 1)]);
  merges.save("removed", [merged(1)]);
  const repos = ["first", "second"];
  expect(merges.list(repos, params("repo=removed")).total).toBe(0);
  expect(merges.list(repos, params("q=%231")).items.map((m) => m.repo)).toEqual(repos);
  expect(merges.list(repos, params("q=%25")).total).toBe(0);
  expect(merges.list(repos, params("repo=first&page=999")).items.map((m) => m.num)).toEqual([
    3, 2, 1,
  ]);
  expect(merges.list(repos, params("order=old&page=1")).items.map((m) => m.num)).toEqual([
    11, 12, 13, 1,
  ]);
  expect(merges.list([])).toMatchObject({ total: 0, pending: [] });
});

test("the private merge list matches Resumen and invalidates cached responses when new merges arrive", async () => {
  const q = new Queue();
  const dashboard = new Dashboard(
    new Worker(q),
    new Releases(q.db),
    ["repo"],
    [],
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
  );
  const token = "a".repeat(64);
  const read = (etag = "") =>
    dashboard.handle(
      new Request("https://stitch.example/dashboard/merges", {
        headers: { cookie: "__Host-stitch=" + token, "if-none-match": etag },
      }),
    );
  expect((await read()).status).toBe(401);
  dashboard.sessions.set(token, { csrf: "private", expires: Date.now() + 60000 });
  dashboard.metrics.merges.save("repo", [merged(1)]);
  dashboard.metrics.merges.save("hidden", [merged(2)]);
  const response = await read();
  expect(response.status).toBe(200);
  const snapshot = dashboard.snapshot("private");
  expect(await response.json()).toEqual(snapshot.merges);
  expect(snapshot.merges.total).toBe(1);
  expect(snapshot.rowsTotal).toBe(0);
  const etag = response.headers.get("etag")!;
  expect((await read(etag)).status).toBe(304);
  dashboard.metrics.merges.save("repo", [merged(3)]);
  expect(await (await read(etag)).json()).toMatchObject({ total: 2 });
});

test("new merges from managed and unrelated branches share a timeline after initial sync", async () => {
  const metrics = new Metrics(new Database(":memory:"));
  const synced = new Date().toISOString();
  const managed = {
    ...merged(33),
    mergedAt: synced,
    updatedAt: synced,
    headRefName: "stitch/managed",
    headRefOid: "head",
    isCrossRepository: false,
    reviews: { totalCount: 0, nodes: [] },
    comments: { nodes: [] },
    labels: { nodes: [] },
    commits: { totalCount: 1 },
  };
  const responses = (nodes: unknown[]) =>
    Object.assign(async () => page(nodes), { preconnect: fetch.preconnect });
  await metrics.sync("repo", responses([merged(7)]));
  const request = responses([managed, { ...merged(16), updatedAt: synced }, merged(7)]);
  await metrics.sync("repo", request);
  await metrics.sync("repo", request);
  expect(metrics.merges.list(["repo"]).items.map((m) => m.num)).toEqual([33, 16, 7]);
  expect(metrics.rows().map((m) => m.num)).toEqual([33]);
});

test("a malformed or interrupted history page never advances the cursor", async () => {
  const history = new MergeHistory(new Database(":memory:"));
  history.recordCursor("repo", "saved");
  const next = { nodes: [merged(1)], pageInfo: { hasNextPage: false, endCursor: null } };
  const active = () => false;
  await expect(
    history.backfill(
      "repo",
      async () => ({ ...next, nodes: [merged(2), { ...merged(1), mergedAt: null }] }),
      active,
    ),
  ).rejects.toThrow("Incomplete");
  await expect(
    history.backfill(
      "repo",
      async () => ({ ...next, pageInfo: { hasNextPage: true, endCursor: "saved" } }),
      active,
    ),
  ).rejects.toThrow("cursor");
  let stopped = false;
  await history.backfill(
    "repo",
    async () => {
      stopped = true;
      return next;
    },
    () => stopped,
  );
  expect(history.list(["repo"])).toMatchObject({ total: 0, pending: ["repo"] });
  await history.backfill(
    "repo",
    async (cursor) => {
      expect(cursor).toBe("saved");
      return next;
    },
    active,
  );
  expect(history.list(["repo"])).toMatchObject({ total: 1, pending: [] });
});

test("initial sync rejects incomplete merge evidence and retries from the beginning", async () => {
  for (const problem of ["missing", "repeated", "timestamp"]) {
    const metrics = new Metrics(new Database(":memory:"));
    const request = (async () =>
      problem === "timestamp"
        ? page([{ ...merged(1), mergedAt: null }])
        : Response.json({
            data: {
              repository: {
                pullRequests: {
                  nodes: [merged(1)],
                  pageInfo: {
                    hasNextPage: true,
                    endCursor: problem === "missing" ? null : "stuck",
                  },
                },
              },
            },
          })) as unknown as typeof fetch;
    await expect(metrics.sync("repo", request)).rejects.toThrow(/cursor|Incomplete/);
    expect(metrics.merges.list(["repo"])).toMatchObject({ total: 0, pending: ["repo"] });
    expect(metrics.syncStatuses()[0].state).toBe("error");
    await metrics.sync("repo", (async () =>
      page([merged(1), merged(2)])) as unknown as typeof fetch);
    expect(metrics.merges.list(["repo"])).toMatchObject({ total: 2, pending: [] });
  }
});

test("a cursor cycle cannot complete initial history or advance a restarted backfill", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const keys = ["A", "B", "A", null];
  let calls = 0;
  await expect(
    metrics.sync("repo", (async () => page([merged(1)], keys[calls++])) as unknown as typeof fetch),
  ).rejects.toThrow("cursor");
  expect(calls).toBe(3);
  expect(metrics.merges.list(["repo"])).toMatchObject({ total: 0, pending: ["repo"] });
  const backfill = (cursor: string | null, n: number) =>
    new MergeHistory(db).backfill(
      "repo",
      async () => ({ nodes: [merged(n)], pageInfo: { hasNextPage: !!cursor, endCursor: cursor } }),
      () => false,
    );
  await backfill("A", 1);
  await backfill("B", 2);
  await expect(backfill("A", 3)).rejects.toThrow("cursor");
  expect(metrics.merges.list(["repo"])).toMatchObject({ total: 2, pending: ["repo"] });
  await backfill(null, 3);
  expect(metrics.merges.list(["repo"])).toMatchObject({ total: 3, pending: [] });
});

test("a resumed pre-upgrade cursor participates in cycle detection across restarts", async () => {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE github_merge_history(repo TEXT PRIMARY KEY, cursor TEXT);
          INSERT INTO github_merge_history VALUES('repo','A')`);
  const resume = (after: string, next: string | null, num: number) =>
    new MergeHistory(db).backfill(
      "repo",
      async (cursor) => {
        expect(cursor).toBe(after);
        return { nodes: [merged(num)], pageInfo: { hasNextPage: !!next, endCursor: next } };
      },
      () => false,
    );
  await resume("A", "B", 1);
  await expect(resume("B", "A", 2)).rejects.toThrow("Repeated GitHub merge cursor");
  expect(new MergeHistory(db).list(["repo"])).toMatchObject({ total: 1, pending: ["repo"] });
  await resume("B", null, 3);
  expect(new MergeHistory(db).list(["repo"])).toMatchObject({ total: 2, pending: [] });
});

test("multi-repository newest-first selects walk idx_github_merges_time without a temporary B-tree and short-circuit empty results", () => {
  const db = new Database(":memory:");
  const merges = new MergeHistory(db);
  const repos = ["alpha", "beta", "gamma"];
  for (const [i, repo] of repos.entries()) {
    merges.save(
      repo,
      Array.from({ length: 6 }, (_, n) => ({
        ...merged(n + 1, n * 3 + i),
        title: n % 2 === 0 ? `Fix auth ${repo} ${n + 1}` : `Update ${repo} ${n + 1}`,
        baseRefName: n % 2 === 0 ? "main" : "release/next",
      })),
    );
  }
  merges.recordCursor("alpha", null);

  const capture = (run: () => unknown) => {
    const sqls: string[] = [];
    const original = db.query.bind(db);
    db.query = ((sql: string) => {
      sqls.push(sql);
      return original(sql);
    }) as typeof db.query;
    try {
      run();
    } finally {
      db.query = original;
    }
    return sqls;
  };
  const plan = (sql: string) =>
    db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => row.detail)
      .join("\n");

  for (const query of ["", "base=main", "q=auth"]) {
    const sqls = capture(() => merges.list(repos, params(query)));
    const countSql = sqls.find((s) => s.startsWith("SELECT count(*)"))!;
    const selectSql = sqls.find((s) => s.startsWith("SELECT repo,num,title"))!;
    expect(countSql).toContain("WHERE repo IN (");
    expect(countSql).not.toContain("+repo IN (");
    expect(selectSql).toContain("WHERE +repo IN (");
    const selectPlan = plan(selectSql);
    expect(selectPlan).toContain("USING INDEX idx_github_merges_time");
    expect(selectPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  }

  for (const query of ["repo=alpha", "q=%231", "order=old"]) {
    const sqls = capture(() => merges.list(repos, params(query)));
    const selectSql = sqls.find((s) => s.startsWith("SELECT repo,num,title"))!;
    expect(selectSql).toContain("WHERE repo IN (");
    expect(selectSql).not.toContain("+repo IN (");
  }

  const zeroTotalSqls = capture(() => {
    const result = merges.list(repos, params("q=does-not-exist"));
    expect(result).toEqual({
      items: [],
      total: 0,
      page: 0,
      pageSize: 10,
      pages: 1,
      pending: ["beta", "gamma"],
    });
  });
  expect(zeroTotalSqls.some((s) => s.startsWith("SELECT count(*)"))).toBe(true);
  expect(zeroTotalSqls.some((s) => s.startsWith("SELECT repo,num,title"))).toBe(false);
  expect(zeroTotalSqls.some((s) => s.includes("FROM github_merge_history"))).toBe(true);

  for (const [scope, query] of [
    [[], ""],
    [repos, "repo=removed"],
  ] as const) {
    const emptySqls = capture(() => {
      expect(merges.list([...scope], params(query))).toEqual({
        items: [],
        total: 0,
        page: 0,
        pageSize: 10,
        pages: 1,
        pending: [],
      });
    });
    expect(emptySqls).toEqual([]);
  }
});

test("multi-repository merge listing preserves exact ordering, filtering, and pagination across all modes", () => {
  const db = new Database(":memory:");
  const merges = new MergeHistory(db);
  const repos = ["alpha", "beta"];
  merges.save("alpha", [
    { ...merged(1, 10), title: "Auth login", baseRefName: "main", author: { login: "alice" } },
    { ...merged(2, 10), title: "Docs update", baseRefName: "release/next" },
    { ...merged(3, 20), title: "Auth refresh", baseRefName: "main" },
    ...Array.from({ length: 10 }, (_, i) => merged(10 + i, 30 + i)),
  ]);
  merges.save("beta", [
    { ...merged(1, 10), title: "Auth token", baseRefName: "main" },
    { ...merged(2, 20), title: "Build fix", baseRefName: "main" },
  ]);
  merges.save("hidden", [{ ...merged(99, 999), title: "Auth hidden", baseRefName: "main" }]);
  merges.recordCursor("alpha", null);

  const expected = (query: string, listRepos = repos) => {
    const p = params(query);
    const requested = p.get("repo");
    const scope = [...new Set(listRepos.filter((r) => !requested || r === requested))];
    const base = p.get("base");
    const q = p.get("q")?.trim();
    const oldest = p.get("order") === "old";
    const rows = db
      .query<
        {
          repo: string;
          num: number;
          title: string;
          author: string | null;
          base: string;
          branch: string;
          merged: number;
          sha: string | null;
        },
        []
      >("SELECT repo,num,title,author,base,branch,merged,sha FROM github_merges")
      .all()
      .filter((r) => scope.includes(r.repo))
      .filter((r) => !base || r.base === base)
      .filter((r) => {
        if (!q) return true;
        if (/^#?\d+$/.test(q)) return r.num === Number(q.replace(/^#/, ""));
        const hay =
          `${r.repo} ${r.title} @${r.author ?? ""} ${r.branch} ${r.base} ${r.sha ?? ""}`.toLowerCase();
        return hay.includes(q.toLowerCase());
      })
      .sort((a, b) => {
        if (a.merged !== b.merged) return oldest ? a.merged - b.merged : b.merged - a.merged;
        if (a.repo !== b.repo) return a.repo.localeCompare(b.repo);
        return oldest ? a.num - b.num : b.num - a.num;
      });
    const pageSize = 10;
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const n = Number(p.get("page"));
    const page = Number.isSafeInteger(n) ? Math.max(0, Math.min(n, pages - 1)) : 0;
    const items = rows.slice(page * pageSize, (page + 1) * pageSize);
    const pending = scope.filter((r) => r !== "alpha");
    return { items, total, page, pageSize, pages, pending };
  };

  for (const query of [
    "",
    "page=1",
    "page=999",
    "page=-5",
    "base=main",
    "q=auth",
    "q=auth&base=main",
    "q=1",
    "q=%231",
    "order=old",
    "order=old&page=1",
    "repo=alpha",
    "repo=alpha&page=999",
    "repo=removed",
    "q=nomatch",
  ]) {
    expect(merges.list(repos, params(query))).toEqual(expected(query));
  }
  expect(merges.list([], params("page=2"))).toEqual(expected("page=2", []));
});
