import type { Database } from "bun:sqlite";
import { held, recoverable } from "../auto-recovery";
import { includesRevision } from "../candidate";
import type { Repo } from "../queue";
import type { Batch } from "../worker";
import { inspectionOnly } from "./review-model";
import { remoteReviewTimeout, reviewVerdict } from "./review-report";

export type ReviewRequest = {
  repo: Repo;
  num: number;
  sha: string;
  // An empty batch ID pins an explicitly requested first inspection to a
  // revision without a prior attempt. NULL is an ordinary review.
  astraBatch?: string;
};

type Target = {
  parent?: Batch;
  reassess?: "manual" | "inspection";
};

// Evaluate one immutable source. Neither a sibling's vote nor the word
// "manual" in a hold message authorizes a new dispatch.
function astraTarget(b: Batch, { num, sha }: ReviewRequest): Target | undefined {
  if (!held(b) || b.pr) return;
  const item = b.items.find((i) => i.pr === num && i.head_sha === sha);
  if (!item) return;
  const row = b.recovery?.find((i) => i.pr === num);
  if (row?.sha && row.sha !== sha) return;
  if (b.astra?.interrupted && b.astra.reassess) {
    // Retomar releases observation, but never converts an inconclusive
    // review into a discardable blocker or a normal automatic retry.
    if (
      row?.status === "waiting" ||
      (b.astra.reassess === "inspection" && row?.status === "sensitive")
    )
      return { parent: b, reassess: b.astra.reassess };
    return;
  }
  if (inspectionOnly(item)) {
    if (
      b.items.length !== 1 ||
      !b.session ||
      !((b.head && b.reviewVerdict === "ok") || reviewVerdict(b) === "blocked") ||
      b.review?.model !== "opus" ||
      b.previous_pr ||
      (row && row.status !== "sensitive")
    )
      return;
    return { parent: b, reassess: "inspection" };
  }
  if (row && !["waiting", "queued"].includes(row.status)) return;
  const vote = b.primaryReviews?.find((r) => r.pr === num && r.head_sha === sha);
  // A confirmed Codex mention can expire without a reply. Astra uses the
  // same GitHub feedback checks and never repeats the mention.
  const unanswered =
    !vote &&
    b.message === remoteReviewTimeout &&
    b.cloud?.jobs.some(
      (job) =>
        job.pr === num &&
        job.head_sha === sha &&
        job.reviewer === "codex" &&
        !!job.commentId &&
        !job.primary &&
        !job.validating &&
        !job.feedback.verdict,
    );
  if (
    (vote?.verdict === "manual" || unanswered) &&
    !b.session &&
    !b.head &&
    !b.previous_pr &&
    !b.reviewFix &&
    (!b.cloud || b.cloud.phase === "review") &&
    (!row || row.status === "waiting")
  )
    return { parent: b, reassess: "manual" };
  if (
    b.astra?.interrupted ||
    (reviewVerdict(b) === "blocked" &&
      (recoverable(b) || (vote?.verdict === "blocked" && vote.validation?.verdict === "confirm")))
  )
    return { parent: b };
}

export type HistoryIndex = {
  byPr: Map<string, Batch[]>;
  byId: Map<string, Batch>;
};

type ReviewRequestEntry = {
  error: string | null;
  astraBatch: string | null;
};

export type ReviewRequestMap = Map<string, ReviewRequestEntry>;

export function reviewRequestKey({ repo, num, sha }: Pick<ReviewRequest, "repo" | "num" | "sha">) {
  return `${repo}:${num}:${sha}`;
}

export function indexHistory(history: Batch[]): HistoryIndex {
  const byPr = new Map<string, Batch[]>();
  const byId = new Map<string, Batch>();
  for (const b of history) {
    if (!byId.has(b.id)) byId.set(b.id, b);
    if (b.items.length === 0) continue;
    if (b.items.length === 1) {
      const key = `${b.repo}:${b.items[0].pr}`;
      const list = byPr.get(key);
      if (list) list.push(b);
      else byPr.set(key, [b]);
      continue;
    }
    const seen = new Set<number>();
    for (const item of b.items) {
      if (seen.has(item.pr)) continue;
      seen.add(item.pr);
      const key = `${b.repo}:${item.pr}`;
      const list = byPr.get(key);
      if (list) list.push(b);
      else byPr.set(key, [b]);
    }
  }
  return { byPr, byId };
}

function retryableDispatchHold(b: Batch) {
  return (
    (b.reason?.code === "routine_dispatch_rejected" ||
      b.reason?.code === "routine_retry_exhausted") &&
    !b.session &&
    !b.pr &&
    !b.head &&
    !b.reviewVerdict
  );
}

// A manual retry may repeat a known failed revision. It must still respect
// uncertain dispatches, inspections, and the original integration candidate.
export function reviewTarget(
  history: Batch[],
  request: ReviewRequest,
  indexed?: HistoryIndex | Batch[],
): Target | undefined {
  const { repo, num, sha, astraBatch } = request;
  const prior = Array.isArray(indexed)
    ? indexed
    : indexed
      ? (indexed.byPr.get(`${repo}:${num}`) ?? [])
      : history.filter((b) => b.repo === repo && b.items.some((i) => i.pr === num));
  if (prior.some((b) => b.state === "done" && includesRevision(b, num, sha))) return;
  const last = prior[0];
  if (astraBatch === "")
    return !last || last.state === "done" ? { reassess: "inspection" } : undefined;
  if (astraBatch !== undefined)
    return last?.id === astraBatch ? astraTarget(last, request) : undefined;
  if (!last || last.state === "done") return { parent: undefined };
  if (!held(last) || (!recoverable(last) && !retryableDispatchHold(last))) return;
  const row = last.recovery?.find((i) => i.pr === num);
  if (row?.status === "observing" || row?.status === "discarded") return;
  if (row?.status === "sensitive" && row.sha === sha) return;
  return { parent: last };
}

// Pending requests cost no quota. A successful claim is committed together
// with the new batch, before contacting Claude.
export class ReviewRequests {
  constructor(private db: Database) {
    db.transaction(() => {
      db.run(`CREATE TABLE IF NOT EXISTS review_requests(
        repo TEXT, num INTEGER, sha TEXT, error TEXT, astraBatch TEXT, PRIMARY KEY(repo,num,sha)
      )`);
      if (
        !db
          .query("SELECT 1 FROM pragma_table_info('review_requests') WHERE name='astraBatch'")
          .get()
      )
        db.run("ALTER TABLE review_requests ADD COLUMN astraBatch TEXT");
    }).immediate();
  }
  get({ repo, num, sha }: ReviewRequest) {
    return this.db
      .query<{ error: string | null; astraBatch: string | null }, [Repo, number, string]>(
        "SELECT error,astraBatch FROM review_requests WHERE repo=? AND num=? AND sha=?",
      )
      .get(repo, num, sha);
  }
  allByKey(): ReviewRequestMap {
    const map: ReviewRequestMap = new Map();
    const rows = this.db
      .query<
        {
          repo: Repo;
          num: number;
          sha: string;
          error: string | null;
          astraBatch: string | null;
        },
        []
      >("SELECT repo,num,sha,error,astraBatch FROM review_requests")
      .all();
    for (const r of rows) {
      map.set(reviewRequestKey(r), {
        error: r.error,
        astraBatch: r.astraBatch,
      });
    }
    return map;
  }
  enqueue({ repo, num, sha, astraBatch }: ReviewRequest) {
    return !!this.db.run(
      `INSERT INTO review_requests(repo,num,sha,astraBatch) VALUES(?,?,?,?)
       ON CONFLICT(repo,num,sha) DO UPDATE SET error=NULL,astraBatch=excluded.astraBatch WHERE error IS NOT NULL`,
      [repo, num, sha, astraBatch ?? null],
    ).changes;
  }
  pending(repo: Repo): ReviewRequest[] {
    return this.db
      .query<ReviewRequest, [Repo]>(
        "SELECT repo,num,sha,astraBatch FROM review_requests WHERE repo=? AND error IS NULL ORDER BY rowid",
      )
      .all(repo)
      .map(({ astraBatch, ...row }) => (astraBatch != null ? { ...row, astraBatch } : row));
  }
  pendingKeys(): Set<string> {
    const rows = this.db
      .query<{ repo: Repo; num: number }, []>(
        "SELECT DISTINCT repo, num FROM review_requests WHERE error IS NULL",
      )
      .all();
    return new Set(rows.map((r) => `${r.repo}:${r.num}`));
  }
  reject({ repo, num, sha, astraBatch }: ReviewRequest, reason: string) {
    return this.db.run(
      "UPDATE review_requests SET error=? WHERE repo=? AND num=? AND sha=? AND astraBatch IS ? AND error IS NULL",
      [reason, repo, num, sha, astraBatch ?? null],
    ).changes;
  }
  claim({ repo, num, sha, astraBatch }: ReviewRequest) {
    const result = this.db.run(
      "DELETE FROM review_requests WHERE repo=? AND num=? AND sha=? AND error IS NULL AND astraBatch IS ?",
      [repo, num, sha, astraBatch ?? null],
    );
    if (!result.changes) throw Error("Review already claimed");
  }
}
