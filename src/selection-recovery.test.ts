import { expect, test } from "bun:test";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { registeredProject } from "./fixtures/project";
import type { API } from "./github";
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
    labels: [],
    mergeable: true,
    mergeable_state: "clean",
    requested_reviewers: [] as string[],
    requested_teams: [],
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
    if (path.includes("/reviews?")) return [];
    if (path.includes("/files?"))
      return [{ filename: "src/ui/" + path.split("/")[1] + ".js", patch: "+ok" }];
    if (path.startsWith("pulls/")) return pulls[Number(path.split("/")[1]) - 1];
    throw Error(path);
  };
  const boot = () => {
    const w = new ApprovedWorker(q, () => api);
    w.turns.planner = { db: q.db, limit: () => 4 };
    w.loopAdmission = w.loopSelected = () => state.approved;
    return w;
  };
  return { q, held, pulls, state, writes, boot };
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
