import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isGitHubRefusal } from "./github";
import { Refused } from "./loop-api";
import { ModelHTTPError } from "./openai-responses";
import { isRejected } from "./routine";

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

// Remote effects and paid verdicts use a write-ahead receipt. Only an
// explicit refusal permits another send. Reads may prove completion after
// a crash without ever replaying an ambiguous write.
export class LoopEffects {
  constructor(private db: Database) {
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
          AND e.rowid=(SELECT rowid FROM loop_effects
            WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
            ORDER BY created DESC,rowid DESC LIMIT 1)
        ORDER BY created,rowid`,
      )
      .all(repo, Date.now() - hour);
  }

  // Count unconfirmed claims as occupied. Read and reserve under the same
  // SQLite write lock, including while a previous worker is draining.
  routineDelay(repo: string, subject: string, now: number, selection = false) {
    const counts = this.db
      .query<
        { total: number; local: number; busy: number; active: number },
        [string, string, number]
      >(
        `WITH recent AS (
        SELECT repo,kind='routine-review' AND subject!=?2 AND
          e.rowid=(SELECT rowid FROM loop_effects
            WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
            ORDER BY created DESC,rowid DESC LIMIT 1)
          AND (state='unknown' OR
          (json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.empty') IS NULL)) running
        FROM loop_effects e
        WHERE kind IN ('routine-review','routine-scope','routine-opinion','routine-selection')
          AND state IN ('sent','unknown') AND created>?3
      ) SELECT count(*) total,count(*) FILTER (WHERE repo=?1) local,
        count(*) FILTER (WHERE running) busy,
        count(*) FILTER (WHERE running AND repo=?1) active FROM recent`,
      )
      .get(repo, subject, now - hour)!;
    // Claude enforces these hourly trigger limits across all clients.
    if (counts.total >= 100 || counts.local >= 30)
      return "Se espera la renovación del cupo horario de rutinas de Claude.";
    if (!selection && (counts.busy >= reviewSlots.worker || counts.active >= reviewSlots.project))
      return "Se espera un turno de revisión con Claude.";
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
  ) {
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
      ON CONFLICT(id) DO UPDATE SET state='unknown',attempts=attempts+1,created=excluded.created
      WHERE state='retry' AND created=?`,
        [id, repo, kind, subject, now, prior?.created ?? -1],
      );
    const claimed =
      kind === "routine-review" || kind === "routine-selection"
        ? this.db
            .transaction(() => {
              const note = this.routineDelay(repo, subject, now, kind === "routine-selection");
              return note ? { note } : claim();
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
        if (
          error instanceof Refused ||
          isRejected(error) ||
          isGitHubRefusal(error, [405, 409]) ||
          (error instanceof ModelHTTPError && [401, 403, 429].includes(error.status))
        )
          this.db.run("UPDATE loop_effects SET state='retry' WHERE id=?", [id]);
        console.warn("Loop operation", repo, kind, read.get(id)?.state);
      }
    }
    return read.get(id)!;
  }
}
