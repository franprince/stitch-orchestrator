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
    })) as typeof fetch);
  await login();
  const page = await (await send("")).text();
  expect(page).not.toContain("</script><img");
  const code = page.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  expect(() => new Function(code)).not.toThrow();
});
