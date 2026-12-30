import { expect, test } from "bun:test";
import { maxBatchSize } from "../src/batch-limits";
import { ApprovedWorker } from "../src/fixtures/approved-worker";
import { Queue } from "../src/queue";
import { dispatch } from "../src/review/routine";
import {
  batchInstructions,
  checkRoutine,
  loopInstructions,
  sharedInstructions,
} from "./batch-routine";

const repo = "brave-video-downloader";
const current = "franprince/video-downloader-plugin";
const old = "franprince/" + repo;

test("Brave keeps its credential keys but both models receive the current GitHub name", async () => {
  const prompt = batchInstructions(repo);
  expect(prompt).toBe(batchInstructions(current));
  expect(prompt).not.toContain(old);
  const calls: string[] = [];
  const request = (async (url: string, init: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init.body)).text);
    expect(payload.repository).toBe(current);
    expect(prompt).toContain(
      `Para ${payload.mode} exigí repository ${payload.repository}, base ${payload.base},`,
    );
    expect(payload.items).toHaveLength(calls.length ? maxBatchSize : 1);
    expect(prompt).toContain(`items con 1 a ${maxBatchSize} pares`);
    calls.push(url.split("/").at(-2)!);
    return Response.json({ claude_code_session_id: "cse_test" });
  }) as unknown as typeof fetch;
  for (const count of [1, maxBatchSize]) {
    const worker = new ApprovedWorker(new Queue(), undefined, request, {
      BRAVE_VIDEO_DOWNLOADER_ROUTINE_ID: "trig_sonnet",
      BRAVE_VIDEO_DOWNLOADER_ROUTINE_TOKEN: "mock",
      BRAVE_VIDEO_DOWNLOADER_OPUS_ROUTINE_ID: "trig_opus",
      BRAVE_VIDEO_DOWNLOADER_OPUS_ROUTINE_TOKEN: "mock",
    });
    const items = Array.from({ length: count }, (_, i) => ({
      pr: i + 1,
      head_sha: (i + 1).toString(16).padStart(40, "0"),
      paths: [`extension/popup-${i}.js`],
      lines: 10,
    }));
    await worker.launch({ repo, items, base_sha: "a".repeat(40) });
    worker.q.db.close();
  }
  expect(calls).toEqual(["trig_sonnet", "trig_opus"]);
});

test("individual dispatch uses the same repository without granting batch writes", async () => {
  const q = new Queue();
  const sha = "b".repeat(40);
  q.replace(repo, [
    {
      number: 232,
      title: "Popup",
      created_at: "2026-12-18",
      draft: false,
      base: { ref: "develop" },
      head: { ref: "stitch/popup", sha, repo: { full_name: current } },
    },
  ]);
  const request = (async (_: string, init: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init.body)).text);
    expect(payload.mode).toBeUndefined();
    expect(payload.repository).toBe(current);
    const prompt = batchInstructions(repo);
    expect(prompt).toContain(
      `Modo individual (solo si falta mode): Revisá un único PR de ${payload.repository} en modo de solo lectura`,
    );
    expect(prompt).toContain(`Exigí repository igual a ${payload.repository},`);
    return Response.json({ claude_code_session_id: "cse_test" });
  }) as unknown as typeof fetch;
  await dispatch(q, repo, 232, sha, "trig_sonnet", "mock", request);
  q.db.close();
});

test("check the actual binding independently of batch and individual instructions", () => {
  const prompt = batchInstructions(repo);
  expect(checkRoutine(repo, current, prompt.replaceAll("\n", " "))).toEqual([]);
  expect(checkRoutine(repo, old, prompt)).toEqual(["Repository"]);
  for (const stale of [
    prompt.replace(current, old),
    prompt.replace("igual a " + current, "igual a " + old),
    prompt.replace("1 a " + maxBatchSize, "1 a 5"),
  ]) {
    expect(checkRoutine(repo, current, stale)).toEqual(["Instructions"]);
  }
});

test("shared Opus instructions bind both modes to one repo without changing the batch contract", () => {
  const prompt = sharedInstructions(repo);
  expect(prompt.startsWith(loopInstructions(repo))).toBeTrue();
  expect(prompt.endsWith(batchInstructions(repo))).toBeTrue();
  expect(checkRoutine(repo, current, prompt)).toEqual([]);
  expect(checkRoutine(repo, current, prompt.replace(current, old))).toEqual(["Instructions"]);
  expect(loopInstructions("stitch-orchestrator")).toContain(
    "repository franprince/stitch-orchestrator,",
  );
  expect(loopInstructions("bookmark-save")).not.toContain("Stitch-Result:");
  expect(prompt).toContain('mode es exactamente "loop-select"');
  expect(prompt).toContain("Stitch-Selection: <id>");
  expect(prompt).toContain(
    'NO es "loop-review", "loop-select", "dependency-ci" ni "dependency-review"',
  );
  expect(prompt).toContain("context.canClose");
  expect(prompt).toContain("context.fix");
  expect(prompt).toContain("dependabot[bot]");
  expect(prompt.length).toBeLessThanOrEqual(10000);
  expect(prompt).not.toContain("REPOSITORY");
  expect(prompt).toContain("sin pedir intervención humana");
  expect(prompt).toContain("approve, repair u obsolete");
  expect(prompt).toContain("nunca obsolete");
  expect(prompt).not.toContain("usá wait");
});
