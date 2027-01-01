import type { Database } from "bun:sqlite";
import { filePageSize, maxSourceFiles } from "./batch-limits";
import { type SourceScope, sourceScope } from "./candidate";
import { mapWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import type { Dependency } from "./dependency-review";
import { type EligibilityStatus, evaluateEligibility } from "./eligibility";
import { type MergedPull, MergeHistory, mergeFields, nextCursor } from "./merge-history";
import { waitingOnPC } from "./pc-ci";
import { ActionsPriority, type RollupPolicy, rollupJobs, successfulRollup } from "./priority-ci";
import { projectMap } from "./project-registry";
import { type Repo, slug } from "./queue";
import { apiQuotas } from "./review/api-quotas";
import { assessmentField, feedbackField } from "./review/contract";
import { type FeedbackState, feedbackSummary } from "./review/github-review";
import { primaryTier, thresholds } from "./review/review-model";
import { classifyPR, rejectionLabel, reviewVerdict } from "./review/review-report";
import type { Batch } from "./worker";

const commentPage = "pageInfo{hasNextPage endCursor} nodes{author{__typename login} body}";
const moreComments = `query Discussion($repo:String!,$num:Int!,$cursor:String!){
 repository(owner:"${GITHUB_OWNER}",name:$repo){
 pullRequest(number:$num){headRefOid comments(first:100,after:$cursor){${commentPage}}}}}`;
const filePage = "totalCount pageInfo{hasNextPage endCursor} nodes{path changeType}";
const prFields = (
  includeRollup: boolean,
) => `${mergeFields} createdAt headRefOid baseRefOid reviewDecision isDraft isCrossRepository
 additions deletions mergeable files(first:${filePageSize}){${filePage}}
 commits(last:1){totalCount ${includeRollup ? rollup : ""}} reviews(last:30,states:[APPROVED,CHANGES_REQUESTED,COMMENTED]){totalCount nodes{author{__typename login} commit{oid} state}}
 comments(first:100){${commentPage}}
 labels(first:30){nodes{name}}`;
const moreFiles = `query Files($repo:String!,$num:Int!,$cursor:String!){
 repository(owner:"${GITHUB_OWNER}",name:$repo){
 pullRequest(number:$num){headRefOid baseRefOid files(first:${filePageSize},after:$cursor){${filePage}}}}}`;
const openConflictsQuery = (
  includeRollup: boolean,
  includeDevelop: boolean,
) => `query OpenPRConflicts($repo:String!,$first:Int!,$after:String){
 repository(owner:"${GITHUB_OWNER}",name:$repo){
 ${includeDevelop ? developRef : ""}
 pullRequests(first:$first,after:$after,states:[OPEN],orderBy:{field:UPDATED_AT,direction:DESC}){
 pageInfo{hasNextPage endCursor}
 nodes{number state updatedAt headRefName headRefOid baseRefName baseRefOid isCrossRepository mergeable${includeRollup ? ` commits(last:1){${rollup}}` : ""}}
 }}}`;
const singlePRQuery = (includeRollup: boolean) => `query PR($repo:String!,$num:Int!){
 repository(owner:"${GITHUB_OWNER}",name:$repo){
 pullRequest(number:$num){${prFields(includeRollup)}}}}`;
const mergeQuery = `query Merges($repo:String!,$after:String){
 repository(owner:"${GITHUB_OWNER}",name:$repo){
 pullRequests(first:100,after:$after,states:[MERGED],orderBy:{field:CREATED_AT,direction:DESC}){
 pageInfo{hasNextPage endCursor} nodes{${mergeFields}}
 }}}`;

// Keep the compact history fields only. A full sync can span thousands of PRs
// with file lists, comments and reviews that the dashboard will never process.
function mergeMetadata(p: MergedPull): MergedPull {
  return {
    number: p.number,
    title: p.title,
    state: p.state,
    updatedAt: p.updatedAt,
    mergedAt: p.mergedAt,
    author: p.author,
    baseRefName: p.baseRefName,
    headRefName: p.headRefName,
    mergeCommit: p.mergeCommit,
  };
}

const rollup = `nodes{commit{oid statusCheckRollup{state contexts(first:100){
 totalCount nodes{__typename ... on CheckRun{name status conclusion checkSuite{workflowRun{event file{path}}}} ... on StatusContext{state}}
}}}}`;
const developRef = 'develop:ref(qualifiedName:"refs/heads/develop"){target{oid}}';
class HintDenied extends Error {
  constructor(
    readonly rollup: boolean,
    readonly develop: boolean,
  ) {
    super("Optional scheduling hint unavailable");
  }
}
function developDenied(error: { type?: string; path?: unknown[] }) {
  const path = error?.path;
  return (
    error?.type === "FORBIDDEN" &&
    Array.isArray(path) &&
    path.length >= 2 &&
    path.length <= 4 &&
    path.every((part, i) => part === ["repository", "develop", "target", "oid"][i])
  );
}
// Accept only paths selected by the optional fragment. Other GraphQL
// errors must still fail the inventory read, including mixed error lists.
function rollupField(suffix: unknown[]) {
  if (!suffix.length) return true;
  if (suffix[0] === "state") return suffix.length === 1;
  if (suffix[0] !== "contexts") return false;
  if (suffix.length === 1 || (suffix.length === 2 && suffix[1] === "totalCount")) return true;
  if (suffix[1] !== "nodes") return false;
  if (suffix.length === 2) return true;
  const index = suffix[2];
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
  const fields = suffix.slice(3);
  if (!fields.length) return true;
  if (
    fields.length === 1 &&
    ["__typename", "name", "status", "conclusion", "state"].some((f) => f === fields[0])
  )
    return true;
  return (
    fields.every((field, i) => field === ["checkSuite", "workflowRun", "file", "path"][i]) ||
    (fields.length === 3 &&
      fields[0] === "checkSuite" &&
      fields[1] === "workflowRun" &&
      fields[2] === "event")
  );
}
function rollupDenied(error: { type?: string; path?: unknown[] }) {
  const full = error?.path;
  if (error?.type !== "FORBIDDEN" || !Array.isArray(full)) return false;
  const end = full.indexOf("statusCheckRollup") + 1;
  if (!end || !rollupField(full.slice(end))) return false;
  const path = full.slice(0, end);
  if (
    path.length === 9 &&
    typeof path[3] === "number" &&
    Number.isSafeInteger(path[3]) &&
    path[3] >= 0 &&
    path[6] === 0 &&
    path.slice(0, 3).join(".") === "repository.pullRequests.nodes" &&
    path.slice(4).join(".") === "commits.nodes.0.commit.statusCheckRollup"
  )
    return true;
  return (
    path.length === 7 &&
    path[4] === 0 &&
    path.join(".") === "repository.pullRequest.commits.nodes.0.commit.statusCheckRollup"
  );
}

const query = (
  openOnly: boolean,
  includeRollup: boolean,
  includeDevelop: boolean,
) => `query PRs($repo:String!,$first:Int!,$after:String){
 repository(owner:"${GITHUB_OWNER}",name:$repo){
 ${includeDevelop ? developRef : ""}
 pullRequests(first:$first,after:$after,${openOnly ? "states:[OPEN]," : ""}orderBy:{field:UPDATED_AT,direction:DESC}){
 pageInfo{hasNextPage endCursor}
 nodes{${prFields(includeRollup)}}
 }}}`;
export type Row = {
  repo: Repo;
  num: number;
  title: string;
  sha: string;
  base: string;
  baseSha?: string;
  createdAt?: string;
  // A new key keeps pre-upgrade rollups without job evidence out of selection.
  // The writer still verifies the required jobs.
  ciPassedHead?: string;
  // The PR snapshot may point at an older base. Never authorize a write with this hint.
  developOid?: string;
  updated: string;
  state: string;
  draft: boolean;
  scope?: SourceScope;
  conflict?: boolean;
  reviewed: boolean;
  [feedbackField]?: FeedbackState;
  preliminary?: ReturnType<typeof classifyPR>;
  eligibility?: EligibilityStatus;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  modified: boolean;
  rejected: boolean;
};
// GitHub's creation timestamp survives a synchronize, push or reopen.
// Legacy snapshots have only the repository-local PR number.
export function oldestPullFirst(
  a: Pick<Row, "num" | "createdAt">,
  b: Pick<Row, "num" | "createdAt">,
) {
  const time = (r: typeof a) => {
    const value = Date.parse(r.createdAt ?? "");
    return Number.isFinite(value) ? value : Infinity;
  };
  return time(a) - time(b) || a.num - b.num;
}
// GraphQL has file metadata but not the patch that the worker validates.
// Retain the preliminary assessment only, never the file list in metrics.
function preliminary(p: any) {
  const files: { path: string; changeType: string }[] = p.files?.nodes;
  if (!files?.length || files.length !== p.files.totalCount || files.some((f) => !f?.path)) return;
  return classifyPR({
    lines: p.additions + p.deletions,
    paths: files.map((f) => f.path),
    conflict: p.mergeable === "CONFLICTING",
    incomplete: files.some((f) => f.changeType === "DELETED"),
  });
}

function preliminaryEligibility(p: any): EligibilityStatus | undefined {
  const fileCount = p.files?.totalCount;
  const lines =
    typeof p.additions === "number" && typeof p.deletions === "number"
      ? p.additions + p.deletions
      : NaN;
  if (!Number.isSafeInteger(fileCount) || !Number.isSafeInteger(lines)) return;
  const rawNodes: any[] | undefined = Array.isArray(p.files?.nodes) ? p.files.nodes : undefined;
  const validNodes = rawNodes?.filter((f) => typeof f?.path === "string");
  const complete =
    !!validNodes && validNodes.length === fileCount && validNodes.length === rawNodes?.length;
  return evaluateEligibility({
    fileCount,
    lines,
    files: validNodes?.map((f) => ({
      path: f.path,
      change: { filename: f.path, status: f.changeType?.toLowerCase() },
      renamed: f.changeType === "RENAMED",
    })),
    complete,
    source: "preliminary",
  });
}

function hasCompleteAssessment(row: Row): boolean {
  if (row.scope === undefined || row.eligibility === undefined) return false;
  if (row.eligibility.status === "waiting" && row.eligibility.reason === "incomplete-files")
    return false;
  if (row.preliminary !== undefined) return true;
  return (
    row.eligibility.status === "excluded" && row.eligibility.reasons.includes("too-many-files")
  );
}

function reconcilePreliminaryConflict(
  prev: Row["preliminary"],
  conflict: boolean,
): Row["preliminary"] {
  if (!prev) return prev;
  const withoutConflict = prev.reasons.filter((r) => r !== "conflict");
  const reasons = conflict
    ? [
        ...withoutConflict.slice(0, withoutConflict[0] === "backend" ? 1 : 0),
        "conflict",
        ...withoutConflict.slice(withoutConflict[0] === "backend" ? 1 : 0),
      ]
    : withoutConflict;
  const level = reasons.includes("backend") ? "backend" : reasons.length ? "complex" : "standard";
  return {
    level,
    reasons,
    lines: prev.lines,
    files: prev.files,
    thresholds: prev.thresholds,
    ...(prev.individual && { individual: true }),
  };
}

function ciPassedHead(p: any, policy: RollupPolicy): string | undefined {
  const commit = p.commits?.nodes?.[0]?.commit;
  return commit?.oid === p.headRefOid && successfulRollup(commit?.statusCheckRollup, policy)
    ? p.headRefOid
    : undefined;
}

export function summarize(p: any, repo: Repo, prev?: Row, policy = rollupJobs(repo)): Row {
  const feedback = feedbackSummary(p);
  const rejected = p.reviewDecision === "CHANGES_REQUESTED" || p.labels.nodes.some(rejectionLabel);
  return {
    repo,
    num: p.number,
    title: p.title,
    sha: p.headRefOid,
    base: p.baseRefName,
    baseSha: p.baseRefOid,
    createdAt: p.createdAt ?? prev?.createdAt,
    ciPassedHead: ciPassedHead(p, policy),
    updated: p.updatedAt,
    state: p.state,
    draft: p.isDraft,
    scope:
      p.state === "OPEN"
        ? sourceScope(
            p.files?.totalCount,
            p.additions + p.deletions,
            p.files?.nodes?.map((f: { path: string; changeType: string }) => ({
              filename: f?.path,
              status: f?.changeType?.toLowerCase(),
              previous_filename: f?.changeType === "RENAMED",
            })) ?? [],
            "preliminary",
          )
        : undefined,
    conflict: p.state === "OPEN" && p.mergeable === "CONFLICTING",
    preliminary: preliminary(p),
    eligibility: preliminaryEligibility(p),
    reviewDecision: p.reviewDecision,
    [feedbackField]: feedback,
    reviewed:
      p.reviews.totalCount > 0 ||
      p.reviewDecision === "CHANGES_REQUESTED" ||
      p.reviewDecision === "APPROVED",
    modified: p.commits.totalCount > 1 || (!!prev && (prev.modified || prev.sha !== p.headRefOid)),
    rejected,
  };
}
export function classify(rows: Row[], history: Batch[], planning?: Map<string, EligibilityStatus>) {
  const batches = new Map<string, Batch>();
  for (const b of history)
    for (const i of b.items) {
      const revisions = b.direct && b.head ? [i.head_sha, b.head] : [i.head_sha];
      for (const sha of revisions) {
        const key = b.repo + ":" + i.pr + ":" + sha;
        if (!batches.has(key)) batches.set(key, b);
      }
    }
  return rows.map((r) => {
    const key = r.repo + ":" + r.num + ":" + r.sha;
    const b = batches.get(key);
    // Deferred CLI reviews are pinned to the repair commit. Report the
    // validated batch result, never an individual vote for a different SHA.
    const verdict =
      b?.primaryReviews && !b.reviewFix && !(b.direct && b.head === r.sha)
        ? b.primaryReviews.find((v) => v.pr === r.num && v.head_sha === r.sha)?.verdict
        : b && reviewVerdict(b);
    const integrated = b?.state === "done" || r.state === "MERGED";
    let eligibility: EligibilityStatus | undefined;
    if (!b && r.state === "OPEN" && !r.draft && r.base === "develop") {
      const workerStatus = planning?.get(key);
      // An open integration PR short-circuits Worker.plan() before per-PR
      // inspection; never mask a permanent GraphQL exclusion behind it.
      if (
        workerStatus &&
        !(
          workerStatus.status === "waiting" &&
          workerStatus.reason === "integrating" &&
          r.eligibility?.status === "excluded"
        )
      ) {
        eligibility = workerStatus;
      } else {
        eligibility = r.eligibility;
      }
    }
    // GraphQL cannot tell whether a protected template changed only in
    // comments. Only a complete REST inspection of this head can clear it.
    const inspected =
      b?.items.some((i) => i.pr === r.num && i.head_sha === r.sha && i.exampleBlobs) ||
      (eligibility?.source === "worker" &&
        (eligibility.status === "eligible" ||
          (eligibility.status === "waiting" &&
            !["reserved", "integrating", "incomplete-files", "patch-review"].includes(
              eligibility.reason,
            ))));
    return {
      ...r,
      ...(r.scope?.status === "sensitive" &&
        r.scope.templateOnly &&
        inspected && { scope: { status: "ok" as const } }),
      ...(r.eligibility?.status === "waiting" &&
        r.eligibility.reason === "patch-review" &&
        eligibility?.status === "excluded" &&
        eligibility.source === "worker" &&
        eligibility.reasons.includes("restricted-paths") && {
          scope: {
            status: "sensitive" as const,
            reason:
              eligibility.restriction ??
              "El parche afecta una protección o no se pudo verificar su alcance.",
          },
        }),
      conflict: !integrated && r.state === "OPEN" && r.conflict === true,
      preliminary: b ? undefined : r.preliminary,
      eligibility,
      githubReviewed: r.reviewed,
      reviewed:
        r.reviewed ||
        r[feedbackField] === "CLEAN" ||
        r[feedbackField] === "FINDINGS" ||
        verdict === "ok" ||
        verdict === "blocked",
      integrated,
      batchId: b?.id,
      batch: b?.pr,
    };
  });
}
// Batches can predate metrics sync, or have no integration PR yet. Keep the
// original revisions visible without sending file paths or review session IDs.
export function batchSummaries(history: Batch[]) {
  return history.map((batch) => ({
    id: batch.id,
    repo: batch.repo,
    started: batch.started,
    state: batch.state,
    waitingOnPC: waitingOnPC(batch) || undefined,
    attempt: batch.attempt,
    pr: batch.pr,
    originalBranch: batch.direct?.branch,
    inspected:
      batch.state === "hold" && !batch.pr && batch.head && /^[a-f0-9]{40}$/.test(batch.head)
        ? batch.head
        : undefined,
    previous_pr: batch.previous_pr,
    manual: batch.manual,
    reassess: batch[assessmentField]?.reassess,
    [assessmentField]:
      batch[assessmentField] &&
      (batch[assessmentField].interrupted
        ? "manual"
        : (batch[assessmentField].proposal?.verdict ?? "pending")),
    isolatedFrom: batch.isolatedFrom,
    scopeRepair: batch.scopeRepair && {
      reason: batch.scopeRepair.finding.reason,
      alternative: Boolean(batch.scopeRepair.alternative),
      publishing: batch.state === "awaiting" ? batch.scopeRepair.publishing : undefined,
      published:
        batch.state === "superseded" && !batch.recovery?.length
          ? batch.scopeRepair.publishing
          : undefined,
      branch: batch.items[0]?.branch,
    },
    recovery: batch.recovery,
    message: batch.message,
    ciUrl: batch.ciUrl,
    reason: batch.reason,
    review: batch.review && {
      ...batch.review,
      thresholds: thresholds(batch.selector),
    },
    verdict: reviewVerdict(batch),
    cli: batch.primaryReviews !== undefined && !batch.cloud,
    cloud: !!batch.cloud,
    ...(batch.selected && { selected: true, selectionReviewer: batch.selectionReviewer }),
    integrationSent: !!batch.session,
    items: batch.items.map((item) => {
      const primary = primarySummary(batch, item.pr);
      const metadata = item.classification ?? classifyPR(item, batch.selector);
      const classification =
        metadata && primary && metadata.level !== "backend"
          ? { ...metadata, level: primary.tier, reasons: primary.reasons }
          : metadata;
      return {
        pr: item.pr,
        parentBatch: item.queuedReview?.parent,
        sha: item.head_sha,
        finalSha: batch.direct && batch.head !== item.head_sha ? batch.head : undefined,
        files: item.paths.length,
        classification,
        failedRun: batch.sourceFailures?.find(
          (f) => f.pr === item.pr && f.head_sha === item.head_sha,
        )?.run_id,
        primary,
      };
    }),
  }));
}
type SyncState = "ok" | "paused" | "error";
type SyncStatus = {
  repo: string;
  state: SyncState;
  stamp: string;
  error: string | null;
};

function sanitizeSyncError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return "Tiempo de espera agotado";
    const http = error.message.match(/^GitHub metrics (\d{3})$/);
    if (http) return "HTTP " + http[1];
    if (error.message === "GitHub repository not found")
      return "Repositorio no encontrado. Verificá el nombre y el acceso de GITHUB_TOKEN al repositorio.";
    if (error.message === "GraphQL metrics unavailable") return "Error de GraphQL";
    if (error.name === "TypeError") return "Error de red";
  }
  return "Error de sincronización";
}

function primarySummary(batch: Batch, pr: number) {
  const result = batch.primaryReviews?.find((v) => v.pr === pr);
  const job = batch.cloud?.jobs.find((j) => j.pr === pr);
  const source = result ?? job;
  if (!source) return;
  // Never expose paths, free-form model output or prompts in the dashboard.
  const summary = {
    model: source.reviewer,
    tier: primaryTier(source.reasons),
    thresholds: thresholds(batch.selector),
    reasons: source.reasons,
  };
  if (result)
    return { ...summary, verdict: result.verdict, validation: result.validation?.verdict };
  return {
    ...summary,
    verdict: batch.state === "awaiting" ? ("pending" as const) : ("manual" as const),
    validation: job?.validating ? ("pending" as const) : undefined,
  };
}
const repoSyncConcurrency = 4;
const moreFilesConcurrency = 4;
const openConflictsPageSize = 100;
const driftedSingleFetchLimit = 4;
const loopPRChunkSize = 500;
const hintRetryCooldownMs = 15 * 60_000;

function validDevelopOid(oid: unknown): string | undefined {
  return typeof oid === "string" && /^[a-f0-9]{40}$/.test(oid) ? oid : undefined;
}

function classifyPull(p: {
  isCrossRepository?: boolean;
  headRefName: string;
  state: string;
  baseRefName: string;
}): "stitch" | "other-open" | "ignore" {
  if (!p.isCrossRepository && p.headRefName.startsWith("stitch/")) return "stitch";
  return p.state === "OPEN" && p.baseRefName === "develop" ? "other-open" : "ignore";
}

export class Metrics {
  private rollupRetry = new Map<Repo, number>();
  private developRetry = new Map<Repo, number>();
  activity?: import("./activity").Activity;
  readonly merges: MergeHistory;
  private readonly priority = new ActionsPriority();
  readonly #env: Record<string, string | undefined>;
  constructor(
    public db: Database,
    env: Record<string, string | undefined> = process.env,
  ) {
    this.#env = env;
    this.merges = new MergeHistory(db);
    db.run(`
      CREATE TABLE IF NOT EXISTS metrics(repo TEXT,num INTEGER,data TEXT,PRIMARY KEY(repo,num));
      CREATE INDEX IF NOT EXISTS idx_metrics_repo_updated
        ON metrics(repo, json_extract(data, '$.updated') DESC);
      CREATE INDEX IF NOT EXISTS idx_metrics_updated
        ON metrics(json_extract(data, '$.updated') DESC);
      CREATE INDEX IF NOT EXISTS idx_metrics_repo_open
        ON metrics(repo, num)
        WHERE json_extract(data, '$.state') = 'OPEN';
      CREATE TABLE IF NOT EXISTS loop_other_pulls(repo TEXT PRIMARY KEY, nums TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fetched(repo TEXT PRIMARY KEY,stamp TEXT);
      CREATE TABLE IF NOT EXISTS sync_status(repo TEXT PRIMARY KEY,state TEXT NOT NULL,stamp TEXT NOT NULL,error TEXT);
    `);
  }
  stamps() {
    return this.db.query<{ repo: string; stamp: string }, []>("SELECT * FROM fetched").all();
  }
  recordSync(
    repo: Repo,
    state: SyncState,
    stamp = new Date().toISOString(),
    error: string | null = null,
  ) {
    this.db.run("INSERT OR REPLACE INTO sync_status(repo,state,stamp,error) VALUES(?,?,?,?)", [
      repo,
      state,
      stamp,
      error,
    ]);
  }
  syncStatuses() {
    return this.db.query<SyncStatus, []>("SELECT repo,state,stamp,error FROM sync_status").all();
  }
  rows() {
    return this.db
      .query<{ data: string }, []>("SELECT data FROM metrics")
      .all()
      .map((x) => JSON.parse(x.data) as Row)
      .sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));
  }
  pullRows(repo: Repo, num: number) {
    return this.db
      .query<{ data: string }, [Repo, number]>("SELECT data FROM metrics WHERE repo=? AND num=?")
      .all(repo, num)
      .map((x) => JSON.parse(x.data) as Row);
  }
  // Count valid links outside the worker's branch scope without making
  // their contents available for review, integration or dashboard actions.
  otherOpenPRs(repo: Repo) {
    const row = this.db
      .query<{ nums: string }, [string]>("SELECT nums FROM loop_other_pulls WHERE repo=?")
      .get(repo);
    return row ? new Set<number>(JSON.parse(row.nums)) : undefined;
  }

  openPullRows(repo: Repo, nums?: Iterable<number>): Row[] {
    if (nums === undefined) {
      return this.db
        .query<{ data: string }, [Repo]>(
          `SELECT data FROM metrics INDEXED BY idx_metrics_repo_open
           WHERE repo = ?
             AND json_extract(data, '$.state') = 'OPEN'`,
        )
        .all(repo)
        .map((x) => JSON.parse(x.data) as Row)
        .sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));
    }
    const unique = [...new Set(nums)];
    if (!unique.length) return [];
    if (unique.length === 1) {
      return this.db
        .query<{ data: string }, [Repo, number]>(
          `SELECT data FROM metrics INDEXED BY idx_metrics_repo_open
           WHERE repo = ?
             AND num = ?
             AND json_extract(data, '$.state') = 'OPEN'`,
        )
        .all(repo, unique[0])
        .map((x) => JSON.parse(x.data) as Row);
    }
    const rows: Row[] = [];
    const chunkSize = 500;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const qs = chunk.map(() => "?").join(",");
      const found = this.db
        .query<{ data: string }, (Repo | number)[]>(
          `SELECT data FROM metrics INDEXED BY idx_metrics_repo_open
           WHERE repo = ?
             AND num IN (${qs})
             AND json_extract(data, '$.state') = 'OPEN'`,
        )
        .all(repo, ...chunk);
      for (const x of found) rows.push(JSON.parse(x.data) as Row);
    }
    return rows.sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));
  }
  private queryLoopPRs<Q extends { num: number }, V>(
    targets: Iterable<{ repo: string; num: number }>,
    columns: string,
    mapRow: (repo: string, pr: Q) => V | null,
  ): Map<string, V> {
    const byRepo = new Map<string, Set<number>>();
    const order: string[] = [];
    for (const { repo, num } of targets) {
      let nums = byRepo.get(repo);
      if (!nums) {
        nums = new Set<number>();
        byRepo.set(repo, nums);
      }
      if (!nums.has(num)) {
        nums.add(num);
        order.push(repo + "/" + num);
      }
    }
    const ordered = new Map<string, V>();
    if (!byRepo.size) return ordered;
    const fetched = new Map<string, V>();
    for (const [repo, numSet] of byRepo) {
      const nums = [...numSet];
      for (let i = 0; i < nums.length; i += loopPRChunkSize) {
        const chunk = nums.slice(i, i + loopPRChunkSize);
        const qs = chunk.map(() => "?").join(",");
        const found = this.db
          .query<Q, (string | number)[]>(
            `SELECT ${columns} FROM metrics WHERE repo = ? AND num IN (${qs})`,
          )
          .all(repo, ...chunk);
        for (const pr of found) {
          const value = mapRow(repo, pr);
          if (value !== null) fetched.set(repo + "/" + pr.num, value);
        }
      }
    }
    for (const key of order) {
      const value = fetched.get(key);
      if (value !== undefined) ordered.set(key, value);
    }
    return ordered;
  }
  loopPRStates(targets: Iterable<{ repo: string; num: number }>) {
    return this.queryLoopPRs<
      { num: number; state: string | null; draft: number | null },
      "closed" | "review"
    >(
      targets,
      `num,
       json_extract(data, '$.state') AS state,
       json_extract(data, '$.draft') AS draft`,
      (_repo, pr) => {
        if (pr.state === "MERGED" || pr.state === "CLOSED") return "closed";
        if (pr.state === "OPEN" && pr.draft === 0) return "review";
        return null;
      },
    );
  }
  loopPRRows(targets: Iterable<{ repo: string; num: number }>): Row[] {
    return [
      ...this.queryLoopPRs<
        {
          num: number;
          state: string | null;
          draft: number | null;
          sha: string | null;
          base: string | null;
          conflict: number | null;
          rejected: number | null;
          reviewed: number | null;
          [feedbackField]: Row[typeof feedbackField] | null;
          reviewDecision: Row["reviewDecision"] | null;
        },
        Row
      >(
        targets,
        `num,
         json_extract(data, '$.state') AS state,
         json_extract(data, '$.draft') AS draft,
         json_extract(data, '$.sha') AS sha,
         json_extract(data, '$.base') AS base,
         json_extract(data, '$.conflict') AS conflict,
         json_extract(data, '$.rejected') AS rejected,
         json_extract(data, '$.reviewed') AS reviewed,
         json_extract(data, '$.${feedbackField}') AS ${feedbackField},
         json_extract(data, '$.reviewDecision') AS reviewDecision`,
        (repo, pr) => {
          if (!pr.state) return null;
          return {
            repo: repo as Repo,
            num: pr.num,
            title: "",
            sha: pr.sha ?? "",
            base: pr.base ?? "",
            updated: "",
            state: pr.state,
            draft: pr.draft === 1,
            conflict: pr.conflict === 1,
            reviewed: pr.reviewed === 1,
            [feedbackField]: pr[feedbackField] ?? undefined,
            reviewDecision: pr.reviewDecision ?? null,
            modified: false,
            rejected: pr.rejected === 1,
          };
        },
      ).values(),
    ];
  }
  rowsForRepos(repos: Repo[]) {
    const unique = [...new Set(repos)];
    if (!unique.length) return [];
    if (unique.length === 1) {
      return this.db
        .query<{ data: string }, [string]>(
          `SELECT data FROM metrics INDEXED BY idx_metrics_repo_updated
           WHERE repo = ?
           ORDER BY json_extract(data, '$.updated') DESC`,
        )
        .all(unique[0])
        .map((x) => JSON.parse(x.data) as Row);
    }
    const qs = unique.map(() => "?").join(",");
    return this.db
      .query<{ data: string }, string[]>(
        `SELECT data FROM metrics INDEXED BY idx_metrics_updated
         WHERE repo IN (${qs})
         ORDER BY json_extract(data, '$.updated') DESC`,
      )
      .all(...unique)
      .map((x) => JSON.parse(x.data) as Row);
  }
  markMerged(row: Row) {
    this.markClosed(row, "MERGED");
  }
  markClosed(row: Row, state: "CLOSED" | "MERGED" = "CLOSED") {
    this.db.run(
      `UPDATE metrics SET data=json_set(data,'$.state',?,'$.updated',?)
       WHERE repo=? AND num=? AND json_extract(data,'$.sha')=?`,
      [state, new Date().toISOString(), row.repo, row.num, row.sha],
    );
  }
  private async graphql(repo: Repo, request: typeof fetch, document: string, variables: object) {
    const res: Response = await request("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.#env.GITHUB_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: document,
        variables: { repo: slug(repo), ...variables },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    apiQuotas.observe("GitHub GraphQL", res);
    if (!res.ok) throw Error("GitHub metrics " + res.status);
    const json = await res.json();
    // A missing nested PR or file does not imply missing repository access.
    if (
      json.data?.repository === null &&
      Array.isArray(json.errors) &&
      json.errors.some(
        (e: { type?: string; path?: unknown[] }) =>
          e?.type === "NOT_FOUND" && e.path?.length === 1 && e.path[0] === "repository",
      )
    )
      throw Error("GitHub repository not found");
    if (Array.isArray(json.errors) && json.errors.length) {
      const errors: { type?: string; path?: unknown[] }[] = json.errors;
      if (
        errors.every(
          (e) =>
            (document.includes(rollup) && rollupDenied(e)) ||
            (document.includes(developRef) && developDenied(e)),
        )
      ) {
        throw new HintDenied(errors.some(rollupDenied), errors.some(developDenied));
      }
    }
    if (json.errors?.length || !json.data?.repository) throw Error("GraphQL metrics unavailable");
    return json.data.repository;
  }
  async sync(
    repo: Repo,
    request: typeof fetch = fetch,
    stopped: (r: Repo) => boolean = () => false,
  ) {
    const prev = this.stamps().find((x) => x.repo === repo)?.stamp;
    const cutoff = prev ? Date.parse(prev) - 300000 : null;
    const first = prev ? 10 : 50;
    const start = new Date().toISOString();
    const pending = new Map<number, any>();
    const conflictPatches = new Map<
      number,
      {
        conflict: boolean;
        ciPassedHead: string | undefined;
        sha: string;
        baseSha?: string;
        target?: Dependency;
      }
    >();
    const old = this.db.prepare("SELECT data FROM metrics WHERE repo=? AND num=?");
    const merged: MergedPull[] = [];
    const other = new Set<number>();
    const knownOther = this.otherOpenPRs(repo);
    const previousOther = new Set(knownOther);
    const pauseIfStopped = () => {
      if (!stopped(repo)) return false;
      // Pausing is an overlay. Keep the last real attempt and its outcome.
      console.log("Dashboard sync paused", repo);
      return true;
    };
    const graphql = (document: string, variables: object) =>
      this.graphql(repo, request, document, variables);
    const managed = !!projectMap(this.db)?.get(repo)?.workflow_sha;
    const policy = rollupJobs(repo, managed, this.#env);
    let includeRollup = (this.rollupRetry.get(repo) ?? 0) <= Date.now();
    let includeDevelop = (this.developRetry.get(repo) ?? 0) <= Date.now();
    let developOid: string | undefined;
    const recordHintDenied = (error: HintDenied) => {
      const retryAt = Date.now() + hintRetryCooldownMs;
      if (error.rollup) {
        includeRollup = false;
        this.rollupRetry.set(repo, retryAt);
      }
      if (error.develop) {
        includeDevelop = false;
        this.developRetry.set(repo, retryAt);
      }
    };
    // Both full and lightweight reads must identify the same PR target.
    const actionTarget = (p: any): Dependency | undefined =>
      p.state === "OPEN" &&
      p.baseRefName === "develop" &&
      !p.isDraft &&
      p.baseRefOid &&
      p.headRefName &&
      !p.commits?.nodes
        ? { repo, pr: p.number, head: p.headRefOid, base: p.baseRefOid, branch: p.headRefName }
        : undefined;
    const withRollupFallback = async <T>(run: (withRollup: boolean) => Promise<T>): Promise<T> => {
      const triedRollup = includeRollup;
      try {
        return await run(triedRollup);
      } catch (error) {
        // The rollup is only a scheduling hint. Discard the entire partial
        // page. Keep required CI verification independent of this token.
        if (!(error instanceof HintDenied) || !error.rollup || !triedRollup || stopped(repo))
          throw error;
        recordHintDenied(error);
        return run(false);
      }
    };
    type PullPage = {
      nodes: any[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
    const fetchPage = async (
      buildQuery: (withRollup: boolean, withDevelop: boolean) => string,
      variables: object,
    ): Promise<PullPage> => {
      // Each retry removes a denied field. Never use a partial response.
      for (;;) {
        try {
          const page = await graphql(buildQuery(includeRollup, includeDevelop), variables);
          developOid = includeDevelop ? validDevelopOid(page.develop?.target?.oid) : undefined;
          return page.pullRequests;
        } catch (error) {
          if (!(error instanceof HintDenied) || stopped(repo)) throw error;
          recordHintDenied(error);
        }
      }
    };
    const paginate = async (
      loadPage: (cursor: string | null) => Promise<PullPage>,
      onPage: (nodes: any[]) => unknown,
    ): Promise<boolean> => {
      let cursor: string | null = null;
      const seenCursors = new Set<string>();
      for (;;) {
        if (pauseIfStopped()) return true;
        const { nodes, pageInfo } = await loadPage(cursor);
        const stop = onPage(nodes) === true;
        cursor = nextCursor(pageInfo, cursor);
        if (cursor && seenCursors.has(cursor)) throw Error("Repeated GitHub merge cursor");
        if (cursor) seenCursors.add(cursor);
        if (stop || !cursor) return false;
      }
    };
    try {
      let checkOpenConflicts = false;
      let stale = false;
      if (
        await paginate(
          (cursor) => fetchPage((r, d) => query(false, r, d), { first, after: cursor }),
          (nodes) => {
            for (const p of nodes) {
              if (cutoff !== null) {
                const updated = Date.parse(p.updatedAt);
                if (Number.isFinite(updated) && updated < cutoff) {
                  stale = true;
                  return true;
                }
              }
              knownOther?.delete(p.number);
              if (p.state === "MERGED") merged.push(mergeMetadata(p));
              const kind = classifyPull(p);
              if (kind === "stitch") pending.set(p.number, p);
              else if (kind === "other-open") other.add(p.number);
            }
            return false;
          },
        )
      )
        return;
      if (stale) {
        // A change to the base can introduce or resolve a conflict without
        // touching the source PR's updatedAt. Check older open PRs via a
        // lightweight scalar-only query instead of re-fetching full metadata.
        const open = this.db
          .query<{ num: number }, [Repo]>(
            "SELECT num FROM metrics WHERE repo=? AND json_extract(data,'$.state')='OPEN'",
          )
          .all(repo);
        if (knownOther?.size !== 0 || !open.every((r) => pending.has(r.num))) {
          checkOpenConflicts = true;
        }
      }
      if (checkOpenConflicts) {
        const driftedNums = new Set<number>();
        other.clear();
        if (
          await paginate(
            (cursor) =>
              fetchPage(openConflictsQuery, { first: openConflictsPageSize, after: cursor }),
            (nodes) => {
              for (const p of nodes) {
                const kind = classifyPull(p);
                if (kind !== "stitch") {
                  if (kind === "other-open") other.add(p.number);
                  continue;
                }
                const queued = pending.get(p.number);
                if (queued) {
                  if (queued.state === "MERGED") continue;
                  if (
                    queued.state === "OPEN" &&
                    queued.headRefOid === p.headRefOid &&
                    queued.baseRefOid === p.baseRefOid &&
                    queued.baseRefName === p.baseRefName &&
                    queued.updatedAt === p.updatedAt
                  ) {
                    const mergeableChanged = queued.mergeable !== p.mergeable;
                    const rollupChanged = ciPassedHead(queued, policy) !== ciPassedHead(p, policy);
                    if (mergeableChanged || rollupChanged) {
                      pending.set(p.number, {
                        ...queued,
                        mergeable: p.mergeable,
                        ...(rollupChanged && {
                          commits: {
                            ...queued.commits,
                            nodes: p.commits?.nodes,
                          },
                        }),
                      });
                    }
                  } else {
                    driftedNums.add(p.number);
                  }
                  continue;
                }
                const existing = old.get(repo, p.number) as { data: string } | null;
                const previous: Row | undefined = existing ? JSON.parse(existing.data) : undefined;
                if (previous?.state === "MERGED") continue;
                if (
                  previous &&
                  previous.state === "OPEN" &&
                  previous.sha === p.headRefOid &&
                  typeof p.baseRefOid === "string" &&
                  p.baseRefOid.length > 0 &&
                  previous.baseSha === p.baseRefOid &&
                  previous.base === p.baseRefName &&
                  previous.updated === p.updatedAt &&
                  hasCompleteAssessment(previous)
                ) {
                  conflictPatches.set(p.number, {
                    conflict: p.mergeable === "CONFLICTING",
                    ciPassedHead: ciPassedHead(p, policy),
                    target: !includeRollup && !previous.draft ? actionTarget(p) : undefined,
                    sha: p.headRefOid,
                    baseSha: p.baseRefOid,
                  });
                } else {
                  driftedNums.add(p.number);
                }
              }
            },
          )
        )
          return;
        let useBulkOpenFallback = driftedNums.size > driftedSingleFetchLimit;
        if (driftedNums.size > 0 && !useBulkOpenFallback) {
          let driftedError: unknown;
          let hasDriftedError = false;
          await mapWithConcurrency(
            [...driftedNums],
            moreFilesConcurrency,
            async (num) => {
              try {
                if (hasDriftedError || useBulkOpenFallback || stopped(repo)) return;
                const result = await withRollupFallback((withRollup) =>
                  graphql(singlePRQuery(withRollup), { num }),
                );
                if (hasDriftedError || stopped(repo)) return;
                const full = result.pullRequest;
                if (!full) {
                  useBulkOpenFallback = true;
                  return;
                }
                if (full.state === "MERGED") merged.push(mergeMetadata(full));
                if (classifyPull(full) === "stitch") {
                  if (pending.get(full.number)?.state === "MERGED" && full.state !== "MERGED")
                    return;
                  pending.set(full.number, full);
                  conflictPatches.delete(full.number);
                }
              } catch (error) {
                if (!hasDriftedError) {
                  hasDriftedError = true;
                  driftedError = error;
                }
              }
            },
            () => hasDriftedError || useBulkOpenFallback || stopped(repo),
          );
          if (hasDriftedError) throw driftedError;
        }
        if (useBulkOpenFallback) {
          other.clear();
          if (
            await paginate(
              (cursor) => fetchPage((r, d) => query(true, r, d), { first: 50, after: cursor }),
              (nodes) => {
                for (const p of nodes) {
                  const kind = classifyPull(p);
                  if (kind !== "stitch") {
                    if (kind === "other-open") other.add(p.number);
                    continue;
                  }
                  if (pending.get(p.number)?.state === "MERGED") continue;
                  pending.set(p.number, p);
                  conflictPatches.delete(p.number);
                }
              },
            )
          )
            return;
        }
      }
      // Editing a review summary does not move it to the end of the thread.
      // Keep the same three-page bound as the independent REST verification.
      const discussions = [...pending.values()].filter(
        (p) => p.state === "OPEN" && p.comments?.pageInfo?.hasNextPage,
      );
      await mapWithConcurrency(
        discussions,
        moreFilesConcurrency,
        async (p) => {
          let cursor = nextCursor(p.comments.pageInfo, null);
          for (let n = 2; n <= 3 && cursor; n++) {
            if (stopped(repo)) return;
            const { pullRequest: next } = await graphql(moreComments, { num: p.number, cursor });
            if (next?.headRefOid !== p.headRefOid || !next?.comments?.nodes?.length) break;
            cursor = nextCursor(next.comments.pageInfo, cursor);
            p.comments.nodes.push(...next.comments.nodes);
          }
          if (cursor) p.comments = undefined;
        },
        () => stopped(repo),
      );
      if (pauseIfStopped()) return;
      // Fetch the tail only for open, in-scope PRs whose revision changed or
      // lacks a complete cached assessment. Never combine metadata from
      // different revisions, or treat a truncated list as reviewable.
      const reusedFiles = new Set<number>();
      const moreFilesPRs = [...pending.values()].filter((p) => {
        const files = p.files;
        if (
          p.state !== "OPEN" ||
          !files ||
          files.totalCount > maxSourceFiles ||
          !files.pageInfo?.hasNextPage ||
          !files.pageInfo.endCursor ||
          files.nodes.length >= files.totalCount
        )
          return false;
        const existing = old.get(repo, p.number) as { data: string } | null;
        const previous: Row | undefined = existing ? JSON.parse(existing.data) : undefined;
        if (
          previous &&
          previous.sha === p.headRefOid &&
          typeof p.baseRefOid === "string" &&
          p.baseRefOid.length > 0 &&
          previous.baseSha === p.baseRefOid &&
          hasCompleteAssessment(previous) &&
          previous.preliminary !== undefined &&
          previous.preliminary.files === files.totalCount &&
          previous.preliminary.lines === p.additions + p.deletions
        ) {
          reusedFiles.add(p.number);
          return false;
        }
        return true;
      });
      let moreFilesError: unknown;
      let hasMoreFilesError = false;
      await mapWithConcurrency(
        moreFilesPRs,
        moreFilesConcurrency,
        async (p) => {
          const files = p.files;
          let page = files.pageInfo;
          try {
            while (page?.hasNextPage && page.endCursor && files.nodes.length < files.totalCount) {
              if (hasMoreFilesError || stopped(repo)) return;
              const { pullRequest: next } = await graphql(moreFiles, {
                num: p.number,
                cursor: page.endCursor,
              });
              if (hasMoreFilesError || stopped(repo)) return;
              if (
                !next ||
                next.headRefOid !== p.headRefOid ||
                next.baseRefOid !== p.baseRefOid ||
                next.files?.totalCount !== files.totalCount ||
                !next.files.nodes?.length
              )
                break;
              files.nodes.push(...next.files.nodes);
              page = next.files.pageInfo;
            }
          } catch (error) {
            if (!hasMoreFilesError) {
              hasMoreFilesError = true;
              moreFilesError = error;
            }
          }
        },
        () => hasMoreFilesError || stopped(repo),
      );
      if (hasMoreFilesError) throw moreFilesError;
      if (pauseIfStopped()) return;
      let hints: Map<number, string> | undefined;
      if (!includeRollup) {
        const targets: Dependency[] = [];
        const add = (target?: Dependency) => {
          if (target && (!developOid || target.base === developOid)) targets.push(target);
        };
        for (const p of pending.values()) add(actionTarget(p));
        for (const [pr, patch] of conflictPatches) if (!pending.has(pr)) add(patch.target);
        hints = await this.priority.hints({
          repo,
          targets,
          managed,
          request,
          stopped: () => this.stopping || stopped(repo),
          env: this.#env,
        });
        if (pauseIfStopped()) return;
      }
      let written = 0;
      this.db.transaction(() => {
        this.merges.save(repo, merged);
        this.db.run("INSERT OR REPLACE INTO loop_other_pulls VALUES(?,?)", [
          repo,
          JSON.stringify([...other]),
        ]);
        if (!prev) this.merges.recordCursor(repo, null);
        for (const p of pending.values()) {
          const existing = old.get(repo, p.number) as { data: string } | null;
          const previous: Row | undefined = existing ? JSON.parse(existing.data) : undefined;
          // MERGED is terminal. An older sync can finish after the owner's PUT.
          if (previous?.state === "MERGED" && p.state !== "MERGED") continue;
          // A confirmed close can also race an older page of open PRs. A
          // later sync or a newer GitHub event can still report a real reopen.
          if (
            previous?.state === "CLOSED" &&
            p.state === "OPEN" &&
            Date.parse(previous.updated) >= Date.parse(start) &&
            Date.parse(p.updatedAt) <= Date.parse(previous.updated)
          )
            continue;
          const baseRow = summarize(p, repo, previous, policy);
          baseRow.ciPassedHead ??= hints?.get(p.number);
          const row =
            reusedFiles.has(p.number) &&
            previous &&
            previous.sha === p.headRefOid &&
            previous.baseSha === p.baseRefOid &&
            previous.preliminary !== undefined &&
            previous.scope !== undefined &&
            previous.eligibility !== undefined
              ? {
                  ...baseRow,
                  scope: previous.scope,
                  preliminary: reconcilePreliminaryConflict(
                    previous.preliminary,
                    baseRow.conflict === true,
                  ),
                  eligibility: previous.eligibility,
                }
              : baseRow;
          if (row.state === "OPEN" && row.base === "develop") row.developOid = developOid;
          const next = JSON.stringify(row);
          if (existing?.data === next) continue;
          this.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [repo, p.number, next]);
          written++;
        }
        for (const [num, patch] of conflictPatches) {
          if (pending.has(num)) continue;
          const existing = old.get(repo, num) as { data: string } | null;
          if (!existing) continue;
          const previous: Row = JSON.parse(existing.data);
          if (
            previous.state !== "OPEN" ||
            previous.sha !== patch.sha ||
            previous.baseSha !== patch.baseSha
          )
            continue;
          const row: Row = {
            repo: previous.repo,
            num: previous.num,
            title: previous.title,
            sha: previous.sha,
            base: previous.base,
            baseSha: previous.baseSha,
            createdAt: previous.createdAt,
            ciPassedHead: patch.ciPassedHead ?? hints?.get(num),
            updated: previous.updated,
            state: previous.state,
            draft: previous.draft,
            scope: previous.scope,
            conflict: patch.conflict,
            preliminary: reconcilePreliminaryConflict(previous.preliminary, patch.conflict),
            eligibility: previous.eligibility,
            reviewDecision: previous.reviewDecision,
            [feedbackField]: previous[feedbackField],
            reviewed: previous.reviewed,
            modified: previous.modified,
            rejected: previous.rejected,
          };
          if (row.base === "develop") row.developOid = developOid;
          const next = JSON.stringify(row);
          if (existing.data === next) continue;
          this.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [repo, num, next]);
          written++;
        }
        this.db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, start]);
        this.recordSync(repo, "ok", start);
      })();
      if (
        written ||
        previousOther.size !== other.size ||
        [...other].some((n) => !previousOther.has(n))
      ) {
        this.activity?.record(repo + " · PRs y checks de GitHub actualizados");
        console.log("Dashboard sync", repo, written);
      }
    } catch (error) {
      this.recordSync(repo, "error", new Date().toISOString(), sanitizeSyncError(error));
      throw error;
    }
  }
  // The manual Loops refresh and the timer use the same repository set.
  // Join an existing pass so that an older response cannot overwrite a newer one.
  get refreshingNow() {
    return !!this.refreshing;
  }
  private refreshing?: Promise<void>;
  private stopping = false;
  private pollTimer?: ReturnType<typeof setTimeout>;
  refresh(
    repos: Repo[],
    stopped: (r: Repo) => boolean = () => false,
    request: typeof fetch = fetch,
  ) {
    if (this.refreshing) return this.refreshing;
    if (this.stopping) return Promise.resolve();
    this.refreshing = mapWithConcurrency(repos, repoSyncConcurrency, async (r) => {
      try {
        await this.sync(r, request, stopped);
      } catch (error) {
        this.activity?.record(r + " · Error al actualizar PRs y checks de GitHub");
        console.error("Dashboard sync failed", r, sanitizeSyncError(error));
        return;
      }
      try {
        await this.merges.backfill(
          r,
          async (after) => (await this.graphql(r, request, mergeQuery, { after })).pullRequests,
          () => this.stopping || stopped(r),
        );
      } catch (error) {
        this.activity?.record(r + " · Historial de merges pendiente");
        console.error("Dashboard merge history pending", r, sanitizeSyncError(error));
      }
    })
      .then(() => undefined)
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  async stop() {
    this.stopping = true;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.refreshing) await this.refreshing;
  }

  private idleInventory(repos: Repo[], stopped: (r: Repo) => boolean) {
    // A missing or unfinished history cursor still needs a backfill pass.
    const idle = this.db.query(`SELECT 1 FROM sync_status
      JOIN loop_other_pulls USING(repo) JOIN github_merge_history USING(repo)
      WHERE repo=?1 AND state='ok' AND nums='[]' AND cursor IS NULL
        AND NOT EXISTS (SELECT 1 FROM metrics WHERE repo=?1 AND json_extract(data,'$.state')='OPEN')`);
    return repos.every((r) => stopped(r) || !!idle.get(r));
  }

  async poll(
    repos: Repo[] | (() => Repo[]),
    stopped: (r: Repo) => boolean = () => false,
    request: typeof fetch = fetch,
    mode: "standard" | "loop" = "standard",
    onTick?: () => Promise<void> | void,
  ) {
    if (this.stopping) return;
    const targets = typeof repos === "function" ? repos() : repos;
    const work = () => this.refresh(targets, stopped, request);
    await (this.activity ? this.activity.poll("Actualizar PRs y checks de GitHub", work) : work());
    if (this.stopping) return;
    if (onTick) {
      try {
        await onTick();
      } catch (error) {
        console.warn("Scheduled sync hook deferred", sanitizeSyncError(error));
      }
    }
    if (this.stopping) return;
    const delay =
      mode === "standard" ? 300_000 : this.idleInventory(targets, stopped) ? 120_000 : 60_000;
    this.pollTimer = setTimeout(() => void this.poll(repos, stopped, request, mode, onTick), delay);
  }
}
