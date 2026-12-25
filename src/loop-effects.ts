import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isGitHubRefusal } from "./github";
import { Refused } from "./loop-api";
import { loopBudget } from "./loop-budget";
import { ModelHTTPError } from "./openai-responses";
import { isRejected, routineLimited } from "./routine";

export const fingerprint = (...values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
export const reviewSlots = { project: 4, worker: 12 };
const hour = 3600_000;
type Receipt = {
  state: "sent" | "unknown" | "retry";
  result: string | null;
  created: number;
  attempts: number;
};
export const delay = (attempts: number) =>
  Math.min(60, 5 * 2 ** Math.min(4, attempts - 1)) * 60_000;

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false;
  if (error === signal.reason) return true;
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}

// Remote effects and paid verdicts use a write-ahead receipt. Only an
// explicit refusal permits another send. Reads may prove completion after
// a crash without ever replaying an ambiguous write.
export class LoopEffects {
  readonly budget;
  constructor(private db: Database) {
    this.budget = loopBudget(db);
    db.run(`CREATE TABLE IF NOT EXISTS loop_effects(
      id TEXT PRIMARY KEY,repo TEXT NOT NULL,kind TEXT NOT NULL,subject TEXT NOT NULL,
      created INTEGER NOT NULL,attempts INTEGER NOT NULL,state TEXT NOT NULL,result TEXT
    );CREATE INDEX IF NOT EXISTS loop_effects_subject ON loop_effects(repo,kind,subject,created);
    CREATE INDEX IF NOT EXISTS loop_effects_kind_created ON loop_effects(kind,created)`);
  }
  receipt(repo: string, kind: string, subject: string, revision: string) {
    return this.db
      .query<Receipt, [string]>("SELECT state,result,created,attempts FROM loop_effects WHERE id=?")
      .get(fingerprint(repo, kind, subject, revision));
  }
  latest(repo: string, kind: string, subject: string) {
    return this.db
      .query<Receipt, [string, string, string]>(
        "SELECT state,result,created,attempts FROM loop_effects WHERE repo=? AND kind=? AND subject=? ORDER BY created DESC,rowid DESC LIMIT 1",
      )
      .get(repo, kind, subject);
  }
  // Give the first renewed review a chance to finish before spending on
  // another PR at the same tip. A lost answer cannot hold its siblings
  // beyond the normal first retry interval. Its own receipt stays reserved.
  pendingRefresh(repo: string, base: string) {
    return !!this.db
      .query(
        `SELECT 1 FROM loop_effects WHERE kind='routine-review' AND repo=? AND created>?
       AND state IN ('sent','retry') AND json_extract(result,'$.refreshBase')=?
       AND json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.empty') IS NULL
       AND json_extract(result,'$.failed') IS NULL LIMIT 1`,
      )
      .get(repo, Date.now() - delay(1), base);
  }
  recentReviews(repo: string) {
    return this.db
      .query<
        { pr: number; sha: string; id: string; created: number; pending: number },
        [string, number]
      >(
        `SELECT json_extract(result,'$.pr') pr,json_extract(result,'$.sha') sha,
          json_extract(result,'$.id') id, created,
          (json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.empty') IS NULL) pending
        FROM loop_effects e
        WHERE repo=? AND kind='routine-review' AND created>? AND state='sent'
          AND json_extract(result,'$.provider') IS NOT 'codex'
          AND e.rowid=(SELECT rowid FROM loop_effects
            WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
            ORDER BY created DESC,rowid DESC LIMIT 1)
        ORDER BY created,rowid`,
      )
      .all(repo, Date.now() - hour);
  }

  codexState(repo: string, pr: number, sha: string) {
    const receipt = this.latest(repo, "routine-review", repo + "/" + pr);
    if (!receipt?.result) return;
    const task = JSON.parse(receipt.result);
    if (task.provider !== "codex" || task.sha !== sha || task.vote) return;
    if (receipt.state === "retry") return "codex-queued" as const;
    return task.failed || Date.now() - receipt.created >= hour
      ? ("codex-unknown" as const)
      : ("codex-running" as const);
  }

  // Count unconfirmed claims as occupied. Read and reserve under the same
  // SQLite write lock, including while a previous worker is draining.
  routineDelay(repo: string, subject: string, now: number, skipSlots = false, trigger?: string) {
    const retryAt = this.budget.routineRetryAt(trigger, now);
    if (retryAt)
      return {
        limited: true,
        retryAt,
        note: "Cupo de Claude agotado hasta " + new Date(retryAt).toUTCString() + ".",
      };
    const counts = this.db
      .query<
        { total: number; local: number; busy: number; active: number },
        [string, string, number]
      >(
        `WITH recent AS (
        SELECT repo,kind IN ('routine-review','routine-dependency') AND subject!=?2 AND
          e.rowid=(SELECT rowid FROM loop_effects
            WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
            ORDER BY created DESC,rowid DESC LIMIT 1)
          AND (state='unknown' OR
          (json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.empty') IS NULL)) running
        FROM loop_effects e
        WHERE kind IN ('routine-review','routine-scope','routine-opinion','routine-selection','routine-dependency')
          AND state IN ('sent','unknown') AND created>?3
          AND json_extract(result,'$.provider') IS NOT 'codex'
      ) SELECT count(*) total,count(*) FILTER (WHERE repo=?1) local,
        count(*) FILTER (WHERE running) busy,
        count(*) FILTER (WHERE running AND repo=?1) active FROM recent`,
      )
      .get(repo, subject, now - hour)!;
    // Claude enforces these hourly trigger limits across all clients.
    if (counts.total >= 100 || counts.local >= 30)
      return {
        limited: true,
        note: "Se espera la renovación del cupo horario de rutinas de Claude.",
      };
    if (!skipSlots && (counts.busy >= reviewSlots.worker || counts.active >= reviewSlots.project))
      return { limited: false, note: "Se espera un turno de revisión con Claude." };
  }

  // Pin the first verified answer. A mutable result ref must never replace it.
  confirm(
    repo: string,
    kind: string,
    subject: string,
    revision: string,
    prior: string,
    result: string,
  ) {
    return (
      this.db.run("UPDATE loop_effects SET result=? WHERE id=? AND state='sent' AND result=?", [
        result,
        fingerprint(repo, kind, subject, revision),
        prior,
      ]).changes === 1
    );
  }

  async once(
    repo: string,
    kind: string,
    subject: string,
    revision: string,
    run: () => Promise<string> | Promise<void>,
    routine?: { trigger: string; codexOffer?: string },
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) return { state: "aborted" as const, result: null };
    const id = fingerprint(repo, kind, subject, revision);
    const now = Date.now();
    const read = this.db.query<Receipt, [string]>(
      "SELECT state,result,created,attempts FROM loop_effects WHERE id=?",
    );
    const prior = read.get(id);
    if (prior && (prior.state !== "retry" || now < prior.created + delay(prior.attempts)))
      return prior;
    const claim = () =>
      this.db.run(
        `INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'unknown',NULL)
      ON CONFLICT(id) DO UPDATE SET state='unknown',attempts=attempts+1,created=excluded.created,result=NULL
      WHERE state='retry' AND created=?`,
        [id, repo, kind, subject, now, prior?.created ?? -1],
      );
    // Only an explicit quota refusal or a full hourly window can transfer
    // an unsent request. The original receipt arbitrates both providers.
    const offer = (limited: boolean) =>
      this.db.run("UPDATE loop_effects SET state='retry',result=? WHERE id=? AND state='unknown'", [
        limited ? (routine?.codexOffer ?? null) : null,
        id,
      ]);
    const claimed = routine
      ? this.db
          .transaction(() => {
            const wait = this.routineDelay(
              repo,
              subject,
              now,
              kind !== "routine-review" && kind !== "routine-dependency",
              routine.trigger,
            );
            if (!wait) return claim();
            if (!wait.limited || !routine.codexOffer) return wait;
            // Renew an unclaimed PC offer after its five-minute lease without
            // counting an attempt or moving Claude's retry past the reset.
            if (wait.retryAt && prior?.result) {
              this.db.run(
                "UPDATE loop_effects SET created=? WHERE id=? AND state='retry' AND created=?",
                [Math.min(now, wait.retryAt - delay(prior.attempts)), id, prior.created],
              );
              return { changes: 0 };
            }
            if (claim().changes) offer(true);
            return { changes: 0 };
          })
          .immediate()
      : claim();
    if ("note" in claimed) return { state: "deferred" as const, result: null, note: claimed.note };
    if (claimed.changes) {
      try {
        const result = await run();
        this.db.run("UPDATE loop_effects SET state='sent',result=? WHERE id=?", [
          result ?? null,
          id,
        ]);
      } catch (error) {
        if (isAbortError(error, signal)) {
          if (prior) {
            this.db.run(
              "UPDATE loop_effects SET state=?,result=?,created=?,attempts=? WHERE id=? AND state='unknown'",
              [prior.state, prior.result, prior.created, prior.attempts, id],
            );
          } else {
            this.db.run("DELETE FROM loop_effects WHERE id=? AND state='unknown'", [id]);
          }
          return { state: "aborted" as const, result: null };
        }
        if (
          error instanceof Refused ||
          isRejected(error) ||
          isGitHubRefusal(error, [405, 409]) ||
          (error instanceof ModelHTTPError && [401, 403, 429].includes(error.status))
        )
          offer(routineLimited(error));
        console.warn("Loop operation", repo, kind, read.get(id)?.state);
      }
    }
    return read.get(id)!;
  }
}
