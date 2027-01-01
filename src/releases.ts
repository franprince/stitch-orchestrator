import type { Database } from "bun:sqlite";
import {
  actionsGate,
  actionsRunUrl,
  checks,
  failingJobs,
  type GateResult,
  latestRun,
  missingJobs,
  workflows,
} from "./ci";
import { attemptJobsPath } from "./ci-config";
import { createLimiter, mapWithConcurrency, runWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import { type API, changesRequested, GitHubError, github, githubRetryAt } from "./github";
import { pcWait } from "./pc-ci";
import { disconnectRequest, latestRelease } from "./pc-queue";
import { projectProfile, releaseRunner } from "./project-profiles";
import { fullName, type Repo } from "./queue";
import { ReviewControls } from "./quota";
import { formatReleaseReason, type ReleaseReason } from "./reasons";
import { buildNotes, comparison, type Notes, renderNotes } from "./release-notes";
import { defaultPolicy, nightly, ReleasePolicies } from "./release-policy";
import {
  applyRefresh,
  digest,
  forward,
  matchesCandidateDigest,
  matchesCandidateTitle,
  mergeOf,
  openCandidate,
  openReleases,
  type Release,
  reconcile,
  releaseBranch,
  releaseTitle,
  validSha,
} from "./release-recovery";
import { RepoTurns } from "./repo-turns";
import { rolloutLocked, rolloutPhase } from "./rollout-guard";

export { nightly };

const LEGACY_CREATION_INTERRUPTED_MESSAGE = "Creation interrupted. Inspect branch before retrying.";

export function isCreationInterruptedRelease(
  x: Pick<Release, "reason" | "message"> | null | undefined,
): boolean {
  return Boolean(
    x &&
      (x.reason?.code === "creation_interrupted" ||
        x.message === LEGACY_CREATION_INTERRUPTED_MESSAGE),
  );
}

class ConcurrentRelease extends Error {}
type MonitorResult = {
  state: "monitoring" | "done" | "failed" | "blocked";
  detail?: string;
  technicalDetail?: string;
  reason?: ReleaseReason;
  runUrl?: string;
};
function monitorReasonResult(
  state: "failed" | "blocked",
  reason: ReleaseReason,
  extra?: Pick<MonitorResult, "runUrl" | "technicalDetail">,
): MonitorResult {
  return {
    state,
    detail: formatReleaseReason({ state, reason }),
    reason,
    ...extra,
  };
}
function vercelFailureResult(
  target: "status" | "production",
  entry: { state?: unknown; description?: unknown } | null | undefined,
  extra?: Pick<MonitorResult, "runUrl">,
): MonitorResult | null {
  if (entry?.state !== "failure" && entry?.state !== "error") return null;
  const trimmed = typeof entry.description === "string" ? entry.description.trim() : "";
  const technicalDetail = trimmed || undefined;
  const reason: ReleaseReason = {
    code: "production_vercel_failed",
    params: {
      target,
      vercelState: entry.state,
      ...(technicalDetail ? { technicalDetail } : {}),
    },
  };
  return monitorReasonResult("failed", reason, {
    ...extra,
    ...(technicalDetail ? { technicalDetail } : {}),
  });
}
export const publishing = (release: Release) =>
  ["creating", "checking", "merging"].includes(release.state);
function findSuccessfulRun(runs: any[], file: string | undefined) {
  return runs.find(
    (r: any) => r.path === ".github/workflows/" + file && r.conclusion === "success",
  );
}
async function branchesMoved(
  api: API,
  expected: ReadonlyArray<readonly [string, string | undefined]>,
) {
  for (const [name, sha] of expected) {
    if ((await api("branches/" + name)).commit.sha !== sha) return true;
  }
  return false;
}
const defaultConcurrency = 4;
type Limiter = ReturnType<typeof createLimiter>;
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

export async function gate(x: Release, api: API): Promise<GateResult> {
  if (!x.pr) return { state: "blocked" };
  return actionsGate(
    {
      ...x,
      start: x.ciStart ?? x.start,
      pr: x.pr,
      base: "main",
      branch: releaseBranch(x),
      ...((x.refreshed || projectProfile(x.repo).releaseRunner) && {
        fresh: {
          base: x.main!,
          since: x.ciStart ?? x.start,
          after: x.ciAfter ?? 0,
          pc: x.pc,
          recoveryRun: x.recoveryRun,
        },
      }),
    },
    api,
  );
}
export async function monitor(x: Release, api: API): Promise<MonitorResult> {
  const merged = x.merge!;
  const list = await api("actions/runs?event=push&head_sha=" + merged + "&per_page=100");
  const runs = list.workflow_runs.filter(
    (r: any) => r.head_sha === merged && r.event === "push" && r.head_branch === "main",
  );
  const failedRun = runs.find((r: any) =>
    ["failure", "cancelled", "timed_out"].includes(r.conclusion),
  );
  if (failedRun) {
    const wf = failedRun.path?.replace(/^\.github\/workflows\//, "") || "Actions";
    const runUrl = actionsRunUrl(x.repo, failedRun);
    const failing = await failingJobs(api, failedRun.id, ["failure", "cancelled", "timed_out"]);
    const reason: ReleaseReason = {
      code: "production_workflow_failed",
      params: {
        workflow: wf,
        ...(failing.length ? { jobs: failing } : {}),
        conclusion: failedRun.conclusion,
      },
    };
    return monitorReasonResult("failed", reason, { runUrl });
  }
  const policy = projectProfile(x.repo).release;
  if (policy?.kind === "smoke") {
    const smoke = runs.find(
      (r: any) =>
        r.path === ".github/workflows/post-deploy-smoke.yml" && r.conclusion === "success",
    );
    return policy.files.every((file) => findSuccessfulRun(runs, file))
      ? { state: "done", runUrl: actionsRunUrl(x.repo, smoke) }
      : { state: "monitoring" };
  }
  if (policy?.kind === "jobs") {
    const file = workflows[x.repo];
    const run = findSuccessfulRun(runs, file);
    if (!run) return { state: "monitoring" };
    const runUrl = actionsRunUrl(x.repo, run);
    const expected = policy.jobs;
    const missing = await missingJobs(api, run.id, merged, expected);
    if (missing.length) {
      const reason: ReleaseReason = {
        code: "production_missing_jobs",
        params: { workflow: file, jobs: missing },
      };
      return monitorReasonResult("blocked", reason, { runUrl });
    }
    return { state: "done", runUrl };
  }
  if (policy?.kind !== "semantic") return { state: "monitoring" };
  const tip = await api("commits/main");
  if (
    tip.sha !== merged &&
    !(
      tip.parents.length === 1 &&
      tip.parents[0].sha === merged &&
      tip.commit.message.startsWith("chore(release):")
    )
  ) {
    const reason: ReleaseReason = {
      code: "production_unexpected_commit",
      params: { sha: String(tip.sha).slice(0, 7) },
    };
    return monitorReasonResult("blocked", reason);
  }
  const statuses = await api("commits/" + tip.sha + "/status");
  const vercel = statuses.statuses.find((s: any) => s.context === "Vercel");
  const vercelFailure = vercelFailureResult("status", vercel);
  if (vercelFailure) return vercelFailure;
  const releaseRun = runs.find(
    (r: any) => r.path === ".github/workflows/release.yml" && r.conclusion === "success",
  );
  if (!policy.files.every((file) => findSuccessfulRun(runs, file))) return { state: "monitoring" };
  const runUrl = actionsRunUrl(x.repo, releaseRun);
  const deployments = await api("deployments?environment=Production&sha=" + tip.sha);
  const prod = deployments.find((d: any) => d.sha === tip.sha && d.environment === "Production");
  if (!prod) return { state: "monitoring", runUrl };
  const [latest] = await api("deployments/" + prod.id + "/statuses");
  const prodFailure = vercelFailureResult("production", latest, { runUrl });
  if (prodFailure) return prodFailure;
  return latest?.state === "success" && latest.creator?.login === "vercel[bot]"
    ? { state: "done", runUrl }
    : { state: "monitoring", runUrl };
}
const waitingForPCChecks = "Esperando los cuatro checks de la PC en GitHub.";

export class Releases {
  activity?: import("./activity").Activity;
  turns = new RepoTurns();
  readonly controls: ReviewControls;
  readonly policies: ReleasePolicies;
  private expected = new WeakMap<Release, string>();
  private observedDevelop = new Map<Repo, { sha: string; since: number }>();
  constructor(
    public db: Database,
    public client: (r: Repo) => API = github,
    public concurrency = defaultConcurrency,
  ) {
    this.controls = new ReviewControls(db);
    this.policies = new ReleasePolicies(db);
    this.client = (r) => this.controls.guard(r, client(r));
    db.run(`
      CREATE TABLE IF NOT EXISTS releases(repo TEXT,version TEXT,data TEXT,PRIMARY KEY(repo,version));
      CREATE INDEX IF NOT EXISTS idx_releases_active
        ON releases(repo)
        WHERE json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked');
      CREATE INDEX IF NOT EXISTS idx_releases_repo
        ON releases(repo);
      CREATE TABLE IF NOT EXISTS release_notes(repo TEXT,version TEXT,base TEXT,head TEXT,notes TEXT NOT NULL,PRIMARY KEY(repo,version));
    `);
  }
  private limitedApi(repo: Repo, limit?: Limiter): API {
    const raw = this.client(repo);
    return limit ? (path, method, data) => limit(() => raw(path, method, data)) : raw;
  }
  notes(repo: Repo, version: string) {
    const row = this.db
      .query<{ notes: string }, [string, string]>(
        "SELECT n.notes FROM release_notes n JOIN releases r USING(repo,version) WHERE n.repo=? AND n.version=? AND n.base=json_extract(r.data,'$.main') AND n.head=json_extract(r.data,'$.sha')",
      )
      .get(repo, version);
    return row ? (JSON.parse(row.notes) as Notes) : null;
  }
  private async describe(x: Release, api: API, first?: any) {
    const { repo, version, dev, main, sha } = x;
    if (!dev || !main || !sha) throw Error("Missing release references");
    const cached = this.notes(repo, version);
    if (cached) return cached;
    const notes = await buildNotes({ repo, version, main, dev, sha }, api, first);
    this.db.run("INSERT OR REPLACE INTO release_notes VALUES(?,?,?,?,?)", [
      repo,
      version,
      main,
      sha,
      JSON.stringify(notes),
    ]);
    console.log("Release notes", repo, version, notes.stats);
    return notes;
  }
  private formatReleaseNotes(x: Release, notes: Notes) {
    const { repo, dev, main, sha } = x;
    if (!dev || !main || !sha) throw Error("Missing release references");
    return renderNotes({ repo, version: x.sourceVersion ?? x.version, dev, main, sha }, notes);
  }
  private async renderReleaseNotes(x: Release, api: API) {
    return this.formatReleaseNotes(x, await this.describe(x, api));
  }
  // Older releases retain all three pinned SHAs. Rebuild only the local
  // dashboard cache, without making edits to historical PRs on GitHub.
  async loadHistory(repos: Repo[], concurrency = this.concurrency) {
    const query = this.db.prepare<{ data: string }, [string, number]>(
      `SELECT data FROM releases
       WHERE repo = ?
         AND json_extract(data, '$.pr') IS NOT NULL
         AND json_extract(data, '$.pr') != 0
         AND coalesce(json_extract(data, '$.main'), '') != ''
         AND coalesce(json_extract(data, '$.dev'), '') != ''
         AND coalesce(json_extract(data, '$.sha'), '') != ''
       ORDER BY rowid DESC
       LIMIT ?`,
    );
    const uniqueRepos = [...new Set(repos)];
    const limit = createLimiter(concurrency);
    await mapWithConcurrency(uniqueRepos, concurrency, async (repo) => {
      for (const row of query.all(repo, 12)) {
        if (this.controls.stopped(repo)) break;
        const x = JSON.parse(row.data) as Release;
        try {
          await this.describe(x, this.limitedApi(repo, limit));
        } catch {
          console.warn("Release history unavailable", repo, x.version);
        }
      }
    });
  }
  list() {
    return this.db
      .query<{ data: string }, []>("SELECT data FROM releases ORDER BY rowid DESC")
      .all()
      .map((row) => JSON.parse(row.data) as Release);
  }
  listActive(repos?: Repo[]) {
    if (repos) {
      const unique = [...new Set(repos)];
      if (!unique.length) return [];
      const qs = unique.map(() => "?").join(",");
      return this.db
        .query<{ data: string }, string[]>(
          `SELECT data FROM releases INDEXED BY idx_releases_active
           WHERE repo IN (${qs})
             AND json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
           ORDER BY rowid DESC`,
        )
        .all(...unique)
        .map((row) => JSON.parse(row.data) as Release);
    }
    return this.db
      .query<{ data: string }, []>(
        `SELECT data FROM releases INDEXED BY idx_releases_active
         WHERE json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
         ORDER BY rowid DESC`,
      )
      .all()
      .map((row) => JSON.parse(row.data) as Release);
  }
  listRecentPerRepo(repos: Repo[], limit = 12) {
    if (!repos.length || limit <= 0) return [];
    const query = this.db.prepare<{ data: string }, [string, number]>(
      "SELECT data FROM releases WHERE repo = ? ORDER BY rowid DESC LIMIT ?",
    );
    const out: Release[] = [];
    for (const repo of repos) {
      for (const row of query.all(repo, limit)) out.push(JSON.parse(row.data) as Release);
    }
    return out;
  }
  enqueue(repo: Repo, version: string, now = new Date(), onlyPR?: number) {
    if (
      (onlyPR !== undefined && (!Number.isSafeInteger(onlyPR) || onlyPR < 1)) ||
      !projectProfile(repo).release ||
      !Object.hasOwn(workflows, repo) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)*$/.test(version) ||
      version.length > 80
    )
      throw Error("Invalid release or repository without CI");
    if (this.controls.stopped(repo)) return false;
    const { timeoutMinutes, retries, retryMinutes } = this.policies.get(repo);
    const x: Release = {
      repo,
      version,
      state: "queued",
      start: now.getTime(),
      ...((this.draining() || rolloutLocked(this.db)) && { deferredByRollout: true }),
      onlyPR,
      policy: { timeoutMinutes, retries, retryMinutes },
    };
    const r = this.db.run(
      "INSERT OR IGNORE INTO releases SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM releases INDEXED BY idx_releases_active WHERE repo=? AND json_extract(data,'$.state') NOT IN ('done','skipped','failed','blocked'))",
      [repo, version, JSON.stringify(x), repo],
    );
    if (r.changes) this.activity?.record(repo + " · Release en cola");
    return r.changes === 1;
  }
  // The owner PC checks the billing and runner-loss annotations. Independently
  // bind its report to the latest release and attempt before reserving a retry.
  async recoverRunner(hostedRun: number, pcRun: number, clock = Date.now) {
    const repo = releaseRunner;
    const current = (at: number) => disconnectRequest(this.db, [repo], [repo], at);
    const now = clock();
    const q = current(now);
    if (
      !q ||
      q.run !== hostedRun ||
      q.disconnectRun !== pcRun ||
      this.listActive([repo]).length ||
      this.closed(now)
    )
      return false;
    const [x] = this.listRecentPerRepo([repo], 1);
    const original = JSON.stringify(x);
    const api = this.client(repo);
    const run = await latestRun(
      { repo, sha: q.head, branch: q.branch, pr: q.pr, base: "main", start: x.ciStart ?? x.start },
      api,
    );
    if (
      !run ||
      run.id !== pcRun ||
      run.run_attempt !== 1 ||
      run.actor?.login !== GITHUB_OWNER ||
      run.triggering_actor?.login !== GITHUB_OWNER ||
      run.head_repository?.private !== true ||
      run.pull_requests?.length !== 1 ||
      run.pull_requests[0].head.sha !== q.head ||
      run.pull_requests[0].base.sha !== q.base ||
      !(Date.parse(run.created_at) >= Math.floor((x.ciStart ?? x.start) / 1000) * 1000) ||
      pcRun <= (x.ciAfter ?? 0)
    )
      return false;
    const dev = (await api("branches/develop")).commit.sha;
    if (!validSha(dev)) return false;
    const finished =
      run.status === "completed" && ["failure", "cancelled"].includes(run.conclusion);
    if (!finished && (dev === q.releaseDevelop || !["queued", "in_progress"].includes(run.status)))
      return false;
    const { jobs, total_count } = await api(attemptJobsPath(pcRun, 1));
    if (!Array.isArray(jobs) || jobs.length !== total_count || jobs.length !== checks[repo].length)
      return false;
    let failed = false;
    let interrupted = false;
    for (const name of checks[repo]) {
      const job = jobs.find((j) => j?.name === name);
      if (
        !job ||
        job.run_id !== pcRun ||
        job.run_attempt !== 1 ||
        job.head_sha !== q.head ||
        job.labels?.length !== 1 ||
        job.labels[0] !== "stitch-pc-" + pcRun
      )
        return false;
      if (!finished && job.status === "queued" && !job.runner_id && !job.conclusion) continue;
      // GitHub can leave steps pending on a terminal timeout when the VM
      // was offline. The PC verifies the timeout annotation separately.
      const cancelled = job.conclusion === "cancelled";
      if (
        job.status !== "completed" ||
        !(job.runner_id > 0) ||
        !/^stitch-[a-f0-9]{16}$/.test(job.runner_name) ||
        !Array.isArray(job.steps) ||
        !job.steps.length ||
        job.steps.some(
          (s: { status?: string; conclusion?: string | null }) =>
            !(
              cancelled &&
              s?.conclusion === null &&
              ["pending", "in_progress"].includes(s.status ?? "")
            ) && !["success", "skipped", "cancelled"].includes(s?.conclusion ?? ""),
        )
      )
        return false;
      if (job.conclusion === "failure") failed = true;
      else if (
        cancelled &&
        job.steps.some((s: { conclusion?: string }) => s.conclusion === "success")
      )
        interrupted = true;
      else if (job.conclusion !== "success") return false;
    }
    if (!failed || (run.conclusion === "cancelled" && !interrupted)) return false;
    const open = await openReleases(api, repo);
    if (open.length !== 1 || open[0].number !== q.pr || (await changesRequested(api, q.pr)))
      return false;
    const p = await api("pulls/" + q.pr);
    if (
      !matchesCandidateTitle(x, p) ||
      p.base.repo.private !== true ||
      p.head.repo.private !== true ||
      p.body !== (await this.renderReleaseNotes(x, api)) ||
      (await api("branches/main")).commit.sha !== q.base ||
      (await api("branches/" + q.branch)).commit.sha !== q.head
    )
      return false;
    return this.db
      .transaction(() => {
        // GitHub reads can cross the drain deadline or the release timeout.
        const admittedAt = clock();
        if (
          this.closed(admittedAt) ||
          JSON.stringify(current(admittedAt)) !== JSON.stringify(q) ||
          this.listActive([repo]).length ||
          JSON.stringify(this.listRecentPerRepo([repo], 1)[0]) !== original
        )
          return false;
        // Preserve the release deadline. If develop moved, the ordinary refresh
        // path requires a new candidate and discards the old attempt entirely.
        x.recoveryRun = pcRun;
        this.save(
          x,
          "checking",
          "Se perdió la conexión con el runner. Recuperando los checks de la PC.",
        );
        return true;
      })
      .immediate();
  }
  // A retry resumes past the queue, so it cannot start while admissions are
  // closed. The PC acknowledgement runs in its own process and reads SQLite.
  private closed(now: number) {
    const phase = rolloutPhase(this.db, now);
    return this.draining() || phase === "draining" || phase === "deploying";
  }
  // A retry of a completed merge can only monitor that merge. For other
  // retries preserve the exact candidate and any unconfirmed write.
  retry(repo: string, version: string, now = Date.now()) {
    return this.db
      .transaction(() => {
        if (this.controls.stopped(repo) || this.listActive([repo]).length || this.closed(now))
          return false;
        const prior = latestRelease(this.db, repo);
        if (!prior) return false;
        if (prior.version !== version || !["blocked", "failed"].includes(prior.state)) return false;
        const { timeoutMinutes, retries, retryMinutes } = this.policies.get(repo);
        const x: Release = {
          ...prior,
          policy: { timeoutMinutes, retries, retryMinutes },
          start: now,
          ciStart: prior.ciStart ?? prior.start,
        };
        delete x.failures;
        delete x.retryAt;
        delete x.lastError;
        delete x.blocker;
        const next = x.merge
          ? "monitoring"
          : x.write?.op === "merge"
            ? "merging"
            : x.pr
              ? "checking"
              : x.write || x.resumeCreation
                ? "creating"
                : "queued";
        if (next === "queued" && isCreationInterruptedRelease(x)) return false;
        this.save(x, next);
        return true;
      })
      .immediate();
  }
  save(x: Release, state: string, message = "", reason?: ReleaseReason) {
    const changed =
      x.state !== state || (x.message ?? "") !== message || x.reason?.code !== reason?.code;
    x.state = state;
    x.message = message;
    if (reason) x.reason = reason;
    else delete x.reason;
    const previous = this.expected.get(x);
    const data = JSON.stringify(x);
    const change = this.db.run(
      "UPDATE releases SET data=? WHERE repo=? AND version=?" + (previous ? " AND data=?" : ""),
      [data, x.repo, x.version, ...(previous ? [previous] : [])],
    );
    if (previous) {
      if (!change.changes) throw new ConcurrentRelease();
      this.expected.set(x, data);
    }
    if (changed && change.changes) {
      // Only include known wait descriptions in the dashboard log.
      const detail = message === pcWait || message === waitingForPCChecks ? message : state;
      this.activity?.record(x.repo + " · Release · " + detail);
      console.log(
        "Release",
        x.repo,
        x.version,
        state,
        x.pr || "",
        x.merge || "",
        detail === state ? (reason?.code ?? "") : detail,
      );
    }
  }
  private stop(x: Release, code: ReleaseReason["code"]) {
    const reason = { code };
    this.save(x, "blocked", formatReleaseReason({ state: "blocked", reason }), reason);
  }
  private async resumeOpen(x: Release, api: API, open: any[], main: string) {
    const p = open[0];
    if (Number.isSafeInteger(p.number)) x.blocker = p.number;
    const block = () => this.save(x, "blocked", "Open release", { code: "open_release" });
    if (open.length !== 1 || !x.blocker || (x.onlyPR && x.onlyPR !== p.number)) return block();
    // Never adopt a branch from its name alone. Only the last tracked
    // candidate may resume, including when a later request hit this blocker.
    const row = this.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM releases WHERE repo=? AND version<>? AND json_extract(data,'$.pr') IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      )
      .get(x.repo, x.version);
    if (!row) return block();
    const prior: Release = JSON.parse(row.data);
    if (
      prior.pr !== p.number ||
      prior.merge ||
      prior.write ||
      prior.state === "done" ||
      !validSha(prior.sha) ||
      !validSha(prior.dev) ||
      !validSha(prior.main) ||
      releaseBranch(prior) !== p.head.ref
    )
      return block();
    if (main !== prior.main) return this.stop(x, "base_or_pr_changed");
    if (!openCandidate(prior, await api("pulls/" + prior.pr)))
      return this.stop(x, "candidate_changed");
    x.sourceVersion = prior.sourceVersion ?? prior.version;
    x.ciStart = prior.ciStart ?? prior.start;
    x.refreshed = prior.refreshed;
    x.ciAfter = prior.ciAfter;
    x.pc = prior.pc;
    x.recoveryRun = prior.recoveryRun;
    x.notesFrom = prior.notesFrom;
    x.pr = prior.pr;
    x.main = prior.main;
    x.dev = prior.dev;
    x.sha = prior.sha;
    delete x.blocker;
    const notes = this.notes(prior.repo, prior.version);
    if (notes)
      this.db.run("INSERT OR REPLACE INTO release_notes VALUES(?,?,?,?,?)", [
        x.repo,
        x.version,
        x.main,
        x.sha,
        JSON.stringify(notes),
      ]);
    this.save(x, "checking");
  }
  private async refresh(
    x: Release,
    api: API,
    dev: string,
    now: number,
    concurrency = this.concurrency,
  ) {
    if (
      !validSha(dev) ||
      !validSha(x.dev) ||
      !validSha(x.sha) ||
      !validSha(x.main) ||
      !x.pr ||
      !(await forward(api, x.dev, dev))
    )
      return this.stop(x, "develop_changed");
    const branch = releaseBranch(x);
    const open = await openReleases(api, x.repo);
    if (open.length !== 1 || open[0].number !== x.pr) return this.stop(x, "open_release");
    const [workflowResult, oldResult] = await runWithConcurrency(concurrency, [
      () => settle(() => api("actions/workflows/" + workflows[x.repo])),
      () => settle(() => this.renderReleaseNotes(x, api)),
    ]);
    if (unwrap(workflowResult)?.state !== "active") return this.stop(x, "ci_disabled");
    if (await changesRequested(api, x.pr)) return this.stop(x, "review_requested");
    const old = unwrap(oldResult);
    // A fast-forward can reuse a SHA previously checked on this PR. Require
    // a run newer than any already present on that prospective head.
    const previous = await latestRun(
      { repo: x.repo, pr: x.pr, base: "main", branch, sha: dev },
      api,
    );
    if (
      previous === "blocked" ||
      (previous && (!Number.isSafeInteger(previous.id) || previous.id < 1))
    )
      return this.stop(x, "release_ci");
    const p = await api("pulls/" + x.pr);
    if (!matchesCandidateTitle(x, p) || p.body !== old) return this.stop(x, "candidate_changed");
    if (
      (await api("branches/main")).commit.sha !== x.main ||
      (await api("branches/develop")).commit.sha !== dev ||
      (await api("branches/" + branch)).commit.sha !== x.sha
    )
      return this.stop(x, "branches_moved");
    if (this.controls.stopped(x.repo)) return;
    x.ciAfter = previous?.id ?? 0;
    x.write = { op: "refresh", at: now, target: dev, body: digest(old) };
    this.save(x, "checking");
    const c = await api("merges", "POST", {
      base: branch,
      head: dev,
      commit_message: "Merge develop into " + branch,
    });
    if (!mergeOf(c, x.sha, dev) && !(c?.sha === dev && (await forward(api, x.sha, dev))))
      return this.stop(x, "cannot_refresh");
    applyRefresh(x, c.sha);
    this.save(x, "checking");
  }
  private async updateNotes(x: Release, api: API, now: number) {
    const body = await this.renderReleaseNotes(x, api);
    const p = await api("pulls/" + x.pr);
    if (!matchesCandidateDigest(x, p, x.notesFrom)) return this.stop(x, "candidate_changed");
    if (this.controls.stopped(x.repo)) return;
    x.write = { op: "notes", at: now, body: digest(body) };
    this.save(x, "checking");
    const updated = await api("pulls/" + x.pr, "PATCH", { body });
    if (!openCandidate(x, updated) || updated.body !== body)
      return this.stop(x, "candidate_changed");
    delete x.write;
    delete x.notesFrom;
    this.save(x, "checking");
  }
  async step(x: Release, now: number, concurrency = this.concurrency, limit?: Limiter) {
    if (this.controls.stopped(x.repo)) return;
    if (x.state === "queued") {
      if (this.draining()) return this.holdQueued(x, now);
      // Keep the queued version through a restart. Give back the held time
      // once, before the first GitHub read, so retries cannot reset the clock.
      if (x.deferredByRollout || x.heldByRollout !== undefined) {
        x.start = x.deferredByRollout ? now : x.start + Math.max(0, now - (x.heldByRollout ?? now));
        delete x.deferredByRollout;
        delete x.heldByRollout;
        this.save(x, "queued", x.message, x.reason);
      }
    }
    const policy = x.policy ?? defaultPolicy;
    if (this.controls.elapsed(x.repo, x.start, now) > policy.timeoutMinutes * 60000) {
      delete x.retryAt;
      return this.save(x, "blocked", "Timeout in " + x.state, {
        code: "timeout",
        params: { state: x.state },
      });
    }
    if ((x.retryAt ?? 0) > now) return;
    if (githubRetryAt() > now) {
      x.retryAt = githubRetryAt();
      x.lastError = "Cupo REST de GitHub agotado";
      return this.save(x, x.state);
    }
    const failures = x.failures ?? 0;
    const retrying = !!x.retryAt;
    const previous = JSON.stringify(x);
    delete x.retryAt;
    delete x.lastError;
    delete x.failures;
    try {
      await this.advance(x, now, concurrency, limit);
      if ((retrying || x.ciUrl) && JSON.stringify(x) !== (this.expected.get(x) ?? previous))
        this.save(x, x.state, x.message, x.reason);
    } catch (error) {
      if (error instanceof ConcurrentRelease || this.controls.stopped(x.repo)) return;
      const status = error instanceof GitHubError ? error.status : 0;
      if (status && status < 500 && status !== 429 && status !== 408 && !githubRetryAt()) {
        x.lastError = "GitHub HTTP " + status;
        return this.stop(
          x,
          status === 409 && x.write?.op === "refresh" ? "cannot_refresh" : "release_refused",
        );
      }
      x.failures = failures + 1;
      x.lastError = status ? "GitHub HTTP " + status : "Respuesta de GitHub sin verificar";
      if (x.failures > policy.retries) return this.stop(x, "retry_exhausted");
      x.retryAt = Math.max(
        githubRetryAt(),
        now + Math.min(60, policy.retryMinutes * 2 ** failures) * 60000,
      );
      this.save(x, x.state);
    }
  }
  private async advance(x: Release, now: number, concurrency = this.concurrency, limit?: Limiter) {
    const api = this.limitedApi(x.repo, limit ?? createLimiter(concurrency)),
      branch = releaseBranch(x),
      repo = fullName(x.repo);
    if (x.write) {
      if (now < x.write.at + 60000) return;
      const next = await reconcile(x, api);
      if (!next) return this.stop(x, "write_unconfirmed");
      return this.save(x, next);
    }
    let first: unknown;
    if (x.state === "queued") {
      const dev = (await api("branches/develop")).commit.sha,
        main = (await api("branches/main")).commit.sha;
      const diff = await api(comparison(main, dev));
      if (!Number.isSafeInteger(diff.ahead_by) || diff.ahead_by < 0)
        throw Error("Invalid release comparison");
      if (!diff.behind_by) first = diff;
      if (diff.ahead_by === 0) return this.save(x, "skipped", "No changes", { code: "no_changes" });
      const open = await openReleases(api, x.repo);
      if (open.length) return this.resumeOpen(x, api, open, main);
      if (x.onlyPR) return this.stop(x, "candidate_changed");
      if ((await api("actions/workflows/" + workflows[x.repo]))?.state !== "active")
        return this.save(x, "blocked", "CI disabled", { code: "ci_disabled" });
      if (
        (await api("git/matching-refs/heads/" + branch)).some(
          (r: any) => r.ref === "refs/heads/" + branch,
        )
      )
        return this.save(x, "blocked", "Existing branch", {
          code: "existing_branch",
        });
      x.dev = dev;
      x.main = main;
      if (this.controls.stopped(x.repo)) return;
      x.write = { op: "ref", at: now, sync: !!diff.behind_by };
      this.save(x, "creating");
      const ref = await api("git/refs", "POST", {
        ref: "refs/heads/" + branch,
        sha: dev,
      });
      if (ref.object.sha !== dev)
        return this.save(x, "blocked", "Unexpected branch", {
          code: "unexpected_branch",
        });
      delete x.write;
      x.sha = dev;
      x.resumeCreation = diff.behind_by ? "sync" : "pull";
    } else if (x.state === "creating" && x.resumeCreation) {
      if (
        await branchesMoved(api, [
          ["develop", x.dev],
          ["main", x.main],
          [branch, x.sha],
        ])
      )
        return this.save(x, "blocked", "Branches moved during pause", {
          code: "branches_moved_during_pause",
        });
    }
    if (x.state === "creating" && x.resumeCreation) {
      const { dev, main } = x;
      if (this.controls.stopped(x.repo)) return this.save(x, "creating");
      if (x.resumeCreation === "sync") {
        delete x.resumeCreation;
        x.write = { op: "sync", at: now };
        this.save(x, "creating");
        const synced = await api("merges", "POST", {
          base: branch,
          head: main,
          commit_message: "Merge main into " + branch,
        });
        if (
          synced?.parents?.length !== 2 ||
          synced.parents[0].sha !== dev ||
          synced.parents[1].sha !== main
        )
          return this.save(x, "blocked", "Cannot reconcile main", {
            code: "cannot_reconcile_main",
          });
        delete x.write;
        x.sha = synced.sha;
        x.resumeCreation = "pull";
        if (this.controls.stopped(x.repo)) return this.save(x, "creating");
      }
      // A read failure is retryable. The branch already exists, so resume
      // here after a pause, restart or paginated comparison failure.
      this.save(x, "creating");
      const notes = await this.describe(x, api, first);
      if (this.controls.stopped(x.repo)) return;
      const body = this.formatReleaseNotes(x, notes);
      // Do not publish a description for a branch that moved during collection.
      if (
        (await api("branches/main")).commit.sha !== main ||
        (await api("branches/develop")).commit.sha !== dev ||
        (await api("branches/" + branch)).commit.sha !== x.sha
      )
        return this.save(x, "blocked", "Branches moved while preparing notes", {
          code: "branches_moved_preparing_notes",
        });
      if (this.controls.stopped(x.repo)) return;
      // Another release may have opened while this process was stopped.
      const others = await openReleases(api, x.repo);
      if (others.length) {
        x.blocker = others[0].number;
        return this.stop(x, "open_release");
      }
      // Record the exact generated body so a lost reply can be authenticated.
      delete x.resumeCreation;
      x.write = { op: "pull", at: now, body: digest(body) };
      this.save(x, "creating");
      const p = await api("pulls", "POST", {
        base: "main",
        head: branch,
        title: releaseTitle(x),
        body,
      });
      if (!Number.isSafeInteger(p?.number) || p.number < 1) throw Error("Invalid PR");
      delete x.write;
      x.pr = p.number;
      return this.save(x, "checking");
    }
    if (x.state === "creating")
      return this.save(x, "blocked", "Creation interrupted. Inspect branch before retrying.", {
        code: "creation_interrupted",
      });
    if (x.state === "monitoring") {
      const res = await monitor(x, api);
      if (res.runUrl) x.ciUrl = res.runUrl;
      if (res.state !== "monitoring") {
        const reason: ReleaseReason = res.reason ?? {
          code: "production_deployment",
          params: {
            state: res.state,
            ...(res.detail ? { detail: res.detail } : {}),
            ...(res.technicalDetail ? { technicalDetail: res.technicalDetail } : {}),
          },
        };
        this.save(
          x,
          res.state,
          res.detail || formatReleaseReason({ state: res.state, reason }),
          reason,
        );
      }
      return;
    }
    if (!x.pr)
      return this.save(x, "blocked", "Release CI", {
        code: "release_ci",
        params: { state: "blocked" },
      });
    const p = await api("pulls/" + x.pr);
    if (
      (p.number !== undefined && p.number !== x.pr) ||
      p.head.repo?.full_name !== repo ||
      p.head.ref !== branch ||
      p.head.sha !== x.sha ||
      p.base.ref !== "main"
    )
      return this.save(x, "blocked", "Candidate changed", {
        code: "candidate_changed",
      });
    if (p.merged) {
      x.merge = p.merge_commit_sha;
      return this.save(x, "monitoring");
    }
    if (p.state !== "open" || p.draft || p.base.sha !== x.main)
      return this.save(x, "blocked", "Base or PR changed", {
        code: "base_or_pr_changed",
      });
    if (x.state === "merging") return this.stop(x, "write_unconfirmed");
    if ((x.sourceVersion || x.refreshed) && !openCandidate(x, p))
      return this.stop(x, "candidate_changed");
    if (x.notesFrom) return this.updateNotes(x, api, now);
    if (p.number === x.pr) {
      const dev = (await api("branches/develop")).commit.sha;
      if (dev !== x.dev) return this.refresh(x, api, dev, now, concurrency);
    }
    const verdict = await gate(x, api);
    if (verdict.runUrl) x.ciUrl = verdict.runUrl;
    if (verdict.pc || x.pc) {
      if (
        !openCandidate(x, p) ||
        p.base.repo.private !== true ||
        p.head.repo.private !== true ||
        !validSha(x.dev) ||
        !validSha(x.main) ||
        !validSha(x.sha)
      )
        return this.stop(x, "candidate_changed");
      const notes = await this.describe(x, api);
      if (p.title !== releaseTitle(x) || p.body !== this.formatReleaseNotes(x, notes))
        return this.stop(x, "candidate_changed");
      if (verdict.state === "waiting") {
        if (await changesRequested(api, x.pr)) return this.stop(x, "review_requested");
        const message = verdict.pc ? pcWait : waitingForPCChecks;
        if (verdict.pc) x.pc = verdict.pc;
        if (x.message !== message) this.save(x, "checking", message);
        return;
      }
    }
    if (verdict.state === "failed" || verdict.state === "blocked")
      return this.save(x, verdict.state, verdict.detail || "Release CI", {
        code: "release_ci",
        params: {
          state: verdict.state,
          ...(verdict.detail ? { detail: verdict.detail } : {}),
        },
      });
    if (verdict.state !== "green" || p.mergeable !== true || p.mergeable_state !== "clean") return;
    if (await changesRequested(api, x.pr!))
      return this.save(x, "blocked", "Review requested", {
        code: "review_requested",
      });
    if (
      (await api("branches/main")).commit.sha !== x.main ||
      (await api("branches/develop")).commit.sha !== x.dev
    )
      return this.save(x, "blocked", "Branches moved", {
        code: "branches_moved",
      });
    if (x.onlyPR)
      return this.save(x, "skipped", "CI verificado sin publicar.", { code: "prepared" });
    if (x.refreshed || x.sourceVersion || x.pc) {
      const latest = await api("pulls/" + x.pr);
      if (
        !openCandidate(x, latest) ||
        latest.mergeable !== true ||
        latest.mergeable_state !== "clean"
      )
        return this.stop(x, "candidate_changed");
    }
    if (this.controls.stopped(x.repo)) return;
    x.write = { op: "merge", at: now };
    this.save(x, "merging");
    const result = await api("pulls/" + x.pr + "/merge", "PUT", {
      sha: x.sha,
      merge_method: "merge",
    });
    if (!result.merged || !result.sha)
      return this.save(x, "blocked", "Merge rejected", {
        code: "merge_rejected",
      });
    delete x.write;
    x.merge = result.sha;
    this.save(x, "monitoring");
  }
  // Coalesce a burst of merges. A restart just starts a new quiet period.
  // The durable version identifies the candidate and develop tip even if
  // another poll or process tries to enqueue the same maintenance request.
  async maintain(repo: Repo, now = new Date(), limit?: Limiter) {
    const policy = this.policies.view([repo], now)[repo];
    if (
      !policy.scheduled ||
      this.controls.stopped(repo) ||
      this.listActive([repo]).length ||
      (policy.nextAt !== null && policy.nextAt <= +now + policy.timeoutMinutes * 60000)
    )
      return false;
    const [prior] = this.listRecentPerRepo([repo], 1);
    if (
      !prior?.pr ||
      prior.write ||
      prior.merge ||
      prior.notesFrom ||
      !validSha(prior.dev) ||
      !validSha(prior.main) ||
      !validSha(prior.sha) ||
      !(
        (prior.state === "skipped" && prior.reason?.code === "prepared") ||
        (prior.state === "failed" && prior.reason?.code === "release_ci")
      )
    )
      return false;
    const api = this.limitedApi(repo, limit);
    const sha = (await api("branches/develop")).commit.sha;
    if (!validSha(sha) || sha === prior.dev) {
      this.observedDevelop.delete(repo);
      return false;
    }
    const seen = this.observedDevelop.get(repo);
    if (seen?.sha !== sha) {
      this.observedDevelop.set(repo, { sha, since: +now });
      return false;
    }
    if (+now - seen.since < 15 * 60000) return false;
    if (
      !openCandidate(prior, await api("pulls/" + prior.pr)) ||
      (await changesRequested(api, prior.pr))
    )
      return false;
    const current = this.listRecentPerRepo([repo], 1)[0];
    if (
      JSON.stringify(current) !== JSON.stringify(prior) ||
      this.policies.get(repo).revision !== policy.revision
    )
      return false;
    return this.enqueue(repo, "maintain-" + prior.pr + "-" + sha, now, prior.pr);
  }
  async maintainRepos(
    repos: readonly Repo[],
    options?: {
      now?: Date;
      concurrency?: number;
      shouldStop?: () => boolean;
      shouldSkip?: (repo: Repo) => boolean;
      onEnqueued?: (repo: Repo) => void;
      onError?: (repo: Repo, error: unknown) => void;
    },
  ) {
    const uniqueRepos = [...new Set(repos)];
    const concurrency = options?.concurrency ?? this.concurrency;
    const limit = createLimiter(concurrency);
    await mapWithConcurrency(
      uniqueRepos,
      concurrency,
      async (r) => {
        if (options?.shouldStop?.()) return;
        try {
          if (options?.shouldSkip?.(r)) return;
          if (await this.maintain(r, options?.now ?? new Date(), limit)) options?.onEnqueued?.(r);
        } catch (error) {
          options?.onError?.(r, error);
        }
      },
      options?.shouldStop,
    );
  }
  draining = () => false;
  // Record once when a drain or a reservation starts holding a queued release.
  // A reservation suspends the release tick, so its hook records the lock time.
  private holdQueued(x: Release, since: number) {
    if (x.state !== "queued" || x.deferredByRollout || x.heldByRollout !== undefined) return;
    x.heldByRollout = since;
    this.save(x, "queued", x.message, x.reason);
  }
  hold(since: number) {
    for (const x of this.listActive()) this.holdQueued(x, since);
  }
  enqueueNightlies(repos: Repo[], now: Date, since = +now) {
    for (const r of repos) {
      const v = nightly(now, this.policies.get(r), since);
      if (v && Object.hasOwn(workflows, r)) this.enqueue(r, v, now);
    }
  }
  async tick(repos: Repo[], now = new Date(), concurrency = this.concurrency) {
    const uniqueRepos = [...new Set(repos)];
    this.enqueueNightlies(uniqueRepos, now);
    // The drain refuses the turn of a queued release, so its step never runs.
    if (this.draining()) this.hold(now.getTime());
    const byRepo = new Map<Repo, Release[]>();
    for (const x of this.listActive(uniqueRepos)) {
      const items = byRepo.get(x.repo);
      if (items) items.push(x);
      else byRepo.set(x.repo, [x]);
    }
    const limit = createLimiter(concurrency);
    await mapWithConcurrency([...byRepo.values()], concurrency, async (items) => {
      const done = this.turns.claim(items[0].repo, "release");
      if (!done) return;
      try {
        for (const x of items) {
          try {
            this.expected.set(x, JSON.stringify(x));
            await this.step(x, now.getTime(), concurrency, limit);
          } catch (e) {
            this.activity?.record(x.repo + " · Error al comprobar la release");
            console.error("Release", x.repo, x.version, e instanceof Error ? e.message : "failure");
          }
        }
      } finally {
        done();
      }
    });
  }
}
