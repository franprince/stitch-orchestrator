import type { Database } from "bun:sqlite";
import type { EligibilityStatus } from "./eligibility";
import type { Repo } from "./queue";
import type { Batch } from "./worker";

export const activeSql = "'awaiting','checking','merging','closing'";
export const pendingSql = "'retryQueued','requeued'";
export const activePendingSql = `${activeSql},${pendingSql}`;
export const heldSql = "'hold','recovering','waiting','observing'";

export interface BatchRow {
  data: string;
}

export type NewerBatchLookup = (b: Batch) => boolean;

export function repoFilter(repos: Repo[]) {
  const unique = [...new Set(repos)];
  if (!unique.length) return undefined;
  const qs = unique.map(() => "?").join(",");
  return {
    repos: unique,
    clause: `json_extract(data, '$.repo') IN (${qs})`,
  };
}

export function parseBatch(row: BatchRow): Batch;
export function parseBatch(row: BatchRow | null | undefined): Batch | undefined;
export function parseBatch(row: BatchRow | null | undefined): Batch | undefined {
  return row ? (JSON.parse(row.data) as Batch) : undefined;
}

export function parseBatches(rows: BatchRow[]): Batch[] {
  return rows.map((row) => parseBatch(row));
}

export function newerBatchLookup(history: Batch[]): NewerBatchLookup {
  const knownIds = new Set<string>();
  const newestByPr = new Map<string, string>();
  for (const b of history) {
    knownIds.add(b.id);
    for (const item of b.items) {
      const key = `${b.repo}:${item.pr}`;
      if (!newestByPr.has(key)) newestByPr.set(key, b.id);
    }
  }
  return (b: Batch) => {
    if (!b.items.length || !knownIds.has(b.id)) return false;
    for (const item of b.items) {
      const newest = newestByPr.get(`${b.repo}:${item.pr}`);
      if (newest !== undefined && newest !== b.id) return true;
    }
    return false;
  };
}

export class BatchStore {
  constructor(private readonly db: Database) {}

  recordEligibility(
    repo: Repo,
    num: number,
    sha: string,
    status: EligibilityStatus,
    preserveExcluded = false,
  ) {
    if (preserveExcluded) {
      const existing = this.db
        .query<{ data: string }, [string, number, string]>(
          "SELECT data FROM pr_eligibility WHERE repo=? AND num=? AND sha=?",
        )
        .get(repo, num, sha);
      if (existing) {
        const parsed = JSON.parse(existing.data) as EligibilityStatus;
        if (parsed.status === "excluded") return;
      }
    }
    this.db.run("INSERT OR REPLACE INTO pr_eligibility VALUES(?,?,?,?,?)", [
      repo,
      num,
      sha,
      JSON.stringify(status),
      Date.now(),
    ]);
  }

  eligibility(enabled?: Set<string>) {
    const map = new Map<string, EligibilityStatus>();
    const rows = this.db
      .query<{ repo: string; num: number; sha: string; data: string }, [number]>(
        `SELECT repo, num, sha, data FROM pr_eligibility WHERE updated >= ?
         OR (json_extract(data,'$.reason')='scope-repair' AND EXISTS (
           SELECT 1 FROM jobs j WHERE j.repo=pr_eligibility.repo AND j.num=pr_eligibility.num
           AND j.sha=pr_eligibility.sha AND j.active=1 AND j.draft=0 AND j.state='queued'
         ))`,
      )
      .all(Date.now() - 5 * 60_000);
    for (const row of rows) {
      if (enabled && !enabled.has(row.repo)) continue;
      map.set(row.repo + ":" + row.num + ":" + row.sha, JSON.parse(row.data) as EligibilityStatus);
    }
    return map;
  }

  all() {
    return parseBatches(
      this.db.query<BatchRow, []>("SELECT data FROM batches ORDER BY rowid DESC").all(),
    );
  }

  queryByRepos(repos: Repo[], extraWhere = "") {
    const filter = repoFilter(repos);
    if (!filter) return [];
    const where = extraWhere ? `${filter.clause} AND ${extraWhere}` : filter.clause;
    return parseBatches(
      this.db
        .query<BatchRow, string[]>(`SELECT data FROM batches WHERE ${where} ORDER BY rowid DESC`)
        .all(...filter.repos),
    );
  }

  listForRepos(repos: Repo[]) {
    return this.queryByRepos(repos);
  }

  listForPRs(repo: Repo, prs: Iterable<number>): Batch[] {
    const unique = [...new Set(prs)];
    if (!unique.length) return [];
    const buildQuery = (columns: string, count: number, orderBy = "") => {
      const qs = Array(count).fill("?").join(",");
      return `SELECT ${columns}
         FROM batches b
         WHERE json_extract(b.data, '$.repo') = ?
           AND json_type(b.data, '$.items') = 'array'
           AND EXISTS (
             SELECT 1
             FROM json_each(b.data, '$.items') AS j
             WHERE j.type = 'object'
               AND json_extract(j.value, '$.pr') IN (${qs})
           )${orderBy ? `\n         ${orderBy}` : ""}`;
    };
    const chunkSize = 500;
    if (unique.length <= chunkSize) {
      return parseBatches(
        this.db
          .query<BatchRow, (Repo | number)[]>(
            buildQuery("b.data", unique.length, "ORDER BY b.rowid DESC"),
          )
          .all(repo, ...unique),
      );
    }
    const byRowId = new Map<number, string>();
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const found = this.db
        .query<{ rowid: number; data: string }, (Repo | number)[]>(
          buildQuery("b.rowid AS rowid, b.data", chunk.length),
        )
        .all(repo, ...chunk);
      for (const row of found) byRowId.set(row.rowid, row.data);
    }
    return [...byRowId.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, data]) => JSON.parse(data) as Batch);
  }

  findActive() {
    return parseBatches(
      this.db
        .query<BatchRow, []>(
          `SELECT data FROM batches INDEXED BY idx_batches_active_pending
           WHERE json_extract(data, '$.state') IN (${activePendingSql})
             AND json_extract(data, '$.state') IN (${activeSql})
           ORDER BY rowid DESC`,
        )
        .all(),
    );
  }

  findById(id: string) {
    return parseBatch(
      this.db.query<BatchRow, [string]>("SELECT data FROM batches WHERE id = ?").get(id),
    );
  }

  findByPR(repo: Repo, pr: number) {
    return parseBatch(
      this.db
        .query<BatchRow, [string, number]>(
          `SELECT data FROM batches
           WHERE json_extract(data, '$.repo') = ?
             AND json_extract(data, '$.pr') = ?
           ORDER BY rowid DESC
           LIMIT 1`,
        )
        .get(repo, pr),
    );
  }

  findPending(repo: Repo) {
    return parseBatch(
      this.db
        .query<BatchRow, [string]>(
          `SELECT data FROM batches INDEXED BY idx_batches_active_pending
           WHERE json_extract(data, '$.state') IN (${activePendingSql})
             AND json_extract(data, '$.state') IN (${pendingSql})
             AND json_extract(data, '$.repo') = ?
           ORDER BY rowid DESC
           LIMIT 1`,
        )
        .get(repo),
    );
  }

  listPending(repo: Repo) {
    return this.queryByRepos([repo], `json_extract(data, '$.state') IN (${pendingSql})`);
  }

  supersededPRs(repo: Repo) {
    const rows = this.db
      .query<{ pr: number }, [string]>(
        `SELECT json_extract(data, '$.pr') AS pr FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND json_extract(data, '$.state') = 'superseded'
           AND json_extract(data, '$.pr') IS NOT NULL`,
      )
      .all(repo);
    return new Set(rows.map((x) => x.pr));
  }

  quotaInputs(windowStart: number, repos?: Repo[]) {
    const recent = this.db
      .query<{ repo: Repo; started: number }, [number]>(
        `SELECT json_extract(data, '$.repo') AS repo, json_extract(data, '$.started') AS started
         FROM batches
         WHERE json_extract(data, '$.started') > ?`,
      )
      .all(windowStart);
    const seen = new Set(recent.map((x) => x.repo));
    if (repos) {
      const latest = this.db.prepare<{ started: number | null }, [string]>(
        `SELECT json_extract(data, '$.started') AS started
         FROM batches
         WHERE json_extract(data, '$.repo') = ?
         ORDER BY json_extract(data, '$.started') DESC
         LIMIT 1`,
      );
      for (const r of new Set(repos)) {
        if (seen.has(r)) continue;
        const row = latest.get(r);
        if (row && typeof row.started === "number" && row.started <= windowStart)
          recent.push({ repo: r, started: row.started });
      }
    } else {
      const older = this.db
        .query<{ repo: Repo; started: number | null }, []>(
          `SELECT json_extract(data, '$.repo') AS repo, MAX(json_extract(data, '$.started')) AS started
           FROM batches
           GROUP BY json_extract(data, '$.repo')`,
        )
        .all();
      for (const row of older) {
        if (!seen.has(row.repo) && typeof row.started === "number" && row.started <= windowStart)
          recent.push({ repo: row.repo, started: row.started });
      }
    }
    return recent;
  }

  findHeld(repos: Repo[]) {
    return this.queryByRepos(repos, `json_extract(data, '$.state') IN (${heldSql})`);
  }

  findRecovering(repo: Repo) {
    return parseBatches(
      this.db
        .query<BatchRow, [string]>(
          `SELECT data FROM batches
           WHERE json_extract(data, '$.repo') = ?
             AND json_extract(data, '$.state') = 'recovering'
           ORDER BY rowid DESC`,
        )
        .all(repo),
    );
  }

  findWaiting(repos: Repo[]) {
    return this.queryByRepos(repos, "json_extract(data, '$.state') = 'waiting'");
  }

  hasNewerBatchForPRs(b: Batch) {
    const prs = new Set(b.items.map((i) => i.pr));
    if (!prs.size) return false;
    const rows = this.db
      .query<BatchRow, [string, string]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND rowid > (SELECT rowid FROM batches WHERE id = ?)
         ORDER BY rowid DESC`,
      )
      .all(b.repo, b.id);
    return rows.some((row) => parseBatch(row).items.some((i) => prs.has(i.pr)));
  }

  hasPendingOrRecovering(repos: Repo[]) {
    const filter = repoFilter(repos);
    if (!filter) return false;
    return !!this.db
      .query<{ ok: number }, string[]>(
        `SELECT 1 AS ok FROM batches
         WHERE ${filter.clause}
           AND json_extract(data, '$.state') IN ('retryQueued','requeued','recovering')
         LIMIT 1`,
      )
      .get(...filter.repos);
  }
}
