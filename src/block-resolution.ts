import { changesRequested, eligible } from "./candidate";
import type { Batch, Worker } from "./worker";
import type { Metrics, Row } from "./metrics";
import { reviewTarget } from "./review-requests";
import { rejectionLabel } from "./review-report";

type Pull = Row & { integrated: boolean; batchId?: string };
const observation = "En observación hasta que lo retomes desde el panel.";
const uncertain =
  "Cierre sin confirmar. Revisá el PR en GitHub antes de retomarlo.";

export class BlockResolutions {
  private closing = new Set<string>();

  constructor(
    private worker: Worker,
    private metrics: Metrics,
  ) {}

  action(history: Batch[], row: Pull) {
    const { repo, num, sha } = row;
    if (row.integrated || row.state !== "OPEN") return;
    const last = history.find(
      (b) => b.repo === repo && b.items.some((i) => i.pr === num),
    );
    if (!last) return;
    const batch = last.id;
    const source = last.recovery?.find((r) => r.pr === num);
    if (source?.status === "observing")
      return {
        batch,
        status: this.closing.has(batch + "/" + num) ? "closing" : "observing",
      };
    if (
      row.batchId !== batch ||
      row.draft ||
      row.rejected ||
      row.base !== "develop" ||
      !reviewTarget(history, { repo, num, sha, astraBatch: batch })
    )
      return;
    const request = this.worker.requests.get(row);
    if (request?.error === null)
      return request.astraBatch ? { batch, status: "queued" } : undefined;
    const controls = this.worker.controls;
    const { paused, caps } = controls.read();
    const stopped = controls.stopped(repo);
    const astra =
      stopped || paused || caps[repo] === 0
        ? "Las revisiones del proyecto están en pausa."
        : (row.scope?.reason ?? this.worker.selectors.astraUnavailable(repo));
    return { batch, status: "blocked", astra, stopped, error: request?.error };
  }

  async resolve(
    history: Batch[],
    row: Pull,
    form: URLSearchParams,
    authorized: () => boolean,
  ) {
    const current = this.action(history, row);
    if (!current || current.batch !== form.get("batch") || !authorized())
      return "stale";
    const parent = history.find((b) => b.id === current.batch)!;
    const action = form.get("action");
    const { repo, num: pr, sha } = row;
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
    if (action === "astra") {
      if (form.get("metered") !== "yes") return "invalid";
      if (current.astra) return "stale";
      return this.worker.requests.enqueue({
        repo,
        num: pr,
        sha,
        astraBatch: parent.id,
      })
        ? "queued"
        : "stale";
    }
    if (action === "observe") {
      this.worker.setResolution(parent, {
        pr,
        sha,
        status: "observing",
        reason: observation,
      });
      return "observing";
    }
    if (action !== "discard" || form.get("confirm") !== "close")
      return "invalid";
    if (current.stopped) return "stale";

    // Reserve before the first await. A crash or lost PATCH response must
    // neither resume automatic recovery nor trigger a second close.
    this.worker.setResolution(parent, {
      pr,
      sha,
      status: "observing",
      reason: uncertain,
    });
    const key = parent.id + "/" + pr;
    this.closing.add(key);
    try {
      const api = this.worker.client(repo);
      if (await changesRequested(api, pr)) return "unconfirmed";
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
      )
        return "unconfirmed";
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
          const latest = this.worker.all().find((b) => b.id === parent.id)!;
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
    } catch {
      return "unconfirmed";
    } finally {
      this.closing.delete(key);
    }
  }
}
