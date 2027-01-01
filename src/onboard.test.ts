import { expect, test } from "bun:test";
import type { API } from "./github";
import {
  inspectWorkflow,
  prepareRepository,
  projectName,
  register,
  retarget,
  routinesReady,
} from "./onboard";
import { notifyPolicy } from "./policy";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { stitchHeaders, sweepFeedback } from "./stitch";

const repo = "sample-project";
const sha = "a".repeat(40);
const ci =
  "on:\n  pull_request:\n    branches: [develop, main]\njobs:\n  verify:\n    name: Verify\n    if: \"!startsWith(github.head_ref, 'stitch/')\"\n";
const pull = (number: number, ref = "stitch/update", owner = "franprince/") => ({
  number,
  state: "open",
  base: { ref: "main" },
  head: { ref, sha, repo: { full_name: owner + repo } },
});

test("reject ambiguous targets and workflow paths, preserve the stable Brave key", () => {
  for (const raw of [
    "bad/name",
    "https://github.com/other-user",
    "https://github.com/other-user/",
    "https://github.com/franprince",
    "https://github.com/franprince/",
    "https://github.com/other-user/demo",
    "franprince/../other",
    "constructor",
    "stitch-orchestrator",
    "demo-opus",
    "demo_1",
    "https://other.invalid/demo",
  ])
    expect(() => projectName(raw)).toThrow();
  expect(() => register(repo, { SAMPLE_PROJECT_CI_WORKFLOW: "../ci.yml" })).toThrow();
  expect(projectName("https://github.com/franprince/video-downloader-plugin/")).toBe(
    "brave-video-downloader",
  );
  expect(fullName("brave-video-downloader")).toBe("franprince/video-downloader-plugin");
  expect(routinesReady(repo, {})).toBeFalse();
  expect(
    routinesReady(repo, {
      SAMPLE_PROJECT_ROUTINE_ID: "trig_1",
      SAMPLE_PROJECT_ROUTINE_TOKEN: "a",
      SAMPLE_PROJECT_OPUS_ROUTINE_ID: "trig_2",
      SAMPLE_PROJECT_OPUS_ROUTINE_TOKEN: "b",
    }),
  ).toBeTrue();
});

test("validate the CI gate, including other jobs and workflows that might run on Stitch", () => {
  expect(() => inspectWorkflow(ci, ["Verify"])).not.toThrow();
  expect(() => inspectWorkflow(ci, ["Other"])).toThrow();
  expect(() => inspectWorkflow(ci.replace("develop, ", ""), ["Verify"])).toThrow();
  expect(() => inspectWorkflow(ci + "  other:\n    runs-on: ubuntu-latest\n")).toThrow();
  expect(() => inspectWorkflow(ci.replace("!startsWith", "true || !startsWith"))).toThrow();
  expect(() => inspectWorkflow(ci.replace("pull_request:", "pull_request_target:"))).toThrow();
});
test("collect pages before edits, exclude forks, changed sources, release and human PRs", async () => {
  const moved: number[] = [];
  let collected = false;
  const api: API = async (path, method, body) => {
    if (path.endsWith("page=1"))
      return [
        pull(1),
        pull(2),
        pull(3, "release/x"),
        pull(4, "stitch/x", "fork/"),
        ...Array(96).fill(pull(6, "feat/x")),
      ];
    if (path.endsWith("page=2")) {
      collected = true;
      return [pull(8)];
    }
    const n = Number(path.split("/")[1]);
    if (method) {
      expect(collected).toBeTrue();
      expect(method).toBe("PATCH");
      expect(body).toEqual({ base: "develop" });
      moved.push(n);
      return { ...pull(n), base: { ref: "develop" } };
    }
    const p = pull(n);
    if (n === 2) p.head.sha = "b".repeat(40);
    return p;
  };
  expect(await retarget(repo, api)).toEqual([1, 8]);
  expect(moved).toEqual([1, 8]);
});
test("new project preflight before writes, create develop once, no automatic production release", async () => {
  register("franprince/" + repo, {});
  const mutations: string[] = [];
  let dev = false,
    defaultBranch = "main",
    active = false;
  const api: API = async (path, method, body) => {
    if (method) mutations.push(method + " " + path);
    if (!path) {
      if (method) {
        expect(dev).toBeTrue();
        expect(body).toEqual({ default_branch: "develop" });
        defaultBranch = "develop";
      }
      return { full_name: fullName(repo), default_branch: defaultBranch };
    }
    if (path === "branches/main" || path === "branches/develop") return { commit: { sha } };
    if (path.startsWith("git/matching"))
      return dev ? [{ ref: "refs/heads/develop", object: { sha } }] : [];
    if (path.startsWith("contents/.github/workflows?")) return [{ name: "ci.yml", type: "file" }];
    if (path.startsWith("contents/.github/workflows/ci.yml?"))
      return {
        encoding: "base64",
        content: Buffer.from(ci).toString("base64"),
      };
    if (path === "actions/workflows/ci.yml")
      return { state: active ? "active" : "disabled_manually" };
    if (path === "git/refs") {
      expect(body).toEqual({ ref: "refs/heads/develop", sha });
      dev = true;
      return {};
    }
    if (path.startsWith("pulls?")) return [];
    throw Error(path);
  };
  await expect(prepareRepository(repo, api)).rejects.toThrow("inactivo");
  expect(mutations).toHaveLength(0);
  active = true;
  await prepareRepository(repo, api);
  await prepareRepository(repo, api);
  expect(mutations).toEqual(["POST git/refs", "PATCH "]);
  expect(() => new Releases(new Queue().db).enqueue(repo, "test")).toThrow();
});
test("policy supports API key and OAuth, retries rejected authorization and never doubles an ambiguous POST", async () => {
  const db = new Queue().db;
  expect(stitchHeaders("oauth").Authorization).toBe("Bearer oauth");
  let calls = 0;
  const post = (async (url: string, options: any) => {
    calls++;
    expect(url).toBe("https://jules.googleapis.com/v2alpha/workspaces/test/contexts");
    expect(options.headers["x-goog-api-key"]).toBe("AQ.mock");
    expect(options.headers.Authorization).toBeUndefined();
    expect(options.body).not.toContain("AQ.mock");
    expect(JSON.parse(options.body).data).toContain("develop");
    if (calls === 1) return new Response(null, { status: 401 });
    if (calls === 3) throw Error("timeout");
    return Response.json({});
  }) as unknown as typeof fetch;
  const send = (r = repo) => notifyPolicy(db, r, "test", "AQ.mock", { request: post });
  expect(await notifyPolicy(db, repo, "", "AQ.mock", { request: post })).toBe("pending");
  expect(await send()).toBe("retry");
  expect(await send()).toBe("sent");
  expect(await send()).toBe("sent");
  await expect(send("other")).rejects.toThrow("timeout");
  expect(await send("other")).toBe("sending");
  expect(calls).toBe(3);
});
test("Stitch recognizes pre-rename artifacts and publishes the canonical link once", async () => {
  const db = new Queue().db;
  let posts = 0;
  const mock = (async (_url: string, options: any) => {
    if (options.method === "POST") {
      expect(JSON.parse(options.body).data).toContain("video-downloader-plugin/pull/18");
      posts++;
      return Response.json({});
    }
    return Response.json({
      tasks: [
        {
          name: "a",
          artifacts: [
            {
              pullRequest: {
                url: "https://github.com/franprince/brave-video-downloader/pull/11",
              },
            },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;
  const b = {
    repo: "brave-video-downloader",
    id: "a",
    pr: 18,
    state: "done",
    attempt: 1,
    started: 1,
    base_sha: sha,
    items: [{ pr: 11, head_sha: sha, paths: [] }],
  };
  db.run("CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.run("INSERT INTO batches VALUES(?,?)", [b.id, JSON.stringify(b)]);
  for (let n = 0; n < 2; n++)
    await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
      request: mock,
    });
  expect(posts).toBe(1);
});
test("Stitch feedback rejects invalid workspaces before requests, retries 401/403/429, and never resends unknown or timed-out POSTs", async () => {
  const doneBatch = (id: string) => ({
    repo: "brave-video-downloader",
    id,
    pr: 18,
    state: "done" as const,
    attempt: 1,
    started: 1,
    base_sha: sha,
    items: [{ pr: 11, head_sha: sha, paths: [] }],
  });
  const seed = (targetDb: Queue["db"], id: string) => {
    const b = doneBatch(id);
    targetDb.run("CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    targetDb.run("INSERT INTO batches VALUES(?,?)", [b.id, JSON.stringify(b)]);
  };
  const tasksResponse = () =>
    Response.json({
      tasks: [
        {
          name: "task-1",
          artifacts: [
            {
              pullRequest: {
                url: "https://github.com/franprince/video-downloader-plugin/pull/11",
              },
            },
          ],
        },
      ],
    });

  // Invalid workspace ID skips requests and writes no feedback rows
  const invalidDb = new Queue().db;
  seed(invalidDb, "bad");
  let invalidCalls = 0;
  const invalidMock = (async () => {
    invalidCalls++;
    return Response.json({});
  }) as unknown as typeof fetch;
  await sweepFeedback(invalidDb, ["brave-video-downloader"], () => "../evil", "AQ.mock", {
    request: invalidMock,
  });
  expect(invalidCalls).toBe(0);
  expect(invalidDb.query("SELECT * FROM feedback").all()).toHaveLength(0);

  // Retryable statuses (401, 403, 429) persist durable retry rows with backoff so subsequent sweeps retry after cooldown
  const db = new Queue().db;
  seed(db, "retry-batch");
  const retryStatuses = [401, 403, 429];
  let postIndex = 0;
  let posts = 0;
  const retryMock = (async (url: string, options: any) => {
    if (options.method === "POST") {
      expect(url).toBe("https://jules.googleapis.com/v2alpha/workspaces/test/contexts");
      expect(options.redirect).toBe("error");
      expect(options.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(options.body).dataSource).toBe("Stitch Orchestrator");
      posts++;
      const status = retryStatuses[postIndex++];
      return status ? new Response(null, { status }) : Response.json({});
    }
    return tasksResponse();
  }) as unknown as typeof fetch;
  let now = 10_000_000;
  for (let i = 0; i < retryStatuses.length; i++) {
    await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
      request: retryMock,
      now,
    });
    const row = db
      .query<{ state: string; attempts: number; next_retry: number }, [string]>(
        "SELECT state, attempts, next_retry FROM feedback WHERE id=?",
      )
      .get("retry-batch")!;
    expect(row.state).toBe("retry");
    expect(row.attempts).toBe(i + 1);
    now = row.next_retry;
  }
  await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
    request: retryMock,
    now,
  });
  expect(db.query("SELECT state FROM feedback WHERE id=?").get("retry-batch")).toEqual({
    state: "sent",
  });
  expect(posts).toBe(4);

  // Non-retryable error marks row as unknown and prevents duplicate POSTs
  seed(db, "unknown-batch");
  let unknownPosts = 0;
  const unknownMock = (async (_url: string, options: any) => {
    if (options.method === "POST") {
      unknownPosts++;
      return new Response(null, { status: 500 });
    }
    return tasksResponse();
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
    request: unknownMock,
  });
  expect(db.query("SELECT state FROM feedback WHERE id=?").get("unknown-batch")).toEqual({
    state: "unknown",
  });
  await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
    request: unknownMock,
  });
  expect(unknownPosts).toBe(1);

  // Timeout/network error leaves row in sending state and never resends an ambiguous POST
  seed(db, "timeout-batch");
  let timeoutPosts = 0;
  const timeoutMock = (async (_url: string, options: any) => {
    if (options.method === "POST") {
      timeoutPosts++;
      throw Error("timeout");
    }
    return tasksResponse();
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
    request: timeoutMock,
  });
  expect(db.query("SELECT state FROM feedback WHERE id=?").get("timeout-batch")).toEqual({
    state: "sending",
  });
  await sweepFeedback(db, ["brave-video-downloader"], () => "test", "AQ.mock", {
    request: timeoutMock,
  });
  expect(timeoutPosts).toBe(1);
});

test("the multiline release guard preserves the private PC route and the develop-only review label", () => {
  const guard = `on:
  pull_request:
    branches: [develop, main]
    types: [opened, synchronize, reopened, labeled]
jobs:
  verify:
    name: Verify
    if: >-
      \${{ (github.event.action != 'labeled' && !startsWith(github.head_ref, 'stitch/'))
      || (github.event.action == 'labeled'
          && github.event.pull_request.head.repo.full_name == github.repository
          && ((github.event.label.name == 'stitch-ci' && github.base_ref == 'develop')
              || (github.event.label.name == 'stitch-ci-pc' && github.event.repository.private == true
                  && github.actor == github.repository_owner
                  && (github.base_ref == 'develop'
                      || (github.base_ref == 'main' && startsWith(github.head_ref, 'release/')))))) }}`;
  expect(inspectWorkflow(guard, ["Verify"])).toBeTrue();
  for (const term of [
    "github.event.repository.private",
    "github.actor",
    "github.event.pull_request.head.repo.full_name",
    "'develop'",
    "'release/'",
    "'main'",
    "'stitch-ci-pc'",
  ]) {
    expect(() => inspectWorkflow(guard.replace(term, "true"), ["Verify"])).toThrow();
  }
});

test("the label gate accepts the exact verify matrix and rejects altered scripts or conditions", () => {
  const matrix = `on:
  pull_request:
    branches: [develop, main]
    types: [opened, synchronize, reopened, labeled]
jobs:
  verify:
    name: \${{ matrix.script == 'test:containers' && 'Deployment containers' || 'verify' }}
    strategy:
      fail-fast: false
      matrix:
        script: \${{ fromJSON(github.event.repository.private && '["ci"]' || '["ci:app","test:containers"]') }}
    if: >-
      \${{ !startsWith(github.head_ref, 'stitch/') || (github.event.action == 'labeled'
      && (github.event.label.name == 'stitch-ci' || (github.event.label.name == 'stitch-ci-pc' && github.event.repository.private == true && github.actor == github.repository_owner)) && github.base_ref == 'develop'
      && github.event.pull_request.head.repo.full_name == github.repository) }}`;
  expect(inspectWorkflow(matrix, ["verify"])).toBeTrue();
  for (const changed of [
    matrix.replace('"ci"', '"lint"'),
    matrix.replace("matrix.script", "matrix.other"),
    matrix.replace("private == true", "private != true"),
    matrix.replace("script: ", "exclude: []\n        script: "),
  ])
    expect(() => inspectWorkflow(changed, ["verify"])).toThrow();
  expect(() => inspectWorkflow(matrix, ["Verify"])).toThrow();
});
