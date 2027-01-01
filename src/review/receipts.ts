import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isGitHubRefusal } from "../github";
import { Refused } from "../loop-api";
import { type LoopRole, projectPolicies } from "../quota";
import { hasTable } from "../schema";
import { DEFAULT_STITCH_BACKOFF_MS, recordStitchBackoff } from "../stitch";
import { usesReviewRoutine } from "./claude";
import { loopBudget } from "./loop-budget";
import { ModelHTTPError } from "./openai-responses";
import { providerFor, receiptProvider } from "./providers";
import { isRejected, routineLimited } from "./routine";

export const fingerprint = (...values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
export const reviewSlots = { project: 1, worker: 12 };
const hour = 3600_000;
// The PC and every dashboard reader use the same exclusive lower bound.
export const pcOfferCutoff = (now = Date.now()) => now - 5 * 60000;
// Invalidate cached dashboard rows at the lease boundary even if neither
// process touched SQLite during those five minutes.
export function firstPendingOffer(db: Database, now: number) {
  if (!hasTable(db, "loop_effects")) return;
  return db
    .query<{ created: number | null }, [number]>(`SELECT min(created) created FROM loop_effects
    WHERE kind='routine-review' AND state='retry' AND json_extract(result,'$.provider')='codex' AND created>?`)
    .get(pcOfferCutoff(now))?.created;
}
const routineClaims = `kind IN ('routine-review','routine-scope','routine-opinion','routine-selection','routine-dependency')
  AND state IN ('sent','unknown') AND json_extract(result,'$.provider') IS NOT 'codex'`;
type Activity = {
  repo: string;
  total: number;
  recent: number;
  selections: number;
  reviews: number;
  refreshes: number;
  unknown: number;
};
export function routineActivity(db: Database, now = Date.now()) {
  if (!hasTable(db, "loop_effects")) return new Map<string, Activity>();
  const rows = db
    .query<Activity, [number, number]>(`
    SELECT repo,count(*) total,count(*) FILTER (WHERE created>?) recent,
      count(*) FILTER (WHERE kind='routine-selection') selections,
      count(*) FILTER (WHERE kind='routine-review') reviews,
      count(*) FILTER (WHERE json_extract(result,'$.refreshBase') IS NOT NULL) refreshes,
      count(*) FILTER (WHERE state='unknown') AS unknown
    FROM loop_effects WHERE ${routineClaims} AND created>? GROUP BY repo`)
    .all(now - 600000, now - 5 * hour);
  return new Map(rows.map((row) => [row.repo, row]));
}
type Receipt = {
  state: "sent" | "unknown" | "retry" | "refused";
  result: string | null;
  created: number;
  attempts: number;
  retry_at: number;
};
export const delay = (attempts: number) =>
  Math.min(60, 5 * 2 ** Math.min(4, attempts - 1)) * 60_000;
export const nextRetryAt = (receipt: Pick<Receipt, "created" | "attempts" | "retry_at">) =>
  Math.max(receipt.created + delay(receipt.attempts), receipt.retry_at ?? 0);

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
export function loopRole(kind: string): LoopRole | undefined {
  if (kind === "routine-selection") return "selection";
  if (kind === "routine-opinion") return "opinion";
  if (kind === "routine-review" || kind === "routine-scope" || kind === "review") return "reviewer";
}

export class LoopEffects {
  provider(repo: string, role: LoopRole) {
    return providerFor(projectPolicies(this.db)[repo], role);
  }
  usesSession(repo: string, role: LoopRole, env: Record<string, string | undefined>) {
    return !!projectPolicies(this.db)[repo]?.[role] || usesReviewRoutine(repo, env);
  }
  readonly budget;
  constructor(
    private db: Database,
    readonly reserve?: (repo: string, flow: "task" | "loop") => (() => void) | undefined,
  ) {
    this.budget = loopBudget(db);
    db.run(`CREATE TABLE IF NOT EXISTS loop_effects(
      id TEXT PRIMARY KEY,repo TEXT NOT NULL,kind TEXT NOT NULL,subject TEXT NOT NULL,
      created INTEGER NOT NULL,attempts INTEGER NOT NULL,state TEXT NOT NULL,result TEXT
    );CREATE INDEX IF NOT EXISTS loop_effects_subject ON loop_effects(repo,kind,subject,created);
    CREATE INDEX IF NOT EXISTS loop_effects_kind_created ON loop_effects(kind,created);
    CREATE INDEX IF NOT EXISTS idx_loop_effects_repo_kind_created ON loop_effects(repo,kind,created);
    CREATE INDEX IF NOT EXISTS idx_loop_effects_active_created ON loop_effects(created)
      WHERE state IN ('sent','unknown');
    CREATE INDEX IF NOT EXISTS idx_loop_effects_codex_retry ON loop_effects(state,created)
      WHERE state='retry' AND json_extract(result,'$.provider')='codex';
    CREATE TABLE IF NOT EXISTS loop_effect_retries(id TEXT PRIMARY KEY,retry_at INTEGER NOT NULL)`);
  }
  // A new group or a fallback request makes work visible to another timer.
  // Release as soon as the durable record takes over.
  commit(repo: string, write: () => boolean) {
    const release = this.reserve?.(repo, "loop");
    if (this.reserve && !release) return false;
    try {
      return write();
    } finally {
      release?.();
    }
  }
  receipt(repo: string, kind: string, subject: string, revision: string) {
    return this.db
      .query<Receipt, [string]>(
        `SELECT e.state,e.result,e.created,e.attempts,coalesce(r.retry_at,0) AS retry_at
         FROM loop_effects e LEFT JOIN loop_effect_retries r ON r.id=e.id WHERE e.id=?`,
      )
      .get(fingerprint(repo, kind, subject, revision));
  }
  // Preserve the confirmed Claude receipt. Only the PC can take this second,
  // revision-bound offer, even if the operator later switches back to Claude.
  timeoutReview(
    repo: string,
    subject: string,
    revision: string,
    offer?: string,
    expected?: string,
  ) {
    const kind = "routine-review";
    const transfer = fingerprint("codex-timeout", revision);
    const read = () => this.receipt(repo, kind, subject, transfer);
    const existing = read();
    if (!offer || (!expected && existing?.state !== "retry")) return existing;
    return this.db
      .transaction(() => {
        const current = read();
        if (!this.provider(repo, "reviewer").local) return current;
        const now = Date.now();
        const id = fingerprint(repo, kind, subject, transfer);
        if (current) {
          if (current.state === "retry" && current.created <= pcOfferCutoff(now)) {
            this.db.run("UPDATE loop_effects SET created=?,result=? WHERE id=? AND state='retry'", [
              now,
              offer,
              id,
            ]);
            return read();
          }
          return current;
        }
        const prior = this.receipt(repo, kind, subject, revision);
        if (
          !expected ||
          prior?.state !== "sent" ||
          prior.result !== expected ||
          now - prior.created < hour
        )
          return;
        this.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'retry',?)", [
          id,
          repo,
          kind,
          subject,
          now,
          offer,
        ]);
        return read();
      })
      .immediate();
  }
  latest(repo: string, kind: string, subject: string) {
    return this.db
      .query<Receipt, [string, string, string]>(
        `SELECT e.state,e.result,e.created,e.attempts,coalesce(r.retry_at,0) AS retry_at
         FROM loop_effects e LEFT JOIN loop_effect_retries r ON r.id=e.id
         WHERE e.repo=? AND e.kind=? AND e.subject=? ORDER BY e.created DESC,e.rowid DESC LIMIT 1`,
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
  recentReviews(repo: string, includePCResults = false, prs?: Iterable<number>) {
    const approved =
      "json_extract(e.result,'$.vote.verdict')='approve' AND json_extract(e.result,'$.failed') IS NULL";
    const select = `SELECT json_extract(e.result,'$.pr') pr,json_extract(e.result,'$.sha') sha,
          json_extract(e.result,'$.base') base, e.id receipt, json_extract(e.result,'$.id') id, e.created,
          json_extract(e.result,'$.provider') IS 'codex' pcResult,
          ${approved} approved,
          (json_extract(e.result,'$.provider') IS NOT 'codex' AND json_extract(e.result,'$.vote') IS NULL AND json_extract(e.result,'$.empty') IS NULL) pending`;
    const pcResult = `json_extract(e.result,'$.purpose')='review'
            AND json_extract(e.result,'$.autonomous')=1 AND json_extract(e.result,'$.claim') IS NOT NULL
            AND json_extract(e.result,'$.failed') IS NULL
            AND json_extract(e.result,'$.vote.verdict') IN ('approve','repair')`;
    type RecentReview = {
      pr: number;
      sha: string;
      base: string | null;
      receipt: string;
      id: string | null;
      created: number;
      pending: number;
      approved: number;
      pcResult: number;
    };
    const cutoff = Date.now() - hour;
    if (prs !== undefined) {
      const unique = [...new Set(prs)];
      if (!unique.length) return [] as RecentReview[];
      return this.db
        .query<RecentReview, [string, string, number, number]>(
          `${select}
        FROM json_each(?1) p
        JOIN loop_effects e ON e.rowid=(SELECT rowid FROM loop_effects
          WHERE repo=?2 AND kind='routine-review' AND subject=?2||'/'||p.value
          ORDER BY created DESC,rowid DESC LIMIT 1)
        WHERE e.state='sent'
          AND (e.created>?3 OR (?4=1 AND ${approved}))
          AND (json_extract(e.result,'$.provider') IS NOT 'codex' OR (?4=1 AND ${pcResult}))
        ORDER BY e.created,e.rowid`,
        )
        .all(JSON.stringify(unique), repo, cutoff, Number(includePCResults));
    }
    if (!includePCResults) {
      return this.db
        .query<RecentReview, [string, number]>(
          `${select}
        FROM loop_effects e
        WHERE e.repo=? AND e.kind='routine-review' AND e.created>? AND e.state='sent'
          AND json_extract(e.result,'$.provider') IS NOT 'codex'
          AND e.rowid=(SELECT rowid FROM loop_effects
            WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
            ORDER BY created DESC,rowid DESC LIMIT 1)
        ORDER BY e.created,e.rowid`,
        )
        .all(repo, cutoff);
    }
    return this.db
      .query<RecentReview, [string, number]>(
        `${select}
        FROM loop_effects e
        WHERE e.repo=? AND e.kind='routine-review' AND e.state='sent'
          AND (e.created>? OR (${approved}))
          AND (json_extract(e.result,'$.provider') IS NOT 'codex' OR (${pcResult}))
          AND e.rowid=(SELECT rowid FROM loop_effects
            WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
            ORDER BY created DESC,rowid DESC LIMIT 1)
        ORDER BY e.created,e.rowid`,
      )
      .all(repo, cutoff);
  }

  // Only an unclaimed offer or a completed approval can yield to a new
  // base during an independent read-only pass. Never displace a live claim.
  resumableReview(repo: string, pr: number, sha: string) {
    const receipt = this.latest(repo, "routine-review", repo + "/" + pr);
    if (!receipt?.result) return;
    const task = JSON.parse(receipt.result);
    if (
      task?.provider !== "codex" ||
      task.purpose !== "review" ||
      task.autonomous !== true ||
      task.pr !== pr ||
      task.sha !== sha ||
      task.failed ||
      typeof task.base !== "string" ||
      !/^[a-f0-9]{40}$/.test(task.base)
    )
      return;
    const queued = receipt.state === "retry" && !task.claim && !task.vote;
    if (queued || (receipt.state === "sent" && task.claim && task.vote?.verdict === "approve"))
      return { base: task.base as string, created: receipt.created, queued };
  }

  codexState(repo: string, pr: number, sha: string) {
    const receipt = this.latest(repo, "routine-review", repo + "/" + pr);
    if (!receipt?.result) return;
    const task = JSON.parse(receipt.result);
    if (task.provider !== "codex" || task.sha !== sha) return;
    if (task.vote)
      return receipt.state === "sent" && task.claim ? ("codex-result" as const) : undefined;
    if (receipt.state === "retry")
      return receipt.created > pcOfferCutoff()
        ? ("codex-queued" as const)
        : ("codex-expired" as const);
    return task.failed || Date.now() - receipt.created >= hour
      ? ("codex-unknown" as const)
      : ("codex-running" as const);
  }

  // Count unconfirmed claims as occupied. Read and reserve under the same
  // SQLite write lock, including while a previous worker is draining.
  routineDelay(
    repo: string,
    subject: string,
    now: number,
    skipSlots = false,
    trigger?: string,
    policy = projectPolicies(this.db)[repo] ?? null,
  ) {
    const cap = policy?.claudeLimit;
    if (cap !== undefined) {
      const used = this.db
        .query<{ n: number }, [string, number]>(
          `SELECT count(*) n FROM loop_effects WHERE repo=? AND created>? AND ${routineClaims}`,
        )
        .get(repo, now - 5 * hour)!.n;
      if (used >= cap)
        return {
          limited: false,
          note: "Se alcanzó el límite local de rutinas de Claude de este proyecto en 5 h.",
        };
    }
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
        WHERE ${routineClaims} AND created>?3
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
    return this.confirmById(fingerprint(repo, kind, subject, revision), prior, result);
  }

  confirmById(id: string, prior: string, result: string) {
    return (
      this.db.run("UPDATE loop_effects SET result=? WHERE id=? AND state='sent' AND result=?", [
        result,
        id,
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
    routine?: { trigger: string; codexOffer?: string; pcOnly?: boolean },
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) return { state: "aborted" as const, result: null };
    const id = fingerprint(repo, kind, subject, revision);
    const now = Date.now();
    const read = this.db.query<Receipt, [string]>(
      `SELECT e.state,e.result,e.created,e.attempts,coalesce(r.retry_at,0) AS retry_at
       FROM loop_effects e LEFT JOIN loop_effect_retries r ON r.id=e.id WHERE e.id=?`,
    );
    const prior = read.get(id);
    if (prior) {
      if (prior.state !== "retry") return prior;
      // A verified, unclaimed PC offer is not a failed provider call. Renew
      // its lease even when earlier provider attempts have a longer backoff.
      if (now < nextRetryAt(prior)) {
        if (
          !routine?.codexOffer ||
          prior.created > pcOfferCutoff(now) ||
          !prior.result ||
          kind !== "routine-review" ||
          JSON.parse(prior.result)?.provider !== "codex" ||
          !this.provider(repo, "reviewer").local
        )
          return prior;
      }
    }
    const claim = () => {
      const res = this.db.run(
        `INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'unknown',NULL)
      ON CONFLICT(id) DO UPDATE SET state='unknown',attempts=attempts+1,created=excluded.created,result=NULL
      WHERE state='retry' AND created=?`,
        [id, repo, kind, subject, now, prior?.created ?? -1],
      );
      if (res.changes) this.db.run("DELETE FROM loop_effect_retries WHERE id=?", [id]);
      return res;
    };
    // The same write-ahead receipt arbitrates both providers, including
    // when an operator changes the preference during a running review.
    const offer = (limited: boolean) =>
      this.db.run("UPDATE loop_effects SET state='retry',result=? WHERE id=? AND state='unknown'", [
        limited ? (routine?.codexOffer ?? null) : null,
        id,
      ]);
    // Reading a receipt or publishing a PC offer never starts a provider.
    // Admit only outbound work, before writing its unknown receipt.
    let release: (() => void) | undefined;
    const dispatch = () => {
      if (this.reserve && kind !== "routine-proof" && kind !== "split-repair") {
        const maintenance = ["assess", "generate", "archive", "resolve", "dismiss"].includes(kind);
        release = this.reserve(repo, maintenance ? "task" : "loop");
        if (!release) return { note: "Esperando el turno del proyecto." };
      }
      return claim();
    };
    try {
      const claimed = routine
        ? this.db
            .transaction(() => {
              const policy = projectPolicies(this.db)[repo] ?? null;
              const role = loopRole(kind);
              if (
                (routine.pcOnly || (prior && now < nextRetryAt(prior))) &&
                (!role || !providerFor(policy, role).local || kind !== "routine-review")
              )
                return { limited: false, note: "Esperando el turno del proyecto." };
              if (role && providerFor(policy, role).local) {
                if (!routine.codexOffer)
                  return {
                    limited: false,
                    note: "No se pudo preparar una revisión segura para Codex en la PC.",
                  };
                // Keep an unclaimed offer fresh without increasing the retry
                // delay. Never overwrite a claim taken by the PC.
                if (prior?.result) {
                  this.db.run(
                    "UPDATE loop_effects SET created=?,result=? WHERE id=? AND state='retry' AND created=? AND result=?",
                    [now, routine.codexOffer, id, prior.created, prior.result],
                  );
                } else if (claim().changes) offer(true);
                return { changes: 0 };
              }
              // Tasks without a PR normally use the direct API, outside routine quotas.
              if (kind === "review") return dispatch();
              // The preference may have changed since the offer was built.
              if (!routine.trigger)
                return { limited: false, note: "Configuración de revisión incompleta." };
              const wait = this.routineDelay(
                repo,
                subject,
                now,
                kind !== "routine-review" && kind !== "routine-dependency",
                routine.trigger,
                policy,
              );
              if (!wait) return dispatch();
              if (!wait.limited || !routine.codexOffer || role !== "reviewer") return wait;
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
        : dispatch();
      if (!("changes" in claimed))
        return { state: "deferred" as const, result: null, note: claimed.note };
      const isRoutine = Boolean(routine && kind !== "review");
      if (claimed.changes) {
        try {
          const result = await run();
          this.db.run("UPDATE loop_effects SET state='sent',result=? WHERE id=?", [
            result ?? null,
            id,
          ]);
          this.db.run("DELETE FROM loop_effect_retries WHERE id=?", [id]);
        } catch (error) {
          // Routine triggers only check cancellation before sending; once claimed,
          // an in-flight independent AbortError must preserve the unknown receipt.
          if (!isRoutine && isAbortError(error, signal)) {
            if (prior) {
              this.db.run(
                "UPDATE loop_effects SET state=?,result=?,created=?,attempts=? WHERE id=? AND state='unknown'",
                [prior.state, prior.result, prior.created, prior.attempts, id],
              );
              if (prior.retry_at > 0) {
                this.db.run("INSERT OR REPLACE INTO loop_effect_retries(id,retry_at) VALUES(?,?)", [
                  id,
                  prior.retry_at,
                ]);
              }
            } else {
              this.db.run("DELETE FROM loop_effects WHERE id=? AND state='unknown'", [id]);
            }
            return { state: "aborted" as const, result: null };
          }
          if (error instanceof Refused && error.status !== 429) {
            this.db.run(
              "UPDATE loop_effects SET state='refused',result=? WHERE id=? AND state='unknown'",
              [JSON.stringify({ status: error.status ?? null }), id],
            );
            this.db.run("DELETE FROM loop_effect_retries WHERE id=?", [id]);
          } else if (error instanceof Refused && error.status === 429) {
            const responseNow = error.receivedAt ?? Date.now();
            const retryMs = error.retryAfterMs ?? DEFAULT_STITCH_BACKOFF_MS;
            recordStitchBackoff(this.db, responseNow, retryMs);
            this.db.run(
              "UPDATE loop_effects SET state='retry',result=NULL WHERE id=? AND state='unknown'",
              [id],
            );
            if (error.retryAfterMs !== undefined) {
              this.db.run("INSERT OR REPLACE INTO loop_effect_retries(id,retry_at) VALUES(?,?)", [
                id,
                responseNow + error.retryAfterMs,
              ]);
            } else {
              this.db.run("DELETE FROM loop_effect_retries WHERE id=?", [id]);
            }
          } else if (
            isRejected(error) ||
            isGitHubRefusal(error, [405, 409]) ||
            (error instanceof ModelHTTPError && [401, 403, 429].includes(error.status))
          )
            offer(loopRole(kind) === "reviewer" && routineLimited(error));
          console.warn("Loop operation", repo, kind, read.get(id)?.state);
        }
      }
      return read.get(id)!;
    } finally {
      release?.();
    }
  }
}

// Historical labels come from the submitted reviews, even after a settings
// change. A mixed selection cannot be attributed to a single provider.
export function selectionReviewer(
  db: Database,
  repo: string,
  base: string,
  items: { pr: number; head_sha: string }[],
) {
  if (!hasTable(db, "loop_effects")) return;
  const query = db.query<{ result: string }, [string, string]>(
    "SELECT result FROM loop_effects WHERE repo=? AND kind='routine-review' AND subject=? AND state='sent' AND json_valid(result) ORDER BY created DESC,rowid DESC LIMIT 1",
  );
  const reviewers = new Set(
    items.map(({ pr, head_sha }) => {
      const row = query.get(repo, repo + "/" + pr);
      if (!row) return undefined;
      const data = JSON.parse(row.result);
      if (
        data?.pr === pr &&
        data.sha === head_sha &&
        data.base === base &&
        data.vote?.verdict === "approve"
      )
        return receiptProvider(data.provider);
      return undefined;
    }),
  );
  if (reviewers.size === 1) return [...reviewers][0];
}
