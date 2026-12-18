import type { Database } from "bun:sqlite";
import type { Repo } from "./queue";
import type { Batch } from "./worker";
import { held, recoverable } from "./auto-recovery";

export type ReviewRequest = { repo: Repo; num: number; sha: string };

// A manual retry may repeat a known failed revision. It must still respect
// uncertain dispatches, inspections, and the original integration candidate.
export function reviewTarget(
  history: Batch[],
  { repo, num, sha }: ReviewRequest,
) {
  const prior = history.filter(
    (b) => b.repo === repo && b.items.some((i) => i.pr === num),
  );
  if (
    prior.some(
      (b) =>
        b.state === "done" &&
        b.items.some((i) => i.pr === num && i.head_sha === sha),
    )
  )
    return;
  const last = prior[0];
  if (!last || last.state === "done") return { parent: undefined };
  if (!held(last) || !recoverable(last)) return;
  const row = last.recovery?.find((i) => i.pr === num);
  if (row?.status === "sensitive" && row.sha === sha) return;
  return { parent: last };
}

// Pending requests cost no quota. A successful claim is committed together
// with the new batch, before contacting Claude.
export class ReviewRequests {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS review_requests(
      repo TEXT, num INTEGER, sha TEXT, error TEXT, PRIMARY KEY(repo,num,sha)
    )`);
  }
  get({ repo, num, sha }: ReviewRequest) {
    return this.db
      .query<{ error: string | null }, [Repo, number, string]>(
        "SELECT error FROM review_requests WHERE repo=? AND num=? AND sha=?",
      )
      .get(repo, num, sha);
  }
  enqueue({ repo, num, sha }: ReviewRequest) {
    return !!this.db.run(
      `INSERT INTO review_requests VALUES(?,?,?,NULL)
       ON CONFLICT(repo,num,sha) DO UPDATE SET error=NULL WHERE error IS NOT NULL`,
      [repo, num, sha],
    ).changes;
  }
  pending(repo: Repo) {
    return this.db
      .query<ReviewRequest, [Repo]>(
        "SELECT repo,num,sha FROM review_requests WHERE repo=? AND error IS NULL ORDER BY rowid",
      )
      .all(repo);
  }
  reject({ repo, num, sha }: ReviewRequest, reason: string) {
    this.db.run(
      "UPDATE review_requests SET error=? WHERE repo=? AND num=? AND sha=?",
      [reason, repo, num, sha],
    );
  }
  claim({ repo, num, sha }: ReviewRequest) {
    const result = this.db.run(
      "DELETE FROM review_requests WHERE repo=? AND num=? AND sha=? AND error IS NULL",
      [repo, num, sha],
    );
    if (!result.changes) throw Error("Review already claimed");
  }
}
