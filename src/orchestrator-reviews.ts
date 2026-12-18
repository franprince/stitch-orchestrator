import type { Database } from "bun:sqlite";
import { eligible } from "./candidate";
import { GitHubError, orchestratorReviewAPI, type API } from "./github";
import { githubFeedback, postCodexReview } from "./github-review";
import { ownRepo } from "./loop-api";
import type { Row } from "./metrics";
import type { ReviewControls } from "./quota";
import { rejectionLabel } from "./review-report";

// Explicit Codex mentions have no batch, integration candidate or recovery path.
// Reserve the exact revision before the POST. A missing receipt after a crash
// is ambiguous, so never dispatch it again on restart.
export class OrchestratorReviews {
  constructor(
    private db: Database,
    private controls: ReviewControls,
    public client: (pr: number) => API = orchestratorReviewAPI,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS orchestrator_reviews(
      num INTEGER, sha TEXT, requested INTEGER NOT NULL, comment_id INTEGER,
      PRIMARY KEY(num,sha)
    )`);
  }

  private paused() {
    return this.controls.stopped(ownRepo) || this.controls.read().paused;
  }

  action(row: Row) {
    if (row.codexReview) return;
    // A bot can update the PR as soon as the comment lands. Keep the link
    // for context without treating an earlier request as a review of this head.
    const receipt = this.db
      .query<
        { sha: string; comment_id: number | null; requested: number },
        [number, string]
      >(
        `SELECT sha,comment_id,requested FROM orchestrator_reviews
         WHERE num=? ORDER BY (sha=?) DESC, requested DESC LIMIT 1`,
      )
      .get(row.num, row.sha);
    const kind = "codex" as const;
    if (receipt && receipt.sha === row.sha)
      return {
        kind,
        status: receipt.comment_id ? "sent" : "unknown",
        commentId: receipt.comment_id ?? undefined,
        requested: receipt.requested,
      };
    return {
      kind,
      status: this.paused() ? "paused" : "ready",
      previous: receipt?.comment_id
        ? {
            sha: receipt.sha,
            commentId: receipt.comment_id,
            requested: receipt.requested,
          }
        : undefined,
    };
  }

  async send(num: number, sha: string, authorized: () => boolean) {
    const api = this.controls.guard(ownRepo, this.client(num));
    try {
      const feedback = await githubFeedback(api, { pr: num, head_sha: sha });
      if (feedback.requested || feedback.verdict !== undefined)
        return { result: "stale" };
      // A GitHub mention addresses a PR number, so check the head last.
      const pr = await api("pulls/" + num);
      if (
        pr.number !== num ||
        !eligible(pr, ownRepo, sha) ||
        pr.merged ||
        pr.auto_merge ||
        pr.labels.some(rejectionLabel)
      )
        return { result: "stale" };
    } catch {
      return { result: "unavailable" };
    }
    if (!authorized() || this.paused()) return { result: "stale" };
    const claim = this.db.run(
      "INSERT OR IGNORE INTO orchestrator_reviews(num,sha,requested) VALUES(?,?,?)",
      [num, sha, Date.now()],
    );
    if (!claim.changes) return { result: "stale" };
    try {
      const commentId = await postCodexReview(api, num);
      this.db.run(
        "UPDATE orchestrator_reviews SET comment_id=? WHERE num=? AND sha=?",
        [commentId, num, sha],
      );
      return { result: "sent", commentId };
    } catch (e) {
      // Only a definitive refusal is safe to retry by hand.
      if (
        e instanceof GitHubError &&
        [401, 403, 404, 422, 429].includes(e.status)
      ) {
        this.db.run("DELETE FROM orchestrator_reviews WHERE num=? AND sha=?", [
          num,
          sha,
        ]);
        return { result: "refused" };
      }
      return { result: "unknown" };
    }
  }
}
