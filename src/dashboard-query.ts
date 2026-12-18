import type { BlockResolutions } from "./block-resolution";
import type { classify, batchSummaries } from "./metrics";
import type { Processing } from "./processing";
import type { Repo } from "./queue";

export type ReviewAction = {
  kind?: "codex";
  status: string;
  error?: string | null;
  commentId?: number;
  requested?: number;
  previous?: { sha: string; commentId: number; requested: number };
};
export type ClassifiedRow = ReturnType<typeof classify>[number] & {
  resolution?: ReturnType<BlockResolutions["action"]>;
  reviewAction?: ReviewAction;
  canMerge?: boolean;
  processing?: Processing;
};
export type ProcessingCounts = {
  "": number;
  eligible: number;
  active: number;
  blocked: number;
  manual: number;
  closed: number;
};
export type BaseBatchSummary = ReturnType<typeof batchSummaries>[number] & {
  retryHead?: string;
};
export type EnrichedBatchItem = BaseBatchSummary["items"][number] & {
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
export type SummaryCounts = {
  open: number;
  unassigned: number;
  integrated: number;
  onHold: number;
  integratedBatches: number;
};
export type CategoryKey = "open" | "reviewed" | "modified" | "rejected";
export type CategoryChart = {
  total: number;
  counts: number[];
};
export type RepoCharts = Record<CategoryKey, CategoryChart>;
export type BatchLinkStub = {
  id: string;
  pr?: number;
};

export const DEFAULT_BATCH_PAGE_SIZE = 6;
export const DEFAULT_PR_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 50;

const ACTIVE_STATES = new Set(["awaiting", "checking", "merging", "closing"]);
const CATEGORIES: CategoryKey[] = ["open", "reviewed", "modified", "rejected"];
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Argentina/Buenos_Aires",
});

const prKey = (repo: string, num: number) => repo + "/" + num;
const matchesRevision = (
  item: { sha: string; finalSha?: string },
  sha: string,
) => item.sha === sha || Boolean(item.finalSha && item.finalSha === sha);

export function parsePage(raw: string | null): number {
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function parsePageSize(
  raw: string | null,
  fallback: number,
  max = MAX_PAGE_SIZE,
): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

export function openPR(r: ClassifiedRow): boolean {
  return r.state === "OPEN" && !r.integrated;
}

export function prStateCode(
  r: ClassifiedRow,
): "merged" | "closed" | "conflict" | "draft" | "open" {
  if (r.integrated) return "merged";
  if (r.state !== "OPEN") return "closed";
  if (r.conflict) return "conflict";
  return r.draft ? "draft" : "open";
}

function matchesCategory(r: ClassifiedRow, category: string): boolean {
  if (!category) return true;
  if (category === "open") return openPR(r);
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
      return true;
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

function fixingCI(b: BaseBatchSummary | BatchSummary | undefined): boolean {
  return (
    b?.state === "awaiting" &&
    Boolean(b.previous_pr || b.review?.reasons.includes("source-ci-failure"))
  );
}

function hasCodex(
  item: { codexReview?: string; reviewAction?: { status?: string } } | undefined,
): boolean {
  return Boolean(item?.codexReview || item?.reviewAction?.status === "sent");
}

function verdictKey(
  b: BaseBatchSummary | BatchSummary | undefined,
  item:
    | {
        repo?: string;
        codexReview?: string;
        primary?: { verdict?: string };
      }
    | undefined,
  enabledRepos?: ReadonlySet<string>,
): string {
  if (b?.astra === "manual") return "manual";
  if (!b && item?.codexReview === "RUNNING") return "pending";
  if (
    !b &&
    item?.repo &&
    enabledRepos &&
    !enabledRepos.has(item.repo) &&
    (item.codexReview === "CLEAN" || item.codexReview === "APPROVED")
  )
    return "ok";
  if (fixingCI(b)) return "fixing";
  if (b?.state === "retryQueued" || b?.message === "CI failed twice")
    return "failed";
  if ((b?.cli || b?.cloud) && item) {
    return (
      item.primary?.verdict || (b.state === "awaiting" ? "pending" : "unknown")
    );
  }
  return b?.verdict || "unknown";
}

function matchesReview(
  b: BaseBatchSummary | BatchSummary | undefined,
  item:
    | {
        repo?: string;
        codexReview?: string;
        reviewAction?: { status?: string };
        classification?: { level?: string };
        preliminary?: { level?: string };
        primary?: { model?: string; verdict?: string };
      }
    | undefined,
  filters: { model: string; verdict: string; level: string },
  enabledRepos?: ReadonlySet<string>,
): boolean {
  const reviewer = b?.astra
    ? "astra"
    : fixingCI(b)
      ? "opus"
      : !b && hasCodex(item)
        ? "codex"
        : b?.cli || b?.cloud
          ? item?.primary?.model
          : b?.review?.model;
  if (filters.model && (reviewer || "unknown") !== filters.model) return false;
  if (filters.verdict && verdictKey(b, item, enabledRepos) !== filters.verdict)
    return false;
  return (
    !filters.level ||
    (item?.classification?.level || item?.preliminary?.level || "unknown") ===
      filters.level
  );
}

export function indexRows(rows: ClassifiedRow[]) {
  const byPR = new Map<string, ClassifiedRow>();
  for (const r of rows) byPR.set(prKey(r.repo, r.num), r);
  return byPR;
}

export function enrichBatch(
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
        ...(includeDetail && sameSha && r?.batchId
          ? { latestBatchId: r.batchId }
          : {}),
        ...(r &&
        ((includeDetail && sameSha && r.batchId === batch.id) ||
          r.resolution?.batch === batch.id)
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
): Record<string, SummaryCounts> {
  const empty = (): SummaryCounts => ({
    open: 0,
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
        bucket.open++;
        if (!r.batchId) bucket.unassigned++;
      }
      if (r.integrated) bucket.integrated++;
    }
  }
  for (const b of latestBatches(batches)) {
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

  for (const r of rows) {
    if (r.integrated) continue;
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
  const days = Array.from({ length: 14 }, (_, i) =>
    DAY_FORMAT.format(now - (13 - i) * 86_400_000),
  );
  const dayIndex = new Map(days.map((d, i) => [d, i]));

  const emptyRepo = (): RepoCharts => ({
    open: { total: 0, counts: Array(14).fill(0) },
    reviewed: { total: 0, counts: Array(14).fill(0) },
    modified: { total: 0, counts: Array(14).fill(0) },
    rejected: { total: 0, counts: Array(14).fill(0) },
  });

  const result: Record<string, RepoCharts> = { "": emptyRepo() };
  for (const repo of repos) result[repo] = emptyRepo();

  for (const r of rows) {
    let bucket = -1;
    if (r.updated) {
      const ts = Date.parse(r.updated);
      if (!Number.isNaN(ts)) {
        bucket = dayIndex.get(DAY_FORMAT.format(ts)) ?? -1;
      }
    }
    const targets = [result[""], result[r.repo]].filter(Boolean);
    for (const cat of CATEGORIES) {
      if (!matchesCategory(r, cat)) continue;
      for (const target of targets) {
        target[cat].total++;
        if (bucket >= 0) target[cat].counts[bucket]++;
      }
    }
  }
  return result;
}

export function queryBatches(
  batches: BaseBatchSummary[],
  rows: ClassifiedRow[],
  params: URLSearchParams,
  stopped: readonly string[] = [],
) {
  const byPR = indexRows(rows);
  const isStopped = (r: string) =>
    stopped.includes("*") || stopped.includes(r);
  const repo = params.get("repo") ?? "";
  const stage = params.get("stage") ?? "";
  const level = params.get("level") ?? "";
  const model = params.get("model") ?? "";
  const verdict = params.get("verdict") ?? "";
  const query = (params.get("q") ?? "").trim().toLowerCase();
  const order = params.get("order") ?? "";
  const pageSize = parsePageSize(params.get("pageSize"), DEFAULT_BATCH_PAGE_SIZE);
  const requestedPage = parsePage(params.get("page"));
  const numericQuery = /^#?\d{1,6}$/.test(query)
    ? Number(query.replace("#", ""))
    : null;

  const latestParam = params.get("latest") ?? "";
  const latestOnly = latestParam === "1" || latestParam === "true";
  const historyMode =
    !latestOnly ||
    stage === "superseded" ||
    (query.length >= 7 && batches.some((b) => b.id.startsWith(query)));
  const source = historyMode ? batches : latestBatches(batches);

  const filtered = source.filter((b) => {
    if (repo && b.repo !== repo) return false;
    if (
      !b.items.some((item) =>
        matchesReview(b, item, { model, verdict, level }),
      )
    )
      return false;
    if (stage === "observing" || stage === "discarded") {
      if (
        !b.recovery?.some(
          (x) => x.status === stage && b.items.some((i) => i.pr === x.pr),
        )
      )
        return false;
    } else if (
      stage === "active"
        ? !ACTIVE_STATES.has(b.state) || isStopped(b.repo)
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
      b.review?.model,
      b.astra ? "astra" : "",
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
  });

  if (order === "old") filtered.reverse();

  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, pages - 1);
  const start = page * pageSize;
  const items = filtered
    .slice(start, start + pageSize)
    .map((b) => enrichBatch(b, byPR));

  return { items, total, page, pageSize, pages };
}

export function queryPRs(
  rows: ClassifiedRow[],
  batches: BaseBatchSummary[],
  params: URLSearchParams,
  enabledRepos?: ReadonlySet<string>,
) {
  const byBatch = new Map<string, BaseBatchSummary>();
  for (const b of batches) byBatch.set(b.id, b);

  const repo = params.get("repo") ?? "";
  const category = params.get("category") ?? "";
  const looseParam = params.get("loose") ?? "";
  const loose = looseParam === "1" || looseParam === "true";
  const integratedParam = params.get("integrated") ?? "";
  const state = params.get("state") ?? "";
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
  const numericQuery = /^#?\d{1,6}$/.test(query)
    ? Number(query.replace("#", ""))
    : null;

  const filtered = rows.filter((r) => {
    if (repo && r.repo !== repo) return false;
    if (loose && (!openPR(r) || r.batchId)) return false;
    const batch = r.batchId ? byBatch.get(r.batchId) : undefined;
    const item = batch
      ? batch.items.find((i) => i.pr === r.num && matchesRevision(i, r.sha))
      : r;
    if (!matchesReview(batch, item, { model, verdict, level }, enabledRepos))
      return false;
    if (!matchesCategory(r, category) || (base && r.base !== base))
      return false;
    if (state === "open" || state === "draft") {
      if (!openPR(r) || Boolean(r.draft) !== (state === "draft")) return false;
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
      return Boolean(
        !query.startsWith("#") &&
          r.processing?.reason.match(/\d+/g)?.includes(query),
      );
    }
    return [
      r.repo,
      r.title || "",
      "#" + r.num,
      r.batchId || "",
      r.batch ? "#" + r.batch : "",
      r.processing?.reason || "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(query);
  });

  let unmergedTotal = 0;
  let integratedTotal = 0;
  for (const r of filtered) {
    if (r.integrated) integratedTotal++;
    else unmergedTotal++;
  }

  const scoped =
    integratedParam === "1" || integratedParam === "true"
      ? filtered.filter((r) => r.integrated)
      : integratedParam === "0" || integratedParam === "false"
        ? filtered.filter((r) => !r.integrated)
        : filtered;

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

  const results = processing
    ? scoped.filter((r) => r.processing?.status === processing)
    : scoped;

  if (order === "old") results.reverse();

  const total = results.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, pages - 1);
  const start = page * pageSize;
  const items = results.slice(start, start + pageSize);

  const byPR = indexRows(rows);
  const linkedBatches: Record<string, BatchSummary> = {};
  for (const r of items) {
    if (r.batchId && !linkedBatches[r.batchId]) {
      const b = byBatch.get(r.batchId);
      if (b) linkedBatches[r.batchId] = enrichBatch(b, byPR);
    }
  }

  return {
    items,
    batches: linkedBatches,
    total,
    unmergedTotal,
    integratedTotal,
    processingCounts,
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
) {
  const byBatch = new Map<string, BaseBatchSummary>();
  for (const b of batches) byBatch.set(b.id, b);

  const target = byBatch.get(id);
  if (!target) return null;

  const index = batches.findIndex((a) => a.id === id);
  const byPR = indexRows(rows);
  const batch = enrichBatch(target, byPR, true);
  const parent = target.isolatedFrom
    ? linkStub(byBatch.get(target.isolatedFrom))
    : undefined;
  const previous = target.previous_pr
    ? linkStub(
        batches.find(
          (a, i) =>
            i > index &&
            a.repo === target.repo &&
            a.pr === target.previous_pr,
        ),
      )
    : undefined;
  const next = target.pr
    ? linkStub(
        batches.findLast(
          (a, i) =>
            i < index && a.repo === target.repo && a.previous_pr === target.pr,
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
  return {
    batch,
    ...(parent ? { parent } : {}),
    ...(previous ? { previous } : {}),
    ...(next ? { next } : {}),
    recoveryNext,
  };
}

export function prDetailData(
  repo: string,
  num: number,
  rows: ClassifiedRow[],
  batches: BaseBatchSummary[],
) {
  const pr = rows.find((r) => r.repo === repo && r.num === num);
  if (!pr) return null;

  const byPR = indexRows(rows);
  const currentBatch = pr.batchId
    ? batches.find((b) => b.id === pr.batchId)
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
