import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { PCRequest } from "./pc-ci";
import { fullName } from "./queue";

type Target = { repo: string; pr: number; branch: string; head: string; base: string };
export type LoopCheck = { refresh: number } | { original: PCRequest; run: number; job: number };
const lifetime = 180_000;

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
 confirmed=CASE WHEN id=excluded.id THEN confirmed ELSE 0 END,
 id=excluded.id,data=excluded.data,requested=excluded.requested`,
    [target.repo, target.pr, id, data, now],
  );
  return !!db
    .query("SELECT 1 FROM loop_checks WHERE id=? AND confirmed>? AND confirmed<=?")
    .get(id, now - lifetime, now);
}

export function pendingChecks(db: Database, projects: string[]) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='loop_checks'").get())
    return [];
  const since = Date.now() - lifetime;
  return db
    .query<{ repo: string; id: string; data: string }, [number, number]>(
      "SELECT repo,id,data FROM loop_checks WHERE requested>? AND confirmed<=? ORDER BY requested",
    )
    .all(since, since)
    .filter((r) => projects.includes(r.repo))
    .map((r) => ({ ...JSON.parse(r.data), id: r.id }));
}

export function confirmChecks(db: Database, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid check request");
  const now = Date.now();
  return (
    db.run(
      "UPDATE loop_checks SET confirmed=? WHERE id=? AND requested>? AND json_extract(data,'$.job') IS NOT NULL",
      [now, id, now - lifetime],
    ).changes === 1
  );
}

if (import.meta.main) {
  const db = new Database((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
    readwrite: true,
    create: false,
  });
  if (!confirmChecks(db, process.argv[2])) throw Error("Expired check request");
}
