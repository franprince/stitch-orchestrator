import { classifyPR, reviewVerdict } from "./review-report";
import type { Database } from "bun:sqlite";
import { slug, type Repo } from "./queue";
import type { Batch } from "./worker";

const query = `query PRs($repo:String!,$after:String){
 repository(owner:"franprince",name:$repo){
 pullRequests(first:50,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
 pageInfo{hasNextPage endCursor}
 nodes{number title state updatedAt headRefName headRefOid baseRefName reviewDecision isDraft isCrossRepository
 additions deletions mergeable files(first:30){totalCount nodes{path changeType}}
 commits{totalCount} reviews(first:1,states:[APPROVED,CHANGES_REQUESTED,COMMENTED]){totalCount}
 labels(first:30){nodes{name}}}
 }}}`;
export type Row = {
  repo: Repo;
  num: number;
  title: string;
  sha: string;
  base: string;
  updated: string;
  state: string;
  draft: boolean;
  reviewed: boolean;
  preliminary?: ReturnType<typeof classifyPR>;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  modified: boolean;
  rejected: boolean;
};
// GraphQL has file metadata but not the patch that the worker validates.
// Retain the preliminary assessment only, never the file list in metrics.
function preliminary(p: any) {
  const files: { path: string; changeType: string }[] = p.files?.nodes;
  if (
    !files?.length ||
    files.length !== p.files.totalCount ||
    files.some((f) => !f?.path)
  )
    return;
  return classifyPR({
    lines: p.additions + p.deletions,
    paths: files.map((f) => f.path),
    conflict: p.mergeable === "CONFLICTING",
    incomplete: files.some((f) => f.changeType === "DELETED"),
  });
}

export function summarize(p: any, repo: Repo, prev?: Row): Row {
  const rejected =
    p.reviewDecision === "CHANGES_REQUESTED" ||
    p.labels.nodes.some((x: any) =>
      /^(rejected|rechazado|stitch:rejected)$/i.test(x.name),
    );
  return {
    repo,
    num: p.number,
    title: p.title,
    sha: p.headRefOid,
    base: p.baseRefName,
    updated: p.updatedAt,
    state: p.state,
    draft: p.isDraft,
    preliminary: preliminary(p),
    reviewDecision: p.reviewDecision,
    reviewed:
      p.reviews.totalCount > 0 ||
      p.reviewDecision === "CHANGES_REQUESTED" ||
      p.reviewDecision === "APPROVED",
    modified:
      p.commits.totalCount > 1 ||
      (!!prev && (prev.modified || prev.sha !== p.headRefOid)),
    rejected,
  };
}
export function classify(rows: Row[], history: Batch[]) {
  const batches = new Map<string, Batch>();
  for (const b of history)
    for (const i of b.items) {
      const key = b.repo + ":" + i.pr + ":" + i.head_sha;
      if (!batches.has(key)) batches.set(key, b);
    }
  return rows.map((r) => {
    const b = batches.get(r.repo + ":" + r.num + ":" + r.sha);
    const verdict = b && reviewVerdict(b);
    return {
      ...r,
      preliminary: b ? undefined : r.preliminary,
      githubReviewed: r.reviewed,
      reviewed: r.reviewed || verdict === "ok" || verdict === "blocked",
      integrated: b?.state === "done" || r.state === "MERGED",
      batchId: b?.id,
      batch: b?.pr,
      batchState: b?.state,
    };
  });
}
// Batches can predate metrics sync, or have no integration PR yet. Keep the
// original revisions visible without sending file paths or Claude session IDs.
export function batchSummaries(history: Batch[]) {
  return history.map((batch) => ({
    id: batch.id,
    repo: batch.repo,
    started: batch.started,
    state: batch.state,
    attempt: batch.attempt,
    pr: batch.pr,
    inspected:
      batch.state === "hold" &&
      !batch.pr &&
      batch.head &&
      /^[a-f0-9]{40}$/.test(batch.head)
        ? batch.head
        : undefined,
    previous_pr: batch.previous_pr,
    isolatedFrom: batch.isolatedFrom,
    recovery: batch.recovery,
    message: batch.message,
    review: batch.review,
    verdict: reviewVerdict(batch),
    items: batch.items.map((item) => ({
      pr: item.pr,
      sha: item.head_sha,
      files: item.paths.length,
      classification: item.classification ?? classifyPR(item),
    })),
  }));
}
export type SyncState = "ok" | "paused" | "error";
export type SyncStatus = {
  repo: string;
  state: SyncState;
  stamp: string;
  error: string | null;
};

export function sanitizeSyncError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return "Tiempo de espera agotado";
    const http = error.message.match(/^GitHub metrics (\d{3})$/);
    if (http) return "HTTP " + http[1];
    if (error.message === "GraphQL metrics unavailable")
      return "Error de GraphQL";
    if (error.name === "TypeError") return "Error de red";
  }
  return "Error de sincronización";
}

export class Metrics {
  constructor(public db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS metrics(repo TEXT,num INTEGER,data TEXT,PRIMARY KEY(repo,num));CREATE TABLE IF NOT EXISTS fetched(repo TEXT PRIMARY KEY,stamp TEXT);CREATE TABLE IF NOT EXISTS sync_status(repo TEXT PRIMARY KEY,state TEXT NOT NULL,stamp TEXT NOT NULL,error TEXT)",
    );
  }
  stamps() {
    return this.db
      .query<{ repo: string; stamp: string }, []>("SELECT * FROM fetched")
      .all();
  }
  recordSync(
    repo: Repo,
    state: SyncState,
    stamp = new Date().toISOString(),
    error: string | null = null,
  ) {
    this.db.run(
      "INSERT OR REPLACE INTO sync_status(repo,state,stamp,error) VALUES(?,?,?,?)",
      [repo, state, stamp, error],
    );
  }
  syncStatuses() {
    return this.db
      .query<SyncStatus, []>("SELECT repo,state,stamp,error FROM sync_status")
      .all();
  }
  rows() {
    return this.db
      .query<{ data: string }, []>("SELECT data FROM metrics")
      .all()
      .map((x) => JSON.parse(x.data) as Row)
      .sort((a, b) => b.updated.localeCompare(a.updated));
  }
  async sync(
    repo: Repo,
    request: typeof fetch = fetch,
    stopped: (r: Repo) => boolean = () => false,
  ) {
    const prev = this.stamps().find((x) => x.repo === repo)?.stamp;
    const start = new Date().toISOString();
    let after: string | null = null;
    const pending: any[] = [];
    try {
      do {
        if (stopped(repo)) {
          this.recordSync(repo, "paused", start, null);
          return;
        }
        const res: Response = await request("https://api.github.com/graphql", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + process.env.GITHUB_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query,
            variables: { repo: slug(repo), after },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw Error("GitHub metrics " + res.status);
        const json = await res.json();
        if (json.errors?.length || !json.data?.repository?.pullRequests)
          throw Error("GraphQL metrics unavailable");
        const { nodes, pageInfo } = json.data.repository.pullRequests;
        pending.push(
          ...nodes.filter(
            (p: any) =>
              !p.isCrossRepository && p.headRefName.startsWith("stitch/"),
          ),
        );
        after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
        if (
          prev &&
          nodes.length &&
          Date.parse(nodes.at(-1).updatedAt) < Date.parse(prev) - 300000
        )
          break;
      } while (after);
      const old = this.db.prepare(
        "SELECT data FROM metrics WHERE repo=? AND num=?",
      );
      this.db.transaction(() => {
        for (const p of pending) {
          const existing = old.get(repo, p.number) as { data: string } | null;
          const row = summarize(
            p,
            repo,
            existing ? JSON.parse(existing.data) : undefined,
          );
          this.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
            repo,
            p.number,
            JSON.stringify(row),
          ]);
        }
        this.db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [
          repo,
          start,
        ]);
        this.db.run(
          "INSERT OR REPLACE INTO sync_status(repo,state,stamp,error) VALUES(?,?,?,?)",
          [repo, "ok", start, null],
        );
      })();
      console.log("Dashboard sync", repo, pending.length);
    } catch (error) {
      this.recordSync(
        repo,
        "error",
        new Date().toISOString(),
        sanitizeSyncError(error),
      );
      throw error;
    }
  }
  async poll(repos: Repo[], stopped: (r: Repo) => boolean = () => false) {
    for (const r of repos)
      try {
        await this.sync(r, fetch, stopped);
      } catch (error) {
        console.error("Dashboard sync failed", r, sanitizeSyncError(error));
      }
    setTimeout(() => void this.poll(repos, stopped), 300000);
  }
}
