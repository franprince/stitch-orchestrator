import type { Database } from "bun:sqlite";
import { hasTable } from "./schema";

// A workstation can receive an offer before the service reserves an idle
// worker. Check again inside the transaction that would start the job.
export function rolloutLocked(db: Database, newReview = false) {
  return (
    hasTable(db, "worker_rollout") &&
    !!db
      .query(`SELECT 1 FROM worker_rollout WHERE token IS NOT NULL OR
      (? AND result IS NULL AND drain<=? AND seen>?)`)
      .get(Number(newReview), Date.now(), Date.now() - 300000)
  );
}
