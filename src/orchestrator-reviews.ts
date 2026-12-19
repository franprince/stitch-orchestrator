import type { Database } from "bun:sqlite";
import { eligible } from "./candidate";
import { type API, GitHubError, mergeOrchestratorPR, orchestratorReviewAPI } from "./github";
import { githubFeedback, postCodexReview } from "./github-review";
import { ownRepo } from "./loop-api";
import type { Row } from "./metrics";
import type { ReviewControls } from "./quota";
import { oid } from "./review-patch";
import { rejectionLabel } from "./review-report";

export type OrchestratorReviewReceipt = {
  sha: string;
  comment_id: number | null;
  requested: number;
};

export type OrchestratorReviewReceipts = {
  exact: Map<string, OrchestratorReviewReceipt>;
  latest: Map<number, OrchestratorReviewReceipt>;
};

export type OrchestratorActionContext = {
  receipts?: OrchestratorReviewReceipts;
  paused?: boolean;
};

// Explicit Codex mentions have no batch, integration candidate or recovery path.
// Reserve the exact revision before the POST. A missing receipt after a crash
// is ambiguous, so never dispatch it again on restart.
export class OrchestratorReviews {
  private merging = new Set<number>();
  constructor(
    private db: Database,
    private controls: ReviewControls,
    public client: (pr: number) => API = orchestratorReviewAPI,
    public mergePull = mergeOrchestratorPR,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS orchestrator_reviews(
      num INTEGER, sha TEXT, requested INTEGER NOT NULL, comment_id INTEGER,
      PRIMARY KEY(num,sha)
    )`);
  }

  private paused() {
    return this.controls.stopped(ownRepo) || this.controls.read().paused;
  }

  allReceipts(): OrchestratorReviewReceipts {
    const exact = new Map<string, OrchestratorReviewReceipt>();
    const latest = new Map<number, OrchestratorReviewReceipt>();
    const rows = this.db
      .query<
        {
          num: number;
          sha: string;
          comment_id: number | null;
          requested: number;
        },
        []
      >("SELECT num,sha,comment_id,requested FROM orchestrator_reviews ORDER BY requested DESC")
      .all();
    for (const r of rows) {
      const receipt: OrchestratorReviewReceipt = {
        sha: r.sha,
        comment_id: r.comment_id,
        requested: r.requested,
      };
      exact.set(`${r.num}:${r.sha}`, receipt);
      if (!latest.has(r.num)) latest.set(r.num, receipt);
    }
    return { exact, latest };
  }

  action(row: Row, context?: OrchestratorActionContext) {
    if (row.codexReview) return;
    // A bot can update the PR as soon as the comment lands. Keep the link
    // for context without treating an earlier request as a review of this head.
    const receipt = context?.receipts
      ? (context.receipts.exact.get(`${row.num}:${row.sha}`) ??
        context.receipts.latest.get(row.num))
      : this.db
          .query<{ sha: string; comment_id: number | null; requested: number }, [number, string]>(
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
    const isPaused = context?.paused ?? this.paused();
    return {
      kind,
      status: isPaused ? "paused" : "ready",
      previous: receipt?.comment_id
        ? {
            sha: receipt.sha,
            commentId: receipt.comment_id,
            requested: receipt.requested,
          }
        : undefined,
    };
  }

  private async check(
    api: API,
    num: number,
    sha: string,
    action: "review" | "bulk-review" | "merge",
  ) {
    try {
      const feedback = await githubFeedback(api, { pr: num, head_sha: sha });
      const expected = action === "merge" ? "ok" : undefined;
      if (feedback.requested || feedback.verdict !== expected) return "stale";
      // Re-read the PR last. Neither the dashboard cache nor a review of an
      // earlier revision can authorize a write to the current branch.
      const pr = await api("pulls/" + num);
      if (
        pr.number !== num ||
        !eligible(pr, ownRepo, sha) ||
        pr.merged ||
        pr.auto_merge ||
        pr.labels.some(rejectionLabel)
      )
        return "stale";
      // A base change can introduce conflicts even when the selected SHA is unchanged.
      if (action === "bulk-review" && (pr.mergeable !== true || pr.mergeable_state === "dirty"))
        return "blocked";
      if (action === "merge" && (pr.mergeable !== true || pr.mergeable_state !== "clean"))
        return "blocked";
    } catch {
      return "unavailable";
    }
  }

  async merge(num: number, sha: string, authorized: () => boolean) {
    if (this.merging.has(num) || this.paused() || !authorized()) return { result: "stale" };
    this.merging.add(num);
    try {
      const api = this.controls.guard(ownRepo, this.client(num));
      const error = await this.check(api, num, sha, "merge");
      if (error) return { result: error };
      if (!authorized() || this.paused()) return { result: "stale" };
      const receipt = await this.mergePull(num, sha);
      if (receipt?.merged === false) return { result: "blocked" };
      if (receipt?.merged !== true || !oid.test(receipt.sha)) return { result: "unknown" };
      return { result: "merged", commit: receipt.sha as string };
    } catch (e) {
      if (e instanceof GitHubError) {
        if (e.status === 409) return { result: "stale" };
        if (e.status === 405) return { result: "blocked" };
        if ([401, 403, 404, 422, 429].includes(e.status)) return { result: "refused" };
      }
      // No retries or background tasks. A lost reply can mean a completed merge.
      return { result: "unknown" };
    } finally {
      this.merging.delete(num);
    }
  }

  async send(
    num: number,
    sha: string,
    authorized: () => boolean,
    mode: "review" | "bulk-review" = "review",
  ) {
    const api = this.controls.guard(ownRepo, this.client(num));
    const error = await this.check(api, num, sha, mode);
    if (error) return { result: error };
    if (!authorized() || this.paused()) return { result: "stale" };
    const claim = this.db.run(
      "INSERT OR IGNORE INTO orchestrator_reviews(num,sha,requested) VALUES(?,?,?)",
      [num, sha, Date.now()],
    );
    if (!claim.changes) return { result: "stale" };
    try {
      const commentId = await postCodexReview(api, num);
      this.db.run("UPDATE orchestrator_reviews SET comment_id=? WHERE num=? AND sha=?", [
        commentId,
        num,
        sha,
      ]);
      return { result: "sent", commentId };
    } catch (e) {
      // Only a definitive refusal is safe to retry by hand.
      if (e instanceof GitHubError && [401, 403, 404, 422, 429].includes(e.status)) {
        this.db.run("DELETE FROM orchestrator_reviews WHERE num=? AND sha=?", [num, sha]);
        return { result: "refused" };
      }
      return { result: "unknown" };
    }
  }
}
