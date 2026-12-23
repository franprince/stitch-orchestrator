import { type API, changesRequested, isGitHubRefusal } from "./github";
import { approvedBatch, batchBranch } from "./pc-ci";
import { collect, fullName, type Repo } from "./queue";
import { oid } from "./review-patch";
import type { Batch, Worker } from "./worker";

function owned(b: Batch, p: any) {
  const repo = fullName(b.repo);
  return (
    !b.direct &&
    approvedBatch(b) &&
    /^[0-9a-f]{32}$/.test(b.id) &&
    oid.test(b.head) &&
    p?.number === b.pr &&
    p.user?.login === repo.split("/")[0] &&
    p.base?.ref === "develop" &&
    p.base.repo?.full_name === repo &&
    p.head?.repo?.full_name === repo &&
    p.head.ref === batchBranch(b) &&
    p.head.sha === b.head &&
    p.title === "feat: integrate Stitch " + b.items.map((i) => "#" + i.pr).join(", ") &&
    typeof p.body === "string" &&
    p.body.startsWith("Stitch batch " + b.id + "\n") &&
    b.items.every(
      (i) => oid.test(i.head_sha) && p.body.includes("\n#" + i.pr + " " + i.head_sha + "\n"),
    )
  );
}

function untouched(b: Batch, p: any) {
  return (
    owned(b, p) &&
    p.state === "open" &&
    p.merged === false &&
    p.draft === false &&
    p.auto_merge === null &&
    p.comments === 0 &&
    p.review_comments === 0 &&
    p.requested_reviewers?.length === 0 &&
    p.requested_teams?.length === 0 &&
    Array.isArray(p.labels) &&
    p.labels.every((l: { name: string }) => ["stitch-ci", "stitch-ci-pc"].includes(l.name))
  );
}

// A superseded batch is not proof of delivery. Each source must have
// landed on develop, directly or through an exact recorded replacement.
async function delivered(b: Batch, history: Batch[], api: API) {
  const merged = new Set<string>();
  for (const item of b.items) {
    const p = await api("pulls/" + item.pr);
    const repo = fullName(b.repo);
    if (
      !item.branch?.startsWith("stitch/") ||
      p.number !== item.pr ||
      p.state !== "closed" ||
      p.base?.ref !== "develop" ||
      p.base.repo?.full_name !== repo ||
      p.head?.ref !== item.branch ||
      p.head.repo?.full_name !== repo
    )
      return false;
    if (p.merged === true) continue;
    if (p.merged !== false || p.head.sha !== item.head_sha) return false;
    const replacement = history.find(
      (x) =>
        x.repo === b.repo &&
        x.state === "done" &&
        !x.direct &&
        x.pr !== b.pr &&
        approvedBatch(x) &&
        x.items.some((i) => i.pr === item.pr && i.head_sha === item.head_sha),
    );
    if (!replacement) return false;
    if (merged.has(replacement.id)) continue;
    const result = await api("pulls/" + replacement.pr);
    if (!owned(replacement, result) || result.state !== "closed" || result.merged !== true)
      return false;
    merged.add(replacement.id);
  }
  return true;
}

async function retire(worker: Worker, b: Batch, api: API) {
  const { db } = worker.q;
  const key = [b.repo, b.pr!, b.head!];
  if (db.query("SELECT 1 FROM pr_retirements WHERE repo=? AND pr=? AND head=?").get(...key))
    return false;
  const path = "pulls/" + b.pr;
  const p = await api(path);
  if (!untouched(b, p)) return false;
  const history = worker.listForPRs(
    b.repo,
    b.items.map((i) => i.pr),
  );
  if (!(await delivered(b, history, api)) || (await changesRequested(api, b.pr!))) return false;
  const current = await api(path);
  if (!untouched(b, current) || current.body !== p.body || worker.controls.stopped(b.repo))
    return false;

  // Reserve before PATCH. A timeout or a human reopening the PR must
  // never cause a second automatic close, including after a restart.
  const claim = db.run(
    "INSERT OR IGNORE INTO pr_retirements SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM batches WHERE id=? AND data=?)",
    [...key, Date.now(), b.id, JSON.stringify(b)],
  );
  if (!claim.changes) return false;
  try {
    const closed = await api(path, "PATCH", { state: "closed" });
    if (!owned(b, closed) || closed.state !== "closed" || closed.merged !== false)
      throw Error("Unconfirmed close");
    return true;
  } catch (error) {
    if (isGitHubRefusal(error))
      db.run("DELETE FROM pr_retirements WHERE repo=? AND pr=? AND head=?", key);
    throw error;
  }
}

// Independent of review capacity. Finish reading every page before
// publishing the queue snapshot or removing anything from GitHub.
export async function maintainPulls(worker: Worker, repo: Repo) {
  const closed: number[] = [];
  if (worker.controls.stopped(repo)) return closed;
  const api = worker.client(repo);
  const candidates = new Map<number, Batch>();
  // Queue.replace replaces the sync row atomically. If the ordinary
  // planner published a newer snapshot during pagination, keep that one.
  const sync = worker.q.db.query<{ rowid: number }, [string]>(
    "SELECT rowid FROM syncs WHERE repo=?",
  );
  const previous = sync.get(repo)?.rowid;
  const rows = await collect(repo, async (page) => {
    const pulls = await api("pulls?state=open&base=develop&per_page=100&page=" + page);
    for (const p of pulls) {
      const id = /^claude\/stitch-([a-f0-9]{32})$/.exec(p.head?.ref)?.[1];
      if (!id || p.draft !== false) continue;
      const b = worker.findById(id);
      if (b?.repo === repo && b.state === "superseded" && owned(b, p)) candidates.set(p.number, b);
    }
    return pulls;
  });
  if (worker.controls.stopped(repo)) return closed;
  if (sync.get(repo)?.rowid === previous) worker.q.replace(repo, rows);
  for (const [pr, b] of candidates) {
    if (worker.controls.stopped(repo)) break;
    try {
      if (await retire(worker, b, api)) closed.push(pr);
    } catch {
      console.warn("Integration cleanup deferred", repo, pr);
    }
  }
  return closed;
}
