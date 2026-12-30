import type { batchSummaries, classify } from "./metrics";
import type { Processing } from "./processing";
import type { Repo } from "./queue";
import type { BlockResolutions } from "./review/block-resolution";
import { assessmentField, feedbackField, feedbackKind, repairReviewer } from "./review/contract";
import { assessmentModel } from "./review/manual";
import type { Provider } from "./review/providers";
import {
  canUnblock,
  discardedSource,
  fixingCI,
  hasFeedback,
  matchesRevision,
  openPR,
  prStateCode,
  verdictKey,
} from "./review/ui/classification";
import type { RecoveryEligibility } from "./worker";

export { canUnblock, discardedSource, openPR, prStateCode };

type ReviewAction = {
  kind?: typeof feedbackKind;
  status: string;
  error?: string | null;
  commentId?: number;
  requested?: number;
  previous?: { sha: string; commentId: number; requested: number };
};
export type ClassifiedRow = ReturnType<typeof classify>[number] & {
  integration?: boolean;
  originBatchId?: string;
  loopPR?: boolean;
  canRecheckLoop?: boolean;
  loopBlock?: string;
  loopRetryAt?: number;
  loopFailed?: boolean;
  loopManual?: boolean;
  conflictFix?: { result?: string; [key: string]: unknown };
  resolution?: ReturnType<BlockResolutions["action"]>;
  reviewAction?: ReviewAction;
  canMerge?: boolean;
  processing?: Processing;
};
type ProcessingCounts = {
  "": number;
  eligible: number;
  active: number;
  blocked: number;
  manual: number;
  closed: number;
};
export type BaseBatchSummary = ReturnType<typeof batchSummaries>[number] & {
  loop?: {
    kind: "individual" | "group";
    reviewer?: Provider;
    detail: string;
    merge?: string;
  };
  retryHead?: string;
  recoveryEligibility?: RecoveryEligibility;
};
type EnrichedBatchItem = BaseBatchSummary["items"][number] & {
  title?: string;
  currentSha?: string;
  conflict?: boolean;
  latestBatchId?: string;
  prRow?: ClassifiedRow;
};
export type BatchSummary = Omit<BaseBatchSummary, "items"> & {
  items: EnrichedBatchItem[];
  totalItems?: number;
};
type SummaryCounts = {
  open: number;
  actionable: number;
  integrations: number;
  unassigned: number;
  integrated: number;
  onHold: number;
  integratedBatches: number;
};
type CategoryKey = "open" | "reviewed" | "modified" | "rejected";
type CategoryChart = {
  total: number;
  counts: number[];
  history: number[];
};
type RepoCharts = Record<CategoryKey, CategoryChart> & {
  period: { since: string | null; daysPerPoint: number };
};
type BatchLinkStub = {
  id: string;
  pr?: number;
};

const DEFAULT_BATCH_PAGE_SIZE = 6;
const DEFAULT_PR_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;

const ACTIVE_STATES = new Set(["awaiting", "checking", "merging", "closing"]);
const CATEGORIES: CategoryKey[] = ["open", "reviewed", "modified", "rejected"];
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Argentina/Buenos_Aires",
});

export function dayKey(now = Date.now()): string {
  return DAY_FORMAT.format(now);
}

const prKey = (repo: string, num: number) => repo + "/" + num;

function parsePage(raw: string | null): number {
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function parsePageSize(raw: string | null, fallback: number, max = MAX_PAGE_SIZE): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

function isExcludedDiscardedClosedPR(
  r: ClassifiedRow,
  byBatch: ReadonlyMap<string, BaseBatchSummary>,
): boolean {
  return (
    r.state === "CLOSED" && discardedSource(r.batchId ? byBatch.get(r.batchId) : undefined, r.num)
  );
}

function matchesCategory(r: ClassifiedRow, category: string): boolean {
  if (!category) return true;
  if (category === "open") return openPR(r) && !r.integration;
  if (category === "reviewed") return Boolean(r.reviewed);
  if (category === "modified") return Boolean(r.modified);
  if (category === "rejected") return Boolean(r.rejected);
  return false;
}

// History arrives newest first. A retry can move just one PR out of a group.
// Project the compact rows without changing the full attempts used in detail.
export function latestBatches(
  history: BaseBatchSummary[],
): Array<BaseBatchSummary & { totalItems?: number }> {
  const seen = new Set<string>();
  const rows: Array<BaseBatchSummary & { totalItems?: number }> = [];
  for (const batch of history) {
    const items = batch.items.filter(({ pr }) => {
      const k = batch.repo + "/" + pr;
      if (seen.has(k)) return false;
      seen.add(k);
      // A discarded source must not expose its previous attempt again.
      return !discardedSource(batch, pr);
    });
    if (items.length)
      rows.push(
        items.length === batch.items.length
          ? batch
          : { ...batch, items, totalItems: batch.items.length },
      );
  }
  return rows;
}

function matchesReview(
  b: BaseBatchSummary | BatchSummary | undefined,
  item:
    | {
        repo?: string;
        [feedbackField]?: string;
        reviewAction?: { status?: string };
        classification?: { level?: string };
        preliminary?: { level?: string };
        primary?: { model?: string; verdict?: string };
      }
    | undefined,
  filters: { model: string; verdict: string; level: string },
  enabledRepos?: ReadonlySet<string>,
): boolean {
  const reviewer = b?.selected
    ? b.selectionReviewer
    : b?.loop
      ? b.loop.reviewer
      : b?.[assessmentField]
        ? assessmentModel
        : fixingCI(b)
          ? repairReviewer
          : !b && hasFeedback(item)
            ? feedbackKind
            : b?.cli || b?.cloud
              ? item?.primary?.model
              : b?.review?.model;
  if (filters.model && (reviewer || "unknown") !== filters.model) return false;
  if (filters.verdict && verdictKey(b, item, enabledRepos) !== filters.verdict) return false;
  return (
    !filters.level ||
    (item?.classification?.level || item?.preliminary?.level || "unknown") === filters.level
  );
}

export function indexRows(rows: ClassifiedRow[]) {
  const byPR = new Map<string, ClassifiedRow>();
  for (const r of rows) byPR.set(prKey(r.repo, r.num), r);
  return byPR;
}

export function indexBatches(batches: BaseBatchSummary[]) {
  const byBatch = new Map<string, BaseBatchSummary>();
  for (const b of batches) byBatch.set(b.id, b);
  return byBatch;
}

type QueryIndexes = {
  work?: import("./project-planner").ProjectWork[];
  byPR?: Map<string, ClassifiedRow>;
  byBatch?: Map<string, BaseBatchSummary>;
  latest?: Array<BaseBatchSummary & { totalItems?: number }>;
  projectMap?: ReturnType<typeof latestBatches>;
};

function enrichBatch(
  batch: BaseBatchSummary & { totalItems?: number },
  byPR: Map<string, ClassifiedRow>,
  includeDetail = false,
): BatchSummary {
  return {
    ...batch,
    items: batch.items.map((item) => {
      const r = byPR.get(prKey(batch.repo, item.pr));
      const sameSha = Boolean(r && matchesRevision(item, r.sha));
      return {
        ...item,
        ...(sameSha && r?.title ? { title: r.title } : {}),
        ...(sameSha && r?.conflict ? { conflict: true } : {}),
        ...(r?.sha ? { currentSha: r.sha } : {}),
        ...(includeDetail && sameSha && r?.batchId ? { latestBatchId: r.batchId } : {}),
        ...(!batch.loop &&
        r &&
        ((includeDetail && r.batchId === batch.id) || r.resolution?.batch === batch.id)
          ? { prRow: r }
          : {}),
      };
    }),
  };
}

export function computeSummary(
  repos: Repo[],
  rows: ClassifiedRow[],
  batches: BaseBatchSummary[],
  latest?: Array<BaseBatchSummary & { totalItems?: number }>,
): Record<string, SummaryCounts> {
  const empty = (): SummaryCounts => ({
    open: 0,
    actionable: 0,
    integrations: 0,
    unassigned: 0,
    integrated: 0,
    onHold: 0,
    integratedBatches: 0,
  });
  const result: Record<string, SummaryCounts> = { "": empty() };
  for (const repo of repos) result[repo] = empty();

  for (const r of rows) {
    const targets = [result[""], result[r.repo]].filter(Boolean);
    for (const bucket of targets) {
      if (openPR(r)) {
        if (r.integration) {
          bucket.integrations++;
        } else {
          bucket.open++;
          if (canUnblock(r)) bucket.actionable++;
          if (!r.batchId) bucket.unassigned++;
        }
      }
      if (r.integrated) bucket.integrated++;
    }
  }
  for (const b of latest ?? latestBatches(batches)) {
    const targets = [result[""], result[b.repo]].filter(Boolean);
    for (const bucket of targets) {
      if (b.state === "hold") bucket.onHold++;
      if (b.state === "done") bucket.integratedBatches++;
    }
  }
  return result;
}

export function computeProcessingCounts(
  repos: Repo[],
  rows: ClassifiedRow[],
  batches: BaseBatchSummary[] = [],
): Record<string, ProcessingCounts> {
  const empty = (): ProcessingCounts => ({
    "": 0,
    eligible: 0,
    active: 0,
    blocked: 0,
    manual: 0,
    closed: 0,
  });
  const result: Record<string, ProcessingCounts> = { "": empty() };
  for (const repo of repos) result[repo] = empty();
  const byBatch = new Map<string, BaseBatchSummary>();
  for (const b of batches) byBatch.set(b.id, b);

  for (const r of rows) {
    if (r.integrated || r.integration || isExcludedDiscardedClosedPR(r, byBatch)) continue;
    const targets = [result[""], result[r.repo]].filter(Boolean);
    const status = r.processing?.status;
    for (const bucket of targets) {
      bucket[""]++;
      if (status && status in bucket) bucket[status]++;
    }
  }
  return result;
}

export function computeCharts(
  repos: Repo[],
  rows: ClassifiedRow[],
  now = Date.now(),
): Record<string, RepoCharts> {
  // Use calendar dates in Buenos Aires, including updates close to midnight UTC.
  const day = 86_400_000;
  const today = Date.parse(dayKey(now));
  const sources = rows
    .filter((r) => !r.integration)
    .map((row) => {
      const stamp = Date.parse(row.updated);
      const date = Number.isFinite(stamp) ? Date.parse(dayKey(stamp)) : NaN;
      return { row, age: date <= today ? (today - date) / day : -1 };
    });
  const byRepo = Map.groupBy(sources, ({ row }) => row.repo);

  function chartsFor(scope: typeof sources): RepoCharts {
    const oldest = scope.reduce((max, { age }) => Math.max(max, age), -1);
    // Bound the payload even for years of activity. All four curves share one axis.
    const daysPerPoint = Math.max(1, Math.ceil((oldest + 1) / 28));
    const points = Math.ceil((oldest + 1) / daysPerPoint);
    const since = oldest < 0 ? null : new Date(today - oldest * day).toISOString().slice(0, 10);
    const empty = (): CategoryChart => ({
      total: 0,
      counts: Array(14).fill(0),
      history: Array(points).fill(0),
    });
    const charts = {
      period: { since, daysPerPoint },
      open: empty(),
      reviewed: empty(),
      modified: empty(),
      rejected: empty(),
    };
    for (const { row, age } of scope) {
      for (const cat of CATEGORIES) {
        if (!matchesCategory(row, cat)) continue;
        const chart = charts[cat];
        chart.total++;
        if (age < 0) continue;
        chart.history[Math.floor((oldest - age) / daysPerPoint)]++;
        // Older dashboard tabs still expect 14 daily counts ending today.
        if (age < 14) chart.counts[13 - age]++;
      }
    }
    return charts;
  }

  const result: Record<string, RepoCharts> = { "": chartsFor(sources) };
  for (const repo of repos) result[repo] = chartsFor(byRepo.get(repo) ?? []);
  return result;
}

// Avoid serializing every matching PR on each poll. The confirmation dialog
// requests the complete selection on demand if it exceeds one page.
function bulkSelection(params: URLSearchParams, rows: ClassifiedRow[], pageSize: number) {
  return {
    unblockCount: rows.length,
    unblockTargets: rows.length <= pageSize || params.get("targets") === "1" ? rows : [],
  };
}

// Review outcomes describe an attempt. A recovery or a successful integration
// can retain the original blocker without being a failed attempt itself.
function failedBatch(b: BaseBatchSummary) {
  if (["hold", "observing", "retryQueued"].includes(b.state)) return true;
  if (b.state !== "waiting" || b.waitingOnPC) return false;
  const failed = (key: string) => ["failed", "blocked", "manual"].includes(key);
  return failed(verdictKey(b, undefined)) || b.items.some((item) => failed(verdictKey(b, item)));
}

export function queryBatches(
  batches: BaseBatchSummary[],
  rows: ClassifiedRow[],
  params: URLSearchParams,
  stopped: readonly string[] = [],
  indexes?: Pick<QueryIndexes, "byPR" | "latest" | "projectMap" | "work">,
) {
  const byPR = indexes?.byPR ?? indexRows(rows);
  const isStopped = (r: string) => stopped.includes("*") || stopped.includes(r);
  const repo = params.get("repo") ?? "";
  const stage = params.get("stage") ?? "";
  const level = params.get("level") ?? "";
  const model = params.get("model") ?? "";
  const verdict = params.get("verdict") ?? "";
  const query = (params.get("q") ?? "").trim().toLowerCase();
  const order = params.get("order") ?? "";
  const mode = params.get("map");
  const overview = mode === "overview";
  const failures = mode === "failed";
  const projectMap =
    mode === "current" || (stage === "active" && !failures && indexes?.projectMap !== undefined);
  const pageSize = projectMap
    ? Math.max(4, indexes?.work ? (indexes.projectMap?.length ?? 0) + indexes.work.length : 0)
    : parsePageSize(params.get("pageSize"), DEFAULT_BATCH_PAGE_SIZE);
  const requestedPage = parsePage(params.get("page"));
  const numericQuery = /^#?\d{1,6}$/.test(query) ? Number(query.replace("#", "")) : null;

  const latestParam = params.get("latest") ?? "";
  const latestOnly = latestParam === "1" || latestParam === "true";
  const historyMode =
    !latestOnly ||
    stage === "superseded" ||
    stage === "discarded" ||
    (query.length >= 7 && batches.some((b) => b.id.startsWith(query)));
  const source = projectMap
    ? (indexes?.projectMap ?? [])
    : historyMode
      ? batches
      : (indexes?.latest ?? latestBatches(batches));

  const live = new Set(indexes?.projectMap?.map((b) => b.id));
  const pending = (b: BaseBatchSummary) =>
    !live.has(b.id) && !["done", "discarded", "superseded"].includes(b.state) && !failedBatch(b);
  const matchesBatch = (b: BaseBatchSummary & { totalItems?: number }) => {
    if (repo && b.repo !== repo) return false;
    if (!b.items.some((item) => matchesReview(b, item, { model, verdict, level }))) return false;
    if (stage === "pending") {
      if (!pending(b)) return false;
    } else if (stage === "observing" || stage === "discarded") {
      if (!b.recovery?.some((x) => x.status === stage && b.items.some((i) => i.pr === x.pr)))
        return false;
    } else if (
      stage === "active"
        ? (!projectMap && (b.loop || !ACTIVE_STATES.has(b.state))) || isStopped(b.repo)
        : stage && b.state !== stage
    )
      return false;
    if (!query) return true;
    if (numericQuery !== null) {
      return (
        b.pr === numericQuery ||
        b.previous_pr === numericQuery ||
        b.items.some((i) => i.pr === numericQuery)
      );
    }
    const terms: (string | number | undefined)[] = [
      b.repo,
      b.id,
      b.loop && "loop",
      b.loop?.reviewer,
      b.loop?.merge,
      b.loop?.detail,
      b.review?.model,
      b[assessmentField] ? assessmentModel : "",
      b.pr ? "#" + b.pr : "",
      b.previous_pr ? "#" + b.previous_pr : "",
    ];
    for (const i of b.items) {
      const r = byPR.get(prKey(b.repo, i.pr));
      terms.push(
        "#" + i.pr,
        i.sha,
        i.finalSha,
        i.primary?.model,
        r && matchesRevision(i, r.sha) ? r.title || "" : "",
      );
    }
    return terms.join(" ").toLowerCase().includes(query);
  };

  const matches = source.filter(matchesBatch);
  const failed =
    overview || failures || mode === "results"
      ? matches.filter((b) => !live.has(b.id) && failedBatch(b))
      : undefined;
  const filtered = overview
    ? matches.filter((b) => b.state === "done")
    : failures
      ? (failed ?? [])
      : matches;
  if (projectMap) filtered.splice(pageSize);

  if (order === "old") filtered.reverse();

  const running = overview ? (indexes?.projectMap ?? []).filter(matchesBatch) : [];
  const filterBatches =
    overview || failures || projectMap || Boolean(query || stage || level || model || verdict);
  const unblockTargets: ClassifiedRow[] = [];
  if (filterBatches) {
    for (const b of overview ? running : filtered) {
      if (b.loop) continue;
      for (const item of b.items) {
        if (!matchesBatch({ ...b, items: [item] })) continue;
        const r = byPR.get(prKey(b.repo, item.pr));
        if (r && r.batchId === b.id && canUnblock(r)) unblockTargets.push(r);
      }
    }
  } else {
    for (const r of rows) {
      if ((!repo || r.repo === repo) && canUnblock(r)) unblockTargets.push(r);
    }
  }

  const work =
    projectMap || overview
      ? indexes?.work?.filter(
          (p) =>
            (!repo || p.repo === repo) &&
            !level &&
            !model &&
            !verdict &&
            (!stage || stage === "active") &&
            (!query || p.repo.includes(query) || p.pr === numericQuery),
        )
      : undefined;
  // Only the result list is paginated. Keep active projects visible on every page.
  const total = filtered.length + (projectMap ? (work?.length ?? 0) : 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, pages - 1);
  const start = page * pageSize;
  const items = filtered.slice(start, start + pageSize).map((b) => enrichBatch(b, byPR));

  return {
    ...(work && { work }),
    ...(failed && { failedCount: failed.length }),
    ...(overview && {
      running: running.map((b) => enrichBatch(b, byPR)),
      waitingCount: matches.filter(pending).length,
    }),
    items,
    total,
    page,
    pageSize,
    pages,
    ...bulkSelection(params, unblockTargets, pageSize),
  };
}

export function queryPRs(
  rows: ClassifiedRow[],
  batches: BaseBatchSummary[],
  params: URLSearchParams,
  enabledRepos?: ReadonlySet<string>,
  batchRepos?: readonly string[],
  indexes?: Pick<QueryIndexes, "byPR" | "byBatch">,
) {
  const byBatch = indexes?.byBatch ?? indexBatches(batches);

  const repo = params.get("repo") ?? "";
  const category = params.get("category") ?? "";
  const looseParam = params.get("loose") ?? "";
  const loose = looseParam === "1" || looseParam === "true";
  const integratedParam = params.get("integrated") ?? "";
  const state = params.get("state") ?? "";
  const eligibility = params.get("eligibility") ?? "";
  const review = params.get("review") ?? "";
  const base = params.get("base") ?? "";
  const level = params.get("level") ?? "";
  const model = params.get("model") ?? "";
  const verdict = params.get("verdict") ?? "";
  const processing = params.get("processing") ?? "";
  const query = (params.get("q") ?? "").trim().toLowerCase();
  const order = params.get("order") ?? "";
  const pageSize = parsePageSize(params.get("pageSize"), DEFAULT_PR_PAGE_SIZE);
  const requestedPage = parsePage(params.get("page"));
  const numericQuery = /^#?\d{1,6}$/.test(query) ? Number(query.replace("#", "")) : null;

  const filtered = rows.filter((r) => {
    if (repo && r.repo !== repo) return false;
    if (state !== "integration" && r.integration) return false;
    if (eligibility) {
      if (
        !r.eligibility ||
        r.batchId ||
        r.state !== "OPEN" ||
        r.draft ||
        r.base !== "develop" ||
        (batchRepos && !batchRepos.includes(r.repo)) ||
        (enabledRepos && !enabledRepos.has(r.repo))
      )
        return false;
      if ((r.eligibility.status === "excluded" ? "excluded" : "waiting") !== eligibility)
        return false;
    }
    if (loose && (!openPR(r) || r.batchId || r.integration)) return false;
    const batch = r.batchId ? byBatch.get(r.batchId) : undefined;
    const item = batch ? batch.items.find((i) => i.pr === r.num && matchesRevision(i, r.sha)) : r;
    if (!matchesReview(batch, item, { model, verdict, level }, enabledRepos)) return false;
    if (!matchesCategory(r, category) || (base && r.base !== base)) return false;
    if (state === "actionable") {
      if (!canUnblock(r)) return false;
    } else if (state === "integration") {
      if (!openPR(r) || !r.integration) return false;
    } else if (state === "open" || state === "draft") {
      if (!openPR(r) || r.integration || Boolean(r.draft) !== (state === "draft")) return false;
    } else if (state && prStateCode(r) !== state) return false;
    if (review === "pending") {
      if (r.reviewed || r.rejected) return false;
    } else if (review === "reviewed") {
      if (!r.reviewed) return false;
    } else if (review === "rejected") {
      if (!r.rejected) return false;
    } else if (review) {
      return false;
    }
    if (!query) return true;
    if (numericQuery !== null) {
      if (r.num === numericQuery || r.batch === numericQuery) return true;
      return Boolean(!query.startsWith("#") && r.processing?.reason.match(/\d+/g)?.includes(query));
    }
    return [
      r.repo,
      r.title || "",
      "#" + r.num,
      r.batchId || r.originBatchId || "",
      r.batch ? "#" + r.batch : "",
      r.processing?.reason || "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(query);
  });

  const unmerged: ClassifiedRow[] = [];
  const merged: ClassifiedRow[] = [];
  for (const r of filtered) {
    if (r.integrated) merged.push(r);
    else unmerged.push(r);
  }
  const hideDiscardedParam = params.get("hideDiscarded") ?? "";
  const hideDiscarded = hideDiscardedParam === "1" || hideDiscardedParam === "true";
  const visibleUnmerged =
    hideDiscarded && processing !== "closed" && state !== "closed"
      ? unmerged.filter((r) => !isExcludedDiscardedClosedPR(r, byBatch))
      : unmerged;
  const unmergedTotal = visibleUnmerged.length;
  const integratedTotal = merged.length;

  const isIntegratedList = integratedParam === "1" || integratedParam === "true";
  const isUnmergedList = integratedParam === "0" || integratedParam === "false";
  const scoped = isIntegratedList ? merged : isUnmergedList ? visibleUnmerged : filtered;

  const processingCounts: ProcessingCounts = {
    "": scoped.length,
    eligible: 0,
    active: 0,
    blocked: 0,
    manual: 0,
    closed: 0,
  };
  for (const r of scoped) {
    const status = r.processing?.status;
    if (status && status in processingCounts) processingCounts[status]++;
  }

  const results = processing ? scoped.filter((r) => r.processing?.status === processing) : scoped;

  if (order === "old") results.reverse();

  const unblockTargets = isIntegratedList ? [] : results.filter(canUnblock);

  const total = results.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, pages - 1);
  const start = page * pageSize;
  const items = results.slice(start, start + pageSize);

  const byPR = indexes?.byPR ?? indexRows(rows);
  const linkedBatches: Record<string, BatchSummary> = {};
  for (const r of items) {
    const batchId = r.batchId || r.originBatchId;
    if (batchId && !linkedBatches[batchId]) {
      const b = byBatch.get(batchId);
      if (b) linkedBatches[batchId] = enrichBatch(b, byPR);
    }
  }

  return {
    items,
    batches: linkedBatches,
    total,
    unmergedTotal,
    integratedTotal,
    processingCounts,
    ...bulkSelection(params, unblockTargets, pageSize),
    page,
    pageSize,
    pages,
  };
}

function linkStub(b: BaseBatchSummary | undefined): BatchLinkStub | undefined {
  if (!b) return undefined;
  return b.pr !== undefined ? { id: b.id, pr: b.pr } : { id: b.id };
}

export function batchDetailData(
  id: string,
  batches: BaseBatchSummary[],
  rows: ClassifiedRow[],
  indexes?: Pick<QueryIndexes, "byPR" | "byBatch">,
) {
  const byBatch = indexes?.byBatch ?? indexBatches(batches);

  const target = byBatch.get(id);
  if (!target) return null;

  const index = batches.findIndex((a) => a.id === id);
  const byPR = indexes?.byPR ?? indexRows(rows);
  const batch = enrichBatch(target, byPR, true);
  const parent = target.isolatedFrom ? linkStub(byBatch.get(target.isolatedFrom)) : undefined;
  const previous = target.previous_pr
    ? linkStub(
        batches.find((a, i) => i > index && a.repo === target.repo && a.pr === target.previous_pr),
      )
    : undefined;
  const next = target.pr
    ? linkStub(
        batches.findLast(
          (a, i) => i < index && a.repo === target.repo && a.previous_pr === target.pr,
        ),
      )
    : undefined;
  const recoveryNext: Record<string, BatchLinkStub> = {};
  if (target.recovery) {
    for (const entry of target.recovery) {
      if (entry.next) {
        const stub = linkStub(byBatch.get(entry.next));
        if (stub) recoveryNext[entry.next] = stub;
      }
    }
  }
  const itemParents: Record<string, BatchLinkStub> = {};
  for (const item of target.items) {
    if (item.parentBatch && !itemParents[item.parentBatch]) {
      const stub = linkStub(byBatch.get(item.parentBatch));
      if (stub) itemParents[item.parentBatch] = stub;
    }
  }
  return {
    batch,
    ...(parent ? { parent } : {}),
    ...(previous ? { previous } : {}),
    ...(next ? { next } : {}),
    recoveryNext,
    itemParents,
  };
}

export function prDetailData(
  repo: string,
  num: number,
  rows: ClassifiedRow[],
  batches: BaseBatchSummary[],
  indexes?: Pick<QueryIndexes, "byPR" | "byBatch">,
) {
  const pr = indexes?.byPR
    ? indexes.byPR.get(prKey(repo, num))
    : rows.find((r) => r.repo === repo && r.num === num);
  if (!pr) return null;

  const byPR = indexes?.byPR ?? indexRows(rows);
  const targetBatchId = pr.batchId || pr.originBatchId;
  const currentBatch = targetBatchId
    ? indexes?.byBatch
      ? indexes.byBatch.get(targetBatchId)
      : batches.find((b) => b.id === targetBatchId)
    : undefined;
  const history: Array<{
    id: string;
    pr?: number;
    sha: string;
    finalSha?: string;
  }> = [];
  for (const b of batches) {
    if (b.repo !== repo) continue;
    const item = b.items.find((i) => i.pr === num);
    if (item) {
      history.push({
        id: b.id,
        ...(b.pr !== undefined ? { pr: b.pr } : {}),
        sha: item.sha,
        ...(item.finalSha ? { finalSha: item.finalSha } : {}),
      });
    }
  }
  return {
    pr,
    ...(currentBatch ? { batch: enrichBatch(currentBatch, byPR) } : {}),
    history,
  };
}
