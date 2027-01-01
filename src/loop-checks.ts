import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { PCRequest } from "./pc-ci";
import { fullName, openDatabase } from "./queue";
import { rolloutLocked } from "./rollout-guard";
import { hasTable } from "./schema";

type Target = { repo: string; pr: number; branch: string; head: string; base: string };
export type HostedJob = { run: number; attempt: number; job: number };
export type LoopCheck =
  | { refresh: number }
  | ({ hosted: true } & HostedJob)
  | { original: PCRequest; run: number; job: number };
const lifetime = 180_000;
// Only reading an already completed job may wait behind a long VM run.
// This window never authorizes a label write or extends a confirmation.
const pickup = 30 * 60_000;

// A negative thermal decision only ends the wait for this failed job.
// Keep it independent of positive check receipts and worker poll writes.
export function thermalId({ repo, pr, branch, head, base }: Target, pc: PCRequest) {
  const { run, attempt, checkIds, direct, thermal } = pc;
  if (!thermal) throw Error("Missing thermal inspection");
  return createHash("sha256")
    .update(
      JSON.stringify([
        fullName(repo),
        pr,
        branch,
        head,
        base,
        run,
        attempt,
        checkIds,
        direct === true,
        thermal.run,
        thermal.job,
        thermal.until,
      ]),
    )
    .digest("hex");
}

export function thermalDeclined(db: Database, id: string) {
  return (
    hasTable(db, "loop_thermal_declines") &&
    !!db.query("SELECT 1 FROM loop_thermal_declines WHERE id=? AND until>?").get(id, Date.now())
  );
}

function initialized(db: Database) {
  return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='loop_checks'").get();
}

export function freshChecks(db: Database, repo: string) {
  const ready = new Map<number, Pick<Target, "head" | "base">>();
  if (!initialized(db)) return ready;
  const now = Date.now();
  for (const row of db
    .query<Pick<Target, "pr" | "head" | "base">, [string, number, number]>(
      "SELECT pr,json_extract(data,'$.head') head,json_extract(data,'$.base') base FROM loop_checks WHERE repo=? AND confirmed>=requested AND confirmed>? AND confirmed<=?",
    )
    .all(repo, now - lifetime, now))
    ready.set(row.pr, row);
  return ready;
}

// The dispatcher can read annotations and independent check runs. It can
// acknowledge a short-lived request, never create one or authorize a merge.
export function requestChecks(db: Database, target: Target, check: LoopCheck) {
  db.run(
    "CREATE TABLE IF NOT EXISTS loop_checks(repo TEXT,pr INTEGER,id TEXT UNIQUE,data TEXT,requested INTEGER,confirmed INTEGER,PRIMARY KEY(repo,pr))",
  );
  const data = JSON.stringify({ ...target, repo: fullName(target.repo), ...check });
  const id = createHash("sha256").update(data).digest("hex");
  const now = Date.now();
  db.run(
    `INSERT INTO loop_checks VALUES(?,?,?,?,?,0) ON CONFLICT(repo,pr) DO UPDATE SET
 confirmed=CASE WHEN id=excluded.id AND confirmed>? AND confirmed<=excluded.requested THEN confirmed ELSE 0 END,
 id=excluded.id,data=excluded.data,requested=excluded.requested`,
    [target.repo, target.pr, id, data, now, now - lifetime],
  );
  return !!db
    .query("SELECT 1 FROM loop_checks WHERE id=? AND confirmed>? AND confirmed<=?")
    .get(id, now - lifetime, now);
}

export function pendingChecks(db: Database, projects: string[]) {
  if (!initialized(db) || rolloutLocked(db)) return [];
  const now = Date.now();
  return db
    .query<{ repo: string; id: string; data: string }, [number, number]>(
      "SELECT repo,id,data FROM loop_checks WHERE confirmed=0 AND (requested>? OR (requested>? AND json_extract(data,'$.job') IS NOT NULL)) ORDER BY requested",
    )
    .all(now - lifetime, now - pickup)
    .filter((r) => projects.includes(r.repo))
    .map((r) => ({ ...JSON.parse(r.data), id: r.id }));
}

export function confirmChecks(db: Database, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid check request");
  return db
    .transaction(() => {
      if (rolloutLocked(db)) return false;
      const now = Date.now();
      return (
        db.run(
          "UPDATE loop_checks SET confirmed=? WHERE id=? AND confirmed=0 AND requested>? AND json_extract(data,'$.job') IS NOT NULL",
          [now, id, now - pickup],
        ).changes === 1
      );
    })
    .immediate();
}

if (import.meta.main) {
  const db = openDatabase((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
    readwrite: true,
    create: false,
  });
  try {
    if (!confirmChecks(db, process.argv[2])) throw Error("Expired check request");
  } finally {
    db.close();
  }
}
