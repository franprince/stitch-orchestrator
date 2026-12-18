import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { ownRepo } from "./loop-api";
import { GitHubLogin } from "./oauth";
import { Queue, fullName } from "./queue";
import { Releases } from "./releases";
import { blockedReview } from "./review-report";
import { pcWait } from "./pc-ci";
import { Worker, type Batch } from "./worker";

const repo = "nihongo-renshuu";
const other = "spoty-stats";
const sha = (n: number) => n.toString(16).padStart(40, "0");

function fixture() {
  const worker = new Worker(new Queue(), () => async () => {
    throw Error("Unexpected GitHub request");
  });
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo, other, ownRepo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [repo, other],
  );
  panel.lastTick = Date.now();
  function pr(number: number, path = "src/demo.ts", overrides = {}) {
    return {
      number,
      title: "PR " + number,
      state: "OPEN",
      isDraft: false,
      baseRefName: "develop",
      headRefName: "stitch/" + number,
      headRefOid: sha(number),
      updatedAt: "2026-12-16T02:00:00Z",
      additions: 42,
      deletions: 0,
      files: { totalCount: 1, nodes: [{ path, changeType: "MODIFIED" }] },
      labels: { nodes: [] },
      reviews: { totalCount: 0 },
      commits: { totalCount: 1 },
      ...overrides,
    };
  }
  async function sync(nodes: unknown[], project = repo) {
    const pullRequests = { nodes, pageInfo: { hasNextPage: false } };
    await panel.metrics.sync(project, (async () =>
      Response.json({
        data: { repository: { pullRequests } },
      })) as unknown as typeof fetch);
  }
  function save(num: number, state: string, fields: Partial<Batch> = {}) {
    worker.save(
      {
        id: "batch-" + num,
        repo,
        started: Date.now(),
        attempt: 1,
        state,
        base_sha: "base",
        items: [{ pr: num, head_sha: sha(num), paths: ["src/demo.ts"] }],
        ...fields,
      },
      state,
      fields.message,
    );
  }
  function row(num: number, project = repo) {
    return panel
      .snapshot("csrf")
      .rows.find((r) => r.num === num && r.repo === project)!;
  }
  const status = (num: number, project = repo) => row(num, project).processing;
  return { panel, worker, pr, sync, save, row, status };
}

test("an approved result waiting for GitHub reports validation, not another review", async () => {
  const { pr, sync, save, status } = fixture();
  await sync([pr(23)]);
  const message = "Esperando que GitHub actualice el merge de prueba.";
  save(23, "awaiting", { reviewVerdict: "ok", message });
  expect(status(23)).toEqual({ status: "active", reason: message });
});

test("an approved PC retry stays active on the exact head until the fallback ends", async () => {
  const { pr, sync, save, status, panel } = fixture();
  await sync([pr(344)]);
  const fields = {
    pr: 344,
    head: sha(344),
    session: "session",
    reviewVerdict: "ok" as const,
    pc: { run: 1, attempt: 1, checkIds: [3] },
    message: pcWait,
  };
  save(344, "waiting", fields);
  expect(status(344)).toMatchObject({
    status: "active",
    reason: expect.stringContaining("PC"),
  });
  expect(panel.snapshot("csrf").batches[0].waitingOnPC).toBeTrue();
  save(344, "waiting", { ...fields, message: "CI timeout" });
  expect(status(344)?.status).toBe("blocked");
  expect(panel.snapshot("csrf").batches[0].waitingOnPC).toBeUndefined();
});

test("private snapshot explains the current revision separately from GitHub state and review verdict", async () => {
  const { pr, sync, save, row, status, panel } = fixture();
  await sync([
    pr(270, "src/components/game/session-summary-card.tsx", {
      mergeable: "CONFLICTING",
    }),
    pr(271, "scripts/check-live-regions.ts"),
    pr(272, undefined, { state: "CLOSED" }),
    pr(273, undefined, { additions: 1350 }),
    pr(274, undefined, { state: "MERGED" }),
    pr(275, undefined, { isDraft: true }),
    pr(276, undefined, { baseRefName: "main" }),
    pr(277, undefined, { reviewDecision: "CHANGES_REQUESTED" }),
    pr(278, undefined, { state: "CLOSED" }),
    pr(279),
  ]);
  await sync([pr(270, "package.json")], ownRepo);
  save(278, "done");
  expect(status(270)?.status).toBe("eligible");
  expect(row(270).conflict).toBeTrue();
  expect(status(270, ownRepo)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("manual"),
  });
  expect(status(271)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("scripts"),
  });
  expect(row(271).reviewAction).toBeUndefined();
  expect(
    panel.requestReview(
      new URLSearchParams({ repo, pr: "271", sha: sha(271) }),
    ),
  ).toBe("stale");
  expect(status(272)).toMatchObject({
    status: "closed",
    reason: expect.stringContaining("sin integrar"),
  });
  expect(status(273)?.status).toBe("eligible");
  expect(status(274)).toBeUndefined();
  expect(status(275)?.reason).toMatch(/borrador/i);
  expect(status(276)?.reason).toMatch(/main.*develop/);
  expect(status(277)?.reason).toMatch(/cambios/i);
  expect(status(278)).toBeUndefined();
  save(279, "checking");
  expect(status(279)).toMatchObject({
    status: "active",
    reason: expect.stringContaining("CI"),
  });
  expect(status(270)?.reason).toContain("batch-2");
  await sync([pr(279, "src/new.ts", { headRefOid: sha(900) })]);
  expect(status(279)?.status).not.toBe("active");
});

test("manual projects explain the next step on the current revision", async () => {
  const { pr, sync, status } = fixture();
  const approved = {
    reviewDecision: "APPROVED",
    reviews: {
      totalCount: 1,
      nodes: [
        {
          state: "APPROVED",
          author: { login: "chatgpt-codex-connector", __typename: "Bot" },
          commit: { oid: sha(3) },
        },
      ],
    },
  };
  await sync(
    [
      pr(1, undefined, { mergeable: "CONFLICTING" }),
      pr(2, undefined, { isDraft: true }),
      pr(3, undefined, approved),
      pr(4, undefined, { baseRefName: "main" }),
    ],
    ownRepo,
  );
  expect(status(1, ownRepo)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("conflictos"),
  });
  expect(status(2, ownRepo)?.reason).toContain("borrador");
  expect(status(3, ownRepo)?.reason).toContain("confirmar");
  expect(status(4, ownRepo)?.reason).toContain("main");
});

test("inspection and the actual failed attempt take precedence over a generic wait", async () => {
  const { pr, sync, save, status, worker } = fixture();
  await sync([pr(267), pr(228), pr(226), pr(260), pr(9), pr(10)]);
  save(267, "waiting", {
    message: "La sesión de Claude no coincide.",
    recovery: [
      { pr: 267, status: "waiting", reason: "Se espera una nueva revisión." },
    ],
  });
  save(228, "waiting", { message: "CI timeout", pr: 278 });
  save(226, "waiting", {
    message: blockedReview,
    recovery: [
      {
        pr: 226,
        sha: sha(226),
        status: "waiting",
        reason: "Opus ya bloqueó este PR por separado.",
      },
    ],
  });
  save(260, "hold", {
    recovery: [
      {
        pr: 260,
        sha: sha(260),
        status: "sensitive",
        reason: "Requiere inspección de datos.",
      },
    ],
  });
  save(9, "recovering", {
    message: blockedReview,
    recovery: [
      { pr: 9, sha: sha(9), status: "queued", reason: "Revisión individual." },
    ],
  });
  expect(status(9)?.reason).toContain("reservado");
  worker.controls.change(
    new URLSearchParams("action=save&limit=100&revision=0"),
    [repo, other],
  );
  expect(status(267)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("sesión de Claude"),
  });
  expect(status(228)?.reason).toContain("CI");
  expect(status(226)?.reason).toContain("Opus");
  expect(status(260)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("inspección"),
  });
  expect(status(9)).toMatchObject({
    status: "eligible",
    reason: expect.stringContaining("individual"),
  });
  await sync([pr(267, undefined, { headRefOid: sha(990) })]);
  expect(status(267)?.reason).toContain("versión anterior");
  expect(status(267)?.reason).not.toContain("Claude");
  worker.requests.enqueue({ repo, num: 10, sha: sha(10) });
  expect(status(10)?.reason).toContain("compartir lote");
  save(10, "recovering", {
    session: "cse_previous",
    reviewVerdict: "ok",
    message: "Inputs changed",
    recovery: [{ pr: 10, sha: sha(10), status: "queued", reason: "En cola." }],
  });
  expect(status(10)?.reason).toContain("compartir lote");
  await sync([pr(11, undefined, { additions: 1400 })]);
  worker.requests.enqueue({ repo, num: 11, sha: sha(11) });
  expect(status(11)?.reason).toContain("individual");
});

test("live pauses, review budgets and releases explain delays without hiding an active review", async () => {
  const { pr, sync, save, status, panel, worker } = fixture();
  await sync([pr(1), pr(2, "scripts/check.ts")]);
  const change = (fields: string) =>
    worker.controls.change(
      new URLSearchParams(
        fields + "&revision=" + worker.controls.read().revision,
      ),
      panel.batchRepos,
    );
  change("action=pause");
  expect(status(1)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("pausa"),
  });
  expect(status(2)?.reason).toContain("scripts");
  save(8, "done", { repo: other });
  change("action=resume&limit=1");
  expect(status(1)?.reason).toContain("cupo");
  change("action=save&limit=10&cap." + repo + "=0");
  expect(status(1)?.reason).toContain("proyecto");
  change("action=save&limit=10&cap." + repo + "=");
  panel.releases.enqueue(repo, "test");
  panel.releases.save(
    { repo, version: "test", state: "checking", start: Date.now() },
    "checking",
  );
  expect(status(1)?.reason).toContain("release");
  panel.releases.save(
    { repo, version: "test", state: "checking", start: Date.now() },
    "done",
  );
  save(1, "awaiting");
  change("action=pause");
  expect(status(1)?.status).toBe("active");
  change("action=stop&scope=" + repo);
  expect(status(1)?.reason).toContain("pausa");
});

test("the dashboard explains the planner's actual skips without another GitHub round trip", async () => {
  const { worker, sync, pr, status } = fixture();
  const one = pr(1),
    two = pr(2),
    three = pr(3);
  await sync([one, two, three]);
  const pulls = [one, two, three].map((p) => ({
    state: "open",
    number: p.number,
    draft: false,
    title: p.title,
    created_at: new Date().toISOString(),
    base: { ref: "develop" },
    head: {
      sha: p.headRefOid,
      ref: p.headRefName,
      repo: { full_name: fullName(repo) },
    },
    changed_files: 1,
    additions: 42,
    deletions: 0,
  }));
  let integration = false,
    checks = 0;
  worker.client = () => async (path, method) => {
    if (method) throw Error("Unexpected write");
    checks++;
    if (path.startsWith("pulls?"))
      return integration
        ? [
            ...pulls,
            {
              number: 90,
              base: { ref: "develop" },
              head: {
                ref: "claude/stitch-blocking",
                repo: { full_name: fullName(repo) },
              },
            },
          ]
        : pulls;
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: path.includes(sha(3))
          ? [
              {
                event: "pull_request",
                head_sha: sha(3),
                head_branch: "stitch/3",
                path: ".github/workflows/ci.yml",
                status: "in_progress",
              },
            ]
          : [],
      };
    if (path.includes("/files?"))
      return [{ filename: "src/demo.ts", patch: "+" }];
    if (path.startsWith("pulls/")) return pulls[Number(path.split("/")[1]) - 1];
    throw Error(path);
  };
  expect(await worker.plan(repo)).toBeUndefined();
  const after = checks;
  expect(status(1)?.reason).toMatch(/compatible.*hasta/);
  expect(status(2)?.reason).toContain("archivos");
  expect(status(3)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("CI"),
  });
  expect(checks).toBe(after);
  await sync([pr(3, undefined, { headRefOid: sha(999) })]);
  expect(status(3)?.reason).not.toContain("CI");
  integration = true;
  expect(await worker.plan(repo)).toBeUndefined();
  expect(status(1)?.reason).toContain("#90");
  integration = false;
  await worker.plan(repo);
  expect(status(1)?.reason).not.toContain("#90");
});
