import { expect, test } from "bun:test";
import { ServiceLifecycle } from "./lifecycle";
import { pcWait } from "./pc-ci";
import { fullName, Queue } from "./queue";
import { AstraScope } from "./review/astra-scope";
import { Worker } from "./worker";

const repo = "asaichi-coffee";
const base = "a".repeat(40);
const head = "b".repeat(40);
const path = "apps/frontend/src/__tests__/PaymentReturnLink.test.tsx";

function fixture(key = "test", fallback?: string) {
  let wait: Promise<void> | undefined;
  const started = Promise.withResolvers<void>();
  const pull = {
    state: "open",
    number: 378,
    title: "untrusted title",
    created_at: "2026-01-01T00:00:00Z",
    draft: false,
    merged: false,
    head: { ref: "stitch/fix", repo: { full_name: fullName(repo) }, sha: head },
    base: { ref: "develop", sha: base },
    changed_files: 1,
    additions: 1,
    deletions: 1,
  };
  const file = {
    filename: path,
    status: "modified",
    patch: "@@ -1 +1 @@\n-old\n+new",
    additions: 1,
    deletions: 1,
  };
  const branch = { sha: base };
  const extras: (typeof pull)[] = [];
  const calls: any[] = [];
  const api = async (p: string) => {
    if (p.startsWith("pulls?")) return [pull, ...extras];
    if (p === "pulls/378") return pull;
    if (p === "pulls/378/files?per_page=100") return [file];
    if (p === "branches/develop") return { commit: branch };
    if (p.startsWith("compare/"))
      return {
        base_commit: { sha: p.split("/")[1].slice(0, 40) },
        merge_base_commit: { sha: p.split("/")[1].slice(0, 40) },
        files: [file],
      };
    if (p.startsWith("actions/runs?")) return { workflow_runs: [] };
    throw Error(p);
  };
  const q = new Queue();
  let response = JSON.stringify({ verdict: "allow", reason: "display" });
  let limited = false;
  const request = async (_url: unknown, opts: any) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    started.resolve();
    await wait;
    if (limited) return new Response(null, { status: 429 });
    if (body.messages)
      return Response.json({
        role: "assistant",
        model: body.model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: response }],
      });
    return Response.json({
      status: "completed",
      model: body.model,
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: response }],
        },
      ],
    });
  };
  const build = (alternate = fallback) =>
    new Worker(q, () => api, request as typeof fetch, {
      OPENAI_API_KEY: key,
      ANTHROPIC_API_KEY: alternate,
    });
  const worker = build();
  const settle = async (planner = worker) => {
    const wake = new Promise<void>((resolve) => {
      planner.onWake = resolve;
    });
    expect(await planner.plan(repo)).toBeUndefined();
    await wake;
  };
  return {
    worker,
    extras,
    rateLimit(value: boolean) {
      limited = value;
    },
    branch,
    started: started.promise,
    hold: (delay: Promise<void>) => {
      wait = delay;
    },
    build,
    settle,
    calls,
    file,
    pull,
    setResponse: (text: string) => {
      response = text;
    },
  };
}
test("Astra reads the pinned patch before a payment return test enters a batch", async () => {
  const { settle, build, calls } = fixture();
  await settle();
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0].input)).toMatchObject({
    base_sha: base,
    head_sha: head,
    files: [{ filename: path, patch: "@@ -1 +1 @@\n-old\n+new" }],
  });
  expect(calls[0].input).not.toContain("untrusted title");
  expect((await build().plan(repo))?.items.map((i) => i.pr)).toEqual([378]);
  expect(calls).toHaveLength(1);
}, 1200);
test("a script needs semantic approval even after its patch passes the execution checks", async () => {
  const s = fixture();
  const filename = "scripts/report.ts";
  const sha = "c".repeat(40);
  Object.assign(s.file, { filename, sha });
  s.setResponse(JSON.stringify({ verdict: "manual", reason: "Reduce la cobertura del control." }));
  await s.settle();
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].instructions).toContain("controles de CI");
  expect(JSON.parse(s.calls[0].input).files).toMatchObject([
    { filename, sha, patch: s.file.patch },
  ]);
  expect(await s.build().plan(repo)).toBeUndefined();
  expect(s.worker.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "excluded",
    reasons: ["astra-manual"],
  });

  const unsafe = fixture();
  Object.assign(unsafe.file, { filename, sha, patch: "@@ -1 +1 @@\n-old\n+execSync(cmd)" });
  expect(await unsafe.worker.plan(repo)).toBeUndefined();
  expect(unsafe.calls).toHaveLength(0);
});

test("missing, invalid and sensitive evidence cannot result in an API submission", async () => {
  for (const patch of [
    "@@ -2,3 +2,1 @@\n-old\n+new",
    "@@ -1 +1 @@\n-old\n+-----BEGIN PRIVATE KEY-----",
    "@@ -1 +1 @@\n-old\n+const api_key = 'test-value-that-looks-secret'",
  ]) {
    const s = fixture();
    s.file.patch = patch;
    await s.settle();
    expect(s.calls).toHaveLength(0);
    expect(await s.worker.plan(repo)).toBeUndefined();
  }
});
test("Astra can block an ordinary source path and the dashboard records its verdict", async () => {
  const s = fixture();
  s.file.filename = "src/format.ts";
  s.setResponse(JSON.stringify({ verdict: "manual", reason: "sensitive" }));
  await s.settle();
  expect(await s.worker.plan(repo)).toBeUndefined();
  expect(s.worker.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "excluded",
    reasons: ["astra-manual"],
  });
  expect(s.calls).toHaveLength(1);
});
test("model errors, extra fields and uncertainty never approve a proposal", async () => {
  for (const text of [
    "bad",
    '{"verdict":"allow","reason":""}',
    '{"verdict":"allow","reason":"ok","merge":true}',
    '{"verdict":"uncertain","reason":"context"}',
  ]) {
    const s = fixture();
    s.setResponse(text);
    await s.settle();
    expect(await s.build().plan(repo)).toBeUndefined();
    expect(s.calls).toHaveLength(1);
  }
});
test("a linked Loop escalates only a real scope doubt once with the identical patch", async () => {
  for (const verdict of ["uncertain", "manual", "malformed", "paused"]) {
    const s = fixture();
    let active = true;
    s.worker.loopTargets = () => (active ? [{ repo, num: 378, sha: head }] : []);
    const wait = Promise.withResolvers<void>();
    s.hold(wait.promise);
    s.setResponse(
      verdict === "malformed"
        ? "bad"
        : JSON.stringify({
            verdict: verdict === "paused" ? "uncertain" : verdict,
            reason: "context",
          }),
    );
    const finish = s.settle();
    await s.started;
    if (verdict === "paused") active = false;
    wait.resolve();
    await finish;
    if (verdict === "uncertain") await s.settle();
    expect(s.calls).toHaveLength(verdict === "uncertain" ? 2 : 1);
    if (verdict === "uncertain") {
      expect(s.calls[1].input).toBe(s.calls[0].input);
      expect(s.calls[1].reasoning).toEqual({ effort: "high" });
    }
    expect(await s.build().plan(repo)).toBeUndefined();
    expect(s.calls).toHaveLength(verdict === "uncertain" ? 2 : 1);
  }
});

test("a later Loop sync can resolve a saved scope doubt for the same evidence", async () => {
  const s = fixture();
  s.setResponse(JSON.stringify({ verdict: "uncertain", reason: "scope" }));
  await s.settle();
  expect(await s.worker.plan(repo)).toBeUndefined();
  s.worker.loopTargets = () => [{ repo, num: 378, sha: head }];
  s.setResponse(JSON.stringify({ verdict: "allow", reason: "display only" }));
  await s.settle();
  expect((await s.worker.plan(repo))?.items[0].pr).toBe(378);
  expect(s.calls).toHaveLength(2);
  expect(s.calls[1].input).toBe(s.calls[0].input);
});

test("an integration waiting on PC defers unrelated scope calls without starting another batch", async () => {
  const s = fixture();
  const w = s.worker;
  w.q.replace(repo, [s.pull]);
  w.save(
    {
      repo,
      id: "waiting",
      started: Date.now(),
      attempt: 1,
      base_sha: base,
      items: [{ pr: 1, head_sha: "c".repeat(40), paths: ["app.ts"] }],
      session: "approved",
      reviewVerdict: "ok",
      state: "waiting",
      pr: 435,
      head: "d".repeat(40),
      pc: { run: 1, attempt: 1, checkIds: [2] },
      recoveryChecked: Date.now(),
    },
    "waiting",
    pcWait,
  );
  w.recordEligibility(repo, 378, head, {
    source: "worker",
    status: "waiting",
    reason: "astra-pending",
  });
  w.q.db.run("UPDATE pr_eligibility SET updated=0");
  await w.tick([repo]);
  await Bun.sleep(0);
  await s.build().tick([repo]);
  expect(w.eligibility().get(repo + ":378:" + head)?.status).not.toBe("eligible");
  expect(s.calls).toHaveLength(0);
  expect(w.all().map((b) => b.id)).toEqual(["waiting"]);
});

test("approval cannot be reused across a new develop or PR revision", async () => {
  const s = fixture();
  await s.settle();
  s.branch.sha = "c".repeat(40);
  await s.settle();
  s.pull.head.sha = "d".repeat(40);
  await s.settle();
  expect(s.calls).toHaveLength(3);
});

test("a deployment file, missing key or paused project never spends scope quota", async () => {
  for (const state of ["protected", "unconfigured", "paused"]) {
    const s = fixture(state === "unconfigured" ? "" : "test");
    if (state === "protected") s.file.filename = ".github/workflows/deploy.yml";
    if (state === "paused")
      s.worker.controls.change(new URLSearchParams("action=stop&scope=*&revision=0"), [repo]);
    await s.worker.tick([repo]);
    expect(s.calls).toHaveLength(0);
    expect(s.worker.all()).toEqual([]);
  }
});

test("a second planner cannot submit the same diff during a paid evaluation or after a restart", async () => {
  const s = fixture();
  let finish!: () => void;
  const delayed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  s.hold(delayed);
  const wake = new Promise<void>((resolve) => {
    s.worker.onWake = resolve;
  });
  await s.worker.plan(repo);
  await s.started;
  expect(s.calls).toHaveLength(1);
  await s.build().plan(repo);
  expect(s.calls).toHaveLength(1);
  s.pull.head.sha = "d".repeat(40);
  finish();
  await wake;
  await s.settle();
  expect(s.calls).toHaveLength(2);
});

test("manual decisions are not an alternate approval path through launch", async () => {
  const s = fixture();
  s.setResponse(JSON.stringify({ verdict: "uncertain", reason: "context" }));
  await s.settle();
  await s.worker.launch({
    repo,
    base_sha: base,
    items: [{ pr: 378, head_sha: head, paths: [path], lines: 2 }],
  });
  expect(s.calls).toHaveLength(1);
  expect(s.worker.all()).toEqual([]);
});

test("a stale PR base cannot cause a second assessment or hide a newer develop", async () => {
  const s = fixture();
  s.branch.sha = "c".repeat(40);
  await s.settle();
  expect(JSON.parse(s.calls[0].input).base_sha).toBe(s.branch.sha);
  expect((await s.worker.plan(repo))?.base_sha).toBe(s.branch.sha);
  expect(s.calls).toHaveLength(1);
});

test("dashboard explanations survive restarts and are limited to their own revision", async () => {
  const s = fixture();
  s.setResponse(JSON.stringify({ verdict: "manual", reason: "Modifica el control de permisos." }));
  await s.settle();
  expect(s.build().scopeDecision(repo, 378, head)).toMatchObject({
    reason: "Modifica el control de permisos.",
    base,
    verdict: "manual",
    model: "Astra",
  });
  expect(s.build().scopeDecision(repo, 378, base)).toBeNull();
  expect(s.build().scopeDecision(repo, 379, head)).toBeNull();
  expect(s.build().scopeDecision("another", 378, head)).toBeNull();
  s.branch.sha = "c".repeat(40);
  s.setResponse(JSON.stringify({ verdict: "allow", reason: 'api_key = "private-value-test"' }));
  await s.settle();
  const note = s.build().scopeDecision(repo, 378, head);
  expect(note?.base).toBe(s.branch.sha);
  expect(JSON.stringify(note)).not.toContain("private-value-test");
});

test("post-send Astra errors record a dedicated error state, stay single-shot, and recover on manual retry", async () => {
  const s = fixture();
  s.setResponse("not-valid-json");
  await s.settle();
  expect(await s.build().plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(1);
  expect(s.worker.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "excluded",
    reasons: ["astra-error"],
  });
  expect(s.build().scopeDecision(repo, 378, head)).toMatchObject({
    verdict: "error",
    model: "Astra",
    base,
  });
  // Background polling must never issue a second paid call without explicit retry.
  expect(await s.build().plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(1);
  // Manual retry clears only the failed state and allows one fresh evaluation.
  expect(s.worker.retryScope(repo, 378, head)).toBe(true);
  expect(s.worker.retryScope(repo, 378, head)).toBe(false);
  expect(s.worker.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "waiting",
    reason: "astra-pending",
  });
  s.setResponse(JSON.stringify({ verdict: "allow", reason: "Cambios de prueba acotados." }));
  await s.settle();
  expect(s.calls).toHaveLength(2);
  expect((await s.build().plan(repo))?.items.map((i) => i.pr)).toEqual([378]);
});

test("timed-out in-flight sent rows surface as error and can be retried, while confirmed manual verdicts cannot", async () => {
  const s = fixture();
  const delayed = Promise.withResolvers<void>();
  s.hold(delayed.promise);
  await s.worker.plan(repo);
  await s.started;
  expect(s.calls).toHaveLength(1);
  // Simulate a crashed process leaving a timed-out 'sent' row on disk.
  const staleAt = Date.now() - 6 * 60_000;
  s.worker.q.db.run("UPDATE astra_scope SET updated=? WHERE verdict='sent'", [staleAt]);
  const restarted = s.build();
  expect(await restarted.plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(1);
  expect(restarted.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "excluded",
    reasons: ["astra-error"],
  });
  expect(restarted.scopeDecision(repo, 378, head)).toMatchObject({
    verdict: "error",
    model: "Astra",
    base,
  });
  // Manual retry clears the timed-out 'sent' row on the restarted worker.
  expect(restarted.retryScope(repo, 378, head)).toBe(true);
  delayed.resolve();
  s.hold(Promise.resolve());
  s.setResponse(
    JSON.stringify({ verdict: "manual", reason: "Modifica reglas de autorización de cobros." }),
  );
  const wake = new Promise<void>((resolve) => {
    restarted.onWake = resolve;
  });
  expect(await restarted.plan(repo)).toBeUndefined();
  await wake;
  expect(await restarted.plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(2);
  expect(restarted.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "excluded",
    reasons: ["astra-manual"],
    astraReason: "Modifica reglas de autorización de cobros.",
  });
  // Confirmed manual verdicts must never be overridden by manual retry for an unchanged commit.
  expect(restarted.retryScope(repo, 378, head)).toBe(false);
  expect(await restarted.plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(2);
});

test("a rate limit pauses paid calls across restarts and resumes the same PR without a click", async () => {
  const s = fixture();
  s.rateLimit(true);
  await s.settle();
  const restarted = s.build();
  expect(await restarted.plan(repo)).toBeUndefined();
  expect(restarted.eligibility().get(repo + ":378:" + head)).toMatchObject({
    status: "waiting",
    reason: "astra-backoff",
  });
  expect(restarted.planningNote({ repo, num: 378, sha: head })?.status).toBe("eligible");
  expect(s.calls).toHaveLength(1);
  s.branch.sha = "c".repeat(40);
  expect(await restarted.plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(1);
  s.branch.sha = base;
  s.rateLimit(false);
  s.worker.q.db.run("UPDATE scope_backoff SET until=0");
  s.worker.q.db.run("UPDATE loop_provider_cooldown SET until=0");
  s.worker.q.db.run("UPDATE astra_scope SET updated=0");
  await s.settle(restarted);
  expect(s.calls[1].input).toBe(s.calls[0].input);
  expect((await restarted.plan(repo))?.items[0].head_sha).toBe(head);
});

test("one independent assessment after a 429 is bound to the original evidence, with no bypass on denial", async () => {
  for (const result of ["allow", "manual", "changed"]) {
    const s = fixture("test", "fallback");
    s.rateLimit(true);
    await s.settle();
    s.rateLimit(false);
    if (result === "changed") s.file.patch = "@@ -1 +1 @@\n-old\n+different";
    s.setResponse(JSON.stringify({ verdict: result, reason: "decision" }));
    await s.settle(s.build());
    const plan = await s.build().plan(repo);
    expect(s.calls).toHaveLength(result === "changed" ? 1 : 2);
    if (result !== "changed") expect(s.calls[1].messages[0].content).toEqual(s.calls[0].input);
    expect(Boolean(plan)).toBe(result === "allow");
    if (result === "manual") {
      s.worker.q.db.run("UPDATE scope_backoff SET until=0");
      s.worker.q.db.run("UPDATE astra_scope SET updated=0");
      const withoutFallback = s.build("");
      expect(await withoutFallback.plan(repo)).toBeUndefined();
      expect(withoutFallback.eligibility().get(repo + ":378:" + head)).toMatchObject({
        status: "excluded",
        reasons: ["astra-manual"],
      });
    }
  }
});

test("another PR can use the configured backup without calling the rate-limited provider", async () => {
  const s = fixture("test", "fallback");
  s.rateLimit(true);
  await s.settle();
  s.rateLimit(false);
  s.pull.head.sha = "c".repeat(40);
  await s.settle();
  expect(s.calls).toHaveLength(1);
  await s.settle(s.build());
  expect(s.calls).toHaveLength(2);
  expect(JSON.parse(s.calls[1].messages[0].content).head_sha).toBe(s.pull.head.sha);
  expect((await s.build().plan(repo))?.items[0].head_sha).toBe(s.pull.head.sha);
});

test("a scope error with a configured alternate waits before a single independent assessment", async () => {
  const s = fixture("test", "fallback");
  s.setResponse("invalid");
  await s.settle();
  expect(await s.build().plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(1);
  s.worker.q.db.run("UPDATE astra_scope SET updated=0");
  await s.settle(s.build());
  expect(await s.build().plan(repo)).toBeUndefined();
  expect(s.calls).toHaveLength(2);
  expect(s.calls[1].messages[0].content).toBe(s.calls[0].input);
});

test("upgrade recovers old failed scope calls without changing an explicit manual verdict", async () => {
  for (const reason of [
    null,
    "No se pudo confirmar la evaluación del modelo.",
    "Requiere control de permisos.",
  ]) {
    const s = fixture("test", "fallback");
    s.setResponse(JSON.stringify({ verdict: "manual", reason: reason ?? "before details" }));
    await s.settle();
    const db = s.worker.q.db;
    // Recreate the DB schema from before automatic recovery.
    db.run("DROP TABLE scope_backoff");
    if (reason === null) db.run("DELETE FROM astra_scope_details");
    s.setResponse(JSON.stringify({ verdict: "allow", reason: "ready for review" }));
    const restart = s.build();
    if (reason?.startsWith("Requiere")) {
      expect(await restart.plan(repo)).toBeUndefined();
      expect(s.calls).toHaveLength(1);
    } else {
      await s.settle(restart);
      expect(s.calls[1].messages[0].content).toEqual(s.calls[0].input);
      expect((await s.build().plan(repo))?.items[0].pr).toBe(378);
      expect(s.calls).toHaveLength(2);
    }
  }
});

test("only an untracked draft integration can coexist with normal worker planning", async () => {
  for (const scenario of ["draft", "tracked", "published"]) {
    const s = fixture();
    s.extras.push({
      ...s.pull,
      number: 432,
      draft: scenario !== "published",
      head: { ...s.pull.head, ref: "claude/stitch-review" },
    });
    if (scenario === "tracked")
      s.worker.q.db.run("INSERT INTO batches VALUES(?,?)", [
        "review",
        JSON.stringify({ id: "review", repo, state: "checking", pr: 432, items: [] }),
      ]);
    if (scenario === "draft") {
      await s.settle();
      expect((await s.worker.plan(repo))?.items.map((i) => i.pr)).toEqual([378]);
    } else {
      expect(await s.worker.plan(repo)).toBeUndefined();
      expect(s.calls).toHaveLength(0);
      expect(s.worker.planningNote(repo)?.reason).toContain("#432");
    }
  }
});

test("scopeDecisions batches lookups, converts stale sent to error, and picks latest by started and rowid", () => {
  const s = fixture();
  const db = s.worker.q.db;
  const old = Date.now() - 600_000;
  const fresh = Date.now() - 10_000;
  const sha = (n: number) => n.toString(16).padStart(40, "0");

  expect(s.worker.scopeDecisions([]).size).toBe(0);

  // Older manual overridden by newer allow with higher started timestamp.
  db.run("INSERT INTO astra_scope VALUES('old-1','manual',?,NULL)", [old - 10_000]);
  db.run("INSERT INTO astra_scope_details VALUES('old-1',?,1,?,?,?,'Astra','old manual')", [
    repo,
    sha(1),
    base,
    old - 10_000,
  ]);
  db.run("INSERT INTO astra_scope VALUES('new-1','allow',?,NULL)", [old]);
  db.run("INSERT INTO astra_scope_details VALUES('new-1',?,1,?,?,?,'Astra','safe diff')", [
    repo,
    sha(1),
    base,
    old,
  ]);

  // Same started timestamp: later rowid wins.
  db.run("INSERT INTO astra_scope VALUES('tie-a','backoff',?,NULL)", [old]);
  db.run("INSERT INTO astra_scope_details VALUES('tie-a',?,2,?,?,?,'Astra','rate limited')", [
    repo,
    sha(2),
    base,
    old,
  ]);
  db.run("INSERT INTO astra_scope VALUES('tie-b','manual',?,NULL)", [old]);
  db.run("INSERT INTO astra_scope_details VALUES('tie-b',?,2,?,?,?,'Fable','needs review')", [
    repo,
    sha(2),
    base,
    old,
  ]);

  // Stale sent converts to error; fresh sent is omitted.
  db.run("INSERT INTO astra_scope VALUES('stale-sent','sent',?,NULL)", [old]);
  db.run("INSERT INTO astra_scope_details VALUES('stale-sent',?,3,?,?,?,'Astra','pending')", [
    repo,
    sha(3),
    base,
    old,
  ]);
  db.run("INSERT INTO astra_scope VALUES('fresh-sent','sent',?,NULL)", [fresh]);
  db.run("INSERT INTO astra_scope_details VALUES('fresh-sent',?,4,?,?,?,'Astra','in flight')", [
    repo,
    sha(4),
    base,
    fresh,
  ]);

  const map = s.worker.scopeDecisions([
    { repo, num: 1, sha: sha(1) },
    { repo, num: 1, sha: sha(1) },
    { repo, num: 2, sha: sha(2) },
    { repo, num: 3, sha: sha(3) },
    { repo, num: 4, sha: sha(4) },
    { repo, num: 5, sha: sha(5) },
  ]);

  expect(map.size).toBe(3);
  expect(map.get(`${repo}:1:${sha(1)}`)).toMatchObject({ verdict: "allow", reason: "safe diff" });
  expect(map.get(`${repo}:2:${sha(2)}`)).toMatchObject({
    verdict: "manual",
    model: "Fable",
    reason: "needs review",
  });
  expect(map.get(`${repo}:3:${sha(3)}`)).toMatchObject({ verdict: "error" });
  expect(map.has(`${repo}:4:${sha(4)}`)).toBeFalse();
  expect(map.has(`${repo}:5:${sha(5)}`)).toBeFalse();
});

test("shutdown waits for a detached scope verdict to reach SQLite", async () => {
  const s = fixture();
  const lifecycle = new ServiceLifecycle();
  s.worker.onBackground = (job) => lifecycle.track(job);
  const gate = Promise.withResolvers<void>();
  s.hold(gate.promise);
  await s.worker.plan(repo);
  await s.started;
  const shutdown = lifecycle.shutdown(1000);
  expect(await Promise.race([shutdown, Bun.sleep(5).then(() => "waiting")])).toBe("waiting");
  gate.resolve();
  expect(await shutdown).toBeTrue();
  expect((await s.build().plan(repo))?.items.map((item) => item.pr)).toEqual([378]);
  expect(s.calls).toHaveLength(1);
});

test("a failed scope routine backs off across restarts only for the same inputs", async () => {
  for (const project of ["spoty-stats", "stitch-orchestrator"]) {
    const db = new Worker(new Queue()).q.db;
    const jobs: Promise<unknown>[] = [];
    const scope = () =>
      new AstraScope(
        db,
        { STITCH_LOOP_OPUS_REPOS: project },
        fetch,
        () => false,
        () => {},
        undefined,
        (job) => jobs.push(job),
      );
    const item = { pr: 593, head_sha: head, paths: [path], lines: 2, branch: "stitch/task" };
    let calls = 0;
    const api = async () => {
      calls++;
      throw Error("transient");
    };
    expect(scope().check(api, project, item, base)).toBe("pending");
    await Promise.all(jobs);
    const reads = calls;
    expect(reads).toBeGreaterThan(0);
    const restarted = scope();
    expect(restarted.check(api, project, item, base)).toBe("unavailable");
    expect(calls).toBe(reads);
    expect(restarted.check(api, project, { ...item, head_sha: "c".repeat(40) }, base)).toBe(
      "pending",
    );
    await Promise.all(jobs);
    expect(calls).toBeGreaterThan(reads);
    db.run("UPDATE astra_scope SET updated=updated-300001");
    expect(restarted.check(api, project, item, base)).toBe("pending");
    await Promise.all(jobs);
    expect(db.query("SELECT count(*) n FROM astra_scope WHERE verdict='allow'").get()).toEqual({
      n: 0,
    });
    db.run("UPDATE astra_scope SET updated=updated-300001");
    expect(restarted.check(api, project, item, base)).toBe("pending");
    // A concurrent routine can finish before this failed read settles.
    db.run("UPDATE astra_scope SET verdict='allow',updated=?", [Date.now()]);
    await Promise.all(jobs);
    expect(scope().check(api, project, item, base)).toBe("allow");
  }
});
