import { expect, test } from "bun:test";
import { selectedCIFailure } from "./auto-recovery";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { registeredProject } from "./fixtures/project";
import { type API, GitHubError } from "./github";
import type { IntegrationGate } from "./integration-ci";
import { selectionProof } from "./pc-ci";
import { fullName, Queue } from "./queue";
import { LoopEffects } from "./review/receipts";
import type { Batch } from "./worker";

const repo = "nihongo-renshuu";
const sha = (n: number) => n.toString(16).padStart(40, "0");
const base = sha(50);
const old = sha(49);
const message = "No se pudo confirmar la publicación del lote.";
function fixture(count = 1) {
  const q = new Queue();
  registeredProject(q.db, repo, "workspace", false);
  const pulls = Array.from({ length: count }, (_, i) => ({
    state: "open",
    merged: false,
    number: i + 1,
    title: "source",
    draft: false,
    created_at: new Date(0).toISOString(),
    head: { ref: "stitch/pr-" + i, repo: { full_name: fullName(repo) }, sha: sha(i + 1) },
    base: { ref: "develop", sha: i ? base : old, repo: { full_name: fullName(repo) } },
    labels: [] as { name: string }[],
    mergeable: true,
    mergeable_state: "clean",
    requested_reviewers: [] as string[],
    requested_teams: [] as string[],
    additions: 1,
    deletions: 0,
    changed_files: 1,
  }));
  const held: Batch = {
    id: "a".repeat(32),
    repo,
    base_sha: base,
    state: "waiting",
    started: Date.now() - 3600000,
    attempt: 1,
    selected: true,
    message,
    items: pulls.map((p) => ({
      pr: p.number,
      head_sha: p.head.sha,
      paths: ["src/ui/" + p.number + ".js"],
      lines: 1,
      branch: p.head.ref,
    })),
    recovery: pulls.map((p) => ({
      pr: p.number,
      sha: p.head.sha,
      status: "waiting",
      reason: "Se espera una nueva revisión del PR para evitar repetir una sesión.",
    })),
  };
  q.replace(repo, pulls);
  const writes: unknown[] = [];
  const state = {
    branch: false,
    published: false,
    approved: false,
    unknown: false,
    diverged: false,
    lost: false,
    changes: false,
  };
  const api: API = async (path, method = "GET", body) => {
    if (method !== "GET") {
      writes.push([path, method, body]);
      if (state.lost) throw Error("lost response");
      return {};
    }
    if (path.startsWith("git/matching-refs/"))
      return state.branch ? [{ ref: "refs/heads/claude/stitch-" + held.id }] : [];
    if (path.startsWith("pulls?state=all&head=")) {
      if (state.unknown) throw Error("unavailable");
      return state.published ? [{ state: "closed" }] : [];
    }
    if (path.startsWith("pulls?state=open")) return pulls;
    if (path === "branches/develop") return { commit: { sha: base } };
    if (path.startsWith("compare/"))
      return {
        status: state.diverged ? "diverged" : "ahead",
        ahead_by: 1,
        behind_by: 0,
        base_commit: { sha: old },
        merge_base_commit: { sha: old },
      };
    if (path.startsWith("contents/"))
      return { encoding: "base64", content: btoa("on: pull_request") };
    if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
    if (path.includes("/reviews?")) return state.changes ? [{ state: "CHANGES_REQUESTED" }] : [];
    if (path.includes("/files?"))
      return [{ filename: "src/ui/" + path.split("/")[1] + ".js", patch: "+ok" }];
    if (path.startsWith("pulls/")) return pulls[Number(path.split("/")[1]) - 1];
    throw Error(path);
  };
  const boot = (client: API = api, gate?: IntegrationGate) => {
    const w = new ApprovedWorker(q, () => client, undefined, {}, undefined, gate);
    w.turns.planner = { db: q.db, limit: () => 4 };
    w.loopAdmission = w.loopSelected = () => state.approved;
    return w;
  };
  return { q, held, pulls, state, writes, boot, api };
}

test("unpublished legacy selections return all sources to ordinary admission after restart", async () => {
  for (const count of [1, 2]) {
    const { q, held, writes, boot } = fixture(count);
    boot().save(held, "waiting", message);
    const w = boot();
    await w.tick([repo]);
    expect(w.findById(held.id)?.state).toBe("superseded");
    expect(q.list().map((j) => j.state)).toEqual(Array(count).fill("queued"));
    expect(w.findHeld([repo])).toHaveLength(0);
    expect(writes).toEqual([]);
  }
});
test("a ref, PR history, unknown evidence or manual work retains the selection", async () => {
  for (const mode of ["branch", "published", "unknown", "manual", "operator", "newer"] as const) {
    const { held, state, boot, writes } = fixture();
    if (mode === "manual") held.manual = true;
    else if (mode === "operator") held.recovery![0].status = "observing";
    else if (mode !== "newer") state[mode] = true;
    const w = boot();
    w.save(held, "waiting", message);
    if (mode === "newer") w.save({ ...held, id: "later", recovery: undefined }, "done");
    await w.tick([repo]);
    if (mode === "newer") expect(w.q.list()[0].state).toBe("done");
    else expect(w.findById(held.id)?.recovery?.[0].status, mode).not.toBe("skipped");
    expect(writes).toEqual([]);
  }
});

test("selected writers synchronize only the approved stale head and never repeat a lost request", async () => {
  for (const mode of [
    "approved",
    "lost",
    "diverged",
    "requested",
    "unapproved",
    "changed",
    "removed",
    "other-writer",
  ]) {
    const { held, state, boot, writes, pulls, q } = fixture(2);
    state.approved = mode !== "unapproved";
    if (mode === "removed") q.db.run("UPDATE project_registry SET status='removed'");
    if (mode === "other-writer") q.db.run("UPDATE project_registry SET workflow_sha=?", [sha(42)]);
    if (mode === "lost") state.lost = true;
    if (mode === "diverged") state.diverged = true;
    if (mode === "requested") pulls[0].requested_reviewers.push("owner");
    if (mode === "changed") pulls[0].head.sha = sha(9);
    const plan = { repo, base_sha: base, items: held.items };
    await boot().launch(plan);
    await boot().launch(plan);
    expect(writes, mode).toEqual(
      ["approved", "lost"].includes(mode)
        ? [["pulls/1/update-branch", "PUT", { expected_head_sha: sha(1) }]]
        : [],
    );
    const update = new LoopEffects(q.db).latest(repo, "loop-update-branch", "workspace/pr/1");
    if (mode === "approved") expect(update?.result).toBe(sha(1));
    else if (mode === "lost") expect(update?.state).toBe("unknown");
    else expect(update).toBeNull();
    expect(boot().findHeld([repo])).toEqual([]);
    expect(boot().findActive()).toEqual([]);
    expect(q.list().map((j) => j.state)).toEqual(["queued", "queued"]);
  }
});
test("interruption before creating a ref can replan, an ambiguous ref write stays fenced", async () => {
  for (const publication of ["preparing", "sending"] as const) {
    const { held, boot, writes, q } = fixture();
    delete held.recovery;
    held.publication = publication;
    boot().save(held, "awaiting");
    const w = boot();
    await w.tick([repo]);
    expect(q.list()[0].state).toBe(publication === "preparing" ? "queued" : "hold");
    expect(writes).toEqual([]);
  }
});

test("a deferred preflight lets other PRs run and a new head bypasses the delay", async () => {
  const { held, boot, state, pulls, q } = fixture(2);
  state.approved = true;
  await boot().launch({ repo, base_sha: base, items: [held.items[0]] });
  expect((await boot().plan(repo))?.items.map((i) => i.pr)).toEqual([2]);
  pulls[0].head.sha = sha(8);
  q.replace(repo, pulls);
  expect((await boot().plan(repo))?.items.map((i) => i.pr)).toContain(1);
});

test("failed original CI yields to independent PRs and only a verified new head returns to planning", async () => {
  for (const mode of [
    "new",
    "same",
    "branch",
    "review",
    "pending",
    "proof",
    "manual",
    "fork",
    "paused",
    "operator",
    "requested",
    "request",
  ]) {
    const { held, boot, pulls, q, writes, state } = fixture(2);
    const [item] = held.items;
    held.items = [item];
    held.head = item.head_sha;
    held.pr = item.pr;
    held.direct = {
      branch: item.branch!,
      tree: sha(22),
      result: held.head,
      ci: { after: 1, start: held.started, pending: mode === "pending" },
    };
    held.reviewVerdict = "ok";
    held.selectionProof = mode === "proof" ? "bad" : selectionProof(held);
    held.manual = mode === "manual";
    held.recovery = [
      {
        pr: 1,
        status: mode === "operator" ? "observing" : "waiting",
        reason: "La integración original no se puede reemplazar.",
      },
    ];
    boot().save(held, "waiting", "Falló el CI del lote. Se requiere una corrección.");
    if (mode !== "same") pulls[0].head.sha = sha(73);
    if (mode === "branch") pulls[0].head.ref = "stitch/other";
    if (mode === "fork") pulls[0].head.repo.full_name = "other/fork";
    if (mode === "requested") pulls[0].requested_reviewers = ["owner"];
    if (mode === "review") state.changes = true;
    q.replace(repo, pulls);
    const w = boot();
    if (mode === "request") w.requests.enqueue({ repo, num: 1, sha: pulls[0].head.sha });
    if (mode === "paused")
      w.controls.change(new URLSearchParams("action=stop&scope=*&revision=0"), [repo]);
    await w.tick([repo]);
    expect(w.findById(held.id)?.state === "superseded", mode).toBe(mode === "new");
    if (mode === "new") {
      state.approved = true;
      expect(
        (await boot().plan(repo))?.items.some((i) => i.pr === 1 && i.head_sha === sha(73)),
      ).toBeTrue();
    }
    if (mode === "same")
      expect(w.planningNote({ repo, num: 2, sha: sha(2) })?.waitingForLoop).toBeTrue();
    expect(writes, mode).toEqual([]);
  }
});

test("only obsolete pre-publication backend holds re-enter normal selection after restart", async () => {
  for (const mode of [
    "server",
    "client",
    "large",
    "manual",
    "operator",
    "sending",
    "published",
    "newer",
    "request",
  ]) {
    const { held, boot, q, writes } = fixture(mode === "client" ? 2 : 1);
    const single = held.items.length === 1;
    held.items.at(-1)!.paths = [
      single ? "src/server/soundtrack.ts" : "apps/frontend/src/lib/apiClient.ts",
    ];
    held.items.at(-1)!.lines = mode === "large" ? 1251 : 279;
    held.publication = mode === "sending" ? "sending" : "preparing";
    held.manual = mode === "manual";
    if (mode === "published") held.pr = 90;
    if (single) held.recovery![0].status = mode === "operator" ? "observing" : "sensitive";
    const w = boot();
    held.state = single ? "hold" : "waiting";
    w.save(held, held.state, "Se requiere inspección del backend.", {
      code: "backend_inspection_required",
    });
    if (mode === "newer")
      w.save({ ...held, id: "next", publication: undefined, recovery: undefined }, "done");
    if (mode === "request") w.requests.enqueue({ repo, num: 1, sha: sha(1) });
    const restarted = boot();
    await restarted.tick([repo]);
    const expected = mode === "server" || mode === "client";
    expect(restarted.findById(held.id)?.state === "superseded", mode).toBe(
      expected || mode === "newer",
    );
    if (expected) expect(q.list().every((j) => j.state === "queued")).toBeTrue();
    if (mode === "newer") expect(q.list()[0].state).toBe("done");
    expect(writes).toEqual([]);
  }
});

test.each([
  "failed",
  "lost",
  "manual",
  "changed",
  "review",
  "requested",
  "paused",
  "fork",
  "merged",
  "proof",
  "other",
  "recheck",
  "green-partial",
  "green-head",
  "green-job",
  "green-late",
  "green-hold",
  "green-pending",
  "green-moved",
  "green-requested",
  "green-auto",
  "green-merge",
  "green-pc",
  "green-pc-actor",
  "green-pc-workflow",
  "green-pc-label",
  "green-pc-receipt",
  "green-source-hold",
  "green-source-review",
  "green-source-pending",
  "green-source-team",
  "green-source-base",
  "green-source-branch",
  "source-hold",
  "source-review",
  "newer",
  "pending",
  "removed",
  "moved",
  "reopened",
  "retry",
  "pending-review",
  "prior-pc",
  "same-run",
  "mismatched-check",
  "partial",
  "other-pending",
  "other-base",
  "skipped",
  "lost-merge",
  "closing",
])("failed selected integration recovery (%s)", async (mode) => {
  const { q, held, pulls, state, boot, api } = fixture(3);
  const green = mode === "recheck" || mode.startsWith("green-");
  const conclusion = green ? "success" : "failure";
  pulls[0].base.sha = base;
  held.items.pop();
  held.recovery!.pop();
  held.message = selectedCIFailure;
  held.pr = 42;
  held.head = sha(42);
  held.reviewVerdict = "ok";
  held.selectionProof = mode === "proof" ? "bad" : selectionProof(held);
  if (mode === "manual") held.manual = true;
  if (mode === "pending") held.publication = "sending";
  const p = {
    ...structuredClone(pulls[1]),
    number: 42,
    user: { login: mode === "other" ? "other" : "franprince" },
    head: {
      ref: "claude/stitch-" + held.id,
      sha: held.head,
      repo: { full_name: fullName(repo) },
    },
    labels: [] as { name: string }[],
    auto_merge: null as object | null,
    mergeable_state: green ? "clean" : "unstable",
  };
  if (mode === "review") state.changes = true;
  if (mode === "source-hold") pulls[0].labels.push({ name: "hold" });
  if (mode === "source-review") pulls[1].requested_reviewers = ["owner"];
  if (mode === "requested") p.requested_reviewers = ["owner"];
  if (mode === "fork") p.head.repo.full_name = "elsewhere/fork";
  if (mode === "merged") p.merged = true;
  if (mode === "removed") q.db.run("UPDATE project_registry SET status='removed'");
  const pcRun = mode.startsWith("green-pc") || mode === "prior-pc" || mode === "same-run";
  if (pcRun) {
    Object.assign(p.base.repo, { private: true });
    p.labels.push({ name: "stitch-ci-pc" });
  }
  if (pcRun && mode !== "green-pc-receipt")
    held.pc = { run: mode === "same-run" ? 77 : 76, attempt: 1, checkIds: [75] };
  const run = {
    id: 77,
    run_attempt: 1,
    event: "pull_request",
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion,
    created_at: new Date().toISOString(),
    head_repository: { full_name: fullName(repo), private: true },
    actor: { login: mode === "green-pc-actor" ? "other" : "franprince" },
    head_sha: held.head,
    head_branch: p.head.ref,
    pull_requests: [
      {
        number: 42,
        base: { ref: "develop", sha: mode === "other-base" ? old : base },
        head: { sha: held.head, ref: p.head.ref },
      },
    ],
  };
  const job = {
    id: 88,
    app: { id: 15368 },
    run_id: run.id,
    run_attempt: 1,
    name: "Verify",
    head_sha: held.head,
    status: "completed",
    conclusion: mode === "skipped" ? "skipped" : conclusion,
    runner_id: 7,
    labels: pcRun
      ? [mode === "green-pc-label" ? "stitch-pc-78" : "stitch-pc-77"]
      : ["ubuntu-latest"],
    steps: [
      {
        name: "Test",
        conclusion,
        started_at: "2027-01-01T10:00:00Z",
        completed_at: "2027-01-01T10:05:00Z",
      },
    ],
  };
  let writes = 0;
  let late = false;
  let pending = mode === "pending-review";
  let pendingSource = false;
  const client: API = async (path, method = "GET", body) => {
    if (path.startsWith("contents/" + run.path + "?ref=")) {
      const runner =
        "$" +
        "{{ github.event_name == 'pull_request'" +
        " && github.event.action == 'labeled'" +
        " && github.event.label.name == 'stitch-ci-pc'" +
        " && github.event.repository.private == true" +
        " && github.actor == github.repository_owner" +
        " && github.base_ref == 'develop'" +
        " && github.event.pull_request.head.repo.full_name == github.repository" +
        " && (startsWith(github.head_ref, 'stitch/') || startsWith(github.head_ref, 'claude/stitch-'))" +
        " && format('stitch-pc-{0}', github.run_id) || 'ubuntu-24.04' }}";
      return {
        type: "file",
        sha: mode === "green-pc-workflow" && path.endsWith(base) ? old : sha(81),
        encoding: "base64",
        content: btoa(
          JSON.stringify({
            on: { pull_request: { types: ["labeled"] } },
            jobs: { Verify: { "runs-on": runner, steps: [{ run: "test" }] } },
          }),
        ),
      };
    }
    if (path.startsWith("actions/runs?")) return { total_count: 1, workflow_runs: [run] };
    if (path.startsWith("actions/workflows?"))
      return { total_count: 1, workflows: [{ path: run.path, state: "active" }] };
    if (path.startsWith("actions/runs/77/")) return { total_count: 1, jobs: [job] };
    if (path.includes("/check-runs?")) {
      const list = [
        {
          ...job,
          id: mode === "mismatched-check" || mode === "green-job" ? 89 : 88,
          head_sha: mode === "green-head" || late ? sha(81) : job.head_sha,
          conclusion,
        },
      ];
      if (mode === "other-pending") list.push({ ...job, id: 90, status: "queued" });
      return {
        total_count: mode === "partial" || mode === "green-partial" ? 2 : list.length,
        check_runs: list,
      };
    }
    if (
      (path.startsWith("pulls/42/reviews?") && pending) ||
      (path.startsWith("pulls/1/reviews?") && pendingSource)
    )
      return [{ state: "PENDING", author_association: "OWNER", user: { id: 1 } }];
    if (path === "pulls/42/merge") {
      writes++;
      if (mode === "recheck" || mode === "green-pc") return { merged: true };
      throw Error("lost merge");
    }
    if (path === "pulls/42") {
      if (method === "GET") return structuredClone(p);
      expect([method, body]).toEqual(["PATCH", { state: "closed" }]);
      writes++;
      if (mode === "retry" && writes === 1) throw new GitHubError(409, "PATCH", path);
      if (mode === "lost" || mode === "reopened") throw Error("lost response");
      p.state = "closed";
      return structuredClone(p);
    }
    if (path === "branches/develop" && mode === "moved") return { commit: { sha: old } };
    return api(path, method, body);
  };
  const verify: IntegrationGate = async () => {
    if (mode === "changed") p.head.sha = sha(99);
    if (mode === "paused")
      boot().controls.change(new URLSearchParams("action=stop&scope=*&revision=0"), [repo]);
    return { state: "failed" };
  };
  const start = () => boot(client, ["changed", "paused"].includes(mode) ? verify : undefined);
  const initial = start();
  if (mode === "lost-merge" || mode === "closing") {
    const phase = mode === "closing" ? "closing" : "merging";
    initial.save(held, phase);
    await start().tick([repo]);
    await start().tick([repo]);
    expect(start().findById(held.id)?.state, mode).toBe(phase);
    expect(writes).toBe(0);
    return;
  }
  initial.save(held, "waiting", selectedCIFailure);
  if (mode === "newer") initial.save({ ...held, id: "new", recovery: undefined }, "done");
  await start().tick([repo]);
  const result = () => start().findById(held.id);
  if (green) {
    expect(writes).toBe(0);
    const ready = pcRun
      ? mode === "green-pc"
      : !["green-partial", "green-head", "green-job"].includes(mode);
    expect(result()?.state, mode).toBe(ready ? "checking" : "waiting");
    late = mode === "green-late";
    pending = mode === "green-pending";
    pendingSource = mode === "green-source-pending";
    if (mode === "green-source-hold") pulls[0].labels.push({ name: "do-not-merge" });
    if (mode === "green-source-review") pulls[1].requested_reviewers = ["owner"];
    if (mode === "green-source-team") pulls[1].requested_teams = ["reviewers"];
    if (mode === "green-source-base") pulls[0].base.sha = old;
    if (mode === "green-source-branch") pulls[0].head.ref = "stitch/changed";
    if (mode === "green-hold") p.labels.push({ name: "hold" });
    if (mode === "green-requested") p.requested_reviewers = ["owner"];
    if (mode === "green-auto") p.auto_merge = {};
    if (mode === "green-moved") p.base.sha = old;
    if (mode === "green-merge") await expect(start().tick([repo])).rejects.toThrow("lost merge");
    else await start().tick([repo]);
    expect(writes, mode).toBe(["green-merge", "recheck", "green-pc"].includes(mode) ? 1 : 0);
    if (writes) {
      expect(result()?.state).toBe(mode === "green-merge" ? "merging" : "closing");
      await start().tick([repo]);
      expect(writes).toBe(1);
    }
    return;
  }
  const closes = ["failed", "prior-pc", "retry", "lost", "reopened"].includes(mode);
  expect(writes, mode).toBe(closes ? 1 : 0);
  expect(result()?.state === "superseded", mode).toBe(
    ["failed", "prior-pc", "newer"].includes(mode),
  );
  if (mode === "failed") {
    expect(
      q
        .list()
        .filter((j) => j.num <= 2)
        .map((j) => j.state),
    ).toEqual(["queued", "queued"]);
    expect(start().findHeld([repo])).toHaveLength(0);
    expect(pulls.map((pr) => pr.state)).toEqual(["open", "open", "open"]);
  }
  if (mode === "lost" || mode === "reopened" || mode === "retry") {
    const retry = async () => {
      start().save({ ...result()!, recoveryChecked: 0 }, "waiting", selectedCIFailure);
      await start().tick([repo]);
    };
    await retry();
    expect(result()?.state).toBe("waiting");
    if (mode === "retry") {
      expect(writes).toBe(1);
      q.db.run("UPDATE loop_effects SET created=0 WHERE kind='failed-selection-close'");
      await retry();
      expect(writes).toBe(2);
      expect(result()?.state).toBe("superseded");
      return;
    }
    p.state = "closed";
    if (mode === "reopened") p.head.sha = sha(93);
    await retry();
    expect(result()?.state).toBe(mode === "reopened" ? "waiting" : "superseded");
    expect(writes).toBe(1);
  }
});
