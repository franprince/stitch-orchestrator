import type { Statement } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Queue, Repo, Sync } from "./queue";

export type QueueSnapshot = {
  etag: string;
  body: string;
};

type CachedSnapshot = QueueSnapshot & {
  dataVersion: number;
  totalChanges: number;
};

const queueCacheControl = "private, no-cache";

function jobsEtag(jobsJson: string): string {
  const digest = createHash("sha256").update(jobsJson).digest("base64url").slice(0, 24);
  return `W/"${digest}"`;
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//, "");
  const target = stripWeak(etag);
  return header.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || stripWeak(trimmed) === target;
  });
}

export class QueueSnapshotCache {
  private readonly q: Queue;
  private readonly dataVersionStmt: Statement<{ data_version: number }, []>;
  private readonly totalChangesStmt: Statement<{ changes: number }, []>;
  private readonly syncsStmt: Statement<Sync, []>;
  private readonly readSnapshotTx: () => CachedSnapshot;
  private cached: CachedSnapshot | null = null;

  constructor(q: Queue) {
    this.q = q;
    this.dataVersionStmt = q.db.query<{ data_version: number }, []>("PRAGMA data_version");
    this.totalChangesStmt = q.db.query<{ changes: number }, []>(
      "SELECT total_changes() AS changes",
    );
    this.syncsStmt = q.db.query<Sync, []>("SELECT * FROM syncs");
    this.readSnapshotTx = q.db.transaction(() => {
      const syncs = this.syncsStmt.all();
      const jobs = this.q.list();
      const { dataVersion, totalChanges } = this.readVersion();
      const jobsJson = JSON.stringify(jobs);
      const body = `{"syncs":${JSON.stringify(syncs)},"jobs":${jobsJson}}`;
      return {
        dataVersion,
        totalChanges,
        etag: jobsEtag(jobsJson),
        body,
      };
    });
  }

  private readVersion() {
    return {
      dataVersion: this.dataVersionStmt.get()?.data_version ?? 0,
      totalChanges: this.totalChangesStmt.get()?.changes ?? 0,
    };
  }

  get(): QueueSnapshot {
    if (this.cached) {
      const { dataVersion, totalChanges } = this.readVersion();
      if (this.cached.dataVersion === dataVersion && this.cached.totalChanges === totalChanges) {
        return this.cached;
      }
    }
    this.cached = this.readSnapshotTx();
    return this.cached;
  }
}

export function createQueueServerHandler(opts: {
  q: Queue;
  repos: Repo[];
  pollMs: number;
  isHealthy: () => boolean;
}): (req: Request) => Response {
  const cache = new QueueSnapshotCache(opts.q);
  return (req: Request) => {
    const { hostname, pathname: path } = new URL(req.url);
    // Stops a website from reading the private queue through DNS rebinding.
    if (!["127.0.0.1", "localhost"].includes(hostname))
      return new Response("Forbidden", { status: 403 });
    if (path === "/health") {
      // Also catches a poll that stopped running after a successful one.
      const ok = opts.isHealthy() && opts.q.fresh(opts.repos, 2 * opts.pollMs);
      return Response.json({ healthy: ok }, { status: ok ? 200 : 503 });
    }
    if (path === "/queue") {
      const snapshot = cache.get();
      const headers = new Headers({
        "Cache-Control": queueCacheControl,
        ETag: snapshot.etag,
      });
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        matchesIfNoneMatch(req.headers.get("if-none-match"), snapshot.etag)
      ) {
        return new Response(null, { status: 304, headers });
      }
      headers.set("Content-Type", "application/json; charset=utf-8");
      return new Response(req.method === "HEAD" ? null : snapshot.body, {
        status: 200,
        headers,
      });
    }
    return new Response("Not found", { status: 404 });
  };
}
