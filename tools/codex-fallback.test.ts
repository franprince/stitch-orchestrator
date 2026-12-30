import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatch, poll, runCycle } from "./codex-fallback";

test("the PC reviewer loads with just the three files installed by the operator", () => {
  const root = mkdtempSync(join(tmpdir(), "stitch-pc-review-"));
  try {
    for (const path of [
      "tools/codex-fallback.ts",
      "src/review/tools/fallback.ts",
      "src/review/review-cli.ts",
    ]) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(import.meta.dir, "..", path), target);
    }
    // Import without invoking main, so the test never claims a live review.
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", 'await import("./tools/codex-fallback.ts")'],
      { cwd: root, stderr: "pipe" },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const job = {
  id: "a".repeat(64),
  claim: "c".repeat(32),
  purpose: "scope",
  change: { pr: 1 },
  extra: "not evidence",
};
test("the PC forwards evidence alone and returns a single answer to the original claim", async () => {
  const requests: string[] = [];
  const verdict = JSON.stringify({ verdict: "approve", reason: "Seguro.", path: "" });
  const status = await poll(
    async (command, body) => {
      requests.push(command);
      if (command === "claim") return job;
      expect(JSON.parse(body!)).toEqual({ id: job.id, claim: job.claim, review: verdict });
      return true;
    },
    async (input) => {
      expect(input).toEqual({ purpose: "scope", change: job.change, context: undefined });
      requests.push("review");
      return { review: verdict, durationMs: 1, model: "codex" };
    },
  );
  expect(status).toBe("confirmed");
  expect(requests).toEqual(["claim", "review", "complete"]);
});

test("idle or malformed jobs cannot start a model and a lost model response stays held", async () => {
  let calls = 0;
  const fail = async () => {
    calls++;
    throw Error("no response");
  };
  expect(await poll(async () => null, fail)).toBe("idle");
  await expect(poll(async () => ({ ...job, id: "unbound" }), fail)).rejects.toThrow(
    "Invalid claim",
  );
  expect(calls).toBe(0);
  const status = await poll(async (command, body) => {
    if (command === "claim") return job;
    expect(JSON.parse(body!).review).toBeNull();
    return false;
  }, fail);
  expect(status).toBe("held");
  expect(calls).toBe(1);
});

test("subscription CI diagnosis forwards only screened evidence and the bound response", async () => {
  const context = { fix: { action: "adjust-apk-pin", path: "Dockerfile" } };
  const review = JSON.stringify({
    verdict: "repair",
    path: "Dockerfile",
    reason: "Ajustar el pin.",
  });
  expect(
    await poll(
      async (command, body) => {
        if (command === "claim") return { ...job, purpose: "dependency-ci", context };
        expect(JSON.parse(body!)).toEqual({ id: job.id, claim: job.claim, review });
        return true;
      },
      async (input) => {
        expect(input).toEqual({ purpose: "dependency-ci", context, change: job.change });
        return { model: "codex", durationMs: 1, review };
      },
    ),
  ).toBe("confirmed");
});

test("PC accepts each Loop role and sends only the evidence to the CLI", async () => {
  for (const purpose of ["selection", "opinion", "task"]) {
    const change = { repo: "example", title: "Example" };
    const review = JSON.stringify({ action: "defer", choice: 0, reason: "Faltan datos." });
    const status = await poll(
      async (command, body) => {
        if (command === "claim") return { ...job, purpose, change };
        expect(JSON.parse(body!)).toEqual({ id: job.id, claim: job.claim, review });
        return true;
      },
      async (evidence) => {
        expect(evidence).toEqual({ purpose, change, context: undefined });
        return { review, durationMs: 1, model: "codex" };
      },
    );
    expect(status).toBe("confirmed");
  }
});

test("rolling PC dispatch fills four slots and replaces a fast review before a slow one ends", async () => {
  const slow = Promise.withResolvers<void>();
  let claims = 0,
    active = 0,
    peak = 0,
    confirmed = 0;
  const started: number[] = [];
  await dispatch(
    async (cmd) => {
      if (cmd === "complete") {
        confirmed++;
        return true;
      }
      if (claims === 5) return null;
      const n = ++claims;
      return { ...job, id: n.toString().padStart(64, "0"), change: { n } };
    },
    async ({ change }) => {
      const { n } = change as { n: number };
      started.push(n);
      peak = Math.max(peak, ++active);
      if (n === 5) slow.resolve();
      if (n !== 4) await slow.promise;
      active--;
      return { review: "{}", durationMs: 1, model: "codex" };
    },
    () => {},
  );
  expect(started).toEqual([1, 2, 3, 4, 5]);
  expect(peak).toBe(4);
  expect(confirmed).toBe(5);
});

test("a failed pickup retries at the idle interval without claiming a review", async () => {
  const reports: string[] = [];
  const report = (status: string) => reports.push(status);
  let attempts = 0;
  const pickup = async () => {
    if (++attempts === 1) throw Error("Worker rollout");
    return null;
  };
  expect(await runCycle(report, true, pickup)).toBe(15000);
  expect(attempts).toBe(1);
  expect(await runCycle(report, true, pickup)).toBe(15000);
  expect(reports).toEqual(["queue unavailable", "idle"]);
  expect(await runCycle(report, false, pickup)).toBe(300000);
  expect(attempts).toBe(2);
});

test("a concurrent result preserves the correct delay after a failed pickup", async () => {
  for (const accepted of [true, false]) {
    const reports: string[] = [];
    const pickupFailed = Promise.withResolvers<void>();
    let pickups = 0;
    const delay = await runCycle(
      (status) => {
        reports.push(status);
        if (status === "queue unavailable") pickupFailed.resolve();
      },
      true,
      async (command) => {
        if (command === "complete") return accepted;
        if (++pickups === 1) return job;
        if (pickups === 2) throw Error("Worker rollout");
        return null;
      },
      async () => {
        await pickupFailed.promise;
        return { model: "codex", durationMs: 1, review: "{}" };
      },
    );
    expect(reports).toEqual(["queue unavailable", accepted ? "confirmed" : "held"]);
    expect(delay).toBe(accepted ? 15000 : 300000);
  }
});

test("split review claims alternate and each completion returns to its own worker", async () => {
  const claimed: boolean[] = [],
    completed: boolean[] = [];
  const slow = Promise.withResolvers<void>();
  await dispatch(
    async (cmd, body, maintainer = false) => {
      if (cmd === "complete") {
        const id = JSON.parse(body!).id;
        expect(id).toBe((maintainer ? "b" : "a").repeat(64));
        completed.push(maintainer);
        if (maintainer) slow.resolve();
        return true;
      }
      if (claimed.includes(maintainer)) return null;
      claimed.push(maintainer);
      return {
        ...job,
        id: (maintainer ? "b" : "a").repeat(64),
        change: maintainer ? "self" : "other",
      };
    },
    async ({ change }) => {
      if (change === "other") await slow.promise;
      return { review: "{}", durationMs: 1, model: "codex" };
    },
    () => {},
    true,
  );
  expect(claimed).toEqual([false, true]);
  expect(completed).toEqual([true, false]);
});
