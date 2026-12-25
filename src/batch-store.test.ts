import { expect, test } from "bun:test";
import { BatchStore, newerBatchLookup } from "./batch-store";
import { PlanningNotes } from "./planning-notes";
import { Queue } from "./queue";
import { type Batch, Worker } from "./worker";

const repo = "nihongo-renshuu";
const base = "b".repeat(40);
const sha1 = "a".repeat(40);
const sha2 = "c".repeat(40);

function makeBatch(id: string, pr: number, state: string, r = repo): Batch {
  return {
    id,
    repo: r,
    base_sha: base,
    items: [{ pr, head_sha: sha1, paths: ["src/a.ts"] }],
    attempt: 1,
    started: Date.now(),
    state,
  };
}

test("BatchStore persists eligibility with preserveExcluded and queries batches accurately", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const store = new BatchStore(q.db);

  store.recordEligibility(repo, 1, sha1, {
    status: "excluded",
    source: "worker",
    reasons: ["astra-manual"],
  });
  store.recordEligibility(repo, 1, sha1, { status: "eligible", source: "worker" }, true);
  expect(store.eligibility(new Set([repo])).get(`${repo}:1:${sha1}`)).toEqual({
    status: "excluded",
    source: "worker",
    reasons: ["astra-manual"],
  });

  store.recordEligibility(repo, 2, sha2, { status: "eligible", source: "worker" });
  expect(store.eligibility(new Set(["other-repo"])).size).toBe(0);

  worker.save(makeBatch("b-sup", 10, "superseded"), "superseded");
  const withPr = { ...makeBatch("b-sup-pr", 11, "superseded"), pr: 99 };
  worker.save(withPr, "superseded");
  worker.save(makeBatch("b-active", 12, "checking"), "checking");
  worker.save(makeBatch("b-pending", 13, "retryQueued"), "retryQueued");
  worker.save(makeBatch("b-done", 12, "done"), "done");

  expect(store.findActive().map((b) => b.id)).toEqual(["b-active"]);
  expect(store.findPending(repo)?.id).toBe("b-pending");
  expect(store.listPending(repo).map((b) => b.id)).toEqual(["b-pending"]);
  expect(store.listForPRs(repo, [12]).map((b) => b.id)).toEqual(["b-done", "b-active"]);
  expect([...store.supersededPRs(repo)]).toEqual([99]);
  expect(store.hasPendingOrRecovering([repo])).toBe(true);
  expect(store.hasPendingOrRecovering(["other-repo"])).toBe(false);
  expect(store.hasNewerBatchForPRs(makeBatch("b-active", 12, "checking"))).toBe(true);
  expect(store.hasNewerBatchForPRs(makeBatch("b-done", 12, "done"))).toBe(false);

  const history = store.all();
  const hasNewer = newerBatchLookup(history);
  expect(hasNewer(makeBatch("b-active", 12, "checking"))).toBe(true);
  expect(hasNewer(makeBatch("b-done", 12, "done"))).toBe(false);
});

test("PlanningNotes tracks revision, project fallback, expiry, deletion, and planning state", () => {
  const notes = new PlanningNotes();
  expect(notes.revision).toBe(0);
  expect(notes.isPlanning(repo)).toBe(false);
  expect(notes.nextExpiry(Date.now())).toBeNull();

  notes.startPlanning(repo);
  expect(notes.isPlanning(repo)).toBe(true);
  expect(notes.revision).toBe(1);

  notes.finishPlanning(repo);
  expect(notes.isPlanning(repo)).toBe(false);
  expect(notes.revision).toBe(2);

  notes.set(repo, { status: "eligible", reason: "Project wait" });
  expect(notes.hasProjectNote(repo)).toBe(true);
  expect(notes.hasAny(repo)).toBe(true);
  expect(notes.get({ repo, num: 5, sha: sha1 })).toEqual({
    status: "eligible",
    reason: "Project wait",
    until: undefined,
  });

  notes.set(
    repo,
    { status: "blocked", reason: "PR wait", until: Date.now() + 60_000 },
    { num: 5, sha: sha1 },
  );
  expect(notes.get({ repo, num: 5, sha: sha1 })?.reason).toBe("PR wait");
  expect(notes.nextExpiry(Date.now())).not.toBeNull();

  expect(notes.deleteKey(repo, `5:${sha1}`)).toBe(true);
  expect(notes.deleteKey(repo, `5:${sha1}`)).toBe(false);
  expect(notes.clear(repo)).toBe(true);
  expect(notes.clear(repo)).toBe(false);
  expect(notes.hasAny(repo)).toBe(false);
});
