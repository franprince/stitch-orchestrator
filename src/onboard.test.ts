import { expect, test } from "bun:test";
import {
  register,
  projectName,
  prepareRepository,
  retarget,
  inspectWorkflow,
  routinesReady,
} from "./onboard";
import { notifyPolicy } from "./policy";
import { stitchHeaders, feedback } from "./stitch";
import { Queue, fullName } from "./queue";
import { Releases } from "./releases";
import type { API } from "./github";

const repo = "sample-project";
const sha = "a".repeat(40);
const ci =
  "on:\n  pull_request:\n    branches: [develop, main]\njobs:\n  verify:\n    name: Verify\n    if: \"!startsWith(github.head_ref, 'stitch/')\"\n";
const pull = (
  number: number,
  ref = "stitch/update",
  owner = "franprince/",
) => ({
  number,
  state: "open",
  base: { ref: "main" },
  head: { ref, sha, repo: { full_name: owner + repo } },
});

test("reject ambiguous targets and workflow paths, preserve the stable Brave key", () => {
  for (const raw of [
    "bad/name",
    "franprince/../other",
    "constructor",
    "stitch-orchestrator",
    "demo-opus",
    "demo_1",
    "https://other.invalid/demo",
  ])
    expect(() => projectName(raw)).toThrow();
  expect(() =>
    register(repo, { SAMPLE_PROJECT_CI_WORKFLOW: "../ci.yml" }),
  ).toThrow();
  expect(
    projectName("https://github.com/franprince/video-downloader-plugin/"),
  ).toBe("brave-video-downloader");
  expect(fullName("brave-video-downloader")).toBe(
    "franprince/video-downloader-plugin",
  );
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
  expect(() =>
    inspectWorkflow(ci.replace("develop, ", ""), ["Verify"]),
  ).toThrow();
  expect(() =>
    inspectWorkflow(ci + "  other:\n    runs-on: ubuntu-latest\n"),
  ).toThrow();
  expect(() =>
    inspectWorkflow(ci.replace("!startsWith", "true || !startsWith")),
  ).toThrow();
  expect(() =>
    inspectWorkflow(ci.replace("pull_request:", "pull_request_target:")),
  ).toThrow();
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
    if (path === "branches/main" || path === "branches/develop")
      return { commit: { sha } };
    if (path.startsWith("git/matching"))
      return dev ? [{ ref: "refs/heads/develop", object: { sha } }] : [];
    if (path.startsWith("contents/.github/workflows?"))
      return [{ name: "ci.yml", type: "file" }];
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
    expect(url).toBe(
      "https://jules.googleapis.com/v2alpha/workspaces/test/contexts",
    );
    expect(options.headers["x-goog-api-key"]).toBe("AQ.mock");
    expect(options.headers.Authorization).toBeUndefined();
    expect(options.body).not.toContain("AQ.mock");
    expect(JSON.parse(options.body).data).toContain("develop");
    if (calls === 1) return new Response(null, { status: 401 });
    if (calls === 3) throw Error("timeout");
    return Response.json({});
  }) as unknown as typeof fetch;
  const send = (r = repo) => notifyPolicy(db, r, "test", "AQ.mock", post);
  expect(await notifyPolicy(db, repo, "", "AQ.mock", post)).toBe("pending");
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
  const mock = (async (url: string, options: any) => {
    if (options.method === "POST") {
      expect(JSON.parse(options.body).data).toContain(
        "video-downloader-plugin/pull/18",
      );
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
  for (let n = 0; n < 2; n++)
    await feedback(
      db,
      {
        repo: "brave-video-downloader",
        id: "a",
        pr: 18,
        state: "done",
        attempt: 1,
        started: 1,
        base_sha: sha,
        items: [{ pr: 11, head_sha: sha, paths: [] }],
      },
      "test",
      "AQ.mock",
      mock,
    );
  expect(posts).toBe(1);
});
