import type { Database } from "bun:sqlite";
import type { Repo } from "./queue";
import type { Batch } from "./worker";
import { held, recoverable } from "./auto-recovery";
import { includesRevision } from "./candidate";
import { reviewVerdict } from "./review-report";
import { inspectionOnly } from "./review-model";

export type ReviewRequest = {
  repo: Repo;
  num: number;
  sha: string;
  astraBatch?: string;
};

// Resolve the current source only, even if a sibling has already moved on.
function blockedSource(b: Batch, { num, sha }: ReviewRequest) {
  if (
    !held(b) ||
    b.pr ||
    (reviewVerdict(b) !== "blocked" && !b.astra?.interrupted)
  )
    return false;
  const item = b.items.find((i) => i.pr === num && i.head_sha === sha);
  if (!item || inspectionOnly(item)) return false;
  const row = b.recovery?.find((i) => i.pr === num);
  if (
    row &&
    ((row.sha && row.sha !== sha) ||
      !["waiting", "queued"].includes(row.status))
  )
    return false;
  return (
    b.astra?.interrupted ||
    recoverable(b) ||
    !!b.primaryReviews?.some(
      (r) =>
        r.pr === num &&
        r.head_sha === sha &&
        r.verdict === "blocked" &&
        r.validation?.verdict === "confirm",
    )
  );
}

// A manual retry may repeat a known failed revision. It must still respect
// uncertain dispatches, inspections, and the original integration candidate.
export function reviewTarget(history: Batch[], request: ReviewRequest) {
  const { repo, num, sha, astraBatch } = request;
  const prior = history.filter(
    (b) => b.repo === repo && b.items.some((i) => i.pr === num),
  );
  if (prior.some((b) => b.state === "done" && includesRevision(b, num, sha)))
    return;
  const last = prior[0];
  if (astraBatch)
    return last?.id === astraBatch && blockedSource(last, request)
      ? { parent: last }
      : undefined;
  if (!last || last.state === "done") return { parent: undefined };
  if (!held(last) || !recoverable(last)) return;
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
      db.exec(`CREATE TABLE IF NOT EXISTS review_requests(
        repo TEXT, num INTEGER, sha TEXT, error TEXT, astraBatch TEXT, PRIMARY KEY(repo,num,sha)
      )`);
      if (
        !db
          .query(
            "SELECT 1 FROM pragma_table_info('review_requests') WHERE name='astraBatch'",
          )
          .get()
      )
        db.exec("ALTER TABLE review_requests ADD COLUMN astraBatch TEXT");
    }).immediate();
  }
  get({ repo, num, sha }: ReviewRequest) {
    return this.db
      .query<
        { error: string | null; astraBatch: string | null },
        [Repo, number, string]
      >(
        "SELECT error,astraBatch FROM review_requests WHERE repo=? AND num=? AND sha=?",
      )
      .get(repo, num, sha);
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
      .map(({ astraBatch, ...row }) =>
        astraBatch ? { ...row, astraBatch } : row,
      );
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
