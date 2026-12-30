import { expect, test } from "bun:test";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { Queue } from "./queue";
import { verifyTest } from "./recovery";
import { blockedReview, reviewVerdict } from "./review/review-report";
import { type Batch, resultError } from "./worker";

const repo = "nihongo-renshuu";
const proof = {
  path: "src/theme.test.tsx",
  source: "a".repeat(40),
  base: "b".repeat(40),
};
function setup() {
  const b: Batch = {
    id: "abc",
    attempt: 1,
    base_sha: "old",
    started: Date.now(),
    repo,
    session: "cse_one",
    state: "hold",
    items: [
      {
        pr: 1,
        paths: ["src/main.ts", proof.path],
        head_sha: "source",
        lines: 709,
      },
    ],
  };
  const original = {
    commit: {
      message: "Stitch-Result: abc ok\nClaude-Session: https://claude.ai/code/session_one",
    },
    parents: [{ sha: "old" }],
    stats: { total: 709 },
    files: [{ filename: "src/main.ts", patch: "+" }],
  };
  const state = { base: proof.base, head: "source", requests: 0 };
  const api = async (path: string) => {
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path.startsWith("commits/")) return original;
    if (path.startsWith("git/trees/"))
      return {
        tree: [{ path: proof.path, sha: proof.source, type: "blob", mode: "100644", size: 12 }],
      };
    if (path.startsWith("contents/"))
      return {
        type: "file",
        sha: path.endsWith("source") ? proof.source : state.base,
      };
    if (path === "branches/develop") return { commit: { sha: "new" } };
    if (path === "pulls/1")
      return {
        state: "open",
        base: { ref: "develop" },
        head: {
          ref: "stitch/a",
          sha: state.head,
          repo: { full_name: "franprince/" + repo },
        },
      };
    if (path.startsWith("pulls?")) return [];
    throw Error(path);
  };
  const w = new ApprovedWorker(
    new Queue(),
    () => api,
    (async () => {
      state.requests++;
      return Response.json({ claude_code_session_id: "cse_two" });
    }) as unknown as typeof fetch,
    {
      RECHECK_BATCH: ["abc", proof.path, proof.source, proof.base].join(":"),
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_x",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "mock",
    },
  );
  w.save(b, "hold", "Blocked or unexpected result");
  return { w, b, state, original, api };
}
test("one recovery, new base, original history and no duplicate dispatch", async () => {
  const { w, b, state, original } = setup();
  expect(resultError(b, original)).toContain(proof.path);
  await w.tick([repo]);
  const [next, old] = w.all();
  expect(old.state).toBe("superseded");
  expect(next).toMatchObject({
    base_sha: "new",
    recoveredFrom: b.id,
    proof,
    review: { model: "opus" },
  });
  expect(state.requests).toBe(1);
  await expect(w.launch(next)).rejects.toThrow("already claimed");
  expect(state.requests).toBe(1);
});
test("recovery keeps cap and stops on changed test or source", async () => {
  for (const change of ["head", "base"] as const) {
    const { w, state, b } = setup();
    await w.recover(b, proof);
    expect(b.state).toBe("requeued");
    state[change] = "changed";
    w.plan = async () => undefined;
    await w.tick([repo]);
    expect(w.all()[0].state).toBe("hold");
    expect(state.requests).toBe(0);
  }
  const { w, b, state } = setup();
  for (let i = 0; i < 5; i++) w.save({ ...b, id: "other" + i, items: [] }, "done");
  await w.tick([repo]);
  expect(state.requests).toBe(0);
  expect(w.all().at(-1)?.state).toBe("requeued");
});
test("no waiver for missing production code, wrong session or explicit block", async () => {
  const { w, b, original, api } = setup();
  expect(await verifyTest(b, { ...proof, path: "src/main.ts" }, api)).toBeFalse();
  original.commit.message = original.commit.message.replace("abc ok", "abc blocked");
  const blocked = await w.recover(b, proof);
  expect(blocked.ok).toBeFalse();
  expect(blocked.code).toBe("invalid-result");
  expect(blocked.reason).toContain("bloqueó");
  expect(b.state).toBe("hold");
  expect(resultError(b, original)).toContain("bloqueó");
  b.session = "cse_wrong";
  expect(resultError(b, original)).toContain("sesión");
});
test("recover returns explicit Spanish reasons for precondition failures and ok on valid proof", async () => {
  const { w, b } = setup();
  const ok = await w.recover(b, proof);
  expect(ok).toEqual({ ok: true, code: "requeued" });
  const notHold = await w.recover(b, proof);
  expect(notHold.ok).toBeFalse();
  expect(notHold.code).toBe("not-hold");
  expect(notHold.reason).toContain("en pausa");
  b.state = "hold";
  b.pr = 99;
  const hasPr = await w.recover(b, proof);
  expect(hasPr).toMatchObject({ ok: false, code: "has-pr" });
  expect(hasPr.reason).toContain("PR de integración");
});

test("recovery and reviewVerdict use structured reason codes while keeping legacy fallback", async () => {
  const { w, b } = setup();
  // Structured reason code works even without matching legacy message text
  w.save(b, "hold", "", {
    code: "missing_files",
    params: { paths: [proof.path] },
  });
  await w.recover(b, proof);
  expect(b.state).toBe("requeued");
  expect(b.reason).toEqual({
    code: "requeued_equivalent_test",
    params: { path: proof.path },
  });

  // Non-recoverable structured reason is rejected even if message looks legacy
  const { w: w2, b: b2 } = setup();
  w2.save(b2, "hold", "Blocked or unexpected result", {
    code: "review_blocked",
  });
  await w2.recover(b2, proof);
  expect(b2.state).toBe("hold");

  // reviewVerdict checks structured reason code first and falls back to legacy message
  expect(
    reviewVerdict({
      ...b2,
      reviewVerdict: undefined,
      message: "",
      reason: { code: "review_blocked" },
    }),
  ).toBe("blocked");
  expect(
    reviewVerdict({
      ...b2,
      reviewVerdict: undefined,
      reason: undefined,
      message: blockedReview,
    }),
  ).toBe("blocked");
});

test("dashboard recovery uses the verified identical blob without an operator proof", async () => {
  const { w, b, state } = setup();
  state.base = proof.source;
  expect(await w.recover(b)).toEqual({ ok: true, code: "requeued" });
  expect(w.findById(b.id)?.reason).toEqual({
    code: "requeued_equivalent_test",
    params: { path: proof.path },
  });
});

test("recovery cannot overwrite a superseding decision, expired session or pause during verification", async () => {
  for (const change of ["replace", "logout", "pause"]) {
    const { w, b } = setup();
    let signedIn = true;
    const pending = w.recover(b, proof, () => signedIn);
    if (change === "replace") w.save({ ...b }, "superseded");
    if (change === "logout") signedIn = false;
    if (change === "pause")
      w.controls.change(
        new URLSearchParams({ action: "stop", scope: repo, revision: "0" }),
        [repo],
        [repo],
      );
    expect((await pending).ok).toBeFalse();
    expect(w.findById(b.id)?.state).toBe(change === "replace" ? "superseded" : "hold");
  }
});

test("recoveryEligibility mirrors synchronous recoverVerified guards without calling GitHub", () => {
  let apiCalls = 0;
  const { w, b } = setup();
  w.client = () => async () => {
    apiCalls++;
    throw Error("should not call GitHub");
  };

  // Legacy recoverable hold batch
  expect(w.recoveryEligibility(b)).toEqual({ eligible: true });

  // Structured missing_files and missing_files_unverified reasons
  b.message = "";
  b.reason = { code: "missing_files", params: { paths: [proof.path] } };
  expect(w.recoveryEligibility(b)).toEqual({ eligible: true });
  b.reason = { code: "missing_files_unverified", params: { paths: [proof.path] } };
  expect(w.recoveryEligibility(b)).toEqual({ eligible: true });

  // Paused repo
  w.controls.change(
    new URLSearchParams({ action: "stop", scope: repo, revision: "0" }),
    [repo],
    [repo],
  );
  expect(w.recoveryEligibility(b)).toEqual({
    eligible: false,
    code: "paused",
    reason: "El proyecto está en pausa. Reanudalo antes de reintentar.",
  });
  w.controls.change(
    new URLSearchParams({ action: "start", scope: repo, revision: "1" }),
    [repo],
    [repo],
  );

  // Not hold
  expect(w.recoveryEligibility({ ...b, state: "done" })).toEqual({
    eligible: false,
    code: "not-hold",
    reason: "El lote ya no está en pausa.",
  });

  // Has integration PR
  expect(w.recoveryEligibility({ ...b, pr: 42 })).toEqual({
    eligible: false,
    code: "has-pr",
    reason: "El lote ya tiene un PR de integración abierto.",
  });

  // Missing Claude session
  expect(w.recoveryEligibility({ ...b, session: undefined })).toEqual({
    eligible: false,
    code: "no-session",
    reason: "El lote no tiene una sesión de Claude confirmada.",
  });

  // Attempt limit exhausted
  expect(w.recoveryEligibility({ ...b, attempt: 2 })).toEqual({
    eligible: false,
    code: "attempt-limit",
    reason: "El lote ya agotó el máximo de intentos.",
  });

  // Ineligible structured reason (even if legacy message matches)
  expect(
    w.recoveryEligibility({
      ...b,
      message: "Blocked or unexpected result",
      reason: { code: "review_required" },
    }),
  ).toEqual({
    eligible: false,
    code: "ineligible-reason",
    reason:
      "Este motivo de pausa no admite recuperación automática; inspeccioná el lote en GitHub.",
  });

  // Superseded by a newer batch for one of its PRs
  w.save(
    {
      repo,
      id: "newer",
      attempt: 1,
      base_sha: "base",
      started: 2,
      state: "awaiting",
      items: [{ pr: 1, head_sha: "src", paths: ["src/a.ts"] }],
    },
    "awaiting",
  );
  expect(w.recoveryEligibility(b)).toEqual({
    eligible: false,
    code: "superseded",
    reason: "Ya existe un intento posterior para alguno de los PRs del lote.",
  });

  expect(apiCalls).toBe(0);
});
