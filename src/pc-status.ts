import type { Database } from "bun:sqlite";
import { type API, billingVariableAPI, GitHubError, githubRetryAt } from "./github";
import { collectMs, separateMs } from "./project-batch";
import { controlProject, deploymentProjects } from "./project-profiles";
import { hasTable } from "./schema";

export const billingRepo = deploymentProjects.find((repo) => repo !== controlProject) ?? "";
const activeLoopPCWindowMs = 180_000;
const maxDateMs = 8_640_000_000_000_000;

type BillingRoute = {
  repo: typeof billingRepo;
  runId: number;
  until: number;
};

type PCQueueItem = {
  repo: string;
  pr: number;
  since: number;
  updated: number;
  direct?: true;
};

type PCQueueSnapshot = {
  count: number;
  oldestSince: number | null;
  items: PCQueueItem[];
};

type BookmarkGroupSnapshot = {
  active?: {
    members: number[];
    pr?: number;
    created: number;
    lastPCWait?: number;
  };
  waiting?: {
    pr: number;
    since: number;
    until: number;
  };
  separate?: {
    members: number[];
    since?: number;
    until?: number;
    reviewUntil?: number;
  };
};

export type PCStatusSnapshot = {
  billing: BillingRoute | null;
  billingUnauthorized?: true;
  queue: PCQueueSnapshot;
  bookmarkGroup: BookmarkGroupSnapshot | null;
};

export function parseBillingVariable(value: unknown, now = Date.now()): BillingRoute | null {
  if (typeof value !== "string") return null;
  const match = /^pc:([1-9]\d*):([1-9]\d*)$/.exec(value.trim());
  if (!match) return null;
  const runId = Number(match[1]);
  const untilSec = Number(match[2]);
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(untilSec)) return null;
  const until = untilSec * 1000;
  if (!Number.isSafeInteger(until) || until > maxDateMs || until <= now) return null;
  return { repo: billingRepo, runId, until };
}

export class BillingRouteCache {
  private cached: BillingRoute | null = null;
  private unauthorized = false;
  constructor(
    private client: () => API = () => billingVariableAPI(billingRepo),
    private retryAt: () => number = githubRetryAt,
  ) {}
  set(route: BillingRoute | null) {
    this.cached = route;
    this.unauthorized = false;
  }
  async refresh({
    repos,
    policy,
    stopped,
    now = Date.now(),
  }: {
    repos: readonly string[];
    policy: string;
    stopped: boolean;
    now?: number;
  }) {
    if (!repos.includes(billingRepo) || policy !== "auto") {
      this.cached = null;
      this.unauthorized = false;
      return;
    }
    if (stopped || this.retryAt() > 0) return;
    try {
      const data = await this.client()("actions/variables/STITCH_PC_BILLING");
      this.cached = parseBillingVariable(data?.value, now);
      this.unauthorized = false;
    } catch (error) {
      if (error instanceof GitHubError) {
        if (error.status === 404) {
          this.cached = null;
          this.unauthorized = false;
          return;
        }
        if (error.status === 401 || (error.status === 403 && this.retryAt() === 0)) {
          this.cached = null;
          this.unauthorized = true;
          return;
        }
      }
      // Preserve any unexpired cached value and authorization state on transient errors or rate limits.
    }
  }
  hasActive(now = Date.now()): boolean {
    return !!this.cached && this.cached.until > now;
  }
  isUnauthorized(policy = "auto"): boolean {
    return policy === "auto" && this.unauthorized;
  }
  snapshot(policy: string, now = Date.now()): BillingRoute | null {
    if (policy !== "auto" || !this.cached || this.cached.until <= now) return null;
    return this.cached;
  }
}

export function pcQueueKey(
  repo: string,
  pr: number,
  head: string,
  base: string,
  run: unknown,
  attempt: unknown,
): string {
  const runPart = typeof run === "number" && Number.isSafeInteger(run) ? run : "";
  const attemptPart = typeof attempt === "number" && Number.isSafeInteger(attempt) ? attempt : "";
  return `${repo}:${pr}:${head}:${base}:${runPart}:${attemptPart}`;
}

export function pcQueueStatus(
  db: Database,
  firstSeen: Map<string, number>,
  repos: readonly string[],
  now = Date.now(),
): PCQueueSnapshot {
  const allowed = [...new Set(repos)];
  if (!allowed.length) {
    firstSeen.clear();
    return { count: 0, oldestSince: null, items: [] };
  }
  const cutoff = now - activeLoopPCWindowMs;
  const placeholders = allowed.map(() => "?").join(",");
  let rows: {
    repo: string;
    pr: number;
    head: string;
    base: string;
    pc: string;
    updated: number;
  }[];
  try {
    rows = db
      .query<
        { repo: string; pr: number; head: string; base: string; pc: string; updated: number },
        (string | number)[]
      >(
        `SELECT repo,pr,head,base,pc,updated FROM loop_pc WHERE pc IS NOT NULL AND updated>? AND repo IN (${placeholders}) ORDER BY updated ASC`,
      )
      .all(cutoff, ...allowed);
  } catch {
    firstSeen.clear();
    return { count: 0, oldestSince: null, items: [] };
  }
  const runningCI = new Map<string, number>();
  if (hasTable(db, "project_registry")) {
    try {
      const activeCI = db
        .query<{ repo: string; ci_pr: number }, (string | number)[]>(
          `SELECT repo,ci_pr FROM project_registry WHERE ci_pr IS NOT NULL AND ci_at IS NOT NULL AND ci_at>? AND repo IN (${placeholders})`,
        )
        .all(cutoff, ...allowed);
      for (const entry of activeCI) runningCI.set(entry.repo, entry.ci_pr);
    } catch {
      // Ignore older project_registry schemas without ci_pr/ci_at columns.
    }
  }
  const liveKeys = new Set<string>();
  const items: PCQueueItem[] = [];
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.pc);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.inactive) continue;
    if (runningCI.get(row.repo) === row.pr) continue;
    const key = pcQueueKey(row.repo, row.pr, row.head, row.base, parsed.run, parsed.attempt);
    liveKeys.add(key);
    const prev = firstSeen.get(key);
    const observed = Math.min(row.updated, now);
    const since = prev !== undefined ? Math.min(prev, observed) : observed;
    firstSeen.set(key, since);
    items.push({
      repo: row.repo,
      pr: row.pr,
      since,
      updated: row.updated,
      ...(parsed.direct === true ? { direct: true } : {}),
    });
  }
  for (const key of firstSeen.keys()) {
    if (!liveKeys.has(key)) firstSeen.delete(key);
  }
  items.sort((a, b) => a.since - b.since);
  return {
    count: items.length,
    oldestSince: items.length ? items[0].since : null,
    items,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePRNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseMemberPR(value: unknown): number | null {
  return isRecord(value) ? parsePRNumber(value.pr) : null;
}

function parseMemberList(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const prs: number[] = [];
  for (const member of value) {
    const pr = parseMemberPR(member);
    if (pr === null) return null;
    prs.push(pr);
  }
  return prs;
}

export function bookmarkGroupStatus(
  db: Database,
  workspace: string,
  repo = billingRepo,
): BookmarkGroupSnapshot | null {
  if (!workspace) return null;
  let row: { data: string } | null;
  try {
    row = hasTable(db, "project_batch_state")
      ? db
          .query<{ data: string }, [string, string]>(
            "SELECT data FROM project_batch_state WHERE repo=? AND workspace=?",
          )
          .get(repo, workspace)
      : db
          .query<{ data: string }, [string]>("SELECT data FROM bookmark_groups WHERE workspace=?")
          .get(workspace);
  } catch {
    return null;
  }
  if (!row) return null;
  let state: unknown;
  try {
    state = JSON.parse(row.data);
  } catch {
    return null;
  }
  if (!isRecord(state)) return null;
  const result: BookmarkGroupSnapshot = {};
  if (isRecord(state.active) && isFiniteNumber(state.active.created)) {
    const members = parseMemberList(state.active.members);
    if (members) {
      const activePR = parsePRNumber(state.active.pr);
      result.active = {
        members,
        created: state.active.created,
        ...(activePR !== null ? { pr: activePR } : {}),
        ...(isFiniteNumber(state.active.lastPCWait) ? { lastPCWait: state.active.lastPCWait } : {}),
      };
    }
  }
  if (isRecord(state.waiting) && isFiniteNumber(state.waiting.since)) {
    const pr = parseMemberPR(state.waiting.member);
    if (pr !== null) {
      result.waiting = {
        pr,
        since: state.waiting.since,
        until: state.waiting.since + collectMs,
      };
    }
  }
  const separateMembers = parseMemberList(state.separate);
  if (separateMembers && Array.isArray(state.separate)) {
    const first = state.separate[0];
    const reviewUntil =
      isRecord(first) && isFiniteNumber(first.reviewUntil) ? first.reviewUntil : undefined;
    const since = isFiniteNumber(state.since) ? state.since : undefined;
    result.separate = {
      members: separateMembers,
      ...(since !== undefined ? { since } : {}),
      ...(reviewUntil !== undefined
        ? { reviewUntil, until: reviewUntil }
        : since !== undefined
          ? { until: since + separateMs }
          : {}),
    };
  }
  return result.active || result.waiting || result.separate ? result : null;
}
