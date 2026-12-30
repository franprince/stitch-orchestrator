import type { Database } from "bun:sqlite";
import { type API, billingVariableAPI, GitHubError, githubRetryAt } from "./github";
import { collectMs, separateMs } from "./project-batch";
import { controlProject, deploymentProjects } from "./project-profiles";
import { hasTable } from "./schema";

export const billingRepo = deploymentProjects.find((repo) => repo !== controlProject) ?? "";
const activeLoopPCWindowMs = 180_000;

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
  if (until <= now) return null;
  return { repo: billingRepo, runId, until };
}

export class BillingRouteCache {
  private cached: BillingRoute | null = null;
  constructor(
    private client: () => API = () => billingVariableAPI(billingRepo),
    private retryAt: () => number = githubRetryAt,
  ) {}
  set(route: BillingRoute | null) {
    this.cached = route;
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
      return;
    }
    if (stopped || this.retryAt() > 0) return;
    try {
      const data = await this.client()("actions/variables/STITCH_PC_BILLING");
      this.cached = parseBillingVariable(data?.value, now);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) {
        this.cached = null;
      }
      // Preserve any unexpired cached value on transient errors or rate limits.
    }
  }
  hasActive(now = Date.now()): boolean {
    return !!this.cached && this.cached.until > now;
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
    created?: number | null;
  }[];
  try {
    rows = db
      .query<
        {
          repo: string;
          pr: number;
          head: string;
          base: string;
          pc: string;
          updated: number;
          created: number | null;
        },
        (string | number)[]
      >(
        `SELECT repo,pr,head,base,pc,updated,created FROM loop_pc WHERE pc IS NOT NULL AND updated>? AND repo IN (${placeholders}) ORDER BY updated ASC`,
      )
      .all(cutoff, ...allowed);
  } catch {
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
  }
  const liveKeys = new Set<string>();
  const items: PCQueueItem[] = [];
  for (const row of rows) {
    let parsed: { run?: unknown; attempt?: unknown; inactive?: boolean; direct?: boolean } | null =
      null;
    try {
      parsed = JSON.parse(row.pc);
    } catch {
      continue;
    }
    if (!parsed || parsed.inactive) continue;
    const key = pcQueueKey(row.repo, row.pr, row.head, row.base, parsed.run, parsed.attempt);
    liveKeys.add(key);
    const prev = firstSeen.get(key);
    const initial =
      typeof row.created === "number" && Number.isFinite(row.created) && row.created > 0
        ? Math.min(row.created, row.updated)
        : row.updated;
    const observed = Math.min(initial, now);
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

type StoredGroupMember = { pr: number; sha: string; reviewUntil?: number };
type StoredGroupState = {
  active?: {
    members?: StoredGroupMember[];
    pr?: number;
    created?: number;
    lastPCWait?: number;
  };
  waiting?: {
    member?: StoredGroupMember;
    since?: number;
  };
  separate?: StoredGroupMember[];
  since?: number;
};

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
  let state: StoredGroupState;
  try {
    state = JSON.parse(row.data);
  } catch {
    return null;
  }
  const result: BookmarkGroupSnapshot = {};
  if (state.active?.members?.length && typeof state.active.created === "number") {
    result.active = {
      members: state.active.members.map((m) => m.pr),
      created: state.active.created,
      ...(typeof state.active.pr === "number" ? { pr: state.active.pr } : {}),
      ...(typeof state.active.lastPCWait === "number"
        ? { lastPCWait: state.active.lastPCWait }
        : {}),
    };
  }
  if (
    state.waiting?.member &&
    typeof state.waiting.member.pr === "number" &&
    typeof state.waiting.since === "number"
  ) {
    result.waiting = {
      pr: state.waiting.member.pr,
      since: state.waiting.since,
      until: state.waiting.since + collectMs,
    };
  }
  if (state.separate?.length) {
    const reviewUntil =
      typeof state.separate[0]?.reviewUntil === "number"
        ? state.separate[0].reviewUntil
        : undefined;
    result.separate = {
      members: state.separate.map((m) => m.pr),
      ...(typeof state.since === "number" ? { since: state.since } : {}),
      ...(reviewUntil !== undefined
        ? { reviewUntil, until: reviewUntil }
        : typeof state.since === "number"
          ? { until: state.since + separateMs }
          : {}),
    };
  }
  return result.active || result.waiting || result.separate ? result : null;
}
