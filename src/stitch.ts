import type { Database } from "bun:sqlite";
import { githubPrUrl, repoAliases } from "./config";
import { slug } from "./queue";
import { apiQuotas } from "./review/api-quotas";
import type { Batch } from "./worker";

export const DEFAULT_STITCH_BACKOFF_MS = 300_000;
const MAX_STITCH_BACKOFF_MS = 3_600_000;

type StitchAuthMode = "api-key" | "bearer";

interface StitchHeaderOptions {
  authMode?: StitchAuthMode;
  json?: boolean;
}

export function parseRetryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(MAX_STITCH_BACKOFF_MS, Math.max(0, Math.round(seconds * 1000)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.min(MAX_STITCH_BACKOFF_MS, Math.max(0, timestamp - now));
}

export function stitchHeaders(token: string, options: StitchHeaderOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.json !== false) headers["Content-Type"] = "application/json";
  const envMode = process.env.STITCH_AUTH_MODE?.trim().toLowerCase();
  const mode =
    options.authMode ?? (envMode === "api-key" || envMode === "bearer" ? envMode : undefined);
  const useApiKey = mode ? mode === "api-key" : /^(AQ\.|AIza)/.test(token);
  if (useApiKey) headers["x-goog-api-key"] = token;
  else headers.Authorization = "Bearer " + token;
  return headers;
}

export const workspaceKey = (repo: string) =>
  repo.toUpperCase().replaceAll("-", "_") + "_STITCH_WORKSPACE";

export function stitchWorkspaceUrl(workspace: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspace)) throw Error("Invalid workspace ID");
  return "https://jules.googleapis.com/v2alpha/workspaces/" + workspace;
}

interface StitchContextResult {
  state: "sent" | "retry" | "unknown";
  status: number;
  retryAfterMs?: number;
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
  now?: number,
): Promise<StitchContextResult> {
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
  apiQuotas.observe("Stitch", res);
  const responseNow = now ?? Date.now();
  const state = res.ok ? "sent" : [401, 403, 429].includes(res.status) ? "retry" : "unknown";
  const retryAfterMs =
    res.status === 429 ? parseRetryAfterMs(res.headers.get("retry-after"), responseNow) : undefined;
  return {
    state,
    status: res.status,
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  };
}

export const FEEDBACK_MAX_PAGES = 20;
export const FEEDBACK_MAX_ATTEMPTS = 5;
export const FEEDBACK_BASE_BACKOFF_MS = 10 * 60_000;

const initializedDbs = new WeakSet<Database>();
const backoffDbs = new WeakSet<Database>();

function initBackoffTable(db: Database) {
  if (backoffDbs.has(db)) return;
  db.run("CREATE TABLE IF NOT EXISTS loop_backoff(id INTEGER PRIMARY KEY,until INTEGER NOT NULL)");
  backoffDbs.add(db);
}

export function stitchBackoffUntil(db: Database, now = Date.now()): number {
  initBackoffTable(db);
  const row = db.query<{ until: number }, []>("SELECT until FROM loop_backoff WHERE id=1").get();
  return row && row.until > now ? row.until : 0;
}

export function recordStitchBackoff(
  db: Database,
  now = Date.now(),
  durationMs = DEFAULT_STITCH_BACKOFF_MS,
): number {
  initBackoffTable(db);
  const bounded = Math.min(MAX_STITCH_BACKOFF_MS, Math.max(0, Math.round(durationMs)));
  const current = db
    .query<{ until: number }, []>("SELECT until FROM loop_backoff WHERE id=1")
    .get();
  const next = now + bounded;
  if (current && current.until >= next) return current.until;
  db.run("INSERT OR REPLACE INTO loop_backoff(id, until) VALUES(1, ?)", [next]);
  return next;
}

export function initFeedbackTable(db: Database) {
  initBackoffTable(db);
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
    db.run("ALTER TABLE feedback ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("next_retry"))
    db.run("ALTER TABLE feedback ADD COLUMN next_retry INTEGER NOT NULL DEFAULT 0");
  initializedDbs.add(db);
}

const prLink = (repo: string, pr: number) => githubPrUrl(repo, pr);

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
  const repoNames = repoAliases(b.repo);
  for (const { pr } of b.items) {
    for (const name of repoNames) {
      aliases.set(`https://github.com/${name}/pull/${pr}`, pr);
    }
  }
  return {
    batch: b,
    sources,
    aliases,
    missing: new Set(aliases.values()),
    tasks: new Set(),
    attempts,
  };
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
    db.run("UPDATE feedback SET state='sending', next_retry=0 WHERE id=? AND state='retry'", [id])
      .changes > 0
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
  const nextRetry = exhausted ? 0 : now + baseBackoffMs * 2 ** (attempts - 1);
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
  db: Database,
  workspace: string,
  token: string,
  pending: PendingBatch[],
  request: typeof fetch,
  stopped: (repo: string) => boolean,
  clock: () => number,
): Promise<{ truncated: boolean }> {
  const root = stitchWorkspaceUrl(workspace);
  const headers = stitchHeaders(token, { json: false });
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
  let stoppedEarly = false;
  for (let n = 0; n < FEEDBACK_MAX_PAGES; n++) {
    if (stitchBackoffUntil(db, clock())) return { truncated: true };
    const repos = new Set(pending.filter((pb) => pb.missing.size).map((pb) => pb.batch.repo));
    if (![...repos].some((repo) => !stopped(repo))) {
      stoppedEarly = true;
      break;
    }
    const query = new URLSearchParams({
      pageSize: "100",
      fields: "nextPageToken,tasks(name,artifacts(pullRequest(url)))",
    });
    if (page) query.set("pageToken", page);
    const res = await request(root + "/tasks?" + query, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    apiQuotas.observe("Stitch", res);
    if (!res.ok) {
      if (res.status === 429) {
        const responseNow = clock();
        recordStitchBackoff(
          db,
          responseNow,
          parseRetryAfterMs(res.headers.get("retry-after"), responseNow) ??
            DEFAULT_STITCH_BACKOFF_MS,
        );
      }
      throw Error("Stitch tasks " + res.status);
    }
    const data = await res.json();
    for (const t of data.tasks || []) {
      for (const a of t.artifacts || []) {
        const url = a.pullRequest?.url;
        if (!url) continue;
        const matched = urlToBatches.get(url);
        if (matched)
          for (const pb of matched) {
            pb.tasks.add(t.name);
            pb.missing.delete(pb.aliases.get(url)!);
          }
      }
    }
    page = data.nextPageToken || "";
    if (!page) break;
  }
  return { truncated: !stoppedEarly && Boolean(page) };
}

async function deliverContext(
  db: Database,
  pb: PendingBatch,
  workspace: string,
  token: string,
  request: typeof fetch,
  stopped: () => boolean,
  clock: () => number,
  fixedNow: number | undefined,
  baseBackoffMs: number,
) {
  const b = pb.batch;
  if (stopped()) return;
  if (!claimSending(db, b.id)) return;
  const root = stitchWorkspaceUrl(workspace);
  const { state, status, retryAfterMs } = await postStitchContext(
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
    fixedNow,
  );
  if (state === "retry") {
    const responseNow = clock();
    const attempts = pb.attempts + 1;
    const retryMs =
      status === 429
        ? (retryAfterMs ?? DEFAULT_STITCH_BACKOFF_MS)
        : baseBackoffMs * 2 ** Math.min(attempts - 1, 6);
    if (status === 429) recordStitchBackoff(db, responseNow, retryMs);
    db.run("UPDATE feedback SET state='retry', attempts=?, next_retry=? WHERE id=?", [
      attempts,
      responseNow + retryMs,
      b.id,
    ]);
  } else {
    db.run("UPDATE feedback SET state=?, next_retry=0 WHERE id=?", [state, b.id]);
  }
  if (state !== "sent") throw Error("Stitch contexts " + status);
  console.log("Stitch delivered", b.repo, b.pr, pb.tasks.size);
  return true;
}

function stitchLimitWindow(err: unknown, now: number) {
  if (!(err instanceof Error) || !("status" in err) || err.status !== 429) return undefined;
  const receivedAt =
    "receivedAt" in err && typeof err.receivedAt === "number" && Number.isFinite(err.receivedAt)
      ? err.receivedAt
      : now;
  const rawDelay =
    "retryAfterMs" in err &&
    typeof err.retryAfterMs === "number" &&
    Number.isFinite(err.retryAfterMs)
      ? err.retryAfterMs
      : DEFAULT_STITCH_BACKOFF_MS;
  const delay = Math.min(MAX_STITCH_BACKOFF_MS, Math.max(0, Math.round(rawDelay)));
  return { receivedAt, delay, until: receivedAt + delay };
}

// A caller may observe a refusal only after other concurrent requests settle.
// Keep the original response time when the transport already recorded it.
export function recordStitchLimit(db: Database, err: unknown, now = Date.now()): boolean {
  const limit = stitchLimitWindow(err, now);
  if (!limit) return false;
  recordStitchBackoff(db, limit.receivedAt, limit.delay);
  return true;
}

export class StitchLimitCollector {
  private limitError: unknown;
  private limitUntil = -Infinity;
  private firstError: unknown;
  private seenError = false;

  constructor(private readonly db?: Database) {}

  get hasError(): boolean {
    return this.seenError;
  }

  add(err: unknown, now = Date.now()): boolean {
    if (!this.seenError) {
      this.seenError = true;
      this.firstError = err;
    }
    const limit = stitchLimitWindow(err, now);
    if (!limit) return false;
    if (this.db) recordStitchLimit(this.db, err, now);
    if (this.limitError === undefined || limit.until > this.limitUntil) {
      this.limitError = err;
      this.limitUntil = limit.until;
    }
    return true;
  }

  addSettled(results: readonly PromiseSettledResult<unknown>[], now = Date.now()): void {
    for (const res of results) {
      if (res.status === "rejected") this.add(res.reason, now);
    }
  }

  throwIfFailed(): void {
    if (this.limitError !== undefined) throw this.limitError;
    if (this.seenError) throw this.firstError;
  }
}

type SweepFeedbackOptions = {
  activity?: import("./activity").Activity;
  request?: typeof fetch;
  stopped?: (repo: string) => boolean;
  verifyWritable?: (repo: string, workspace: string) => Promise<boolean>;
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
  const fixedNow = options.now;
  const clock = fixedNow !== undefined ? () => fixedNow : () => Date.now();
  if (stitchBackoffUntil(db, clock()) > 0) return;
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
    .all(...enabled, clock());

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
      console.warn("Stitch feedback", b.repo, b.pr, e instanceof Error ? e.message : "unknown");
      continue;
    }
    let group = byWorkspace.get(ws);
    if (!group) {
      group = [];
      byWorkspace.set(ws, group);
    }
    group.push(buildPendingBatch(b, row.attempts));
  }

  const writable = async (b: Batch, ws: string) => {
    if (stopped(b.repo) || workspace(b.repo) !== ws || stitchBackoffUntil(db, clock()))
      return false;
    try {
      return !options.verifyWritable || (await options.verifyWritable(b.repo, ws));
    } catch (err) {
      if (!recordStitchLimit(db, err, clock())) {
        console.warn(
          "Stitch feedback",
          b.repo,
          b.pr,
          err instanceof Error ? err.message : "unknown",
        );
      }
      return false;
    }
  };
  for (const [ws, group] of byWorkspace) {
    if (stitchBackoffUntil(db, clock())) break;
    const checked = new Map<string, boolean>();
    for (const { batch } of group) {
      if (!checked.has(batch.repo)) checked.set(batch.repo, await writable(batch, ws));
      if (stitchBackoffUntil(db, clock())) return;
    }
    const writableGroup = group.filter(({ batch }) => checked.get(batch.repo));
    if (!writableGroup.length) continue;
    let incomplete = false;
    let truncated = false;
    try {
      ({ truncated } = await fetchWorkspaceTasks(
        db,
        ws,
        token,
        writableGroup,
        request,
        stopped,
        clock,
      ));
    } catch (e) {
      options.activity?.record("Error al consultar tareas para los comentarios de Stitch");
      console.warn("Stitch feedback", ws, e instanceof Error ? e.message : "unknown");
      incomplete = true;
    }
    const unwritable = new Set<string>();
    for (const pb of writableGroup) {
      if (stitchBackoffUntil(db, clock())) return;
      if (incomplete && pb.missing.size) continue;
      if (truncated && pb.missing.size && pb.tasks.size) continue;
      const b = pb.batch;
      if (stopped(b.repo) || workspace(b.repo) !== ws) continue;
      if (!pb.tasks.size) {
        recordUnmatched(db, b.id, clock(), maxAttempts, baseBackoffMs, pb.attempts);
        continue;
      }
      // The imported branch can change without changing the workspace ID.
      if (unwritable.has(b.repo)) continue;
      if (!(await writable(b, ws))) {
        unwritable.add(b.repo);
        if (stitchBackoffUntil(db, clock())) return;
        continue;
      }
      try {
        const sent = await deliverContext(
          db,
          pb,
          ws,
          token,
          request,
          () => stopped(b.repo) || workspace(b.repo) !== ws || stitchBackoffUntil(db, clock()) > 0,
          clock,
          fixedNow,
          baseBackoffMs,
        );
        if (sent) options.activity?.record(b.repo + " · Comentarios enviados a Stitch");
      } catch (e) {
        options.activity?.record(b.repo + " · Error al enviar comentarios a Stitch");
        console.warn("Stitch feedback", b.repo, b.pr, e instanceof Error ? e.message : "unknown");
      }
    }
  }
}
