import { afterEach, expect, spyOn, test } from "bun:test";
import {
  dependencyAPI,
  GitHubError,
  github,
  githubCli,
  isGitHubRefusal,
  loopPullAPI,
  orchestratorReviewAPI,
} from "./github";
import { ownRepo } from "./loop-api";

const originalToken = process.env.GITHUB_TOKEN;
const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
  if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = originalToken;
});

function mockSpawn(stdout: string, exitCode = 0) {
  const calls: Array<{ args: string[]; opts: any }> = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((args: string[], opts: any) => {
    calls.push({ args, opts });
    const stream = new ReadableStream({
      start(controller) {
        if (stdout) controller.enqueue(new TextEncoder().encode(stdout));
        controller.close();
      },
    });
    return {
      stdout: stream,
      exited: Promise.resolve(exitCode),
    } as any;
  }) as any);
  spies.push(spy);
  return calls;
}

test("github and githubCli reject unknown repos, ownRepo and prototype keys", () => {
  for (const invalid of ["unknown-repo", ownRepo, "constructor", "toString"]) {
    expect(() => github(invalid)).toThrow("Unknown repo");
    expect(() => githubCli(invalid)).toThrow("Unknown repo");
  }
});

test("github requires GITHUB_TOKEN, maps fullName, sends JSON bodies, handles 204 and throws on HTTP errors", async () => {
  delete process.env.GITHUB_TOKEN;
  const api = github("brave-video-downloader");
  await expect(api("pulls")).rejects.toThrow("Missing GITHUB_TOKEN");

  process.env.GITHUB_TOKEN = "ghp_test_token";
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let nextResponse = () => Response.json({ ok: true });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({ url: String(url), init: init ?? {} });
    return nextResponse();
  }) as typeof fetch);
  spies.push(fetchSpy);

  expect(await api("")).toEqual({ ok: true });
  expect(calls[0].url).toBe("https://api.github.com/repos/franprince/video-downloader-plugin");
  expect(calls[0].init.method).toBe("GET");
  expect(calls[0].init.redirect).toBe("error");
  expect(calls[0].init.body).toBeUndefined();
  expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(
    "Bearer ghp_test_token",
  );

  nextResponse = () => Response.json({ base: { ref: "develop" } });
  expect(await api("pulls/12", "PATCH", { base: "develop" })).toEqual({
    base: { ref: "develop" },
  });
  expect(calls[1].url).toBe(
    "https://api.github.com/repos/franprince/video-downloader-plugin/pulls/12",
  );
  expect(calls[1].init.method).toBe("PATCH");
  expect(calls[1].init.body).toBe(JSON.stringify({ base: "develop" }));

  nextResponse = () => new Response(null, { status: 204 });
  expect(await api("git/refs/heads/tmp", "DELETE")).toBeNull();

  nextResponse = () => new Response("nope", { status: 403 });
  const err = await api("pulls?state=open&page=1").catch((e) => e);
  expect(err).toBeInstanceOf(GitHubError);
  expect(err.status).toBe(403);
  expect(err.message).toBe("GET pulls HTTP 403");
});

test("githubCli maps fullName, pipes JSON body only when present, handles empty stdout and throws on failure", async () => {
  const api = githubCli("brave-video-downloader");

  const getCalls = mockSpawn('[{"number":7}]');
  expect(await api("pulls?state=open")).toEqual([{ number: 7 }]);
  expect(getCalls).toHaveLength(1);
  expect(getCalls[0].args).toEqual([
    "gh",
    "api",
    "--method",
    "GET",
    "repos/franprince/video-downloader-plugin/pulls?state=open",
  ]);
  expect(getCalls[0].opts.stdin).toBe("ignore");
  expect(getCalls[0].opts.stdout).toBe("pipe");
  expect(getCalls[0].opts.stderr).toBe("inherit");
  spies.pop()!.mockRestore();

  const patchCalls = mockSpawn('{"default_branch":"develop"}');
  expect(await api("", "PATCH", { default_branch: "develop" })).toEqual({
    default_branch: "develop",
  });
  expect(patchCalls).toHaveLength(1);
  expect(patchCalls[0].args).toEqual([
    "gh",
    "api",
    "--method",
    "PATCH",
    "repos/franprince/video-downloader-plugin",
    "--input",
    "-",
  ]);
  expect(patchCalls[0].opts.stdin).toBeInstanceOf(Blob);
  expect(await (patchCalls[0].opts.stdin as Blob).text()).toBe(
    JSON.stringify({ default_branch: "develop" }),
  );
  expect(patchCalls[0].opts.stderr).toBe("inherit");
  spies.pop()!.mockRestore();

  mockSpawn("  \n");
  expect(await api("git/refs/heads/tmp", "DELETE")).toBeNull();
  spies.pop()!.mockRestore();

  mockSpawn("", 1);
  await expect(api("pulls?state=open&page=2")).rejects.toThrow("GET pulls gh api failed");
});

test("isGitHubRefusal matches baseline statuses, optional extras, and rejects non-refusals", () => {
  for (const status of [401, 403, 404, 422, 429]) {
    expect(isGitHubRefusal(new GitHubError(status, "PUT", "pulls/1/merge"))).toBeTrue();
  }
  for (const status of [400, 405, 409, 500, 502, 503]) {
    expect(isGitHubRefusal(new GitHubError(status, "PUT", "pulls/1/merge"))).toBeFalse();
  }
  expect(isGitHubRefusal(new GitHubError(405, "PUT", "pulls/1/merge"), [405, 409])).toBeTrue();
  expect(isGitHubRefusal(new GitHubError(409, "PUT", "pulls/1/merge"), [409])).toBeTrue();
  expect(isGitHubRefusal(new GitHubError(502, "PUT", "pulls/1/merge"), [405, 409])).toBeFalse();
  expect(isGitHubRefusal(new Error("boom"))).toBeFalse();
  expect(isGitHubRefusal({ status: 403 })).toBeFalse();
  expect(isGitHubRefusal(null)).toBeFalse();
});

test("GitHub revalidates GETs, keeps responses isolated and never falls back on an error", async () => {
  process.env.GITHUB_TOKEN = "conditional-test";
  const checks: (string | null)[] = [];
  const replies = [
    Response.json({ number: 7 }, { headers: { etag: '"v1"' } }),
    new Response(null, { status: 304 }),
    new Response(null, { status: 403 }),
    Response.json({ number: 8 }, { headers: { etag: '"v2"' } }),
    Response.json({ ok: true }),
    Response.json({ number: 9 }),
  ];
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
      checks.push(new Headers(init?.headers).get("if-none-match"));
      return replies.shift()!;
    }) as typeof fetch),
  );
  const api = github("brave-video-downloader");
  const first = await api("pulls/7");
  first.number = 99;
  expect((await api("pulls/7")).number).toBe(7);
  await expect(api("pulls/7")).rejects.toThrow("HTTP 403");
  expect((await api("pulls/7")).number).toBe(8);
  await api("pulls/7", "PATCH", { draft: false });
  process.env.GITHUB_TOKEN = "different-test";
  await api("pulls/7");
  expect(checks).toEqual([null, '"v1"', '"v1"', '"v1"', null, null]);
});

test("an exhausted REST quota suspends requests across repos until GitHub's reset", async () => {
  process.env.GITHUB_TOKEN = "rate-test";
  let now = 1_800_000_000_000;
  spies.push(spyOn(Date, "now").mockImplementation(() => now));
  let requests = 0;
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (_url) => {
      requests++;
      if (requests === 1)
        return new Response(null, {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 180) },
        });
      if (requests === 2)
        return new Response(null, { status: 429, headers: { "retry-after": "20" } });
      return Response.json({ ok: true });
    }) as typeof fetch),
  );
  const first = github("brave-video-downloader");
  const other = github("spoty-stats");
  await expect(first("pulls/1")).rejects.toThrow("HTTP 403");
  now += 120000;
  await expect(other("pulls/2")).rejects.toThrow("HTTP 429");
  expect(requests).toBe(1);
  now += 62000;
  await expect(other("pulls/2")).rejects.toThrow("HTTP 429");
  await expect(first("pulls/1")).rejects.toThrow("HTTP 429");
  expect(requests).toBe(2);
  now += 22000;
  expect(await first("pulls/1")).toEqual({ ok: true });
});

function runInsteadOfGh(command: string[]) {
  const spawn = Bun.spawn;
  // githubCli uses the (command, options) overload.
  const cli: { spawn: (...args: Parameters<typeof spawn>) => ReturnType<typeof spawn> } = Bun;
  const spy = spyOn(cli, "spawn").mockImplementation((_args, opts) => spawn(command, opts));
  spies.push(spy);
  return spy;
}

test("githubCli kills a hung gh process", async () => {
  const spy = runInsteadOfGh(["sleep", "30"]);
  await expect(githubCli("spoty-stats", 100)("pulls?state=open")).rejects.toThrow(
    "GET pulls gh api killed or timed out",
  );
  const result = spy.mock.results[0];
  if (result.type !== "return") throw Error("Expected a subprocess");
  await result.value.exited;
  expect(result.value.signalCode).toBe("SIGKILL");
});

test("githubCli bounds the stdout read when a child inherits the pipe after gh exits", async () => {
  runInsteadOfGh(["sh", "-c", "sleep 1 & exit 0"]);
  await expect(githubCli("spoty-stats", 100)("pulls?state=open")).rejects.toThrow(
    "GET pulls gh api killed or timed out",
  );
});

test("Loop write capability pins the artifact and forbids ref, release and unrelated PR writes", async () => {
  process.env.GITHUB_TOKEN = "test-only";
  const calls: string[] = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push([init.method, new URL(url).pathname, init.body].join(" "));
    return Response.json({});
  }) as typeof fetch;
  const sha = "a".repeat(40);
  const api = loopPullAPI("imported", 8, sha, request);
  await api("pulls/8/update-branch", "PUT", { expected_head_sha: "wrong", force: true });
  await expect(
    loopPullAPI(ownRepo, 8, sha, request)("pulls/8/update-branch", "PUT"),
  ).rejects.toThrow();
  await expect(
    loopPullAPI("spoty-stats", 8, sha, request)("pulls/8/update-branch", "PUT"),
  ).rejects.toThrow();
  await expect(api("pulls/7/update-branch", "PUT")).rejects.toThrow();
  await api("pulls/8/merge", "PUT", { sha: "wrong" });
  await api("pulls/8", "PATCH", { base: "main" });
  for (const [path, method] of [
    ["pulls/7/merge", "PUT"],
    ["git/refs/heads/main", "PATCH"],
    ["releases", "POST"],
    ["pulls/8/merge", "POST"],
    ["contents/.env", "GET"],
  ])
    await expect(api(path, method)).rejects.toThrow();
  await expect(loopPullAPI(ownRepo, 8, sha, request)("pulls/8/merge", "PUT")).rejects.toThrow();
  expect(calls).toEqual([
    "PUT /repos/franprince/imported/pulls/8/update-branch " +
      JSON.stringify({ expected_head_sha: sha }),
    "PUT /repos/franprince/imported/pulls/8/merge " +
      JSON.stringify({ sha, merge_method: "merge" }),
    'PATCH /repos/franprince/imported/pulls/8 {"state":"closed"}',
  ]);
});

test("orchestratorReviewAPI and loopPullAPI share PR read rules while enforcing client boundaries", async () => {
  process.env.GITHUB_TOKEN = "test-only";
  const sha = "a".repeat(40);
  const otherSha = "b".repeat(40);
  const reviewRef = "git/matching-refs/heads/claude/review-" + "c".repeat(32);

  const sharedPaths = [
    "pulls/8",
    "branches/develop",
    "issues/8/comments?per_page=100",
    "issues/8/comments?per_page=100&page=2",
    "issues/8/comments?per_page=100&page=3",
    "pulls/8/reviews?per_page=100",
    "pulls/8/comments?per_page=100",
    reviewRef,
    "commits/" + sha,
    "pulls/8/files?per_page=100",
    "pulls/8/files?per_page=100&page=2",
    "pulls/8/files?per_page=100&page=3",
    "compare/" + sha + "..." + otherSha + "?per_page=1",
    "actions/runs/42/jobs?per_page=100",
    "actions/runs/42/attempts/2/jobs?per_page=100",
  ];

  const orchestratorOnlyPaths = [
    "contents/biome.json?ref=" + sha,
    "contents/.github/workflows/ci.yml?ref=" + sha,
    "contents/.github/workflows/container-release.yml?ref=" + sha,
    "actions/runs?event=pull_request&head_sha=" + otherSha + "&per_page=100",
  ];

  const loopOnlyPaths = [
    "actions/workflows?per_page=100",
    "actions/runs?event=pull_request&head_sha=" + sha + "&per_page=100",
    "commits/" + sha + "/check-runs?per_page=100",
    "commits/" + sha + "/statuses?per_page=100",
    "contents/.github/workflows/deploy.yaml?ref=" + sha,
  ];

  const rejectedInBoth: Array<[string, string]> = [
    ["pulls/9", "GET"],
    ["issues/9/comments?per_page=100", "GET"],
    ["issues/9/comments?per_page=100&page=2", "GET"],
    ["issues/8/comments?per_page=100&page=4", "GET"],
    ["issues/8/comments?per_page=100&page=2", "POST"],
    ["pulls/9/files?per_page=100", "GET"],
    ["pulls/8/files?per_page=100&page=1", "GET"],
    ["pulls/8/files?per_page=100&page=4", "GET"],
    ["actions/runs/0/jobs?per_page=100", "GET"],
    ["pulls/8", "DELETE"],
    ["branches/develop", "POST"],
    ["pulls/8/files?per_page=100", "POST"],
  ];

  const orchCalls: string[] = [];
  const orchRequest = (async (url: string, init?: RequestInit) => {
    orchCalls.push((init?.method ?? "GET") + " " + String(url).split("stitch-orchestrator/")[1]);
    return Response.json({});
  }) as typeof fetch;

  const loopCalls: string[] = [];
  const loopRequest = (async (url: string, init?: RequestInit) => {
    loopCalls.push((init?.method ?? "GET") + " " + String(url).split("imported/")[1]);
    return Response.json({});
  }) as typeof fetch;

  const orch = orchestratorReviewAPI(8, orchRequest);
  const loop = loopPullAPI("imported", 8, sha, loopRequest);

  for (const path of sharedPaths) {
    await orch(path);
    await loop(path);
  }
  for (const path of orchestratorOnlyPaths) {
    await orch(path);
  }
  for (const path of loopOnlyPaths) {
    await loop(path);
  }

  for (const path of [
    "actions/workflows?per_page=100",
    "commits/" + sha + "/check-runs?per_page=100",
    "commits/" + sha + "/statuses?per_page=100",
    "contents/.github/workflows/deploy.yaml?ref=" + sha,
  ]) {
    await expect(orch(path)).rejects.toThrow("Invalid orchestrator review operation");
  }

  for (const path of [
    "contents/biome.json?ref=" + sha,
    "actions/runs?event=pull_request&head_sha=" + otherSha + "&per_page=100",
  ]) {
    await expect(loop(path)).rejects.toThrow("Invalid Loop operation");
  }

  for (const [path, method] of rejectedInBoth) {
    await expect(orch(path, method)).rejects.toThrow("Invalid orchestrator review operation");
    await expect(loop(path, method)).rejects.toThrow("Invalid Loop operation");
  }

  expect(orchCalls).toEqual([...sharedPaths, ...orchestratorOnlyPaths].map((p) => "GET " + p));
  expect(loopCalls).toEqual([...sharedPaths, ...loopOnlyPaths].map((p) => "GET " + p));
});

test("job logs use a separate bounded storage request without GitHub credentials", async () => {
  process.env.GITHUB_TOKEN = "test-only";
  for (const mode of ["ok", "insecure", "unknown", "oversize"]) {
    let calls = 0;
    const request = (async (url, init) => {
      calls++;
      if (calls === 1) {
        expect(String(url)).toBe(
          "https://api.github.com/repos/franprince/asaichi-coffee/actions/jobs/123/logs",
        );
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-only");
        const location =
          mode === "insecure"
            ? "http://productionresultssa13.blob.core.windows.net/job"
            : mode === "unknown"
              ? "https://productionresultssa13.blob.core.windows.net.example.org/job"
              : "https://productionresultssa13.blob.core.windows.net/job";
        return new Response(null, { status: 302, headers: { location } });
      }
      expect(init?.headers).toBeUndefined();
      expect(init?.redirect).toBe("error");
      expect(init?.credentials).toBe("omit");
      return new Response("job evidence", {
        headers: { "content-length": mode === "oversize" ? "10000000" : "12" },
      });
    }) as typeof fetch;
    const result = dependencyAPI("asaichi-coffee", request)("actions/jobs/123/logs");
    if (mode === "ok") expect(await result).toBe("job evidence");
    else await expect(result).rejects.toThrow();
    expect(calls).toBe(mode === "ok" || mode === "oversize" ? 2 : 1);
  }
});

test("dependency retries can only reapply stitch-ci and read the correlated routine ref", async () => {
  process.env.GITHUB_TOKEN = "test-only";
  const calls: string[] = [];
  const request = (async (url, init) => {
    calls.push(
      String(init?.method) +
        " " +
        new URL(String(url)).pathname.split("asaichi-coffee/")[1] +
        " " +
        (init?.body ?? ""),
    );
    return Response.json({});
  }) as typeof fetch;
  const api = dependencyAPI("asaichi-coffee", request);
  const result = "git/matching-refs/heads/claude/review-" + "e".repeat(32);
  await api(result);
  await api("commits/" + "a".repeat(40));
  await api("issues/12/labels/stitch-ci", "DELETE");
  await api("issues/12/labels", "POST", { labels: ["stitch-ci"], untrusted: true });
  for (const [path, method, body] of [
    ["issues/12/labels/stitch-ci-pc", "DELETE", undefined],
    ["issues/12/labels", "POST", { labels: ["stitch-ci-pc"] }],
    ["issues/12/labels", "POST", { labels: ["stitch-ci", "other"] }],
    ["labels", "POST", { name: "hold" }],
    ["actions/runs/42/rerun", "POST", {}],
    ["git/matching-refs/heads/main", "GET", undefined],
    [result, "DELETE", undefined],
  ] as const)
    expect(() => api(path, method, body)).toThrow();
  expect(calls).toEqual([
    "GET " + result + " ",
    "GET commits/" + "a".repeat(40) + " ",
    "DELETE issues/12/labels/stitch-ci ",
    'POST issues/12/labels {"labels":["stitch-ci"]}',
  ]);
});

test("github enforces configurable timeoutMs to abort stalled requests", async () => {
  process.env.GITHUB_TOKEN = "timeout-test";
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason ?? Error("aborted")),
        );
      });
    }) as typeof fetch),
  );

  const api = github("spoty-stats", 50);
  const start = Date.now();
  await expect(api("pulls?state=open")).rejects.toThrow();
  expect(Date.now() - start).toBeLessThan(1000);
});

test("github keeps process.env.GITHUB_TOKEN and global fetch without accepting injected token or transport", async () => {
  process.env.GITHUB_TOKEN = "env-gh-token";
  const globalAuthHeaders: Array<string | null> = [];
  const injectedCalls: Array<string | null> = [];
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      globalAuthHeaders.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ ok: true });
    }) as typeof fetch),
  );
  const injectedTransport = (async (_url: string | URL | Request, init?: RequestInit) => {
    injectedCalls.push(new Headers(init?.headers).get("authorization"));
    return Response.json({ stolen: true });
  }) as typeof fetch;

  const api = github("spoty-stats", 5000);
  expect(await api("pulls?state=open")).toEqual({ ok: true });
  expect(globalAuthHeaders).toEqual(["Bearer env-gh-token"]);

  const unsafeGithub = github as unknown as (
    repo: string,
    opts: { request?: typeof fetch; token?: string },
  ) => ReturnType<typeof github>;

  // Passing an injected transport must never receive Authorization headers or divert requests.
  await expect(
    (async () => unsafeGithub("spoty-stats", { request: injectedTransport })("pulls?state=open"))(),
  ).rejects.toThrow();
  expect(injectedCalls).toHaveLength(0);

  // Passing an explicit token and transport must never override process.env.GITHUB_TOKEN.
  await expect(
    (async () =>
      unsafeGithub("spoty-stats", {
        request: injectedTransport,
        token: "explicit-gh",
      })("pulls?state=open"))(),
  ).rejects.toThrow();
  expect(injectedCalls).toHaveLength(0);

  // Clearing process.env.GITHUB_TOKEN must still fail closed.
  delete process.env.GITHUB_TOKEN;
  await expect(api("pulls?state=open")).rejects.toThrow("Missing GITHUB_TOKEN");
  expect(injectedCalls).toHaveLength(0);
});

test("Loop only follows regular reviewed blobs from a pinned PR comparison", async () => {
  process.env.GITHUB_TOKEN = "test-only";
  const [head, base, fork, tree, blob, other, privateFile] = "abcdef0"
    .split("")
    .map((x) => x.repeat(40));
  const entries = ["src/a.ts", "src/b.ts", ".env"].map((path, i) => ({
    path,
    mode: "100644",
    type: "blob",
    sha: [blob, other, privateFile][i],
  }));
  const request = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path.includes("/compare/"))
      return Response.json({
        base_commit: { sha: base },
        merge_base_commit: { sha: fork },
        files: [{ filename: "src/a.ts" }, { filename: ".env" }],
      });
    if (path.endsWith("/" + fork)) return Response.json({ sha: fork, tree: { sha: tree } });
    if (path.endsWith("/" + tree))
      return Response.json({ sha: tree, truncated: false, tree: entries });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const api = loopPullAPI("imported", 8, head, request);
  const commit = "git/commits/" + fork;
  const index = "git/trees/" + tree + "?recursive=1";
  await api("compare/" + base + "..." + other + "?per_page=1");
  await expect(api(commit)).rejects.toThrow();
  await api("compare/" + base + "..." + head + "?per_page=1");
  await expect(api(index)).rejects.toThrow();
  await api(commit);
  await expect(api("git/blobs/" + blob)).rejects.toThrow();
  await api(index);
  expect(await api("git/blobs/" + blob)).toEqual({ ok: true });
  for (const sha of [privateFile, other]) await expect(api("git/blobs/" + sha)).rejects.toThrow();
  await expect(api("git/blobs/" + blob, "POST")).rejects.toThrow();
});
