import { createHash } from "node:crypto";
import { runWithConcurrency } from "./concurrency";
import type { API } from "./github";
import type { PCRequest } from "./pc-ci";
import { fullName } from "./queue";
import type { ReleaseReason } from "./reasons";
import { oid } from "./review-patch";

export type Release = {
  repo: string;
  version: string;
  state: string;
  start: number;
  dev?: string;
  main?: string;
  sha?: string;
  pr?: number;
  merge?: string;
  resumeCreation?: "sync" | "pull";
  message?: string;
  ciUrl?: string;
  reason?: ReleaseReason;
  sourceVersion?: string;
  ciStart?: number;
  ciAfter?: number;
  refreshed?: number;
  blocker?: number;
  onlyPR?: number;
  pc?: PCRequest;
  policy?: { timeoutMinutes: number; retries: number; retryMinutes: number };
  failures?: number;
  retryAt?: number;
  lastError?: string;
  // A pending write is an observation point, never a command to replay.
  write?: {
    op: "ref" | "sync" | "pull" | "merge" | "refresh" | "notes";
    at: number;
    target?: string;
    body?: string;
    sync?: boolean;
  };
  notesFrom?: string;
};
export const releaseBranch = (x: Release) => "release/" + (x.sourceVersion ?? x.version);
export const releaseTitle = (x: Release) => "Release " + (x.sourceVersion ?? x.version);
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const validSha = (sha: unknown): sha is string => typeof sha === "string" && oid.test(sha);
export function samePull(x: Release, p: any) {
  const repo = fullName(x.repo);
  return (
    p?.number === x.pr &&
    Number.isSafeInteger(x.pr) &&
    x.pr! > 0 &&
    p.base?.repo?.full_name === repo &&
    p.head?.repo?.full_name === repo &&
    p.base.ref === "main" &&
    p.head.ref === releaseBranch(x) &&
    p.head.sha === x.sha
  );
}
export function openCandidate(x: Release, p: any) {
  return (
    samePull(x, p) &&
    p.state === "open" &&
    p.merged === false &&
    p.draft === false &&
    !p.auto_merge &&
    p.base.sha === x.main
  );
}
export function matchesCandidateTitle(x: Release, p: any) {
  return openCandidate(x, p) && p.title === releaseTitle(x);
}
export function matchesCandidateDigest(x: Release, p: any, expectedDigest: string | undefined) {
  return (
    matchesCandidateTitle(x, p) &&
    typeof p.body === "string" &&
    expectedDigest !== undefined &&
    digest(p.body) === expectedDigest
  );
}
export async function openReleases(api: API, repo: string) {
  const matches = [];
  for (let page = 1; ; page++) {
    const rows = await api("pulls?base=main&state=open&per_page=100&page=" + page);
    if (!Array.isArray(rows)) throw Error("Invalid release inventory");
    for (const p of rows)
      if (p.head.repo?.full_name === fullName(repo) && p.head.ref.startsWith("release/"))
        matches.push(p);
    if (rows.length < 100 || matches.length > 1) return matches;
  }
}

export async function forward(api: API, base: string, head: string) {
  const diff = await api("compare/" + base + "..." + head + "?per_page=1");
  return (
    diff?.base_commit?.sha === base &&
    diff.merge_base_commit?.sha === base &&
    diff.status === "ahead" &&
    diff.behind_by === 0 &&
    Number.isSafeInteger(diff.ahead_by) &&
    diff.ahead_by > 0
  );
}
export function mergeOf(c: any, first?: string, second?: string) {
  return (
    validSha(c?.sha) &&
    c.parents?.length === 2 &&
    c.parents[0].sha === first &&
    c.parents[1].sha === second
  );
}
export function applyRefresh(x: Release, sha: string) {
  const w = x.write!;
  x.dev = w.target;
  x.sha = sha;
  x.ciStart = w.at;
  x.refreshed = (x.refreshed ?? 0) + 1;
  x.notesFrom = w.body;
  delete x.write;
  delete x.ciUrl;
  delete x.pc;
}

const defaultConcurrency = 4;

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(fn: () => Promise<T>): Promise<Settled<T>> =>
  Promise.resolve()
    .then(fn)
    .then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
const unwrap = <T>(result: Settled<T>): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

// Resolve only positive evidence. A missing ref, PR or merge can still be
// an in-flight request. A restart must never turn it into a second write.
export async function reconcile(x: Release, api: API, concurrency = defaultConcurrency) {
  const w = x.write;
  if (!w || !validSha(x.main) || !validSha(x.dev)) return;
  if (w.op === "merge") {
    const p = await api("pulls/" + x.pr);
    if (!samePull(x, p) || p.merged !== true || !validSha(p.merge_commit_sha)) return;
    const commit = await api("commits/" + p.merge_commit_sha);
    if (commit.sha !== p.merge_commit_sha || !mergeOf(commit, x.main, x.sha)) return;
    x.merge = p.merge_commit_sha;
    delete x.write;
    return "monitoring";
  }
  const branch = releaseBranch(x);
  if (w.op === "refresh") {
    const [branchResult, mainResult, pullResult] = await runWithConcurrency(concurrency, [
      () => settle(() => api("branches/" + branch)),
      () => settle(() => api("branches/main")),
      () => settle(() => (x.pr ? api("pulls/" + x.pr) : Promise.resolve(undefined))),
    ]);
    const tip = unwrap(branchResult).commit.sha;
    if (!validSha(tip) || unwrap(mainResult).commit.sha !== x.main) return;
    if (!w.target || !x.sha || tip === x.sha) return;
    if (tip !== w.target) {
      const commit = await api("commits/" + tip);
      if (commit.sha !== tip || !mergeOf(commit, x.sha, w.target)) return;
    } else if (!(await forward(api, x.sha, tip))) return;
    if (!openCandidate({ ...x, sha: tip }, unwrap(pullResult))) return;
    applyRefresh(x, tip);
    return "checking";
  }
  if (w.op === "ref" || w.op === "sync") {
    const [branchResult, mainResult, devResult] = await runWithConcurrency(concurrency, [
      () => settle(() => api("branches/" + branch)),
      () => settle(() => api("branches/main")),
      () => settle(() => api("branches/develop")),
    ]);
    const tip = unwrap(branchResult).commit.sha;
    if (
      !validSha(tip) ||
      unwrap(mainResult).commit.sha !== x.main ||
      unwrap(devResult).commit.sha !== x.dev
    )
      return;
    if (w.op === "ref") {
      if (tip !== x.dev) return;
      x.sha = tip;
      x.resumeCreation = w.sync ? "sync" : "pull";
    } else {
      const commit = await api("commits/" + tip);
      if (commit.sha !== tip || !mergeOf(commit, x.dev, x.main)) return;
      x.sha = tip;
      x.resumeCreation = "pull";
    }
    delete x.write;
    return "creating";
  }
  const [branchResult, mainResult, devResult, openResult] = await runWithConcurrency(concurrency, [
    () => settle(() => api("branches/" + branch)),
    () => settle(() => api("branches/main")),
    () => settle(() => api("branches/develop")),
    () => settle(() => (w.body ? openReleases(api, x.repo) : Promise.resolve(undefined))),
  ]);
  const tip = unwrap(branchResult).commit.sha;
  if (
    !validSha(tip) ||
    unwrap(mainResult).commit.sha !== x.main ||
    unwrap(devResult).commit.sha !== x.dev ||
    tip !== x.sha ||
    !w.body
  )
    return;
  const open = unwrap(openResult) ?? [];
  if (open.length !== 1) return;
  const pr = open[0].number;
  if (!Number.isSafeInteger(pr) || pr < 1 || (w.op === "notes" && x.pr !== pr)) return;
  const p = await api("pulls/" + pr);
  if (!matchesCandidateDigest({ ...x, pr }, p, w.body)) return;
  x.pr = pr;
  delete x.notesFrom;
  delete x.write;
  return "checking";
}
