import { Database } from "bun:sqlite";

// Keep the stable key for SQLite, Dokploy and routine credentials after a GitHub rename.
export const slug = (repo: string) =>
  repo === "brave-video-downloader" ? "video-downloader-plugin" : repo;
export const fullName = (repo: string) => "franprince/" + slug(repo);
export const builtins = {
  "nihongo-renshuu": "develop",
  "asaichi-coffee": "develop",
  "spoty-stats": "develop",
  "brave-video-downloader": "develop",
} as const;
export type Repo = string;
export const targets: Record<Repo, "develop"> = { ...builtins };
export type Pull = {
  number: number;
  title: string;
  draft: boolean;
  created_at: string;
  base: { ref: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};
export type Job = {
  repo: Repo;
  num: number;
  sha: string;
  title: string;
  state: string;
  created: string;
  session: string | null;
  draft: number;
  active: number;
};

export async function collect(repo: Repo, page: (n: number) => Promise<Pull[]>) {
  const pulls: Pull[] = [];
  for (let n = 1; ; n++) {
    const rows = await page(n);
    if (!Array.isArray(rows)) throw Error("Invalid GitHub response");
    for (const p of rows) {
      if (
        p.head.repo?.full_name === fullName(repo) &&
        p.base.ref === targets[repo] &&
        p.head.ref.startsWith("stitch/")
      ) {
        if (!Number.isSafeInteger(p.number) || !/^[a-f0-9]{40}$/.test(p.head.sha))
          throw Error("Invalid PR identity");
        pulls.push(p);
      }
    }
    if (rows.length < 100) return pulls;
  }
}

export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface OpenDatabaseOptions {
  readonly?: boolean;
  readwrite?: boolean;
  create?: boolean;
}

export function openDatabase(path: string, options?: OpenDatabaseOptions) {
  const db = new Database(path, options);
  db.run(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS}`);
  return db;
}

export class Queue {
  db: Database;
  constructor(path = ":memory:") {
    this.db = openDatabase(path);
    this.db.run(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS jobs(
        repo TEXT, num INTEGER, sha TEXT, title TEXT, created TEXT,
        draft INTEGER, active INTEGER, state TEXT DEFAULT 'queued', session TEXT,
        PRIMARY KEY(repo,num,sha)
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_active_queue
        ON jobs(created, repo, num)
        WHERE active=1 OR state IN ('starting','running','unknown');
      CREATE INDEX IF NOT EXISTS idx_jobs_in_flight
        ON jobs(state)
        WHERE state IN ('starting','running','unknown');
      CREATE INDEX IF NOT EXISTS idx_jobs_repo_active
        ON jobs(repo)
        WHERE active=1;
      CREATE TABLE IF NOT EXISTS syncs(repo TEXT PRIMARY KEY, synced TEXT);
    `);
  }
  replace(repo: Repo, rows: Pull[]) {
    this.db.transaction(() => {
      this.db.run("UPDATE jobs SET active=0 WHERE repo=? AND active=1", [repo]);
      const add = this.db.prepare(`INSERT INTO jobs(repo,num,sha,title,created,draft,active)
        VALUES(?,?,?,?,?,?,1) ON CONFLICT(repo,num,sha) DO UPDATE SET
        active=1,title=excluded.title,draft=excluded.draft`);
      for (const p of rows)
        add.run(repo, p.number, p.head.sha, p.title, p.created_at, Number(p.draft));
      this.db.run("INSERT OR REPLACE INTO syncs VALUES(?,?)", [repo, new Date().toISOString()]);
    })();
  }
  fresh(repos: Repo[], maxAgeMs: number, now = Date.now()) {
    const rows = this.db
      .query<{ repo: string; synced: string }, []>("SELECT repo,synced FROM syncs")
      .all();
    const synced = new Map(rows.map((r) => [r.repo, Date.parse(r.synced)]));
    return repos.every((repo) => now - (synced.get(repo) ?? 0) <= maxAgeMs);
  }
  list() {
    return this.db
      .query<Job, []>(
        `SELECT * FROM jobs WHERE active=1 OR state IN ('starting','running','unknown')
      ORDER BY created,repo,num`,
      )
      .all();
  }
  inFlightCount() {
    const row = this.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM jobs WHERE state IN ('starting','running','unknown')",
      )
      .get();
    return row?.n ?? 0;
  }
  claim(repo: Repo, num: number, sha: string, maxConcurrent = 1) {
    const limit = Math.max(1, Math.floor(maxConcurrent) || 1);
    const result = this.db.run(
      `UPDATE jobs SET state='starting'
      WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='queued'
      AND (SELECT COUNT(*) FROM jobs WHERE state IN ('starting','running','unknown')) < ?`,
      [repo, num, sha, limit],
    );
    if (!result.changes) throw Error("Busy, draft, stale or already dispatched");
  }
  finish(
    repo: Repo,
    num: number,
    sha: string,
    state: "queued" | "running" | "unknown" | "done",
    session: string | null = null,
  ) {
    const allowed = state === "done" ? "('running','unknown','starting')" : "('starting')";
    const r = this.db.run(
      `UPDATE jobs SET state=?,session=coalesce(?,session)
      WHERE repo=? AND num=? AND sha=? AND state IN ${allowed}`,
      [state, session, repo, num, sha],
    );
    if (!r.changes) throw Error("Invalid transition");
  }
}
