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
type Job = {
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

export class Queue {
  db: Database;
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
      CREATE TABLE IF NOT EXISTS sync_order(
        repo TEXT PRIMARY KEY,
        next_seq INTEGER NOT NULL DEFAULT 0,
        committed_seq INTEGER NOT NULL DEFAULT 0
      );
    `);
  }
  private reserveSeq(repo: Repo): number {
    this.db.run(
      `INSERT INTO sync_order(repo,next_seq,committed_seq) VALUES(?,1,0)
       ON CONFLICT(repo) DO UPDATE SET next_seq=MAX(next_seq,committed_seq)+1`,
      [repo],
    );
    const row = this.db
      .query<{ next_seq: number }, [string]>("SELECT next_seq FROM sync_order WHERE repo=?")
      .get(repo);
    return row!.next_seq;
  }
  beginSync(repo: Repo): number {
    return this.db.transaction(() => this.reserveSeq(repo)).immediate();
  }
  replace(repo: Repo, rows: Pull[], startedAt?: number, seq?: number): boolean {
    const timestamp = startedAt !== undefined && Number.isFinite(startedAt) ? startedAt : undefined;
    const explicitOrder =
      seq !== undefined && Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
    return this.db
      .transaction(() => {
        if (explicitOrder !== undefined) {
          const current = this.db
            .query<{ committed_seq: number }, [string]>(
              "SELECT committed_seq FROM sync_order WHERE repo=?",
            )
            .get(repo);
          if (current && current.committed_seq >= explicitOrder) return false;
        }
        this.db.run("UPDATE jobs SET active=0 WHERE repo=? AND active=1", [repo]);
        const add = this.db.prepare(`INSERT INTO jobs(repo,num,sha,title,created,draft,active)
        VALUES(?,?,?,?,?,?,1) ON CONFLICT(repo,num,sha) DO UPDATE SET
        active=1,title=excluded.title,draft=excluded.draft`);
        for (const p of rows)
          add.run(repo, p.number, p.head.sha, p.title, p.created_at, Number(p.draft));
        const synced = new Date(timestamp ?? Date.now()).toISOString();
        this.db.run("INSERT OR REPLACE INTO syncs VALUES(?,?)", [repo, synced]);
        if (explicitOrder !== undefined) {
          this.db.run(
            `INSERT INTO sync_order(repo,next_seq,committed_seq) VALUES(?,?,?)
             ON CONFLICT(repo) DO UPDATE SET
               next_seq=MAX(next_seq,excluded.next_seq),
               committed_seq=MAX(committed_seq,excluded.committed_seq)`,
            [repo, explicitOrder, explicitOrder],
          );
        } else {
          this.db.run(
            `INSERT INTO sync_order(repo,next_seq,committed_seq) VALUES(?,1,1)
             ON CONFLICT(repo) DO UPDATE SET
               next_seq=MAX(next_seq,committed_seq)+1,
               committed_seq=MAX(next_seq,committed_seq)+1`,
            [repo],
          );
        }
        return true;
      })
      .immediate();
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
  claim(repo: Repo, num: number, sha: string) {
    const result = this.db.run(
      `UPDATE jobs SET state='starting'
      WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='queued'
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('starting','running','unknown'))`,
      [repo, num, sha],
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
