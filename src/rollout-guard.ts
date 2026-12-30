import type { Database } from "bun:sqlite";
import { hasTable } from "./schema";

type Candidate = {
  live: string;
  sha: string;
  count: number;
  since: number;
  seen: number;
  drain: number;
  postpone: number;
  token: string | null;
  result: string | null;
};

export function controllerOffline(c: Candidate, now: number) {
  return now - c.seen > 5 * 60_000;
}

export function candidatePhase(c: Candidate, now: number) {
  if (c.result) return c.result;
  if (c.token) return "deploying";
  if (c.postpone > now) return "postponed";
  if (controllerOffline(c, now)) return "offline";
  return now >= c.drain ? "draining" : "pending";
}

export function readCandidate(db: Database) {
  return db.query<Candidate, []>("SELECT * FROM worker_rollout WHERE id=1").get();
}

// PC claims recheck the same state as the dashboard inside the write transaction.
export function rolloutPhase(db: Database, now = Date.now()) {
  if (!hasTable(db, "worker_rollout")) return;
  const c = readCandidate(db);
  return c && candidatePhase(c, now);
}

export function rolloutLocked(db: Database) {
  return rolloutPhase(db) === "deploying";
}
