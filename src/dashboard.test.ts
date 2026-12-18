import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { Worker } from "./worker";
import { Releases } from "./releases";
import { Dashboard } from "./dashboard";
import { summarize, classify } from "./metrics";
const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";
import { GitHubLogin } from "./oauth";
function setup(owner = "42") {
  const q = new Queue();
  const panel = new Dashboard(
    new Worker(q),
    new Releases(q.db),
    [repo, "spoty-stats"],
    [repo],
    new GitHubLogin({ client: "test", key: "test", owner }, (async (
      url: string,
    ) =>
      url.endsWith("/user")
        ? Response.json({ id: 42 })
        : Response.json({ access_token: "test" })) as unknown as typeof fetch),
  );
  let cookie = "";
  async function send(
    path: string,
    body?: Record<string, string>,
    from = origin,
  ) {
    const r = await panel.handle(
      new Request(origin + "/dashboard" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie, origin: from },
        body: body ? new URLSearchParams(body) : undefined,
      }),
    );
    if (r.headers.has("set-cookie"))
      cookie = r.headers.getSetCookie().at(-1)!.split(";")[0];
    return r;
  }
  async function login() {
    const url = new URL((await send("/login")).headers.get("location")!);
    expect(url.searchParams.has("scope")).toBeFalse();
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    return send("/callback?code=test&state=" + url.searchParams.get("state"));
  }
  return { panel, send, login };
}
test("private data and manual releases require authentication, same origin and CSRF", async () => {
  const { panel, send, login } = setup();
  expect(await (await send("")).text()).not.toContain(repo);
  expect((await send("/release", { repo })).status).toBe(403);
  expect((await send("/callback?code=test&state=bad")).status).toBe(403);
  expect((await setup("123").login()).status).toBe(403);
  const auth = await login();
  expect(auth.headers.getSetCookie().at(-1)).toContain(
    "HttpOnly; Secure; SameSite=Lax",
  );
  const page = await (await send("")).text();
  const csrf = page.match(/name="csrf" value="([a-f0-9]+)"/)![1];
  const data = { csrf, repo, confirm: repo };
  expect((await send("/release", data, "https://example.org")).status).toBe(
    403,
  );
  expect((await send("/release", { ...data, csrf: "bad" })).status).toBe(403);
  expect(
    (
      await send("/release", {
        ...data,
        repo: "spoty-stats",
        confirm: "spoty-stats",
      })
    ).status,
  ).toBe(400);
  expect(panel.releases.list().length).toBe(0);
  expect((await send("/release", data)).headers.get("location")).toContain(
    "queued",
  );
  expect((await send("/release", data)).status).toBe(403);
  expect(panel.releases.list()[0]).toMatchObject({ repo, state: "queued" });
});
test("updated refs, reviews and rejected PRs use independent signals", () => {
  const p = {
    headRefOid: "123",
    state: "CLOSED",
    labels: { nodes: [] },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0 },
    number: 22,
  };
  const r = summarize(p, repo);
  expect(r.rejected).toBeFalse();
  expect(
    summarize(
      { ...p, headRefOid: "456", reviewDecision: "CHANGES_REQUESTED" },
      repo,
      r,
    ),
  ).toMatchObject({ modified: true, rejected: true, reviewed: true });
  expect(
    classify(
      [r],
      [
        {
          id: "abc",
          state: "done",
          repo,
          items: [{ pr: 22, head_sha: "123", paths: [] }],
          head: "result",
          started: 1,
          base_sha: "base",
          attempt: 1,
        },
      ],
    )[0],
  ).toMatchObject({ reviewed: true, integrated: true });
});
test("PR titles never break out of the script", async () => {
  const { panel, send, login } = setup();
  await panel.metrics.sync(repo, (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: 1,
                title: "</script><img src=x>",
                headRefName: "stitch/test",
                labels: { nodes: [] },
                reviews: { totalCount: 0 },
                commits: { totalCount: 1 },
              },
            ],
          },
        },
      },
    })) as unknown as typeof fetch);
  await login();
  const page = await (await send("")).text();
  expect(page).not.toContain("</script><img");
  const code = page.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  expect(() => new Function(code)).not.toThrow();
});

test("the live flow is private, groups the exact input revisions, and keeps retries before a PR exists", async () => {
  const { panel, send, login } = setup();
  const unauthenticated = await send("/data");
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.text()).toBe("");
  panel.lastTick = Date.now();
  const { db } = panel.worker.q;
  const inputs = [
    { pr: 42, head_sha: "original", paths: ["src/test.ts"] },
    { pr: 43, head_sha: "other", paths: ["src/other.ts"] },
  ];
  const first = {
    repo,
    id: "first",
    attempt: 1,
    base_sha: "base",
    items: inputs,
    started: 1,
    pr: 44,
    head: "result",
    state: "superseded",
    session: "cse_private",
  } as const;
  panel.worker.save(first, "superseded");
  panel.worker.save(
    {
      repo,
      id: "second",
      attempt: 2,
      previous_pr: 44,
      items: inputs,
      base_sha: "base",
      started: 2,
      state: "awaiting",
      review: { model: "opus", reasons: ["ci-retry"], lines: 145, files: 2 },
    },
    "awaiting",
  );
  panel.worker.save(
    { ...first, id: "inactive", repo: "asaichi-coffee" },
    "hold",
  );
  for (const [project, num, sha] of [
    [repo, 42, "original"],
    [repo, 43, "new-head"],
    ["spoty-stats", 42, "original"],
    ["asaichi-coffee", 42, "original"],
  ] as const) {
    const row = {
      repo: project,
      num,
      sha,
      updated: "2026-12-11T04:00:00Z",
      state: "OPEN",
      reviewed: false,
    };
    db.run("INSERT INTO metrics VALUES (?,?,?)", [
      project,
      num,
      JSON.stringify(row),
    ]);
  }
  await login();
  const res = await send("/data");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("content-type")).toContain("application/json");
  const snapshot = await res.json();
  expect(snapshot.worker.healthy).toBeTrue();
  expect(snapshot.batches.map((b: any) => b.id)).toEqual(["second", "first"]);
  expect(snapshot.batches[0]).toMatchObject({
    previous_pr: 44,
    attempt: 2,
    state: "awaiting",
    review: { model: "opus", reasons: ["ci-retry"], lines: 145, files: 2 },
    items: [
      { pr: 42, sha: "original", files: 1 },
      { pr: 43, sha: "other", files: 1 },
    ],
  });
  expect(snapshot.batches[0].pr).toBeUndefined();
  expect(snapshot.batches[1].review).toBeUndefined();
  expect(snapshot.rows.length).toBe(3);
  expect(snapshot.rows.filter((r: any) => r.batchId)).toEqual([
    expect.objectContaining({
      repo,
      num: 42,
      batchId: "second",
      batchState: "awaiting",
      reviewed: false,
    }),
  ]);
  for (const value of [
    "src/test.ts",
    "cse_private",
    "inactive",
    "asaichi-coffee",
  ])
    expect(JSON.stringify(snapshot)).not.toContain(value);
  expect((await send("/logout", { csrf: snapshot.csrf })).status).toBe(303);
  expect((await send("/data")).status).toBe(401);
});

test("a hold is not a PR rejection and releases are capped per project", async () => {
  const { panel } = setup();
  const { db } = panel.worker.q;
  panel.worker.save(
    {
      repo,
      id: "paused",
      attempt: 1,
      base_sha: "base",
      started: 1,
      state: "hold",
      items: [{ pr: 1, head_sha: "sha", paths: [] }],
    },
    "hold",
    "No result after 1h",
  );
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    1,
    JSON.stringify({
      repo,
      num: 1,
      sha: "sha",
      state: "OPEN",
      reviewed: false,
      rejected: false,
    }),
  ]);
  for (let i = 0; i < 15; i++) {
    const project = i === 0 ? "spoty-stats" : repo;
    db.run("INSERT INTO releases VALUES(?,?,?)", [
      project,
      String(i),
      JSON.stringify({
        repo: project,
        version: String(i),
        start: i,
        state: "done",
      }),
    ]);
  }
  const data = panel.snapshot("token");
  expect(data.rows[0]).toMatchObject({
    batchId: "paused",
    integrated: false,
    rejected: false,
  });
  expect(data.batches[0].message).toBe("No result after 1h");
  expect(data.releases).toHaveLength(13);
  expect(data.releases.at(-1)?.repo).toBe("spoty-stats");
});
