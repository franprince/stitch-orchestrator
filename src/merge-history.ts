import type { Database } from "bun:sqlite";
import type { Repo } from "./queue";

export const mergeFields =
  "number title state updatedAt mergedAt author{login} baseRefName headRefName mergeCommit{oid}";
export type MergedPull = {
  number: number;
  title: string;
  state: string;
  updatedAt: string;
  mergedAt: string | null;
  author?: { login: string } | null;
  baseRefName: string;
  headRefName: string;
  mergeCommit?: { oid: string } | null;
};
type Entry = {
  repo: string;
  num: number;
  title: string;
  author: string | null;
  base: string;
  branch: string;
  merged: number;
  sha: string | null;
};
type Page = { nodes: MergedPull[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

// An incomplete page cannot establish a complete history, even on first sync.
export function nextCursor(pageInfo: Page["pageInfo"], previous: string | null) {
  if (pageInfo?.hasNextPage === false) return null;
  if (
    pageInfo?.hasNextPage !== true ||
    typeof pageInfo.endCursor !== "string" ||
    !pageInfo.endCursor.trim() ||
    pageInfo.endCursor === previous
  )
    throw Error("Missing GitHub merge cursor");
  return pageInfo.endCursor;
}

// Read-only GitHub history has a wider scope than the PRs that Stitch may process.
// A source closed after a combined merge is not itself a GitHub merge.
export class MergeHistory {
  constructor(private db: Database) {
    db.run(`
      CREATE TABLE IF NOT EXISTS github_merges(
        repo TEXT NOT NULL, num INTEGER NOT NULL, title TEXT NOT NULL, author TEXT,
        base TEXT NOT NULL, branch TEXT NOT NULL, merged INTEGER NOT NULL, sha TEXT,
        updated INTEGER NOT NULL, PRIMARY KEY(repo,num)
      );
      CREATE INDEX IF NOT EXISTS idx_github_merges_time ON github_merges(merged DESC,repo,num DESC);
      CREATE INDEX IF NOT EXISTS idx_github_merges_repo ON github_merges(repo,merged DESC,num DESC);
      CREATE TABLE IF NOT EXISTS github_merge_pages(repo TEXT,cursor TEXT,PRIMARY KEY(repo,cursor));
      CREATE TABLE IF NOT EXISTS github_merge_history(repo TEXT PRIMARY KEY, cursor TEXT);
    `);
  }

  save(repo: Repo, pulls: Iterable<MergedPull>) {
    const insert = this.db.query(`INSERT INTO github_merges VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repo,num) DO UPDATE SET title=excluded.title, author=excluded.author,
        base=excluded.base, branch=excluded.branch, merged=excluded.merged, sha=excluded.sha, updated=excluded.updated
      WHERE excluded.updated > github_merges.updated`);
    for (const p of pulls) {
      const merged = Date.parse(p.mergedAt ?? "");
      if (p.state !== "MERGED" || !Number.isFinite(merged))
        throw Error("Incomplete GitHub merge page");
      insert.run(
        repo,
        p.number,
        p.title,
        p.author?.login ?? null,
        p.baseRefName,
        p.headRefName,
        merged,
        p.mergeCommit?.oid ?? null,
        Date.parse(p.updatedAt),
      );
    }
  }

  recordCursor(repo: Repo, cursor: string | null) {
    if (cursor === null) this.db.run("DELETE FROM github_merge_pages WHERE repo=?", [repo]);
    else if (
      !this.db.run("INSERT OR IGNORE INTO github_merge_pages VALUES(?,?)", [repo, cursor]).changes
    )
      throw Error("Repeated GitHub merge cursor");
    this.db.run("INSERT OR REPLACE INTO github_merge_history VALUES(?,?)", [repo, cursor]);
  }

  // Existing databases have an incremental cutoff but no history. Read one light
  // page per refresh, with stable creation order so later comments don't move PRs.
  async backfill(
    repo: Repo,
    read: (cursor: string | null) => Promise<Page>,
    stopped: () => boolean,
  ) {
    const progress = this.db
      .query<{ cursor: string | null }, [string]>(
        "SELECT cursor FROM github_merge_history WHERE repo=?",
      )
      .get(repo);
    if (progress?.cursor === null || stopped()) return;
    const { nodes, pageInfo } = await read(progress?.cursor ?? null);
    if (stopped()) return;
    const next = nextCursor(pageInfo, progress?.cursor ?? null);
    this.db.transaction(() => {
      // Legacy backfills stored only the last cursor. Keep it in the same
      // transaction as its successor so a later cycle cannot return to it.
      if (progress?.cursor && next)
        this.db.run("INSERT OR IGNORE INTO github_merge_pages VALUES(?,?)", [
          repo,
          progress.cursor,
        ]);
      this.save(repo, nodes);
      this.recordCursor(repo, next);
    })();
  }

  list(repos: Repo[], params = new URLSearchParams()) {
    const pageSize = 10;
    const requested = params.get("repo");
    const scope = [...new Set(repos.filter((r) => !requested || r === requested))];
    if (!scope.length)
      return { items: [] as Entry[], total: 0, page: 0, pageSize, pages: 1, pending: [] as Repo[] };
    const keys = scope.map(() => "?").join(",");
    const filters: string[] = [];
    const values: (string | number)[] = [...scope];
    const base = params.get("base");
    if (base) {
      filters.push("base=?");
      values.push(base);
    }
    const q = params.get("q")?.trim();
    const numeric = Boolean(q && /^#?\d+$/.test(q));
    if (q) {
      if (numeric) {
        filters.push("num=?");
        values.push(q.replace(/^#/, ""));
      } else {
        filters.push(
          "instr(lower(repo||' '||title||' @'||coalesce(author,'')||' '||branch||' '||base||' '||coalesce(sha,'')),lower(?))>0",
        );
        values.push(q);
      }
    }
    const where = (repoExpr: string) =>
      " FROM github_merges WHERE " + [repoExpr + " IN (" + keys + ")", ...filters].join(" AND ");
    const total = this.db
      .query<{ total: number }, (string | number)[]>("SELECT count(*) total" + where("repo"))
      .get(...values)!.total;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const n = Number(params.get("page"));
    const page = Number.isSafeInteger(n) ? Math.max(0, Math.min(n, pages - 1)) : 0;
    const oldest = params.get("order") === "old";
    const order = oldest ? "merged,repo,num" : "merged DESC,repo,num DESC";
    const useTimeIndex = scope.length > 1 && !oldest && !numeric;
    const items = total
      ? this.db
          .query<Entry, (string | number)[]>(
            "SELECT repo,num,title,author,base,branch,merged,sha" +
              where(useTimeIndex ? "+repo" : "repo") +
              " ORDER BY " +
              order +
              " LIMIT ? OFFSET ?",
          )
          .all(...values, pageSize, page * pageSize)
      : [];
    const complete = this.db
      .query<{ repo: string }, string[]>(
        "SELECT repo FROM github_merge_history WHERE cursor IS NULL AND repo IN (" + keys + ")",
      )
      .all(...scope);
    const pending = scope.filter((r) => !complete.some((row) => row.repo === r));
    return { items, total, page, pageSize, pages, pending };
  }
}
