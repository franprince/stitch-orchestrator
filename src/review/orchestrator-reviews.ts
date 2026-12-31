import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { inspectSource, writablePR } from "../candidate";
import {
  type API,
  GitHubError,
  githubRetryAt,
  isGitHubRefusal,
  mergeOrchestratorPR,
  orchestratorReviewAPI,
  refreshOrchestratorPR,
} from "../github";
import { ownRepo } from "../loop-api";
import { loopFallback } from "../managed-ci";
import type { Row } from "../metrics";
import { onlyBrowserGlobals, orchestratorCI } from "../orchestrator-ci";
import type { ReviewControls } from "../quota";
import { fromGitHub, oid } from "../review-patch";
import type { Worker } from "../worker";
import { escalationModel, loopModelAvailable, loopOpinion } from "./api";
import { reviewSchema } from "./astra-review";
import { type Revisions, sameChange } from "./carried-approval";
import { usesReviewRoutine } from "./claude";
import { githubFeedback, postCodexReview } from "./github-review";
import { loopBudget } from "./loop-budget";
import { ModelHTTPError } from "./openai-responses";
import { decision, prepareReview, primaryInstructions } from "./primary-review";
import { sessionLabel } from "./providers";
import { LoopEffects } from "./receipts";
import { inspectionOnly } from "./review-model";
import { routineReview } from "./sessions";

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
type PreflightResult =
  { ok: true; api: API } | { ok: false; response: { result: string; retryAt?: number } };

type WritablePROptions = {
  strictMerged?: boolean;
  branch?: string;
  base?: string;
};

function finalizePreflight(
  guard: PreflightResult,
  authorized: () => boolean,
  paused: () => boolean,
): PreflightResult {
  if (!guard.ok) return guard;
  if (!authorized() || paused()) return { ok: false, response: { result: "stale" } };
  const retryAt = githubRetryAt();
  if (retryAt) return { ok: false, response: { result: "rate_limited", retryAt } };
  return guard;
}

async function fetchWithDevelop<T>(api: API, load: () => Promise<T>, includeDevelop = true) {
  if (!includeDevelop) return { data: await load(), developSha: undefined as string | undefined };
  const [data, develop] = await Promise.all([load(), api("branches/develop")]);
  return {
    data,
    developSha: typeof develop?.commit?.sha === "string" ? develop.commit.sha : undefined,
  };
}

function isWritableOrchestratorPR(
  pr: Parameters<typeof writablePR>[0],
  num: number,
  sha: string,
  options?: WritablePROptions,
) {
  if (!writablePR(pr, ownRepo, num, sha, { strictMerged: options?.strictMerged })) return false;
  if (options && "branch" in options && pr.head.ref !== options.branch) return false;
  if (options?.base !== undefined && pr.base?.sha !== options.base) return false;
  return true;
}

function feedbackWait(feedback: Feedback) {
  if (feedback.requested || feedback.verdict === "block" || feedback.summary?.state === "UNKNOWN")
    return "blocked";
  if (feedback.running) return "waiting";
  if (feedback.verdict === "pending") return "review_pending";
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
    CREATE TABLE IF NOT EXISTS orchestrator_running(
      num INTEGER PRIMARY KEY, sha TEXT NOT NULL, observed INTEGER NOT NULL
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
    );
    CREATE TABLE IF NOT EXISTS orchestrator_review_syncs(
      num INTEGER, sha TEXT, base TEXT, reviewed TEXT, same INTEGER NOT NULL,
      PRIMARY KEY(num,sha,base,reviewed)
    )`);
  }

  private async feedback(
    api: API,
    num: number,
    sha: string,
    includeEarlier = false,
    confirmedCommand?: number | null,
  ) {
    const feedback = await githubFeedback(
      api,
      { pr: num, head_sha: sha },
      { includeEarlier, confirmedCommand },
    );
    // REST may see the running bot before the next dashboard sync. This is
    // evidence of activity only, never a dispatch receipt or an approval.
    if (feedback.running)
      this.db.run("INSERT OR REPLACE INTO orchestrator_running VALUES(?,?,?)", [
        num,
        sha,
        Date.now(),
      ]);
    else this.db.run("DELETE FROM orchestrator_running WHERE num=? AND sha=?", [num, sha]);
    return feedback;
  }

  // Commits and trees never change, so store either outcome of the comparison.
  // An API error proves nothing and must not suppress a later comparison.
  private async unchanged(api: API, num: number, revisions: Revisions) {
    const { head: sha, base, reviewed } = revisions;
    const saved = this.db
      .query<{ same: number }, [number, string, string, string]>(
        "SELECT same FROM orchestrator_review_syncs WHERE num=? AND sha=? AND base=? AND reviewed=?",
      )
      .get(num, sha, base, reviewed);
    if (saved) return saved.same === 1;
    const same = await sameChange(api, revisions);
    this.db.run("INSERT OR REPLACE INTO orchestrator_review_syncs VALUES(?,?,?,?,?)", [
      num,
      sha,
      base,
      reviewed,
      same ? 1 : 0,
    ]);
    return same;
  }

  // A synchronization with develop changes the head, not necessarily the PR.
  // Reuse a clean review only for an identical change on the live base. Any
  // feedback or request for the current head takes precedence.
  private async evidence(api: API, num: number, sha: string, base: string, includeEarlier = true) {
    // Only the exact comment we sent follows the local escalation policy.
    // Other commands can arrive independently during CI.
    const receipt = this.db
      .query<{ comment_id: number | null }, [number, string]>(
        "SELECT comment_id FROM orchestrator_reviews WHERE num=? AND sha=?",
      )
      .get(num, sha);
    const live = await this.feedback(api, num, sha, includeEarlier, receipt?.comment_id);
    const source = live.earlier;
    if (
      !source ||
      live.verdict !== undefined ||
      live.requested ||
      receipt ||
      this.db.query("SELECT 1 FROM orchestrator_reviews WHERE num=? AND sha=?").get(num, sha)
    )
      return { ...live, carried: false };
    const { reviewed } = source;
    try {
      if (!(await this.unchanged(api, num, { head: sha, base, reviewed })))
        return { ...live, carried: false };
    } catch (e) {
      // A definitive refusal falls back to a new review. Retry other failures.
      if (isGitHubRefusal(e) && !githubRetryAt()) return { ...live, carried: false };
      throw e;
    }
    return {
      ...live,
      carried: true,
      verdict: "ok" as const,
      digest: createHash("sha256")
        .update(JSON.stringify([live.digest, reviewed, source.digest]))
        .digest("hex"),
    };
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
  ) {
    if (githubRetryAt()) return "rate_limited";
    try {
      const feedback = automatic
        ? await this.evidence(api, num, sha, automatic.base)
        : await this.feedback(api, num, sha);
      const expected = action === "merge" ? "ok" : undefined;
      if (feedback.requested || (automatic && automatic.digest !== feedback.digest)) return "stale";
      if (feedback.verdict !== expected) {
        if (!automatic || action !== "merge") return "stale";
        const opinion = this.opinion(num, sha, automatic.base);
        if (opinion?.digest !== feedback.digest || opinion.verdict !== "ok") return "stale";
      }
      // Re-read the PR last. Neither the dashboard cache nor a review of an
      // earlier revision can authorize a write to the current branch.
      const { data: pr, developSha } = await fetchWithDevelop(
        api,
        () => api("pulls/" + num),
        Boolean(automatic),
      );
      if (
        !isWritableOrchestratorPR(
          pr,
          num,
          sha,
          automatic
            ? { strictMerged: true, base: automatic.base, branch: automatic.branch }
            : { strictMerged: false },
        )
      )
        return "stale";
      if (action === "merge" && (pr.mergeable !== true || pr.mergeable_state !== "clean"))
        return "blocked";
      if (
        automatic &&
        (developSha !== automatic.base ||
          pr.requested_reviewers?.length ||
          pr.requested_teams?.length)
      )
        return "stale";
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
  ): Promise<PreflightResult> {
    const limited = githubRetryAt();
    if (limited) return { ok: false, response: { result: "rate_limited", retryAt: limited } };
    const api = this.controls.guard(ownRepo, this.client(num));
    if (automatic) {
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
    const error = await this.check(api, num, sha, action, automatic);
    if (error === "rate_limited")
      return { ok: false, response: { result: "rate_limited", retryAt: githubRetryAt() } };
    if (error) return { ok: false, response: { result: error } };
    return { ok: true, api };
  }

  async merge(num: number, sha: string, authorized: () => boolean, automatic?: AutomaticMerge) {
    if (this.merging.has(num) || this.paused() || !authorized()) return { result: "stale" };
    const limited = githubRetryAt();
    if (limited) return { result: "rate_limited", retryAt: limited };
    this.merging.add(num);
    let reserved = false;
    try {
      const guard = finalizePreflight(
        await this.preflight(num, sha, "merge", automatic),
        authorized,
        () => this.paused(),
      );
      if (!guard.ok) return guard.response;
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
        if (e.status === 429) return { result: "rate_limited", retryAt: githubRetryAt() };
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

  nextRefreshAt() {
    const last = this.db
      .query<{ requested: number }, []>(
        "SELECT requested FROM orchestrator_refreshes ORDER BY requested DESC LIMIT 1",
      )
      .get();
    return last ? last.requested + 5 * 60_000 : 0;
  }

  private async refresh(api: API, row: Row, base: string, target: string, current: () => boolean) {
    const { num, sha } = row;
    // An existing write for this head may still be in flight. Only a wait
    // before dispatching a different update can safely yield the selection.
    if (this.nextRefreshAt() > Date.now()) {
      if (this.db.query("SELECT 1 FROM orchestrator_refreshes WHERE num=? AND sha=?").get(num, sha))
        return "waiting";
      return "refreshing";
    }
    const feedback = await this.feedback(api, num, sha);
    const wait = feedbackWait(feedback);
    if (wait) return wait;
    const { data: pr, developSha } = await fetchWithDevelop(api, () => api("pulls/" + num));
    if (
      !isWritableOrchestratorPR(pr, num, sha, { base: target }) ||
      pr.mergeable !== true ||
      developSha !== base ||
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

  // Without a scope check, only bring the branch up to date with develop.
  async advance(row: Row, authorized: (base?: string) => boolean, scope?: Worker["loopScope"]) {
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
    const { data: source, developSha: base } = await fetchWithDevelop(api, () =>
      inspectSource(api, ownRepo, num, sha),
    );
    if (!source.item || source.item.conflict || inspectionOnly(source.item) || !current())
      return "blocked";
    const pr = source.pull;
    checkedBase = base;
    if (
      !base ||
      !oid.test(base) ||
      !oid.test(pr.base?.sha) ||
      !isWritableOrchestratorPR(pr, num, sha, { branch: source.item.branch }) ||
      !current()
    )
      return "stale";
    if (source.item.paths.includes("biome.json") && !(await onlyBrowserGlobals(api, base, sha)))
      return "protected";
    if (!scope) {
      // GitHub may already display today's target on a branch that does not contain it.
      if (pr.base.sha === base) {
        const ancestry = await api("compare/" + base + "..." + sha + "?per_page=1");
        if (
          ancestry?.base_commit?.sha !== base ||
          !oid.test(ancestry.merge_base_commit?.sha) ||
          !current()
        )
          return "stale";
        if (ancestry.merge_base_commit.sha === base) return "skipped";
      }
      return this.refresh(api, row, base, pr.base.sha, current);
    }
    const allowed = scope(api, ownRepo, source.item, base, current);
    if (allowed !== "allow") return allowed === "manual" ? "sensitive" : allowed;
    if (pr.base.sha !== base) return this.refresh(api, row, base, pr.base.sha, current);
    const requested = pr.requested_reviewers?.length || pr.requested_teams?.length;
    const feedback = await this.evidence(api, num, sha, base, !row.codexReview && !requested);
    const wait = feedbackWait(feedback);
    if (wait) return wait;
    if (requested) return "review_pending";
    if (action?.status === "ready" && !feedback.carried)
      return (await this.send(num, sha, current)).result;
    const existing = this.opinion(num, sha, base);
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
          this.controls.read().projects?.[ownRepo]?.opinion ||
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
            sessionLabel(!!codex),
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
    if (pr.mergeable === false) return "blocked";
    if (row.reviewDecision === "REVIEW_REQUIRED") return "review_pending";
    if (pr.mergeable !== true || pr.mergeable_state === "unknown") return "checking";
    return (
      await this.merge(num, sha, current, { base, branch: pr.head.ref, digest: feedback.digest })
    ).result;
  }

  async send(num: number, sha: string, authorized: () => boolean) {
    const guard = finalizePreflight(await this.preflight(num, sha, "review"), authorized, () =>
      this.paused(),
    );
    if (!guard.ok) return guard.response;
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
