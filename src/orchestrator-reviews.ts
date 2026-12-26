import type { Database } from "bun:sqlite";
import { reviewSchema } from "./astra-review";
import { inspectSource, writablePR } from "./candidate";
import {
  type API,
  GitHubError,
  githubRetryAt,
  isGitHubRefusal,
  mergeOrchestratorPR,
  orchestratorReviewAPI,
  refreshOrchestratorPR,
} from "./github";
import { githubFeedback, postCodexReview } from "./github-review";
import { ownRepo } from "./loop-api";
import { loopBudget } from "./loop-budget";
import { LoopEffects } from "./loop-effects";
import { escalationModel, loopModelAvailable, loopOpinion } from "./loop-model";
import { routineReview, usesReviewRoutine } from "./loop-routine";
import { loopFallback } from "./managed-ci";
import type { Row } from "./metrics";
import { ModelHTTPError } from "./openai-responses";
import { onlyBrowserGlobals, orchestratorCI } from "./orchestrator-ci";
import { decision, prepareReview, primaryInstructions } from "./primary-review";
import type { ReviewControls } from "./quota";
import { inspectionOnly } from "./review-model";
import { fromGitHub, oid } from "./review-patch";
import type { Worker } from "./worker";

type OrchestratorReviewReceipt = {
  sha: string;
  comment_id: number | null;
  requested: number;
};

type OrchestratorReviewReceipts = {
  exact: Map<string, OrchestratorReviewReceipt>;
  latest: Map<number, OrchestratorReviewReceipt>;
};

type OrchestratorActionContext = {
  receipts?: OrchestratorReviewReceipts;
  paused?: boolean;
};

export function loopCandidate(row: Row) {
  return (
    row.repo === ownRepo &&
    row.state === "OPEN" &&
    row.base === "develop" &&
    oid.test(row.sha) &&
    !row.draft &&
    !row.conflict &&
    !row.rejected &&
    row.scope?.status === "ok" &&
    row.reviewDecision !== "CHANGES_REQUESTED" &&
    row.codexReview !== "CHANGES_REQUESTED" &&
    row.codexReview !== "FINDINGS"
  );
}

type AutomaticMerge = { base: string; digest: string; branch: string };
type Feedback = Awaited<ReturnType<typeof githubFeedback>>;
type InternalMergePreflight = { feedback?: Feedback; ciPassed?: boolean };
type PreflightResult =
  { ok: true; api: API } | { ok: false; response: { result: string; retryAt?: number } };

function feedbackBlocked(feedback: Feedback) {
  return (
    feedback.requested ||
    feedback.verdict === "block" ||
    feedback.verdict === "pending" ||
    feedback.summary?.state === "UNKNOWN" ||
    feedback.summary?.state === "FINDINGS"
  );
}

// Codex mentions have no batch, integration candidate or recovery path.
// Reserve the exact revision before the POST. A missing receipt after a crash
// is ambiguous, so never dispatch it again on restart.
export class OrchestratorReviews {
  private merging = new Set<number>();
  refreshPull = refreshOrchestratorPR;
  constructor(
    private db: Database,
    private controls: ReviewControls,
    public client: (pr: number) => API = orchestratorReviewAPI,
    public mergePull = mergeOrchestratorPR,
    private env: Record<string, string | undefined> = process.env,
    private request: typeof fetch = fetch,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS orchestrator_reviews(
      num INTEGER, sha TEXT, requested INTEGER NOT NULL, comment_id INTEGER,
      PRIMARY KEY(num,sha)
    );
    CREATE TABLE IF NOT EXISTS orchestrator_opinions(
      num INTEGER, sha TEXT, base TEXT, digest TEXT, model TEXT, verdict TEXT,
      PRIMARY KEY(num,sha,base)
    );
    CREATE TABLE IF NOT EXISTS orchestrator_merges(
      num INTEGER, sha TEXT, state TEXT, PRIMARY KEY(num,sha)
    );
    CREATE TABLE IF NOT EXISTS orchestrator_refreshes(
      num INTEGER, sha TEXT, base TEXT, requested INTEGER, PRIMARY KEY(num,sha)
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

  private opinion(num: number, sha: string, base: string) {
    return this.db
      .query<{ digest: string; verdict: string | null; model: string }, [number, string, string]>(
        "SELECT digest,verdict,model FROM orchestrator_opinions WHERE num=? AND sha=? AND base=?",
      )
      .get(num, sha, base);
  }

  private async check(
    api: API,
    num: number,
    sha: string,
    action: "review" | "merge",
    automatic?: AutomaticMerge,
    verifiedFeedback?: Feedback,
  ) {
    if (githubRetryAt()) return "rate_limited";
    try {
      const feedback = verifiedFeedback ?? (await githubFeedback(api, { pr: num, head_sha: sha }));
      const expected = action === "merge" ? "ok" : undefined;
      if (feedback.requested || (automatic && automatic.digest !== feedback.digest)) return "stale";
      if (feedback.verdict !== expected) {
        if (!automatic || action !== "merge") return "stale";
        const opinion = this.opinion(num, sha, automatic.base);
        if (opinion?.digest !== feedback.digest || opinion.verdict !== "ok") return "stale";
      }
      // Re-read the PR last. Neither the dashboard cache nor a review of an
      // earlier revision can authorize a write to the current branch.
      const [pr, develop] = automatic
        ? await Promise.all([api("pulls/" + num), api("branches/develop")])
        : [await api("pulls/" + num), undefined];
      if (
        !writablePR(pr, ownRepo, num, sha, { strictMerged: Boolean(automatic) }) ||
        (automatic && (pr.base.sha !== automatic.base || pr.head.ref !== automatic.branch))
      )
        return "stale";
      if (action === "merge" && (pr.mergeable !== true || pr.mergeable_state !== "clean"))
        return "blocked";
      if (automatic && develop?.commit?.sha !== automatic.base) return "stale";
    } catch (e) {
      if ((e instanceof GitHubError && e.status === 429) || githubRetryAt()) return "rate_limited";
      return "unavailable";
    }
  }

  private async preflight(
    num: number,
    sha: string,
    action: "review" | "merge",
    automatic?: AutomaticMerge,
    verified?: InternalMergePreflight,
  ): Promise<PreflightResult> {
    const limited = githubRetryAt();
    if (limited) return { ok: false, response: { result: "rate_limited", retryAt: limited } };
    const api = this.controls.guard(ownRepo, this.client(num));
    if (automatic && !verified?.ciPassed) {
      const ci = await orchestratorCI(
        api,
        num,
        sha,
        automatic.base,
        automatic.branch,
        loopFallback(this.db, ownRepo, num, automatic.branch, sha, automatic.base),
      );
      if (ci !== "passed") return { ok: false, response: { result: ci } };
    }
    const error = await this.check(api, num, sha, action, automatic, verified?.feedback);
    if (error === "rate_limited")
      return { ok: false, response: { result: "rate_limited", retryAt: githubRetryAt() } };
    if (error) return { ok: false, response: { result: error } };
    return { ok: true, api };
  }

  async merge(num: number, sha: string, authorized: () => boolean, automatic?: AutomaticMerge) {
    return this.mergeInternal(num, sha, authorized, automatic);
  }

  private async mergeInternal(
    num: number,
    sha: string,
    authorized: () => boolean,
    automatic?: AutomaticMerge,
    verified?: InternalMergePreflight,
  ) {
    if (this.merging.has(num) || this.paused() || !authorized()) return { result: "stale" };
    const limited = githubRetryAt();
    if (limited) return { result: "rate_limited", retryAt: limited };
    this.merging.add(num);
    let reserved = false;
    try {
      const guard = await this.preflight(num, sha, "merge", automatic, verified);
      if (!guard.ok) return guard.response;
      if (!authorized() || this.paused()) return { result: "stale" };
      const retryAt = githubRetryAt();
      if (retryAt) return { result: "rate_limited", retryAt };
      if (
        !this.db.run("INSERT OR IGNORE INTO orchestrator_merges VALUES(?,?,'unknown')", [num, sha])
          .changes
      )
        return { result: "unknown" };
      reserved = true;
      const receipt = await this.mergePull(num, sha);
      if (receipt?.merged === false) {
        this.db.run("DELETE FROM orchestrator_merges WHERE num=? AND sha=?", [num, sha]);
        return { result: "blocked" };
      }
      if (receipt?.merged !== true || !oid.test(receipt.sha)) return { result: "unknown" };
      this.db.run("UPDATE orchestrator_merges SET state='merged' WHERE num=? AND sha=?", [
        num,
        sha,
      ]);
      return { result: "merged", commit: receipt.sha as string };
    } catch (e) {
      if (e instanceof GitHubError) {
        if (reserved && isGitHubRefusal(e, [405, 409]))
          this.db.run("DELETE FROM orchestrator_merges WHERE num=? AND sha=?", [num, sha]);
        if (e instanceof GitHubError && e.status === 429)
          return { result: "rate_limited", retryAt: githubRetryAt() };
        if (e.status === 409) return { result: "stale" };
        if (e.status === 405) return { result: "blocked" };
        if (isGitHubRefusal(e)) return { result: "refused" };
      }
      // A lost reply can mean a completed merge. Keep the reservation.
      return { result: "unknown" };
    } finally {
      this.merging.delete(num);
    }
  }

  private async refresh(api: API, row: Row, base: string, current: () => boolean) {
    const { num, sha } = row;
    // Do not churn through a queue of updates while GitHub syncs a new head.
    if (
      this.db
        .query("SELECT 1 FROM orchestrator_refreshes WHERE requested>? LIMIT 1")
        .get(Date.now() - 300000)
    )
      return "refreshing";
    const feedback = await githubFeedback(api, { pr: num, head_sha: sha });
    if (feedbackBlocked(feedback)) return "blocked";
    const [pr, develop] = await Promise.all([api("pulls/" + num), api("branches/develop")]);
    if (
      !writablePR(pr, ownRepo, num, sha) ||
      pr.mergeable !== true ||
      pr.base.sha === base ||
      develop?.commit?.sha !== base ||
      !current()
    )
      return "stale";
    if (
      !this.db.run("INSERT OR IGNORE INTO orchestrator_refreshes VALUES(?,?,?,?)", [
        num,
        sha,
        base,
        Date.now(),
      ]).changes
    )
      return "unknown";
    try {
      await this.refreshPull(num, sha);
      return "updated";
    } catch (err) {
      if (isGitHubRefusal(err, [409])) {
        this.db.run("DELETE FROM orchestrator_refreshes WHERE num=? AND sha=?", [num, sha]);
        return "refused";
      }
      return "unknown";
    }
  }

  async advance(row: Row, authorized: (base?: string) => boolean, scope: Worker["loopScope"]) {
    const { num, sha } = row;
    let checkedBase: string | undefined;
    const current = () => !this.paused() && authorized(checkedBase);
    if (!loopCandidate(row) || !current()) return "skipped";
    const action = this.action(row);
    if (action?.status === "unknown" || row.codexReview === "RUNNING") return "waiting";
    if (action?.status === "sent" && this.controls.elapsed(ownRepo, action.requested!) < 3600000)
      return "waiting";
    if (this.db.query("SELECT 1 FROM orchestrator_merges WHERE num=? AND sha=?").get(num, sha))
      return "unknown";
    const api = this.controls.guard(ownRepo, this.client(num));
    const [source, develop] = await Promise.all([
      inspectSource(api, ownRepo, num, sha),
      api("branches/develop"),
    ]);
    if (!source.item || source.item.conflict || inspectionOnly(source.item) || !current())
      return "blocked";
    const pr = source.pull;
    const base = develop?.commit?.sha;
    checkedBase = base;
    if (
      !oid.test(base) ||
      !oid.test(pr.base?.sha) ||
      !writablePR(pr, ownRepo, num, sha) ||
      pr.head.ref !== source.item.branch ||
      !current()
    )
      return "stale";
    if (source.item.paths.includes("biome.json") && !(await onlyBrowserGlobals(api, base, sha)))
      return "protected";
    const allowed = scope(api, ownRepo, source.item, base, current);
    if (allowed !== "allow") return allowed === "manual" ? "sensitive" : allowed;
    if (pr.base.sha !== base) return this.refresh(api, row, base, current);
    if (action?.status === "ready") return (await this.send(num, sha, current)).result;
    const existing = this.opinion(num, sha, base);
    const canAutoMerge =
      (row.codexReview === "CLEAN" ||
        row.codexReview === "APPROVED" ||
        existing?.verdict === "ok") &&
      row.reviewDecision !== "REVIEW_REQUIRED" &&
      pr.mergeable === true &&
      pr.mergeable_state !== "unknown";
    let ciPassed = false;
    if (canAutoMerge && !this.merging.has(num)) {
      if (githubRetryAt()) return "rate_limited";
      const ci = await orchestratorCI(
        api,
        num,
        sha,
        base,
        pr.head.ref,
        loopFallback(this.db, ownRepo, num, pr.head.ref, sha, base),
      );
      if (ci !== "passed") return ci;
      if (!current()) return "stale";
      ciPassed = true;
    }
    const feedback = await githubFeedback(api, { pr: num, head_sha: sha });
    if (feedbackBlocked(feedback)) return "blocked";
    if (existing && existing.verdict !== "ok") return "inconclusive";
    if (feedback.verdict !== "ok") {
      // A confirmed, unanswered mention or a comment without findings can get
      // a second opinion. Never overrule a rejection, malformed summary or pending review.
      if (
        !(feedback.verdict === "uncertain" && feedback.ids.length) &&
        !(feedback.verdict === undefined && action?.status === "sent")
      )
        return "waiting";
      if (!existing) {
        if (
          this.controls.read().projects?.[ownRepo]?.opinion === "codex" ||
          usesReviewRoutine(ownRepo, this.env)
        ) {
          const { sha256 } = prepareReview(await fromGitHub(api, ownRepo, base, source.item));
          if (!current()) return "stale";
          const { vote, codex } = await routineReview(
            new LoopEffects(this.db),
            api,
            this.env,
            this.request,
            {
              purpose: "opinion",
              repo: ownRepo,
              item: source.item,
              base,
              evidence: sha256 + feedback.digest,
            },
          );
          if (!vote) return "waiting";
          if (!current()) return "stale";
          this.db.run("INSERT OR IGNORE INTO orchestrator_opinions VALUES(?,?,?,?,?,?)", [
            num,
            sha,
            base,
            feedback.digest,
            codex ? "Codex · PC" : "Claude · rutina",
            vote.verdict === "approve" ? "ok" : "uncertain",
          ]);
          return "evaluated";
        }
        if (!loopModelAvailable(ownRepo, this.env)) return "unconfigured";
        if (!loopBudget(this.db).usage().remaining) return "backoff";
        const { evidence } = prepareReview(await fromGitHub(api, ownRepo, base, source.item));
        if (!current()) return "stale";
        if (
          !this.db.run("INSERT OR IGNORE INTO orchestrator_opinions VALUES(?,?,?,?,?,NULL)", [
            num,
            sha,
            base,
            feedback.digest,
            escalationModel(this.env),
          ]).changes
        )
          return "waiting";
        let reply: Awaited<ReturnType<typeof loopOpinion>>;
        try {
          reply = await loopOpinion(
            ownRepo,
            this.env,
            loopBudget(this.db).meter(this.request, ownRepo, "escalation"),
            true,
            {
              instructions: primaryInstructions,
              input: evidence,
              schemaName: "pr_review",
              schema: reviewSchema,
              maxOutputTokens: 8192,
            },
          );
        } catch (error) {
          if (!(error instanceof ModelHTTPError && error.status === 429)) throw error;
          this.db.run(
            "DELETE FROM orchestrator_opinions WHERE num=? AND sha=? AND base=? AND digest=? AND verdict IS NULL",
            [num, sha, base, feedback.digest],
          );
          return "backoff";
        }
        const { verdict } = decision(
          reply.text,
          ["ok", "block", "uncertain"] as const,
          source.item.paths,
        );
        this.db.run("UPDATE orchestrator_opinions SET verdict=? WHERE num=? AND sha=? AND base=?", [
          verdict,
          num,
          sha,
          base,
        ]);
        return "evaluated";
      }
      if (existing.verdict !== "ok" || existing.digest !== feedback.digest) return "blocked";
    }
    if (row.reviewDecision === "REVIEW_REQUIRED" || pr.mergeable === false) return "blocked";
    if (pr.mergeable !== true || pr.mergeable_state === "unknown") return "checking";
    return (
      await this.mergeInternal(
        num,
        sha,
        current,
        { base, branch: pr.head.ref, digest: feedback.digest },
        { feedback, ciPassed },
      )
    ).result;
  }

  async send(num: number, sha: string, authorized: () => boolean) {
    const guard = await this.preflight(num, sha, "review");
    if (!guard.ok) return guard.response;
    if (!authorized() || this.paused()) return { result: "stale" };
    const retryAt = githubRetryAt();
    if (retryAt) return { result: "rate_limited", retryAt };
    const claim = this.db.run(
      "INSERT OR IGNORE INTO orchestrator_reviews(num,sha,requested) VALUES(?,?,?)",
      [num, sha, Date.now()],
    );
    if (!claim.changes) return { result: "stale" };
    try {
      const commentId = await postCodexReview(guard.api, num);
      this.db.run("UPDATE orchestrator_reviews SET comment_id=? WHERE num=? AND sha=?", [
        commentId,
        num,
        sha,
      ]);
      return { result: "sent", commentId };
    } catch (e) {
      // Only a definitive refusal is safe to retry by hand.
      if (isGitHubRefusal(e)) {
        this.db.run("DELETE FROM orchestrator_reviews WHERE num=? AND sha=?", [num, sha]);
        if (e instanceof GitHubError && e.status === 429)
          return { result: "rate_limited", retryAt: githubRetryAt() };
        return { result: "refused" };
      }
      return { result: "unknown" };
    }
  }
}
