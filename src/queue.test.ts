import { expect, spyOn, test } from "bun:test";
import { collect, type Pull, Queue } from "./queue";
import { dispatch, fireRoutine } from "./routine";

const repo = "nihongo-renshuu";
const sha = "a".repeat(40);
const p: Pull = {
  number: 1,
  title: "test",
  created_at: "2026-12-17",
  draft: false,
  base: { ref: "develop" },
  head: { sha, ref: "stitch/a", repo: { full_name: "franprince/" + repo } },
};

test("pagination ignores forks, other targets and non-Stitch branches", async () => {
  const rows = await collect(repo, async (n) =>
    n === 1
      ? Array(100).fill({ ...p, head: { ...p.head, repo: null } })
      : [p, { ...p, base: { ref: "main" } }, { ...p, head: { ...p.head, ref: "fix/x" } }],
  );
  expect(rows).toEqual([p]);
});
test("resync, changed SHA and closed PR", () => {
  const q = new Queue();
  q.replace(repo, [p]);
  q.replace(repo, [p]);
  expect(q.list()).toHaveLength(1);
  q.replace(repo, [{ ...p, head: { ...p.head, sha: "b".repeat(40) } }]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
  q.replace(repo, []);
  expect(q.list()).toHaveLength(0);
});
test("draft is held", () => {
  const q = new Queue();
  q.replace(repo, [{ ...p, draft: true }]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
});
test("one session across repos, including after closing the active PR", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  q.replace("spoty-stats", [p]);
  const mock = (async () =>
    Response.json({ claude_code_session_id: "session_123" })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).toBe("session_123");
  q.replace(repo, []);
  expect(() => q.claim("spoty-stats", 1, sha)).toThrow();
  q.finish(repo, 1, sha, "done");
  q.replace(repo, [p]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
  q.claim("spoty-stats", 1, sha);
});
test("ambiguous delivery blocks duplicate review", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const mock = (async () => {
    throw Error("timeout");
  }) as unknown as typeof fetch;
  await expect(dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).rejects.toThrow();
  q.replace(repo, [p]);
  expect(q.list()[0].state).toBe("unknown");
  expect(() => q.claim(repo, 1, sha)).toThrow();
});

test("accepts Claude cloud cse IDs and records the run", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const mock = (async () =>
    Response.json({
      type: "routine_fire",
      claude_code_session_id: "cse_123",
      claude_code_session_url: "https://claude.ai/code/cse_123",
    })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).toBe("cse_123");
  expect(q.list()[0]).toMatchObject({ state: "running", session: "cse_123" });
});

test("fireRoutine sends Anthropic beta headers and validates hyphenated IDs", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const mock = (async (url: string, init?: RequestInit) => {
    seenUrl = url;
    seenInit = init;
    return Response.json({ claude_code_session_id: "cse_abc-123" });
  }) as unknown as typeof fetch;

  expect(await fireRoutine("trig_my-routine", "tok", '{"ok":true}', mock)).toBe("cse_abc-123");
  expect(seenUrl).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_my-routine/fire");
  expect(seenInit?.method).toBe("POST");
  expect(seenInit?.redirect).toBe("error");
  expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(seenInit?.headers);
  expect(headers.get("Authorization")).toBe("Bearer tok");
  expect(headers.get("anthropic-version")).toBe("2023-06-01");
  expect(headers.get("anthropic-beta")).toBe("experimental-cc-routine-2026-04-01");
  expect(headers.get("content-type")).toBe("application/json");
  expect(seenInit?.body).toBe(JSON.stringify({ text: '{"ok":true}' }));
});

test("fireRoutine returns undefined on missing or invalid session ID and throws on HTTP error", async () => {
  const missing = (async () => Response.json({ type: "routine_fire" })) as unknown as typeof fetch;
  expect(await fireRoutine("trig_my-routine", "tok", "payload", missing)).toBeUndefined();

  const invalid = (async () =>
    Response.json({ claude_code_session_id: "bad_123" })) as unknown as typeof fetch;
  expect(await fireRoutine("trig_my-routine", "tok", "payload", invalid)).toBeUndefined();

  const failing = (async () => new Response("fail", { status: 502 })) as unknown as typeof fetch;
  await expect(fireRoutine("trig_my-routine", "tok", "payload", failing)).rejects.toThrow(
    "Routine HTTP 502",
  );
});

test("dispatch accepts hyphenated trigger and session IDs, rejects bad credentials before claim, and marks missing session unknown", async () => {
  const q = new Queue();
  q.replace(repo, [p]);

  let called = false;
  const unexpected = (async () => {
    called = true;
    return Response.json({ claude_code_session_id: "session_1" });
  }) as unknown as typeof fetch;
  await expect(dispatch(q, repo, 1, sha, "bad_id", "tok", unexpected)).rejects.toThrow(
    "Missing routine credentials",
  );
  expect(called).toBe(false);
  expect(q.list()[0].state).toBe("queued");

  const hyphenMock = (async () =>
    Response.json({
      claude_code_session_id: "session_run-42",
    })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_sonnet-v2", "tok", hyphenMock)).toBe(
    "session_run-42",
  );
  expect(q.list()[0]).toMatchObject({
    state: "running",
    session: "session_run-42",
  });

  const q2 = new Queue();
  q2.replace(repo, [p]);
  const missingMock = (async () => Response.json({})) as unknown as typeof fetch;
  await expect(dispatch(q2, repo, 1, sha, "trig_sonnet-v2", "tok", missingMock)).rejects.toThrow(
    "Missing session ID",
  );
  expect(q2.list()[0].state).toBe("unknown");
});

test("malformed session fields cannot copy response data or credentials into logs", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const session of [{ token: "fake-secret" }, "Bearer fake-secret", "fake-secret"]) {
      const request = Object.assign(
        async () =>
          Response.json(
            { claude_code_session_id: session },
            { headers: { "request-id": "req_123" } },
          ),
        { preconnect: fetch.preconnect },
      );
      expect(await fireRoutine("trig_test", "fake-secret", "test", request)).toBeUndefined();
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fake-secret");
    expect(JSON.stringify(warn.mock.calls)).toContain("req_123");
  } finally {
    warn.mockRestore();
  }
});

function dispatchWithStatus(status: number) {
  const q = new Queue();
  q.replace(repo, [p]);
  const request = Object.assign(async () => new Response("{}", { status }), {
    preconnect: fetch.preconnect,
  });
  return { q, result: dispatch(q, repo, 1, sha, "trig_test", "mock", request) };
}

test("rejected dispatch frees the queue and can be retried", async () => {
  for (const status of [400, 401, 403, 404, 429]) {
    const { q, result } = dispatchWithStatus(status);
    await expect(result).rejects.toThrow("Routine HTTP " + status);
    expect(q.list()[0].state).toBe("queued");
    q.claim(repo, 1, sha);
  }
});

test("server errors and malformed success stay unknown", async () => {
  for (const status of [200, 500, 503]) {
    const { q, result } = dispatchWithStatus(status);
    await expect(result).rejects.toThrow();
    expect(q.list()[0].state).toBe("unknown");
  }
});

test("freshness requires a recent sync of every repo", () => {
  const q = new Queue();
  q.replace(repo, []);
  expect(q.fresh([repo, "spoty-stats"], 1000)).toBe(false);
  q.replace("spoty-stats", []);
  expect(q.fresh([repo, "spoty-stats"], 1000)).toBe(true);
  expect(q.fresh([repo, "spoty-stats"], 1000, Date.now() + 5000)).toBe(false);
});
