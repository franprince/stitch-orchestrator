import { changesRequested, eligible } from "../candidate";
import { GitHubError, githubRetryAt } from "../github";
import type { Metrics, Row } from "../metrics";
import type { Batch, Worker } from "../worker";
import { rejectionLabel } from "./review-report";
import {
  type HistoryIndex,
  type ReviewRequestMap,
  reviewRequestKey,
  reviewTarget,
} from "./review-requests";

type Pull = Row & { integrated: boolean; batchId?: string };

type BlockResolutionContext = {
  historyIndex?: HistoryIndex;
  requests?: ReviewRequestMap;
  controls?: { paused: boolean; caps: Record<string, number> };
  isStopped?: (repo: string) => boolean;
};

const observation = "En observación hasta que lo retomes desde el panel.";
const uncertain = "Cierre sin confirmar. Revisá el PR en GitHub antes de retomarlo.";

export class BlockResolutions {
  private closing = new Set<string>();

  constructor(
    private worker: Worker,
    private metrics: Metrics,
  ) {}

  action(history: Batch[], row: Pull, context?: BlockResolutionContext) {
    const { repo, num, sha } = row;
    if (row.integrated || row.state !== "OPEN") return;
    const prior = context?.historyIndex
      ? (context.historyIndex.byPr.get(`${repo}:${num}`) ?? [])
      : undefined;
    const last = prior
      ? prior[0]
      : history.find((b) => b.repo === repo && b.items.some((i) => i.pr === num));
    const source = last?.recovery?.find((r) => r.pr === num);
    if (last && source?.status === "observing")
      return {
        batch: last.id,
        status: this.closing.has(last.id + "/" + num) ? "closing" : "observing",
      };
    const batch = row.batchId ?? "";
    if (
      (!batch && row.scope?.status !== "inspection") ||
      row.draft ||
      row.rejected ||
      row.base !== "develop" ||
      row.reviewDecision === "CHANGES_REQUESTED"
    )
      return;
    const target = reviewTarget(history, { repo, num, sha, astraBatch: batch }, prior);
    if (!target) return;
    const { reassess } = target;
    if (reassess && row.scope?.status !== (reassess === "inspection" ? "inspection" : "ok")) return;
    const request = context?.requests
      ? context.requests.get(reviewRequestKey(row))
      : this.worker.requests.get(row);
    if (request?.error === null)
      return request.astraBatch === batch ? { batch, status: "queued", reassess } : undefined;
    const controls = this.worker.controls;
    const { paused, caps } = context?.controls ?? controls.read();
    const stopped = context?.isStopped ? context.isStopped(repo) : controls.stopped(repo);
    const astra =
      stopped || paused || caps[repo] === 0
        ? "Las revisiones del proyecto están en pausa."
        : ((reassess ? undefined : row.scope?.reason) ??
          this.worker.selectors.assessmentUnavailable(repo));
    return {
      batch,
      status: reassess ? "manual" : "blocked",
      reassess,
      astra,
      stopped,
      error: request?.error,
    };
  }

  async resolve(history: Batch[], row: Pull, form: URLSearchParams, authorized: () => boolean) {
    const current = this.action(history, row);
    if (!current || current.batch !== form.get("batch") || !authorized()) return "stale";
    const action = form.get("action");
    const { repo, num: pr, sha } = row;
    if (action === "astra" || action === "reevaluate") {
      if (current.status !== (action === "astra" ? "blocked" : "manual")) return "stale";
      if (action === "reevaluate" && row.conflict) return "stale";
      if (form.get("metered") !== "yes") return "invalid";
      if (current.astra) return "stale";
      return this.worker.requests.enqueue({
        repo,
        num: pr,
        sha,
        astraBatch: current.batch,
      })
        ? "queued"
        : "stale";
    }
    const parent = history.find((b) => b.id === current.batch);
    if (!parent) return "stale";
    if (action === "resume") {
      if (current.status !== "observing") return "stale";
      this.worker.setResolution(parent, {
        pr,
        sha,
        status: "waiting",
        reason: "Pendiente de comprobar en GitHub.",
      });
      return "resumed";
    }
    if (current.status !== "blocked") return "stale";
    if (action === "observe") {
      this.worker.setResolution(parent, {
        pr,
        sha,
        status: "observing",
        reason: observation,
      });
      return "observing";
    }
    if (action !== "discard" || form.get("confirm") !== "close") return "invalid";
    if (current.stopped) return "stale";
    const limited = githubRetryAt();
    if (limited) return { result: "rate_limited", retryAt: limited };
    const key = parent.id + "/" + pr;
    if (this.closing.has(key)) return "stale";

    this.closing.add(key);
    let patchStarted = false;
    const reserveObserving = () => {
      const latest = this.worker.findById(parent.id) ?? parent;
      this.worker.setResolution(latest, {
        pr,
        sha,
        status: "observing",
        reason: uncertain,
      });
    };
    try {
      const api = this.worker.client(repo);
      if (await changesRequested(api, pr)) {
        reserveObserving();
        return "unconfirmed";
      }
      const path = "pulls/" + pr;
      const p = await api(path);
      if (
        p.number !== pr ||
        !eligible(p, repo, sha) ||
        p.merged !== false ||
        p.auto_merge ||
        p.labels?.some(rejectionLabel) ||
        this.worker.controls.stopped(repo) ||
        !authorized()
      ) {
        reserveObserving();
        return "unconfirmed";
      }
      const retryAt = githubRetryAt();
      if (retryAt) return { result: "rate_limited", retryAt };
      // Reserve before PATCH. A crash or lost PATCH response must
      // neither resume automatic recovery nor trigger a second close.
      reserveObserving();
      patchStarted = true;
      const closed = await api(path, "PATCH", { state: "closed" });
      if (
        closed.number !== pr ||
        closed.state !== "closed" ||
        closed.head?.sha !== sha ||
        closed.merged !== false
      )
        return "unconfirmed";
      this.worker.q.db
        .transaction(() => {
          const latest = this.worker.findById(parent.id)!;
          this.worker.setResolution(latest, {
            pr,
            sha,
            status: "discarded",
            reason: "Cerrado en GitHub sin integrar.",
          });
          this.metrics.markClosed(row);
        })
        .immediate();
      return "discarded";
    } catch (e) {
      if (!patchStarted && ((e instanceof GitHubError && e.status === 429) || githubRetryAt()))
        return { result: "rate_limited", retryAt: githubRetryAt() };
      if (!patchStarted) reserveObserving();
      return "unconfirmed";
    } finally {
      this.closing.delete(key);
    }
  }
}
