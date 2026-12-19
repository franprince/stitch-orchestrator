import { slug } from "./queue";
import type { Batch } from "./worker";
import type { Database } from "bun:sqlite";

export function stitchHeaders(token: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (/^(AQ\.|AIza)/.test(token)) headers["x-goog-api-key"] = token;
  else headers.Authorization = "Bearer " + token;
  return headers;
}

export const workspaceKey = (repo: string) =>
  repo.toUpperCase().replaceAll("-", "_") + "_STITCH_WORKSPACE";

export function stitchWorkspaceUrl(workspace: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspace)) throw Error("Invalid workspace ID");
  return "https://jules.googleapis.com/v2alpha/workspaces/" + workspace;
}

export async function postStitchContext(
  root: string,
  token: string,
  context: {
    description: string;
    annotations: Record<string, string>;
    data: string;
  },
  request: typeof fetch = fetch,
): Promise<{ state: "sent" | "retry" | "unknown"; status: number }> {
  const res = await request(root + "/contexts", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: stitchHeaders(token),
    body: JSON.stringify({
      dataSource: "Stitch Orchestrator",
      ...context,
    }),
  });
  const state = res.ok
    ? "sent"
    : [401, 403, 429].includes(res.status)
      ? "retry"
      : "unknown";
  return { state, status: res.status };
}

export const FEEDBACK_MAX_PAGES = 20;
export const FEEDBACK_MAX_ATTEMPTS = 5;
export const FEEDBACK_BASE_BACKOFF_MS = 10 * 60_000;

const initializedDbs = new WeakSet<Database>();

export function initFeedbackTable(db: Database) {
  if (initializedDbs.has(db)) return;
  db.run(
    "CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY, state TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_retry INTEGER NOT NULL DEFAULT 0)",
  );
  const cols = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(feedback)")
      .all()
      .map((c) => c.name),
  );
  if (!cols.has("attempts"))
    db.run(
      "ALTER TABLE feedback ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
    );
  if (!cols.has("next_retry"))
    db.run(
      "ALTER TABLE feedback ADD COLUMN next_retry INTEGER NOT NULL DEFAULT 0",
    );
  initializedDbs.add(db);
}

const prLink = (repo: string, pr: number) =>
  "https://github.com/franprince/" + repo + "/pull/" + pr;

type PendingBatch = {
  batch: Batch;
  sources: string[];
  aliases: Map<string, number>;
  missing: Set<number>;
  attempts: number;
  tasks: Set<string>;
};

function buildPendingBatch(b: Batch, attempts = 0): PendingBatch {
  const sources = b.items.map((i) => prLink(slug(b.repo), i.pr));
  const aliases = new Map<string, number>();
  for (const { pr } of b.items) {
    aliases.set(prLink(slug(b.repo), pr), pr);
    aliases.set(prLink(b.repo, pr), pr);
  }
  return { batch: b, sources, aliases, missing: new Set(aliases.values()), tasks: new Set(), attempts };
}

function claimSending(db: Database, id: string): boolean {
  if (
    db.run(
      "INSERT OR IGNORE INTO feedback(id, state, attempts, next_retry) VALUES(?, 'sending', 0, 0)",
      [id],
    ).changes
  )
    return true;
  return (
    db.run(
      "UPDATE feedback SET state='sending', next_retry=0 WHERE id=? AND state='retry'",
      [id],
    ).changes > 0
  );
}

function recordUnmatched(
  db: Database,
  id: string,
  now: number,
  maxAttempts: number,
  baseBackoffMs: number,
  previous: number,
) {
  const attempts = previous + 1;
  const exhausted = attempts >= maxAttempts;
  const state = exhausted ? "unmatched" : "retry";
  const nextRetry = exhausted
    ? 0
    : now + baseBackoffMs * 2 ** (attempts - 1);
  db.run(
    `INSERT INTO feedback(id, state, attempts, next_retry)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       state = excluded.state,
       attempts = excluded.attempts,
       next_retry = excluded.next_retry
     WHERE feedback.state = 'retry'`,
    [id, state, attempts, nextRetry],
  );
}

async function fetchWorkspaceTasks(
  workspace: string,
  token: string,
  pending: PendingBatch[],
  request: typeof fetch,
  stopped: (repo: string) => boolean,
) {
  const root = stitchWorkspaceUrl(workspace);
  const headers = stitchHeaders(token);
  const urlToBatches = new Map<string, PendingBatch[]>();
  for (const pb of pending) {
    for (const url of pb.aliases.keys()) {
      let list = urlToBatches.get(url);
      if (!list) {
        list = [];
        urlToBatches.set(url, list);
      }
      list.push(pb);
    }
  }
  let page = "";
  for (let n = 0; n < FEEDBACK_MAX_PAGES; n++) {
    const repos = new Set(pending.filter((pb) => pb.missing.size).map((pb) => pb.batch.repo));
    if (![...repos].some((repo) => !stopped(repo))) break;
    const res = await request(
      root + "/tasks?pageSize=50&pageToken=" + encodeURIComponent(page),
      { headers, redirect: "error", signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) throw Error("Stitch tasks " + res.status);
    const data = await res.json();
    for (const t of data.tasks || []) {
      for (const a of t.artifacts || []) {
        const url = a.pullRequest?.url;
        if (!url) continue;
        const matched = urlToBatches.get(url);
        if (matched) for (const pb of matched) {
          pb.tasks.add(t.name);
          pb.missing.delete(pb.aliases.get(url)!);
        }
      }
    }
    page = data.nextPageToken;
    if (!page) break;
  }
}

async function deliverContext(
  db: Database,
  pb: PendingBatch,
  workspace: string,
  token: string,
  request: typeof fetch,
  stopped: () => boolean,
) {
  const b = pb.batch;
  if (stopped()) return;
  if (!claimSending(db, b.id)) return;
  const root = stitchWorkspaceUrl(workspace);
  const { state, status } = await postStitchContext(
    root,
    token,
    {
      description:
        "Integración en develop · " +
        slug(b.repo) +
        " #" +
        b.pr +
        " · Producción pendiente de verificación",
      annotations: { batch: b.id },
      data: JSON.stringify({
        sources: pb.sources,
        tasks: [...pb.tasks],
        integration: prLink(slug(b.repo), b.pr!),
        branch: "develop",
        status: "merged",
      }),
    },
    request,
  );
  if (state === "retry") db.run("DELETE FROM feedback WHERE id=?", [b.id]);
  else
    db.run("UPDATE feedback SET state=?, next_retry=0 WHERE id=?", [
      state,
      b.id,
    ]);
  if (state === "sent")
    console.log("Stitch delivered", b.repo, b.pr, pb.tasks.size);
  else throw Error("Stitch contexts " + status);
}

export type SweepFeedbackOptions = {
  request?: typeof fetch;
  stopped?: (repo: string) => boolean;
  now?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
};

export async function sweepFeedback(
  db: Database,
  enabled: string[],
  workspace: (repo: string) => string,
  token: string,
  options: SweepFeedbackOptions = {},
) {
  initFeedbackTable(db);
  if (!token || !enabled.length) return;
  const request = options.request ?? fetch;
  const stopped = options.stopped ?? (() => false);
  const now = options.now ?? Date.now();
  const maxAttempts = options.maxAttempts ?? FEEDBACK_MAX_ATTEMPTS;
  const baseBackoffMs = options.baseBackoffMs ?? FEEDBACK_BASE_BACKOFF_MS;

  const placeholders = enabled.map(() => "?").join(",");
  const rows = db
    .query<{ data: string; attempts: number }, (string | number)[]>(
      `SELECT b.data, coalesce(f.attempts, 0) AS attempts
       FROM batches b
       LEFT JOIN feedback f ON f.id = b.id
       WHERE json_extract(b.data, '$.state') = 'done'
         AND json_extract(b.data, '$.pr') IS NOT NULL
         AND json_extract(b.data, '$.pr') != 0
         AND json_extract(b.data, '$.repo') IN (${placeholders})
         AND (f.id IS NULL OR (f.state = 'retry' AND f.next_retry <= ?))
       ORDER BY b.rowid DESC`,
    )
    .all(...enabled, now);

  if (!rows.length) return;

  const byWorkspace = new Map<string, PendingBatch[]>();
  for (const row of rows) {
    const b = JSON.parse(row.data) as Batch;
    if (b.state !== "done" || !b.pr || stopped(b.repo)) continue;
    const ws = workspace(b.repo);
    if (!ws) continue;
    try {
      stitchWorkspaceUrl(ws);
    } catch (e) {
      console.warn(
        "Stitch feedback",
        b.repo,
        b.pr,
        e instanceof Error ? e.message : "unknown",
      );
      continue;
    }
    let group = byWorkspace.get(ws);
    if (!group) {
      group = [];
      byWorkspace.set(ws, group);
    }
    group.push(buildPendingBatch(b, row.attempts));
  }

  for (const [ws, group] of byWorkspace) {
    let incomplete = false;
    try {
      await fetchWorkspaceTasks(ws, token, group, request, stopped);
    } catch (e) {
      console.warn(
        "Stitch feedback",
        ws,
        e instanceof Error ? e.message : "unknown",
      );
      incomplete = true;
    }
    for (const pb of group) {
      if (incomplete && pb.missing.size) continue;
      const b = pb.batch;
      if (stopped(b.repo)) continue;
      if (!pb.tasks.size) {
        recordUnmatched(db, b.id, now, maxAttempts, baseBackoffMs, pb.attempts);
        continue;
      }
      try {
        await deliverContext(db, pb, ws, token, request, () => stopped(b.repo));
      } catch (e) {
        console.warn(
          "Stitch feedback",
          b.repo,
          b.pr,
          e instanceof Error ? e.message : "unknown",
        );
      }
    }
  }
}

// A context informs future analyses. It never marks a task complete or deployed.
export async function feedback(
  db: Database,
  b: Batch,
  workspace: string,
  token: string,
  request: typeof fetch = fetch,
  stopped = () => false,
  now = Date.now(),
) {
  if (b.state !== "done" || !b.pr || !workspace || !token) return;
  stitchWorkspaceUrl(workspace);
  initFeedbackTable(db);
  const existing = db
    .query<{ state: string; next_retry: number; attempts: number }, [string]>(
      "SELECT state, next_retry, attempts FROM feedback WHERE id=?",
    )
    .get(b.id);
  if (existing && (existing.state !== "retry" || existing.next_retry > now))
    return;
  const pb = buildPendingBatch(b);
  await fetchWorkspaceTasks(workspace, token, [pb], request, () => stopped());
  if (stopped()) return;
  if (!pb.tasks.size) {
    recordUnmatched(
      db,
      b.id,
      now,
      FEEDBACK_MAX_ATTEMPTS,
      FEEDBACK_BASE_BACKOFF_MS,
      existing?.attempts ?? 0,
    );
    throw Error("No matching Stitch task");
  }
  await deliverContext(db, pb, workspace, token, request, stopped);
}
