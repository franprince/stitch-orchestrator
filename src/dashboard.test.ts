import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { Worker } from "./worker";
import { Releases } from "./releases";
import { Dashboard, digest } from "./dashboard";
import { summarize, classify } from "./metrics";
const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";
function setup() {
  const q = new Queue();
  const panel = new Dashboard(
    new Worker(q),
    new Releases(q.db),
    [repo, "spoty-stats"],
    [repo],
    digest("local-test"),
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
      cookie = r.headers.get("set-cookie")!.split(";")[0];
    return r;
  }
  return { panel, send };
}
test("private data and manual releases require authentication, same origin and CSRF", async () => {
  const { panel, send } = setup();
  expect(await (await send("")).text()).not.toContain(repo);
  expect((await send("/release", { repo })).status).toBe(403);
  expect((await send("/login", { password: "incorrect" })).status).toBe(401);
  const auth = await send("/login", { password: "local-test" });
  expect(auth.headers.get("set-cookie")).toContain(
    "HttpOnly; Secure; SameSite=Strict",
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
  const { panel, send } = setup();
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
    })) as typeof fetch);
  await send("/login", { password: "local-test" });
  const page = await (await send("")).text();
  expect(page).not.toContain("</script><img");
  const code = page.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  expect(() => new Function(code)).not.toThrow();
});
