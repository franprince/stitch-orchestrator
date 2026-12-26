import { expect, test } from "bun:test";
import { poll } from "./codex-fallback";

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
