import type { Database, Statement } from "bun:sqlite";
import type { EligibilityStatus } from "./eligibility";
import type { Repo } from "./queue";
import { scopeBackoff, scopePending } from "./review/contract";
import { activePendingSql, activeSql, pendingSql } from "./schema";
import type { Batch } from "./worker";

const heldSql = "'hold','recovering','waiting','observing'";
const ROWID_CHUNK_SIZE = 500;

interface BatchRow {
  data: string;
}

interface BatchIndexEntry {
  id: string;
  rowid: number;
  repo: Repo;
  prs: number[];
}

interface RepoPrIndex {
  prToRowids: Map<number, Set<number>>;
  prMaxRowid: Map<number, number>;
  byId: Map<string, BatchIndexEntry>;
}

interface IndexTrackingStatements {
  dataVersionStmt: Statement<{ data_version: number }, []>;
  genStmt: Statement<{ gen: number }, []>;
  rowidByIdStmt: Statement<{ rowid: number }, [string]>;
  buildRepoIndexStmt: Statement<{ rowid: number; id: string; pr: number | null }, [string]>;
}

function extractBatchPrs(items: unknown): number[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<number>();
  for (const item of items) {
    if (item && typeof item === "object") {
      const pr = (item as { pr?: unknown }).pr;
      if (typeof pr === "number" && Number.isFinite(pr)) seen.add(pr);
    }
  }
  return [...seen];
}

function removeBatchFromRepoIndex(index: RepoPrIndex, batchId: string): boolean {
  const existing = index.byId.get(batchId);
  if (!existing) return false;
  index.byId.delete(batchId);
  for (const pr of existing.prs) {
    const rowids = index.prToRowids.get(pr);
    if (!rowids) continue;
    rowids.delete(existing.rowid);
    if (!rowids.size) {
      index.prToRowids.delete(pr);
      index.prMaxRowid.delete(pr);
    } else if (index.prMaxRowid.get(pr) === existing.rowid) {
      let maxRowid = -Infinity;
      for (const rowid of rowids) {
        if (rowid > maxRowid) maxRowid = rowid;
      }
      index.prMaxRowid.set(pr, maxRowid);
    }
  }
  return true;
}

function addBatchToRepoIndex(index: RepoPrIndex, entry: BatchIndexEntry): void {
  index.byId.set(entry.id, entry);
  for (const pr of entry.prs) {
    let rowids = index.prToRowids.get(pr);
    if (!rowids) {
      rowids = new Set<number>();
      index.prToRowids.set(pr, rowids);
    }
    rowids.add(entry.rowid);
    const prevMax = index.prMaxRowid.get(pr);
    if (prevMax === undefined || entry.rowid > prevMax) {
      index.prMaxRowid.set(pr, entry.rowid);
    }
  }
}

export type NewerBatchLookup = (b: Batch) => boolean;

function repoFilter(repos: Repo[]) {
  const unique = [...new Set(repos)];
  if (!unique.length) return undefined;
  const qs = unique.map(() => "?").join(",");
  return {
    repos: unique,
    clause: `json_extract(data, '$.repo') IN (${qs})`,
  };
}

function parseBatch(row: BatchRow): Batch;
function parseBatch(row: BatchRow | null | undefined): Batch | undefined;
function parseBatch(row: BatchRow | null | undefined): Batch | undefined {
  return row ? (JSON.parse(row.data) as Batch) : undefined;
}

function parseBatches(rows: BatchRow[]): Batch[] {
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
  private readonly repoIndexes = new Map<Repo, RepoPrIndex>();
  private tracking: IndexTrackingStatements | undefined;
  private cachedDataVersion = -1;
  private cachedGen = -1;

  constructor(private readonly db: Database) {}

  private ensureTempTracking(): IndexTrackingStatements {
    if (this.tracking) return this.tracking;
    this.db.run(`
      CREATE TEMP TABLE IF NOT EXISTS _batch_store_gen(
        id INTEGER PRIMARY KEY CHECK(id = 1),
        gen INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO temp._batch_store_gen(id, gen) VALUES(1, 0);
      CREATE TEMP TRIGGER IF NOT EXISTS _batch_store_gen_ins
        AFTER INSERT ON main.batches
        BEGIN UPDATE _batch_store_gen SET gen = gen + 1 WHERE id = 1; END;
      CREATE TEMP TRIGGER IF NOT EXISTS _batch_store_gen_upd
        AFTER UPDATE ON main.batches
        BEGIN UPDATE _batch_store_gen SET gen = gen + 1 WHERE id = 1; END;
      CREATE TEMP TRIGGER IF NOT EXISTS _batch_store_gen_del
        AFTER DELETE ON main.batches
        BEGIN UPDATE _batch_store_gen SET gen = gen + 1 WHERE id = 1; END;
    `);
    const tracking: IndexTrackingStatements = {
      dataVersionStmt: this.db.query<{ data_version: number }, []>("PRAGMA data_version"),
      genStmt: this.db.query<{ gen: number }, []>(
        "SELECT gen FROM temp._batch_store_gen WHERE id = 1",
      ),
      rowidByIdStmt: this.db.query<{ rowid: number }, [string]>(
        "SELECT rowid FROM batches WHERE id = ?",
      ),
      buildRepoIndexStmt: this.db.query<{ rowid: number; id: string; pr: number | null }, [string]>(
        `SELECT
           b.rowid AS rowid,
           b.id AS id,
           CASE
             WHEN j.type = 'object' AND typeof(json_extract(j.value, '$.pr')) IN ('integer', 'real')
             THEN json_extract(j.value, '$.pr')
             ELSE NULL
           END AS pr
         FROM batches b
         LEFT JOIN json_each(
           CASE WHEN json_type(b.data, '$.items') = 'array' THEN json_extract(b.data, '$.items') ELSE '[]' END
         ) AS j ON j.type = 'object'
         WHERE json_extract(b.data, '$.repo') = ?`,
      ),
    };
    if (!this.db.inTransaction) {
      this.tracking = tracking;
    }
    return tracking;
  }

  private readVersions(tracking = this.ensureTempTracking()): { dataVersion: number; gen: number } {
    const dataVersion = tracking.dataVersionStmt.get()?.data_version ?? 0;
    const gen = tracking.genStmt.get()?.gen ?? 0;
    return { dataVersion, gen };
  }

  private buildRepoIndex(repo: Repo, tracking = this.ensureTempTracking()): RepoPrIndex {
    const prToRowids = new Map<number, Set<number>>();
    const prMaxRowid = new Map<number, number>();
    const byId = new Map<string, BatchIndexEntry>();
    const prSetsById = new Map<string, Set<number>>();

    const rows = tracking.buildRepoIndexStmt.all(repo);
    for (const row of rows) {
      let entry = byId.get(row.id);
      let prSet = prSetsById.get(row.id);
      if (!entry || !prSet) {
        entry = { id: row.id, rowid: row.rowid, repo, prs: [] };
        byId.set(row.id, entry);
        prSet = new Set<number>();
        prSetsById.set(row.id, prSet);
      }
      if (typeof row.pr === "number" && Number.isFinite(row.pr) && !prSet.has(row.pr)) {
        prSet.add(row.pr);
        entry.prs.push(row.pr);
        let rowids = prToRowids.get(row.pr);
        if (!rowids) {
          rowids = new Set<number>();
          prToRowids.set(row.pr, rowids);
        }
        rowids.add(row.rowid);
        const prevMax = prMaxRowid.get(row.pr);
        if (prevMax === undefined || row.rowid > prevMax) {
          prMaxRowid.set(row.pr, row.rowid);
        }
      }
    }

    return { prToRowids, prMaxRowid, byId };
  }

  private ensureRepoIndex(repo: Repo, allowCache = !this.db.inTransaction): RepoPrIndex {
    const tracking = this.ensureTempTracking();
    if (!allowCache || !this.tracking) {
      return this.buildRepoIndex(repo, tracking);
    }
    const { dataVersion, gen } = this.readVersions(tracking);
    if (dataVersion !== this.cachedDataVersion || gen !== this.cachedGen) {
      this.repoIndexes.clear();
      this.cachedDataVersion = dataVersion;
      this.cachedGen = gen;
    }
    let index = this.repoIndexes.get(repo);
    if (!index) {
      index = this.buildRepoIndex(repo, tracking);
      this.repoIndexes.set(repo, index);
    }
    return index;
  }

  private applyBatchWrite(b: Batch, batchId = b.id): void {
    if (this.db.inTransaction || !this.repoIndexes.size) return;
    const { dataVersion, gen } = this.readVersions();
    if (dataVersion !== this.cachedDataVersion || gen !== this.cachedGen + 1) {
      this.repoIndexes.clear();
      this.cachedDataVersion = dataVersion;
      this.cachedGen = gen;
      return;
    }
    for (const index of this.repoIndexes.values()) {
      removeBatchFromRepoIndex(index, batchId);
    }
    const targetIndex = this.repoIndexes.get(b.repo);
    if (targetIndex) {
      const tracking = this.ensureTempTracking();
      const row = tracking.rowidByIdStmt.get(batchId);
      if (row) {
        addBatchToRepoIndex(targetIndex, {
          id: batchId,
          rowid: row.rowid,
          repo: b.repo,
          prs: extractBatchPrs(b.items),
        });
      }
    }
    this.cachedGen = gen;
  }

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
      const status = JSON.parse(row.data) as EligibilityStatus;
      // An older worker stopped before reading any paths. Let fresh GitHub
      // metadata or the next inspection decide, never infer approval here.
      const reasons: string[] | undefined =
        status.status === "excluded" ? status.reasons : undefined;
      if (reasons?.length === 1 && reasons[0] === "too-many-lines") continue;
      map.set(row.repo + ":" + row.num + ":" + row.sha, status);
    }
    return map;
  }

  all() {
    return parseBatches(
      this.db.query<BatchRow, []>("SELECT data FROM batches ORDER BY rowid DESC").all(),
    );
  }

  private queryByRepos(repos: Repo[], extraWhere = "") {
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
    const read = (allowCache: boolean): Batch[] => {
      const index = this.ensureRepoIndex(repo, allowCache);
      const matchingRowids = new Set<number>();
      for (const pr of unique) {
        const rowids = index.prToRowids.get(pr);
        if (!rowids) continue;
        for (const rowid of rowids) matchingRowids.add(rowid);
      }
      if (!matchingRowids.size) return [];
      const sortedRowids = [...matchingRowids].sort((a, b) => b - a);
      if (sortedRowids.length <= ROWID_CHUNK_SIZE) {
        const qs = Array(sortedRowids.length).fill("?").join(",");
        return parseBatches(
          this.db
            .query<BatchRow, number[]>(
              `SELECT data FROM batches WHERE rowid IN (${qs}) ORDER BY rowid DESC`,
            )
            .all(...sortedRowids),
        );
      }
      const results: Batch[] = [];
      for (let i = 0; i < sortedRowids.length; i += ROWID_CHUNK_SIZE) {
        const chunk = sortedRowids.slice(i, i + ROWID_CHUNK_SIZE);
        const qs = Array(chunk.length).fill("?").join(",");
        const rows = this.db
          .query<BatchRow, number[]>(
            `SELECT data FROM batches WHERE rowid IN (${qs}) ORDER BY rowid DESC`,
          )
          .all(...chunk);
        for (const row of rows) results.push(parseBatch(row));
      }
      return results;
    };
    if (this.db.inTransaction) {
      return read(false);
    }
    this.ensureTempTracking();
    return this.db.transaction(() => read(true))();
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

  snapshot(id: string) {
    return this.db.query<BatchRow, [string]>("SELECT data FROM batches WHERE id=?").get(id)?.data;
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

  private pendingBatches() {
    return this.db.query<BatchRow, [string]>(
      `SELECT data FROM batches INDEXED BY idx_batches_active_pending
       WHERE json_extract(data, '$.state') IN (${activePendingSql})
         AND json_extract(data, '$.state') IN (${pendingSql})
         AND json_extract(data, '$.repo') = ?
       ORDER BY rowid DESC`,
    );
  }

  findPending(repo: Repo) {
    return parseBatch(this.pendingBatches().get(repo));
  }

  findPendingForRepos(repos: Repo[]): Map<Repo, Batch> {
    const filter = repoFilter(repos);
    const byRepo = new Map<Repo, Batch>();
    if (!filter) return byRepo;
    const rows = this.db
      .query<BatchRow, string[]>(
        `SELECT data FROM batches INDEXED BY idx_batches_active_pending
         WHERE json_extract(data, '$.state') IN (${activePendingSql})
           AND json_extract(data, '$.state') IN (${pendingSql})
           AND ${filter.clause}
         ORDER BY rowid DESC`,
      )
      .all(...filter.repos);
    for (const row of rows) {
      const batch = parseBatch(row);
      if (!byRepo.has(batch.repo)) byRepo.set(batch.repo, batch);
    }
    return byRepo;
  }

  listPending(repo: Repo) {
    return parseBatches(this.pendingBatches().all(repo));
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
    try {
      const recentDispatches = this.db
        .query<{ repo: Repo; started: number }, [number]>(
          `SELECT repo, started
           FROM batch_review_dispatches
           WHERE started > ?`,
        )
        .all(windowStart);
      recent.push(...recentDispatches);
    } catch (err) {
      if (!String(err).includes("no such table")) throw err;
    }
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

  heldWithPC() {
    return parseBatches(
      this.db
        .query<BatchRow, []>(
          `SELECT data FROM batches WHERE json_extract(data, '$.state') IN (${heldSql})
          AND json_extract(data, '$.pc') IS NOT NULL ORDER BY rowid DESC`,
        )
        .all(),
    );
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
    if (!b.items.length) return false;
    const index = this.ensureRepoIndex(b.repo);
    const entry = index.byId.get(b.id);
    if (!entry) return false;
    for (const item of b.items) {
      const maxRowid = index.prMaxRowid.get(item.pr);
      if (maxRowid !== undefined && maxRowid > entry.rowid) return true;
    }
    return false;
  }

  hasPendingOrRecovering(repos: Repo[]) {
    const filter = repoFilter(repos);
    if (!filter) return false;
    return !!this.db
      .query<{ ok: number }, string[]>(
        `SELECT 1 AS ok FROM batches
         WHERE ${filter.clause}
           AND json_extract(data, '$.state') IN (${pendingSql},'recovering')
         LIMIT 1`,
      )
      .get(...filter.repos);
  }

  save(b: Batch) {
    const state = b.state;
    this.db.transaction(() => {
      this.db.run(
        "INSERT INTO batches VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        [b.id, JSON.stringify(b)],
      );
      for (const i of b.items)
        this.db.run("UPDATE jobs SET state=?,session=? WHERE repo=? AND num=? AND sha IN (?,?)", [
          state,
          b.session || null,
          b.repo,
          i.pr,
          i.head_sha,
          b.direct ? b.head! : null,
        ]);
    })();
    this.applyBatchWrite(b);
  }

  replaceIfCurrent(id: string, original: string, next: Batch) {
    const result = this.db.run("UPDATE batches SET data=? WHERE id=? AND data=?", [
      JSON.stringify(next),
      id,
      original,
    ]);
    if (!result.changes) throw Error("Recovery already claimed");
    this.applyBatchWrite(next, id);
  }

  tracksIntegration(repo: Repo, id: string, pr: number) {
    const tracked = this.db.query(
      `SELECT 1 FROM batches WHERE json_extract(data,'$.repo')=?
       AND (id=? OR json_extract(data,'$.pr')=?) LIMIT 1`,
    );

    return !!tracked.get(repo, id, pr);
  }

  pruneEligibility(r: Repo, fresh: boolean) {
    this.db.run(
      `DELETE FROM pr_eligibility WHERE updated < ? AND NOT EXISTS (
      SELECT 1 FROM jobs j WHERE j.repo=pr_eligibility.repo AND j.num=pr_eligibility.num
      AND j.sha=pr_eligibility.sha AND j.active=1 AND j.state='queued'
      AND json_extract(pr_eligibility.data,'$.reason') IN ('${scopePending}','${scopeBackoff}','scope-repair')
    )`,
      [Date.now() - 5 * 60_000],
    );
    if (fresh) {
      this.db.run(
        "DELETE FROM pr_eligibility WHERE repo=? AND json_extract(data, '$.status') != 'excluded' AND json_extract(data,'$.reason') IS NOT 'scope-repair'",
        [r],
      );
    }
  }

  queuedRepair(r: Repo) {
    return this.db
      .query<{ num: number; sha: string }, [string]>(
        `SELECT j.num,j.sha FROM jobs j JOIN pr_eligibility e
         ON j.repo=e.repo AND j.num=e.num AND j.sha=e.sha
         WHERE j.repo=? AND j.active=1 AND j.draft=0 AND j.state='queued'
           AND json_extract(e.data,'$.reason')='scope-repair'
         ORDER BY e.updated,j.num LIMIT 1`,
      )
      .get(r);
  }

  clearRepair(r: Repo, num: number, sha: string) {
    this.db.run(
      "DELETE FROM pr_eligibility WHERE repo=? AND num=? AND sha=? AND json_extract(data,'$.reason')='scope-repair'",
      [r, num, sha],
    );
  }
}
