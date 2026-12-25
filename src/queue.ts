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
export type SyncRecord = {
  repo: Repo;
  synced: string;
};
export type QueueSummary = {
  total: number;
  active: number;
  outdated: number;
  ready: number;
  draft: number;
  inFlight: number;
  byState: {
    queued: number;
    starting: number;
    running: number;
    unknown: number;
    done: number;
  };
  byRepo: Record<Repo, number>;
};
export type QueueSnapshot = {
  syncs: SyncRecord[];
  jobs: Job[];
  summary: QueueSummary;
};

type CachedSnapshot = {
  dataVersion: number;
  totalChanges: number;
  localVersion: number;
  snapshot: QueueSnapshot;
  json: string | null;
};

function summarize(jobs: Job[]): QueueSummary {
  let active = 0;
  let outdated = 0;
  let ready = 0;
  let draft = 0;
  let inFlight = 0;
  const byState = { queued: 0, starting: 0, running: 0, unknown: 0, done: 0 };
  const byRepo: Record<Repo, number> = {};
  for (const job of jobs) {
    if (job.active === 1) active++;
    else outdated++;
    if (job.draft === 1) draft++;
    if (job.active === 1 && job.draft === 0 && job.state === "queued") ready++;
    if (job.state === "starting" || job.state === "running" || job.state === "unknown") inFlight++;
    switch (job.state) {
      case "queued":
      case "starting":
      case "running":
      case "unknown":
      case "done":
        byState[job.state]++;
        break;
    }
    byRepo[job.repo] = (byRepo[job.repo] ?? 0) + 1;
  }
  return {
    total: jobs.length,
    active,
    outdated,
    ready,
    draft,
    inFlight,
    byState,
    byRepo,
  };
}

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

export class Queue {
  db: Database;
  private localVersion = 0;
  private cached: CachedSnapshot | null = null;
  constructor(path = ":memory:") {
    this.db = new Database(path);
    this.db.run(`
      PRAGMA busy_timeout=5000;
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
  private version() {
    const row = this.db
      .query<{ dv: number; tc: number }, []>(
        "SELECT (SELECT data_version FROM pragma_data_version) AS dv, total_changes() AS tc",
      )
      .get();
    return { dv: row?.dv ?? 0, tc: row?.tc ?? 0 };
  }
  invalidate() {
    this.localVersion++;
    this.cached = null;
  }
  syncs(): SyncRecord[] {
    return this.db.query<SyncRecord, []>("SELECT repo, synced FROM syncs ORDER BY repo").all();
  }
  private loadSnapshot(): CachedSnapshot {
    const { dv, tc } = this.version();
    if (
      this.cached &&
      this.cached.dataVersion === dv &&
      this.cached.totalChanges === tc &&
      this.cached.localVersion === this.localVersion
    ) {
      return this.cached;
    }
    const snapshot = this.db.transaction(() => {
      const syncs = this.syncs();
      const jobs = this.list();
      return { syncs, jobs, summary: summarize(jobs) };
    })();
    this.cached = {
      dataVersion: dv,
      totalChanges: tc,
      localVersion: this.localVersion,
      snapshot,
      json: null,
    };
    return this.cached;
  }
  snapshot(): QueueSnapshot {
    return this.loadSnapshot().snapshot;
  }
  snapshotJson(): string {
    const entry = this.loadSnapshot();
    if (entry.json === null) entry.json = JSON.stringify(entry.snapshot);
    return entry.json;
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
    this.invalidate();
  }
  fresh(repos: Repo[], maxAgeMs: number, now = Date.now()) {
    const rows = this.syncs();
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
  claim(repo: Repo, num: number, sha: string) {
    const result = this.db.run(
      `UPDATE jobs SET state='starting'
      WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='queued'
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('starting','running','unknown'))`,
      [repo, num, sha],
    );
    if (!result.changes) throw Error("Busy, draft, stale or already dispatched");
    this.invalidate();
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
    this.invalidate();
  }
}
