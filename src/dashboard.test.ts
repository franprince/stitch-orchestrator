import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { Worker } from "./worker";
import { Releases } from "./releases";
import { Dashboard } from "./dashboard";
import { Loops } from "./loops";
import { ownRepo, StitchLoops } from "./loop-api";
import { summarize, classify } from "./metrics";
import { uiText } from "./ui/frame";
const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";
import { GitHubLogin } from "./oauth";
function setup(owner = "42", env?: Record<string, string>) {
  const q = new Queue();
  const panel = new Dashboard(
    new Worker(q, undefined, undefined, env),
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
function setupWithLoops(repos: string[]) {
  const app = setup();
  const { panel } = app;
  const stopped = () => false;
  panel.loops = new Loops(
    panel.worker.q.db,
    repos,
    new StitchLoops("test", () => "", stopped),
    stopped,
    panel.metrics,
  );
  return app;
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
  const response = await send("");
  expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
  const page = await response.text();
  const csrf = page.match(/name="csrf" value="([a-f0-9]+)"/)![1];
  const data = { csrf, repo, confirm: repo };
  expect((await send("/release", data, "null")).status).toBe(403);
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
test("only an authenticated owner can queue one review of the displayed commit", async () => {
  const { panel, send, login } = setup();
  const sha = "a".repeat(40);
  const row = {
    repo,
    num: 24,
    sha,
    state: "OPEN",
    base: "develop",
    updated: "2026-12-18",
    draft: false,
    conflict: true,
    rejected: false,
  };
  const save = (fields = {}) =>
    panel.worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      row.num,
      JSON.stringify({ ...row, ...fields }),
    ]);
  save();
  const form = { repo, pr: "24", sha, csrf: "", batch: "" };
  let wakes = 0;
  panel.wake = () => {
    wakes++;
  };
  expect((await send("/review", form)).status).toBe(403);
  await login();
  form.csrf = (await (await send("/data")).json()).csrf;
  expect((await send("/review", form, "null")).status).toBe(403);
  expect((await send("/review", { ...form, csrf: "bad" })).status).toBe(403);
  panel.batchRepos = [repo];
  for (const invalid of [
    { pr: "0" },
    { pr: "24.0" },
    { sha: "a" },
    { repo: "spoty-stats" },
  ])
    expect((await send("/review", { ...form, ...invalid })).status).toBe(400);
  for (const stale of [{ pr: "25" }, { sha: "b".repeat(40) }, { batch: "old" }])
    expect((await send("/review", { ...form, ...stale })).status).toBe(409);
  for (const fields of [
    { draft: true },
    { state: "CLOSED" },
    { state: "MERGED" },
    { base: "main" },
    { rejected: true },
  ]) {
    save(fields);
    expect((await send("/review", form)).status).toBe(409);
  }
  save();
  const change = (s: string) =>
    panel.worker.controls.change(new URLSearchParams(s), [repo]);
  change("action=pause&revision=0");
  expect((await send("/review", form)).status).toBe(409);
  change("action=resume&revision=1&limit=6&cap." + repo + "=0");
  expect((await send("/review", form)).status).toBe(409);
  change("action=save&revision=2&limit=6&cap." + repo + "=");
  change("action=stop&scope=" + repo + "&revision=3");
  expect((await send("/review", form)).status).toBe(409);
  change("action=start&scope=" + repo + "&revision=4");
  expect(wakes).toBe(0);
  expect(panel.worker.requests.pending(repo)).toEqual([]);
  const response = await send("/review", form);
  expect(response.headers.get("content-type")).toContain("application/json");
  const { csrf, result } = await response.json();
  expect(result).toBe("queued");
  expect((await send("/review", form)).status).toBe(403);
  expect((await send("/review", { ...form, csrf })).status).toBe(409);
  expect(wakes).toBe(1);
  expect(panel.worker.all()).toEqual([]);
  expect(new Worker(panel.worker.q).requests.pending(repo)).toEqual([
    { repo, num: 24, sha },
  ]);
  expect(panel.snapshot(csrf).rows[0]).toMatchObject({
    conflict: true,
    reviewAction: { status: "queued" },
  });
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

// Run the served script on #releases, retaining the option values and row text.
function renderReleases(html: string) {
  const code = html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  class Element {
    constructor(_label = "", public value = "") {}
    hidden = false;
    disabled = false;
    onchange!: () => void;
    children: (Element | string)[] = [];
    classList = { toggle() {} };
    setAttribute() {}
    querySelector() {
      return new Element();
    }
    append(...nodes: (Element | string)[]) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes: Element[]) {
      this.children = nodes;
      // A select defaults to the first option when its options are replaced.
      this.value = nodes[0]?.value ?? "";
    }
    toString(): string {
      return this.children.join(" ");
    }
  }
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const document = {
    getElementById: get,
    querySelectorAll: () => [],
    createElement: () => new Element(),
    createElementNS: () => new Element(),
    addEventListener() {},
  };
  const run = new Function("document", "window", "location", "Option", "setInterval", code);
  run(document, {}, { hash: "#releases" }, Element, () => {});
  const values = (id: string) =>
    get(id).children.map((o) => typeof o === "string" ? o : o.value);
  return { get, values };
}

test("Releases keeps Loop projects visible and selectable without enabling publication", async () => {
  const { login, send } = setupWithLoops([repo, ownRepo]);
  await login();
  const { get, values } = renderReleases(await (await send("")).text());
  const choices = ["", repo, "spoty-stats", ownRepo];
  expect(values("repo")).toEqual(choices);
  expect(values("target")).toEqual([repo]);
  expect(get("projects").children).toHaveLength(3);
  expect(String(get("projects"))).toContain(ownRepo);
  get("repo").value = ownRepo;
  get("repo").onchange();
  expect(values("repo")).toEqual(choices);
  expect(get("repo").value).toBe(ownRepo);
  expect(get("publication").hidden).toBeFalse();
  expect(get("projects").children).toHaveLength(1);
  expect(String(get("projects"))).toContain(ownRepo);
  expect(String(get("projects"))).toContain("Releases desactivadas");
  expect(get("new").disabled).toBeTrue();
});

test("the map keeps each project's latest attempt per PR, including partially retried groups", () => {
  const latestBatches = new Function(
    uiText("batch-map.js") + "\nreturn latestBatches;",
  )();
  const one = { pr: 226, sha: "one" };
  const two = { pr: 227, sha: "two" };
  const history = [
    { repo, id: "manual", items: [one] },
    { repo, id: "recovery", items: [one] },
    { repo, id: "group", items: [one, two] },
    { repo: "spoty-stats", id: "other", items: [one] },
    { repo, id: "older", items: [{ ...two, sha: "earlier" }] },
  ];
  expect(latestBatches(history)).toEqual([
    history[0],
    { ...history[2], items: [two] },
    history[3],
  ]);
  expect(history[2].items).toEqual([one, two]);
  expect(history).toHaveLength(5);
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
test("existing installations get five PRs per batch without resetting saved controls", () => {
  const { panel } = setup();
  const saved = { limit: 100, caps: { [repo]: 12 }, paused: true, revision: 7 };
  panel.worker.q.db.run("UPDATE review_controls SET data=? WHERE id=1", [
    JSON.stringify(saved),
  ]);
  expect(panel.snapshot("token").quota).toMatchObject({
    ...saved,
    batchSize: 5,
    parallelBatches: 4,
    busySeconds: 30,
    idleSeconds: 120,
    singleMinutes: 60,
  });
});
test("worker and Loops settings save together, reject partial or stale edits and survive restart", async () => {
  const { panel, send, login } = setup();
  const boot = () => new Loops(
    panel.worker.q.db, [repo], new StitchLoops("test", () => "", () => false), () => false,
  );
  panel.loops = boot();
  let wakes = 0;
  panel.loops.wake = () => { wakes++; };
  await login();
  const state = async () => (await send("/data")).json();
  const before = await state();
  const form = {
    csrf: before.csrf, revision: "0", action: "save", limit: "100", batchSize: "7",
    parallelBatches: "2", busySeconds: "45", idleSeconds: "90", singleMinutes: "0",
    loopRevision: "0", loopLimit: "8",
  };
  for (const invalid of [
    { parallelBatches: "0" }, { parallelBatches: "5" }, { busySeconds: "14" },
    { busySeconds: "91" }, { idleSeconds: "241" }, { singleMinutes: "-1" },
    { singleMinutes: "1.5" }, { idleSeconds: "2e2" }, { loopLimit: "21" },
  ]) {
    expect((await send("/worker", { ...form, ...invalid })).status).toBe(400);
  }
  for (const key of ["revision", "loopRevision"])
    expect((await send("/worker", { ...form, [key]: "1" })).headers.get("location")).toContain("stale");
  expect((await state()).quota).toEqual(before.quota);
  expect((await state()).loopCapacity).toEqual(before.loopCapacity);
  expect(wakes).toBe(0);
  expect((await send("/worker", form)).status).toBe(303);
  expect(wakes).toBe(1);
  expect(boot().view()).toMatchObject({ revision: 1, limit: 8 });
  expect((await state()).loopCapacity).toMatchObject({ revision: 1, limit: 8, active: 0, pending: 0 });
  expect(new Worker(panel.worker.q).controls.read()).toMatchObject({
    revision: 1, parallelBatches: 2, busySeconds: 45, idleSeconds: 90, singleMinutes: 0, batchSize: 7, limit: 100,
  });
});
test("only the owner can persist limits, resume immediately or pause without touching releases", async () => {
  const { panel, send, login } = setup();
  const state = async () => await (await send("/data")).json();
  let wake = 0;
  panel.wake = () => {
    wake++;
  };
  const save = {
    action: "resume",
    limit: "100",
    batchSize: "3",
    revision: "0",
    "cap.spoty-stats": "0",
    ["cap." + repo]: "15",
  };
  expect((await send("/worker", save)).status).toBe(403);
  await login();
  const { csrf, quota } = await state();
  expect(quota.batchSize).toBe(5);
  for (const batchSize of ["0", "-1", "16", "1.5", "1e1", "", "NaN"]) {
    expect((await send("/worker", { ...save, csrf, batchSize })).status).toBe(
      400,
    );
  }
  expect((await state()).quota).toEqual(quota);
  expect(
    (await send("/worker", { ...save, csrf }, "https://example.org")).status,
  ).toBe(403);
  expect((await send("/worker", { ...save, csrf: "wrong" })).status).toBe(403);
  for (const limit of ["0", "-1", "1.5", "1e2", "10000", "", "NaN"])
    expect((await send("/worker", { ...save, csrf, limit })).status).toBe(400);
  expect(
    (await send("/worker", { ...save, csrf, "cap.other": "1" })).status,
  ).toBe(400);
  expect(
    (await send("/worker", { ...save, csrf, "cap.spoty-stats": "-1" })).status,
  ).toBe(400);
  expect(wake).toBe(0);
  expect((await send("/worker", { ...save, csrf })).status).toBe(303);
  expect(wake).toBe(1);
  expect((await send("/worker", { ...save, csrf })).status).toBe(403);
  const updated = await state();
  expect(updated.quota).toMatchObject({
    revision: 1,
    limit: 100,
    batchSize: 3,
    paused: false,
    order: [repo],
    caps: { [repo]: 15, "spoty-stats": 0 },
  });
  expect(new Worker(panel.worker.q).budget(panel.batchRepos)).toEqual(
    updated.quota,
  );
  expect(
    (await send("/worker", { ...save, csrf: updated.csrf })).headers.get(
      "location",
    ),
  ).toContain("stale");
  expect(
    (
      await send("/worker", {
        action: "pause",
        revision: "1",
        csrf: updated.csrf,
      })
    ).status,
  ).toBe(303);
  const paused = await state();
  expect(paused.quota).toMatchObject({ order: [], paused: true, limit: 100 });
  await send("/worker", {
    action: "save",
    limit: "90",
    revision: "2",
    csrf: paused.csrf,
    "cap.spoty-stats": "",
  });
  const edited = await state();
  expect(edited.quota.paused).toBeTrue();
  expect(edited.quota.caps).toEqual({ [repo]: 15 });
  expect(edited.quota.limit).toBe(90);
  expect(edited.quota.batchSize).toBe(3);
  expect(wake).toBe(1);
  expect(panel.releases.list()).toEqual([]);
});
test("full pause persists, blocks manual releases, and respects individual scopes on global resume", async () => {
  const { panel, send, login } = setup();
  await login();
  const state = async () => await (await send("/data")).json();
  async function control(action: string, scope: string) {
    const { csrf, quota } = await state();
    return send("/worker", {
      csrf,
      scope,
      action,
      revision: String(quota.revision),
    });
  }
  expect((await control("stop", "other")).status).toBe(400);
  expect((await control("stop", repo)).status).toBe(303);
  expect((await state()).quota.order).toEqual(["spoty-stats"]);
  const { csrf } = await state();
  const result = await send("/release", { repo, confirm: repo, csrf });
  expect(result.headers.get("location")).toBe("/dashboard?worker=blocked");
  expect(panel.releases.enqueue(repo, "cli-1")).toBeFalse();
  await control("stop", "*");
  expect((await state()).quota.order).toEqual([]);
  expect(new Worker(panel.worker.q).controls.stopped("spoty-stats")).toBeTrue();
  await control("start", "*");
  expect((await state()).stopped).toEqual([repo]);
  expect(panel.worker.controls.stopped(repo)).toBeTrue();
  expect(panel.worker.controls.stopped("spoty-stats")).toBeFalse();
  expect(panel.releases.list()).toEqual([]);
  await control("start", repo);
  expect((await state()).stopped).toEqual([]);
});

test("release notes are loaded on demand within the signed-in project's scope", async () => {
  const { panel, send, login } = setup();
  const db = panel.worker.q.db;
  const path = "/release-notes?version=v1&repo=";
  for (const name of [repo, "not-enabled"]) {
    db.run("INSERT INTO releases VALUES(?,?,?)", [
      name,
      "v1",
      JSON.stringify({
        repo: name,
        version: "v1",
        state: "done",
        main: "base",
        sha: "head",
        pr: 1,
      }),
    ]);
    db.run("INSERT INTO release_notes VALUES(?,?,?,?,?)", [
      name,
      "v1",
      "base",
      "head",
      JSON.stringify({ stats: "private notes" }),
    ]);
  }
  expect((await send(path + repo)).status).toBe(401);
  await login();
  expect((await send(path + "not-enabled")).status).toBe(404);
  expect((await send(path + "spoty-stats")).status).toBe(404);
  const r = await send(path + repo);
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(await r.json()).toEqual({ stats: "private notes" });
  expect(await (await send("/data")).text()).not.toContain("private notes");
});

test("metrics sync computes preliminary eligibility without storing raw paths and snapshot prefers matching worker status", async () => {
  const { panel } = setup();
  const sha = (ch: string) => ch.repeat(40);
  const mkNode = (
    number: number,
    oid: string,
    files: { path: string; changeType: string }[],
    totalCount: number,
    additions: number,
    deletions = 0,
  ) => ({
    number,
    title: "PR #" + number,
    state: "OPEN",
    updatedAt: "2026-12-17T10:00:00Z",
    headRefName: "stitch/pr-" + number,
    headRefOid: oid,
    baseRefName: "develop",
    reviewDecision: null,
    isDraft: false,
    isCrossRepository: false,
    additions,
    deletions,
    mergeable: "MERGEABLE",
    files: { totalCount, nodes: files },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0 },
    labels: { nodes: [] },
  });

  await panel.metrics.sync(repo, (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              mkNode(101, sha("a"), [{ path: "package.json", changeType: "MODIFIED" }], 1, 10),
              mkNode(102, sha("b"), [{ path: ".github/workflows/ci.yml", changeType: "MODIFIED" }], 1, 12),
              mkNode(103, sha("c"), [{ path: "src/migrations/001.sql", changeType: "ADDED" }], 1, 20),
              mkNode(104, sha("d"), [{ path: "src/a.ts", changeType: "MODIFIED" }], 35, 200),
              mkNode(105, sha("e"), [{ path: "src/b.ts", changeType: "RENAMED" }], 1, 30),
              mkNode(106, sha("f"), [{ path: "src/clean.ts", changeType: "MODIFIED" }], 1, 40),
            ],
          },
        },
      },
    })) as unknown as typeof fetch);

  // Worker records authoritative solo-wait for #106 on current SHA,
  // integrating wait for #101 (must not mask permanent GraphQL exclusion),
  // and stale worker status for #105 on an old SHA (must fall back to preliminary).
  panel.worker.recordEligibility(repo, 106, sha("f"), {
    status: "waiting",
    reason: "solo-wait",
    until: Date.now() + 20 * 60000,
    source: "worker",
  });
  panel.worker.recordEligibility(repo, 101, sha("a"), {
    status: "waiting",
    reason: "integrating",
    source: "worker",
  });
  panel.worker.recordEligibility(repo, 105, sha("0"), {
    status: "waiting",
    reason: "file-overlap",
    source: "worker",
  });

  const snap = panel.snapshot("tok");
  const byNum = new Map(snap.rows.map((r) => [r.num, r]));
  expect(byNum.get(101)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
    source: "preliminary",
  });
  expect(byNum.get(102)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
    source: "preliminary",
  });
  expect(byNum.get(103)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
    source: "preliminary",
  });
  expect(byNum.get(104)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["too-many-files"],
    files: 35,
    source: "preliminary",
  });
  expect(byNum.get(105)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["renamed-files"],
    source: "preliminary",
  });
  expect(byNum.get(106)?.eligibility).toMatchObject({
    status: "waiting",
    reason: "solo-wait",
    source: "worker",
  });

  // Data minimization: raw file paths must never be persisted in metrics or served in snapshot.
  const rawMetrics = panel.worker.q.db
    .query<{ data: string }, []>("SELECT data FROM metrics")
    .all()
    .map((x) => x.data)
    .join("\n");
  const serialized = JSON.stringify(snap) + "\n" + rawMetrics;
  for (const path of [
    "package.json",
    ".github/workflows/ci.yml",
    "src/migrations/001.sql",
    "src/clean.ts",
  ]) {
    expect(serialized).not.toContain(path);
  }
});

test("dashboard UI renders eligibility badges, blocker details without 1h wait text, and eligibility filter", async () => {
  const { panel, send, login } = setup();
  const db = panel.worker.q.db;
  const rows = [
    {
      repo,
      num: 201,
      title: "Touches restricted file",
      sha: "a".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:00:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "excluded",
        reasons: ["restricted-paths"],
        files: 1,
        lines: 20,
        restricted: 1,
        source: "preliminary",
      },
    },
    {
      repo,
      num: 202,
      title: "Too large and renamed",
      sha: "b".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:01:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "excluded",
        reasons: [
          "too-many-files",
          "too-many-lines",
          "too-many-non-backend-lines",
          "renamed-files",
        ],
        files: 35,
        lines: 2700,
        renamed: 2,
        source: "worker",
      },
    },
    {
      repo,
      num: 203,
      title: "Waiting solo PR",
      sha: "c".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:02:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "waiting",
        reason: "solo-wait",
        until: Date.now() + 25 * 60000,
        source: "worker",
      },
    },
    {
      repo,
      num: 204,
      title: "Blocked by integration PR",
      sha: "d".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:03:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "waiting",
        reason: "integrating",
        source: "worker",
      },
    },
  ];
  for (const r of rows) {
    db.run("INSERT INTO metrics VALUES(?,?,?)", [repo, r.num, JSON.stringify(r)]);
  }
  await login();
  const page = await (await send("")).text();
  expect(page).toContain('id="eligibility"');
  expect(page).toContain('value="excluded">Revisión manual</option>');
  expect(page).toContain('value="waiting">Esperando lote</option>');

  // Execute the panel script against a minimal DOM harness to verify rendering branches.
  const code = page.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  const makeNode = (tag: string): any => {
    const node: any = {
      tagName: tag.toUpperCase(),
      className: "",
      children: [],
      dataset: {},
      attributes: {},
      value: "",
      hidden: false,
      open: false,
      disabled: false,
      title: "",
      selectedOptions: [{ text: "" }],
      parentElement: { hidden: false },
      classList: {
        toggle: () => {},
        add: () => {},
      },
      setAttribute(k: string, v: string) {
        this.attributes[k] = v;
      },
      removeAttribute(k: string) {
        delete this.attributes[k];
      },
      getAttribute(k: string) {
        return this.attributes[k];
      },
      hasAttribute(k: string) {
        return k in this.attributes;
      },
      get lastElementChild() {
        return this.children[this.children.length - 1];
      },
      append(...items: any[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: any[]) {
        this.children = [...items];
      },
      querySelector: () => makeNode("div"),
      querySelectorAll: () => [],
      add() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      get textContent(): string {
        return this.children
          .map((c: any) => (typeof c === "string" || typeof c === "number" ? String(c) : c.textContent))
          .join(" ");
      },
      set textContent(v: string) {
        this.children = [v];
      },
    };
    return node;
  };
  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeNode("div"));
    return elements.get(id);
  };
  getEl("unblock").append(makeNode("span"));
  const doc: any = {
    hidden: false,
    activeElement: { isConnected: true },
    getElementById: getEl,
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const fn = new Function(
    "document",
    "window",
    "location",
    "history",
    "Option",
    "setInterval",
    "setTimeout",
    code + "\nreturn { reason, prDetail, prMatches, data, $ };",
  );
  const api = fn(
    doc,
    { scrollTo: () => {} },
    { hash: "", search: "", replace: () => {}, reload: () => {} },
    { replaceState: () => {} },
    function Option(text: string, value: string) {
      return { text, value };
    },
    () => 0,
    () => 0,
  );
  const snapRows = api.data.rows;
  const r201 = snapRows.find((r: any) => r.num === 201);
  const r202 = snapRows.find((r: any) => r.num === 202);
  const r203 = snapRows.find((r: any) => r.num === 203);
  const r204 = snapRows.find((r: any) => r.num === 204);

  expect(api.reason(r201).textContent).toContain("Revisión manual");
  expect(api.reason(r201).textContent).toContain("Ruta restringida");
  expect(api.reason(r202).textContent).toContain("Revisión manual");
  expect(api.reason(r202).textContent).toContain("Más de 30 archivos · 35 archivos");
  expect(api.reason(r203).textContent).toContain("Esperando lote");
  expect(api.reason(r203).textContent).toContain("Espera de 1 h");
  expect(api.reason(r204).textContent).toContain("Esperando lote");
  expect(api.reason(r204).textContent).toContain("Lote en integración");

  // Detail dialog for excluded PRs must list blockers and NEVER show the 1h batching message
  api.prDetail(r201);
  const detail201 = getEl("detail-content").textContent;
  expect(detail201).toContain("Revisión manual");
  expect(detail201).toContain("ruta restringida");
  expect(detail201).not.toContain("después de una hora");

  api.prDetail(r202);
  const detail202 = getEl("detail-content").textContent;
  expect(detail202).toContain("30 archivos");
  expect(detail202).toContain("2500 líneas");
  expect(detail202).toContain("1250 líneas");
  expect(detail202).toContain("renombrados");
  expect(detail202).not.toContain("después de una hora");

  // Detail dialog for waiting PRs displays accurate wait states
  api.prDetail(r203);
  expect(getEl("detail-content").textContent).toContain("espera de 1 h");
  api.prDetail(r204);
  expect(getEl("detail-content").textContent).toContain("PR de integración abierto");

  // Eligibility filter isolates excluded vs waiting PRs
  getEl("eligibility").value = "excluded";
  expect(api.prMatches(r201, "")).toBeTrue();
  expect(api.prMatches(r202, "")).toBeTrue();
  expect(api.prMatches(r203, "")).toBeFalse();
  expect(api.prMatches(r204, "")).toBeFalse();

  getEl("eligibility").value = "waiting";
  expect(api.prMatches(r201, "")).toBeFalse();
  expect(api.prMatches(r203, "")).toBeTrue();
  expect(api.prMatches(r204, "")).toBeTrue();
});

test("requesting Codex never queues integration or authorizes a merge", async () => {
  const { panel, send, login } = setupWithLoops([repo, ownRepo]);
  const sha = "a".repeat(40);
  const pr = {
    number: 32,
    title: "Improve project filters",
    headRefName: "stitch/filters",
    headRefOid: sha,
    baseRefName: "develop",
    updatedAt: "2026-12-18T04:00:00Z",
    state: "OPEN",
    labels: { nodes: [] },
    reviews: { totalCount: 0 },
    commits: { totalCount: 1 },
  };
  const pullRequests = {
    nodes: [
      pr,
      { ...pr, number: 25, state: "MERGED", updatedAt: "2026-12-17T18:00:00Z" },
    ],
    pageInfo: { hasNextPage: false },
  };
  const request = async () =>
    Response.json({ data: { repository: { pullRequests } } });
  for (const project of [ownRepo, "inactive"])
    await panel.metrics.sync(project, request as unknown as typeof fetch);

  expect(await (await send("")).text()).not.toContain(pr.title);
  await login();
  const data = await (await send("/data")).json();
  expect(data.rows).toMatchObject([
    { repo: ownRepo, num: 32, integrated: false },
    { repo: ownRepo, num: 25, integrated: true },
  ]);
  expect(data.rows[0].reviewAction).toEqual({ kind: "codex", status: "ready" });
  expect(data.rows[1].reviewAction).toBeUndefined();
  expect(data.prRepos).toEqual([repo, "spoty-stats", ownRepo]);
  expect(data.stamps).toMatchObject([{ repo: ownRepo }]);
  expect(data.batchRepos).not.toContain(ownRepo);
  expect(data.publish).not.toContain(ownRepo);
  expect(await (await send("")).text()).toContain(pr.title);
  const review = { csrf: data.csrf, repo: ownRepo, pr: "32", sha, batch: "" };
  expect((await send("/review", review)).status).toBe(400);
  const path = "/codex-review";
  expect((await setup().send(path, review)).status).toBe(403);
  expect((await send(path, review, "null")).status).toBe(403);
  expect((await send(path, { ...review, csrf: "bad" })).status).toBe(403);
  for (const bad of [{ repo }, { pr: "0" }, { sha: "abc" }, { batch: "id" }])
    expect((await send(path, { ...review, ...bad })).status).toBe(400);
  for (const stale of [{ pr: "25" }, { sha: "b".repeat(40) }])
    expect((await send(path, { ...review, ...stale })).status).toBe(409);

  const controls = panel.worker.controls;
  const change = (s: string) =>
    controls.change(new URLSearchParams(s), panel.batchRepos, panel.scopes);
  change("action=pause&revision=0");
  expect((await send(path, review)).status).toBe(409);
  change("action=resume&revision=1&limit=6");
  change("action=stop&scope=" + ownRepo + "&revision=2");
  expect((await send(path, review)).status).toBe(409);
  change("action=start&scope=" + ownRepo + "&revision=3");

  let wakes = 0;
  panel.wake = () => wakes++;
  const writes: unknown[] = [];
  panel.codex.client =
    () =>
    async (route, method = "GET", body) => {
      if (method === "POST") {
        writes.push([route, body]);
        return { id: 765, body: "@codex review" };
      }
      if (route === "pulls/32")
        return {
          number: 32,
          state: "open",
          draft: false,
          labels: [],
          base: { ref: "develop" },
          head: {
            ref: "stitch/filters",
            sha,
            repo: { full_name: "franprince/" + ownRepo },
          },
        };
      return [];
    };
  const result = await (await send(path, review)).json();
  expect(result).toMatchObject({ result: "sent", commentId: 765 });
  expect((await send(path, review)).status).toBe(403);
  expect((await send(path, { ...review, csrf: result.csrf })).status).toBe(409);
  expect(writes).toEqual([["issues/32/comments", { body: "@codex review" }]]);
  expect(panel.snapshot("").rows[0]).toMatchObject({
    integrated: false,
    reviewed: false,
    reviewAction: { kind: "codex", status: "sent", commentId: 765 },
  });
  expect(wakes).toBe(0);
  expect(panel.worker.requests.pending(ownRepo)).toEqual([]);
  expect(panel.worker.all()).toEqual([]);
  expect(panel.releases.list()).toEqual([]);
});

test("merging from the panel requires a separate owner confirmation for the reviewed revision", async () => {
  const { panel, send, login } = setupWithLoops([ownRepo]);
  const sha = "a".repeat(40);
  const bot = "chatgpt-codex-connector";
  const body =
    "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
    JSON.stringify({
      code_review: {
        status: "completed",
        commit_sha: sha,
        has_any_findings: false,
        has_unresolved_findings: false,
      },
    }) +
    " -->";
  const pr = {
    number: 5,
    title: "Remove dead symbols",
    headRefName: "stitch/cleanup",
    headRefOid: sha,
    baseRefName: "develop",
    state: "OPEN",
    isDraft: false,
    updatedAt: new Date().toISOString(),
    labels: { nodes: [] },
    reviews: { totalCount: 0 },
    commits: { totalCount: 2 },
    comments: { nodes: [{ author: { login: bot, __typename: "Bot" }, body }] },
  };
  const sync = () =>
    panel.metrics.sync(ownRepo, (async () =>
      Response.json({
        data: {
          repository: {
            pullRequests: {
              nodes: [pr],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      })) as unknown as typeof fetch);
  const writes: unknown[] = [];
  panel.codex.client =
    () =>
    async (route, method = "GET") => {
      if (method !== "GET") throw Error("Unexpected write");
      if (route === "issues/5/comments?per_page=100")
        return [{ id: 1, user: { login: bot + "[bot]", type: "Bot" }, body }];
      if (route === "pulls/5")
        return {
          number: 5,
          state: "open",
          draft: false,
          merged: false,
          labels: [],
          base: { ref: "develop" },
          mergeable: true,
          mergeable_state: "clean",
          head: {
            ref: pr.headRefName,
            sha,
            repo: { full_name: "franprince/" + ownRepo },
          },
        };
      return [];
    };
  panel.codex.mergePull = async (num, head) => {
    writes.push([num, head]);
    return { merged: true, sha: "b".repeat(40) };
  };
  let wakes = 0;
  panel.wake = () => wakes++;
  await sync();
  await login();
  const { csrf, rows } = await (await send("/data")).json();
  expect(rows[0]).toMatchObject({
    canMerge: true,
    codexReview: "CLEAN",
    githubReviewed: false,
    integrated: false,
  });
  const path = "/orchestrator-merge";
  const form = {
    csrf,
    repo: ownRepo,
    pr: "5",
    sha,
    confirm: "develop",
    batch: "",
  };
  expect((await setup().send(path, form)).status).toBe(403);
  expect((await send(path, form, "null")).status).toBe(403);
  expect((await send(path, { ...form, csrf: "bad" })).status).toBe(403);
  for (const bad of [
    { repo },
    { pr: "0" },
    { sha: "a" },
    { confirm: "" },
    { confirm: "main" },
    { batch: "id" },
  ])
    expect((await send(path, { ...form, ...bad })).status).toBe(400);
  expect((await send("/codex-review", form)).status).toBe(409);
  expect((await send(path, { ...form, sha: "f".repeat(40) })).status).toBe(409);
  const clean = panel.metrics.rows()[0];
  for (const change of [
    { codexReview: "FINDINGS" },
    { codexReview: "RUNNING" },
    { codexReview: "COMMENTED" },
    { codexReview: "UNKNOWN" },
    { codexReview: undefined },
    { reviewDecision: "REVIEW_REQUIRED" },
    { draft: true },
    { state: "CLOSED" },
    { conflict: true },
    { rejected: true },
    { base: "main" },
  ]) {
    panel.metrics.db.run("UPDATE metrics SET data=?", [
      JSON.stringify({ ...clean, ...change }),
    ]);
    expect(panel.snapshot("").rows[0].canMerge).toBeFalsy();
    expect((await send(path, form)).status).toBe(409);
  }
  await sync();
  expect(writes).toEqual([]);
  const result = await (await send(path, form)).json();
  expect(result.result).toBe("merged");
  expect(result.csrf).not.toBe(csrf);
  expect((await send(path, form)).status).toBe(403);
  expect((await send(path, { ...form, csrf: result.csrf })).status).toBe(409);
  // An overlapping metrics poll can return a stale OPEN snapshot after the PUT.
  await sync();
  expect(panel.snapshot("").rows[0]).toMatchObject({
    state: "MERGED",
    integrated: true,
  });
  expect(writes).toEqual([[5, sha]]);
  expect(wakes).toBe(0);
  expect(panel.worker.all()).toEqual([]);
  expect(panel.releases.list()).toEqual([]);
});

test("only a same-origin owner can queue Loop tasks or update settings, including the orchestrator", async () => {
  const { panel, send, login } = setup();
  const example = {
    id: "option",
    key: "key",
    insights: ["i"],
    title: "private solution",
    goals: ["g"],
    updated: 1,
    summary: "example",
    problem: "problem",
  };
  panel.loops = new Loops(
    panel.worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "private-workspace",
        goals: [{ id: "g", title: "goal" }],
        solutions: [example],
        tasks: [],
      }),
      check: async () => true,
      start: async () => {
        throw Error("Must not start from the HTTP handler");
      },
    },
    (r) => panel.worker.controls.stopped(r),
    panel.metrics,
  );
  await panel.loops.tick();
  expect((await send("/loops")).status).toBe(401);
  await login();
  const snapshot = await (await send("/data")).json();
  expect(snapshot.repos).not.toContain(ownRepo);
  expect(snapshot.publish).not.toContain(ownRepo);
  expect(snapshot.loopRepos).toEqual([ownRepo]);
  expect(JSON.stringify(snapshot)).not.toContain("private solution");
  const resp = await send("/loops");
  expect(resp.headers.get("cache-control")).toContain("no-store");
  const text = await resp.text();
  expect(text).toContain("private solution");
  expect(text).not.toContain("private-workspace");
  const form = {
    csrf: snapshot.csrf,
    revision: "0",
    action: "start",
    pick: "key",
    confirm: "1",
  };
  expect((await send("/loops", form, "https://elsewhere.example")).status).toBe(
    403,
  );
  expect((await send("/loops", { ...form, csrf: "bad" })).status).toBe(403);
  expect((await send("/loops", { ...form, confirm: "0" })).status).toBe(400);
  expect(
    (await send("/loops", { ...form, pick: "other-workspace" })).status,
  ).toBe(409);
  const response = await (await send("/loops", form)).json();
  expect(response.result).toBe("queued");
  expect(response.board.projects[0].tasks[0].state).toBe("PENDING");
  expect((await send("/loops", form)).status).toBe(403);
  const settings = {
    csrf: response.csrf,
    action: "settings",
    confirm: "settings",
    revision: "0",
    limit: "2",
  };
  expect((await send("/loops", { ...settings, limit: "0" })).status).toBe(400);
  const updated = await (await send("/loops", settings)).json();
  expect(updated.board.limit).toBe(2);
  expect(
    (await send("/loops", { ...settings, csrf: updated.csrf })).status,
  ).toBe(409);
  expect(
    (
      await send("/release", {
        csrf: updated.csrf,
        repo: ownRepo,
        confirm: ownRepo,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await send("/worker", {
        csrf: updated.csrf,
        action: "stop",
        scope: ownRepo,
        revision: "0",
      })
    ).status,
  ).toBe(303);
  expect(panel.loops.view().projects[0].paused).toBeTrue();
});

test("changing a selector requires login, same origin, current CSRF and revision; preview is read-only", async () => {
  const env: Record<string, string> = {
    NIHONGO_RENSHUU_REVIEW_MODE: "github",
    NIHONGO_RENSHUU_ASTRA_API_KEY: "private-project-key",
  };
  for (const role of ["", "OPUS_", "OPUS_VALIDATION_", "HAIKU_REVIEW_"]) {
    const key = "NIHONGO_RENSHUU_" + role + "ROUTINE_";
    env[key + "ID"] = "trig_private_" + role;
    env[key + "TOKEN"] = "private-routine";
  }
  const { login, send } = setup("42", env);
  const form = {
    action: "preview",
    repo,
    mode: "github",
    simple: "haiku",
    standard: "codex",
    complex: "astra",
    metered: "yes",
    standardBatch: "sonnet",
    complexBatch: "opus",
    revision: "0",
    lines: "250",
    files: "7",
    csrf: "",
  };
  expect((await send("/selector", form)).status).toBe(403);
  await login();
  const snapshot = async () => await (await send("/data")).json();
  const data = await snapshot();
  expect(JSON.stringify(data)).not.toContain("private");
  expect(data.selectors[0].models).toContain("astra");
  expect((await send("/selector", form)).status).toBe(403);
  form.csrf = data.csrf;
  expect((await send("/selector", form, "https://other.invalid")).status).toBe(
    403,
  );
  expect((await send("/selector", { ...form, repo: ownRepo })).status).toBe(
    400,
  );
  expect((await (await send("/selector", form)).json()).result).toBe("preview");
  expect((await snapshot()).selectors[0].revision).toBe(0);
  form.action = "save";
  const result = await (await send("/selector", form)).json();
  expect(result.selector.settings).toMatchObject({
    complex: "astra",
    lines: 250,
    files: 7,
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect((await send("/selector", form)).status).toBe(403);
  form.csrf = result.csrf;
  expect((await send("/selector", form)).status).toBe(409);
  expect((await snapshot()).selectors[1].settings.lines).toBe(400);
});

test("a broken review mode cannot prevent access to the other selectors", () => {
  const { panel } = setup("42", { NIHONGO_RENSHUU_REVIEW_MODE: "invalid" });
  expect(panel.snapshot("csrf").selectors.map((s) => s.repo)).toEqual(["spoty-stats"]);
  expect(() => panel.worker.selectors.read(repo)).toThrow();
});

test("conflict proposals need owner consent, a current eligible PR and a separate one-time approval", async () => {
  const { panel, send, login } = setup("42", {
    OPENAI_API_KEY: "private-key",
  });
  const sha = "a".repeat(40);
  const row = {
    repo,
    num: 24,
    sha,
    state: "OPEN",
    base: "develop",
    conflict: true,
    scope: { status: "ok" },
    updated: "2026-12-18",
    draft: false,
    rejected: false,
  };
  const save = (changes = {}) =>
    panel.worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      row.num,
      JSON.stringify({ ...row, ...changes }),
    ]);
  save();
  const form = {
    repo,
    pr: "24",
    sha,
    csrf: "",
    action: "propose",
    model: "terra",
    metered: "yes",
  };
  const request = (fields = {}) => send("/conflicts", { ...form, ...fields });
  expect((await request()).status).toBe(403);
  await login();
  const data = await (await send("/data")).json();
  expect(JSON.stringify(data)).not.toContain("private-key");
  expect(
    data.rows[0].conflictFix.models
      .filter((m: any) => m.available)
      .map((m: any) => m.family),
  ).toEqual(["astra", "luna", "terra"]);
  form.csrf = data.csrf;
  expect((await send("/conflicts", form, "null")).status).toBe(403);
  expect((await request({ csrf: "bad" })).status).toBe(403);
  for (const fields of [
    { repo: ownRepo },
    { pr: "24.0" },
    { sha: "bad" },
    { metered: "" },
    { model: "codex" },
    { model: "gpt-6.1-terra" },
    { action: "merge" },
  ])
    expect((await request(fields)).status).toBe(400);
  for (const fields of [
    { sha: "b".repeat(40) },
    { model: "fable" },
    { pr: "25" },
  ])
    expect((await request(fields)).status).toBe(409);
  for (const changes of [
    { draft: true },
    { state: "MERGED" },
    { rejected: true },
    { conflict: false },
    { base: "main" },
    { scope: { status: "sensitive" } },
    { scope: { status: "inspection" } },
  ]) {
    save(changes);
    expect((await request()).status).toBe(409);
  }
  save();
  let sends = 0,
    applies = 0;
  panel.conflicts.client = () => async () => {
    throw Error("unexpected request");
  };
  panel.conflicts.prepare = async (_, target, family) => {
    sends++;
    expect(target).toEqual({ repo, num: 24, sha });
    expect(family).toBe("terra");
    return {
      branch: "stitch/demo",
      base: "b".repeat(40),
      baseTree: "c".repeat(40),
      model: "gpt-6.1-terra",
      changes: [],
      blocks: [
        {
          id: 1,
          path: "src/test.ts",
          pr: "A",
          ancestor: "B",
          develop: "C",
          before: "",
          after: "",
          text: "private code",
        },
      ],
    };
  };
  panel.conflicts.apply = async (_, target, proposal) => {
    applies++;
    expect(target.sha).toBe(sha);
    expect(proposal.blocks[0].text).toBe("private code");
    return "d".repeat(40);
  };
  const started = await (await request()).json();
  expect(started.result).toBe("preparing");
  expect((await request()).status).toBe(403);
  form.csrf = started.csrf;
  expect((await request()).status).toBe(409);
  expect(sends).toBe(1);
  const status = () => request({ action: "status" }).then((r) => r.json());
  const proposal = await status();
  expect(proposal).toMatchObject({
    result: "proposed",
    model: "gpt-6.1-terra",
  });
  expect(panel.snapshot("csrf").rows[0].processing?.reason).toContain(
    "propuesta",
  );
  expect(JSON.stringify(await (await send("/data")).json())).not.toContain(
    "private code",
  );
  expect(applies).toBe(0);
  const apply = { action: "apply", id: proposal.id, confirm: "branch" };
  expect((await request({ ...apply, confirm: "" })).status).toBe(400);
  expect((await request({ ...apply, id: "wrong" })).status).toBe(409);
  save({ conflict: false });
  expect((await request(apply)).status).toBe(409);
  save();
  panel.worker.controls.change(new URLSearchParams("action=pause&revision=0"), [
    repo,
  ]);
  expect((await request(apply)).status).toBe(409);
  panel.worker.controls.change(
    new URLSearchParams("action=resume&revision=1&limit=6"),
    [repo],
  );
  expect(applies).toBe(0);
  const applying = await (await request(apply)).json();
  expect(applying.result).toBe("applying");
  form.csrf = applying.csrf;
  expect((await status()).result).toBe("applied");
  expect(panel.snapshot("csrf").rows[0].reviewAction).toBeUndefined();
  expect(panel.snapshot("csrf").rows[0].processing?.reason).toContain(
    "Rama actualizada",
  );
  expect((await request(apply)).status).toBe(409);
  expect(applies).toBe(1);
  expect(panel.worker.requests.pending(repo)).toEqual([]);
  expect(panel.worker.all()).toEqual([]);
});

test("the orchestrator can resolve conflicts while remaining outside automated batches and manual merge", () => {
  const { panel } = setupWithLoops([ownRepo]);
  const row = {
    repo: ownRepo,
    num: 55,
    sha: "b".repeat(40),
    state: "OPEN",
    base: "develop",
    conflict: true,
    scope: { status: "ok" },
    draft: false,
    rejected: false,
    codexReview: "CLEAN",
  };
  panel.worker.q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
    ownRepo,
    row.num,
    JSON.stringify(row),
  ]);
  expect(panel.snapshot("csrf").rows[0]).toMatchObject({
    conflictFix: { result: "ready" },
    canMerge: false,
  });
  expect(panel.batchRepos).not.toContain(ownRepo);
  expect(panel.publish).not.toContain(ownRepo);
});
