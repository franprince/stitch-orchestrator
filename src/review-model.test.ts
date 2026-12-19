import { expect, test } from "bun:test";
import { classifyReview, reviewCredentials } from "./review-model";
import { Queue, targets, type Repo } from "./queue";
import { Worker } from "./worker";
const item = { paths: ["src/button.tsx"], lines: 10, pr: 1, head_sha: "one" };
test("classify combined changes and elevate uncertainty and retries", () => {
  expect(classifyReview([{ ...item, lines: 399 }], 1).model).toBe("sonnet");
  for (const change of [
    { lines: 390 },
    { paths: Array(7).fill("src/a.ts") },
    { conflict: true },
    { incomplete: true },
    { paths: ["helper/bvd/run.py"] },
    { paths: ["src/cache.ts"] },
    { lines: undefined },
  ])
    expect(classifyReview([item, { ...item, ...change }], 1).model).toBe(
      "opus",
    );
  expect(classifyReview([item], 2).reasons).toContain("ci-retry");
});
test("missing opus never falls back to sonnet", () => {
  expect(() =>
    reviewCredentials("spoty-stats", "opus", {
      SPOTY_STATS_ROUTINE_ID: "trig_regular",
      SPOTY_STATS_ROUTINE_TOKEN: "token",
    }),
  ).toThrow("Missing opus");
});
for (const repo of Object.keys(targets) as Repo[])
  test(
    "dispatches a single matching routine per batch for " + repo,
    async () => {
      const prefix = repo.toUpperCase().replaceAll("-", "_");
      const env: Record<string, string> = {};
      for (const m of ["sonnet", "opus"]) {
        const key = prefix + (m === "opus" ? "_OPUS" : "") + "_ROUTINE_";
        env[key + "ID"] = "trig_" + m;
        env[key + "TOKEN"] = "private_" + m;
      }
      const calls: ReturnType<typeof classifyReview>["model"][] = [];
      const request = (async (url: string, opts: RequestInit) => {
        const model = url.includes("/trig_opus/fire") ? "opus" : "sonnet";
        expect(new Headers(opts.headers).get("Authorization")).toBe(
          "Bearer private_" + model,
        );
        calls.push(model);
        return Response.json({ claude_code_session_id: "cse_session" });
      }) as unknown as typeof fetch;
      const w = new Worker(new Queue(), undefined, request, env);
      const plan = { repo, base_sha: "base", items: [item] };
      await w.launch(plan);
      w.save(w.all()[0], "done");
      await w.launch({ ...plan, items: [{ ...item, lines: 709 }] });
      w.save(w.all()[0], "superseded");
      await w.launch(plan, 12);
      expect(calls).toEqual(["sonnet", "opus", "opus"]);
      expect(w.all().map((b) => b.review?.model)).toEqual([...calls].reverse());
      expect(JSON.stringify(w.all())).not.toContain("private_");
    },
  );

test("reviewCredentials accepts hyphenated trigger IDs and rejects invalid ones", () => {
  expect(
    reviewCredentials("spoty-stats", "sonnet", {
      SPOTY_STATS_ROUTINE_ID: "trig_spoty-sonnet-1",
      SPOTY_STATS_ROUTINE_TOKEN: "token-s",
    }),
  ).toEqual({ id: "trig_spoty-sonnet-1", token: "token-s" });

  expect(
    reviewCredentials("spoty-stats", "opus", {
      SPOTY_STATS_OPUS_ROUTINE_ID: "trig_spoty-opus-2",
      SPOTY_STATS_OPUS_ROUTINE_TOKEN: "token-o",
    }),
  ).toEqual({ id: "trig_spoty-opus-2", token: "token-o" });

  expect(() =>
    reviewCredentials("spoty-stats", "sonnet", {
      SPOTY_STATS_ROUTINE_ID: "trig_bad/id",
      SPOTY_STATS_ROUTINE_TOKEN: "token-s",
    }),
  ).toThrow("Missing sonnet routine for spoty-stats");
});

test("Worker.launch saves hyphenated session IDs and leaves session unset when missing or invalid", async () => {
  const env = {
    SPOTY_STATS_ROUTINE_ID: "trig_spoty-sonnet",
    SPOTY_STATS_ROUTINE_TOKEN: "tok",
  };
  const plan = { repo: "spoty-stats" as Repo, base_sha: "base", items: [item] };

  const hyphenReq = (async () =>
    Response.json({
      claude_code_session_id: "cse_batch-123",
    })) as unknown as typeof fetch;
  const w1 = new Worker(new Queue(), undefined, hyphenReq, env);
  await w1.launch(plan);
  expect(w1.all()[0]).toMatchObject({
    state: "awaiting",
    session: "cse_batch-123",
  });

  const missingReq = (async () =>
    Response.json({ type: "routine_fire" })) as unknown as typeof fetch;
  const w2 = new Worker(new Queue(), undefined, missingReq, env);
  await w2.launch(plan);
  expect(w2.all()[0].state).toBe("awaiting");
  expect(w2.all()[0].session).toBeUndefined();

  const invalidReq = (async () =>
    Response.json({
      claude_code_session_id: "unexpected_123",
    })) as unknown as typeof fetch;
  const w3 = new Worker(new Queue(), undefined, invalidReq, env);
  await w3.launch(plan);
  expect(w3.all()[0].state).toBe("awaiting");
  expect(w3.all()[0].session).toBeUndefined();
});
