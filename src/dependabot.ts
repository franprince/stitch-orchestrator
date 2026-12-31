import type { Database } from "bun:sqlite";
import { mapWithConcurrency } from "./concurrency";
import { dependencyCI } from "./dependency-ci";
import { failureKey } from "./dependency-diagnosis";
import { commitDependency, lockRepair } from "./dependency-lock";
import { observeFailure, retryDependency, retryFloor } from "./dependency-retry";
import {
  active,
  candidate,
  current,
  type Dependency,
  diagnosisFor,
  inspect,
  projects,
  subject,
} from "./dependency-review";
import { type API, dependencyAPI, GitHubError } from "./github";
import { ownRepo } from "./loop-api";
import type { PCRequest } from "./pc-ci";
import {
  activeDependencySql,
  dependencyCutoff,
  liveSelection,
  runningDependency as running,
  runningDependencySql,
  runningRoutine,
} from "./project-evidence";
import { ReviewControls } from "./quota";
import { DEPENDABOT_REASON_CODES, type DependabotReasonCode } from "./reasons";
import { RepoTurns } from "./repo-turns";
import { collectDependencyOpinion, dependencyDecision } from "./review/dependency-opinion";
import { fingerprint, LoopEffects } from "./review/receipts";
import { oid } from "./review-patch";
import { hasTable } from "./schema";

type Status =
  | "unresolved"
  | "diagnosing"
  | "sync"
  | "review"
  | "waiting"
  | "repair"
  | "blocked"
  | "closed"
  | "merged";
type Row = Dependency & { status: Status; started: number; updated: number; pc: string | null };
const reasonCodes = new Set<string>(DEPENDABOT_REASON_CODES);
type DependencyStatusItem = {
  repo: string;
  pr: number;
  branch: string;
  status: Status;
  started: number;
  updated: number;
  busy?: boolean;
  reason?: DependabotReasonCode;
};
type DependencyStatusSnapshot = {
  active: DependencyStatusItem[];
  recent: DependencyStatusItem[];
  deferredRepos: string[];
};
const minute = 60000;
const attention = (s: Status) => s === "blocked" || s === "unresolved";
class PersistenceError extends Error {}

export function dependencyStatus(
  db: Database,
  enabled: string[],
  batchRepos: string[] = enabled,
  now = Date.now(),
): DependencyStatusSnapshot {
  const rows = db.transaction(() => {
    try {
      if (!db.query("SELECT 1 FROM dependency_prs LIMIT 1").get()) {
        return [];
      }
    } catch {
      return [];
    }
    const allowed = [...projects(db, enabled)];
    if (!allowed.length) return [];
    const placeholders = allowed.map(() => "?").join(",");
    const withReasons = hasTable(db, "dependency_pr_reasons");
    return db
      .query<
        Pick<Row, "repo" | "pr" | "branch" | "status" | "started" | "updated"> & {
          reason: string | null;
        },
        string[]
      >(
        withReasons
          ? `SELECT p.repo,p.pr,p.branch,p.status,p.started,p.updated,NULL AS reason FROM dependency_prs p
             WHERE p.repo IN (${placeholders}) AND p.status IN (${runningDependencySql})
             UNION ALL
             SELECT p.repo,p.pr,p.branch,p.status,p.started,p.updated,r.reason FROM dependency_prs p
             LEFT JOIN dependency_pr_reasons r ON r.repo=p.repo AND r.pr=p.pr
             WHERE p.repo IN (${placeholders}) AND p.status IN ('blocked','unresolved')
             UNION ALL
             SELECT repo,pr,branch,status,started,updated,NULL AS reason FROM (
               SELECT repo,pr,branch,status,started,updated FROM dependency_prs
               WHERE repo IN (${placeholders}) AND status NOT IN (${runningDependencySql},'blocked','unresolved')
               ORDER BY updated DESC LIMIT 10
             )`
          : `SELECT repo,pr,branch,status,started,updated,NULL AS reason FROM dependency_prs
             WHERE repo IN (${placeholders}) AND status IN (${runningDependencySql})
             UNION ALL
             SELECT repo,pr,branch,status,started,updated,NULL AS reason FROM dependency_prs
             WHERE repo IN (${placeholders}) AND status IN ('blocked','unresolved')
             UNION ALL
             SELECT repo,pr,branch,status,started,updated,NULL AS reason FROM (
               SELECT repo,pr,branch,status,started,updated FROM dependency_prs
               WHERE repo IN (${placeholders}) AND status NOT IN (${runningDependencySql},'blocked','unresolved')
               ORDER BY updated DESC LIMIT 10
             )`,
      )
      .all(...allowed, ...allowed, ...allowed);
  })();
  if (!rows.length) return { active: [], recent: [], deferredRepos: [] };
  const cutoff = dependencyCutoff(now);
  const enabledSet = new Set(enabled);
  const batchSet = new Set(batchRepos.filter((r) => r && r !== ownRepo && enabledSet.has(r)));
  const active: DependencyStatusItem[] = [];
  const recent: DependencyStatusItem[] = [];
  const deferred = new Set<string>();
  for (const row of rows) {
    if (running(row.status)) {
      const busy = row.updated > cutoff && batchSet.has(row.repo);
      active.push({
        repo: row.repo,
        pr: row.pr,
        branch: row.branch,
        status: row.status,
        started: row.started,
        updated: row.updated,
        busy,
      });
      if (busy) deferred.add(row.repo);
    } else {
      const reason =
        attention(row.status) && typeof row.reason === "string" && reasonCodes.has(row.reason)
          ? (row.reason as DependabotReasonCode)
          : undefined;
      recent.push({
        repo: row.repo,
        pr: row.pr,
        branch: row.branch,
        status: row.status,
        started: row.started,
        updated: row.updated,
        ...(reason ? { reason } : {}),
      });
    }
  }
  active.sort((a, b) => b.updated - a.updated);
  recent.sort((a, b) => b.updated - a.updated);
  return { active, recent, deferredRepos: [...deferred] };
}

export class Dependencies {
  turns = new RepoTurns();
  activity?: import("./activity").Activity;
  draining = () => false;
  private effects: LoopEffects;
  private controls: ReviewControls;
  constructor(
    private db: Database,
    private enabled: string[],
    private client: (repo: string) => API = dependencyAPI,
    private commit = commitDependency,
    private env: Record<string, string | undefined> = {},
    private request: typeof fetch = fetch,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS dependency_prs(
    repo TEXT,pr INTEGER,branch TEXT,base TEXT,head TEXT,status TEXT,started INTEGER,updated INTEGER,pc TEXT,PRIMARY KEY(repo,pr))`);
    db.run(`CREATE TABLE IF NOT EXISTS dependency_pr_reasons(
    repo TEXT,pr INTEGER,reason TEXT,PRIMARY KEY(repo,pr))`);
    this.effects = new LoopEffects(db);
    this.controls = new ReviewControls(db);
  }
  private row(repo: string, pr: number) {
    return this.db
      .query<Row, [string, number]>("SELECT * FROM dependency_prs WHERE repo=? AND pr=?")
      .get(repo, pr);
  }
  private save(x: Dependency, status: Status, pc?: PCRequest, reason?: DependabotReasonCode) {
    const old = this.row(x.repo, x.pr);
    const now = Date.now();
    const start =
      old && old.base === x.base && old.head === x.head && running(old.status) ? old.started : now;
    const timedOut = running(status) && now - start > 35 * minute;
    const state = timedOut ? "blocked" : status;
    const storedReason: DependabotReasonCode | undefined =
      state === "blocked" || state === "unresolved" ? (timedOut ? "timeout" : reason) : undefined;
    // A rollup or diagnosis can take another tick after the runners finish.
    // Retain evidence separately from eligibility for dispatch.
    const held =
      old?.pc &&
      old.branch === x.branch &&
      old.head === x.head &&
      old.base === x.base &&
      !["merged", "closed", "sync", "repair"].includes(state)
        ? JSON.parse(old.pc)
        : undefined;
    const pcValue =
      state === "waiting" && pc
        ? JSON.stringify(pc)
        : held?.custom
          ? JSON.stringify({ ...held, inactive: true })
          : null;
    try {
      this.db.transaction(() => {
        this.db.run("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
          x.repo,
          x.pr,
          x.branch,
          x.base,
          x.head,
          state,
          start,
          now,
          pcValue,
        ]);
        if (storedReason) {
          this.db.run("INSERT OR REPLACE INTO dependency_pr_reasons VALUES(?,?,?)", [
            x.repo,
            x.pr,
            storedReason,
          ]);
        } else {
          this.db.run("DELETE FROM dependency_pr_reasons WHERE repo=? AND pr=?", [x.repo, x.pr]);
        }
      })();
    } catch (e) {
      throw new PersistenceError("Failed to persist dependency PR state", { cause: e });
    }
    if (old?.status !== state || old.head !== x.head || old.base !== x.base) {
      this.activity?.record(x.repo + " · Dependabot #" + x.pr + " · " + state);
      console.log("Dependabot", x.repo, x.pr, x.head.slice(0, 8), state);
    }
    return state;
  }
  busy(repo: string) {
    return !!this.db
      .query(`SELECT 1 FROM dependency_prs WHERE repo=? AND ${activeDependencySql}`)
      .get(repo, dependencyCutoff(Date.now()));
  }
  async tick(occupied: (repo: string) => boolean = () => false) {
    let retrySoon = false;
    // Loop may have a selected PR waiting for PC pickup without a live worker.
    const busy = (repo: string) => occupied(repo) || liveSelection(this.db, repo).length > 0;
    await mapWithConcurrency([...projects(this.db, this.enabled)], 3, async (repo) => {
      if (!active(this.controls, repo)) return;
      const collecting = busy(repo);
      const routine = collecting ? runningRoutine(this.db, repo) : undefined;
      const canCollect = routine?.kind === "routine-dependency" && routine.state === "sent";
      const done = collecting && !canCollect ? undefined : this.turns.claim(repo, "dependency");
      if (!done) {
        // Only fall back to stored evidence if we cannot inspect this project.
        if (canCollect || this.busy(repo)) retrySoon = true;
        return;
      }
      try {
        const api = this.controls.guard(repo, this.client(repo));
        if (routine) {
          retrySoon = true;
          await collectDependencyOpinion(this.db, this.effects, api, repo, routine.id);
        } else if (await this.scan(repo, api, busy)) retrySoon = true;
      } catch (e) {
        retrySoon = true;
        this.activity?.record(repo + " · Dependabot · Comprobación aplazada");
        console.warn(
          "Dependabot deferred",
          repo,
          e instanceof GitHubError ? e.message : "unavailable",
        );
      } finally {
        done();
      }
    });
    return retrySoon ? 45_000 : 5 * minute;
  }
  private async reconcile(api: API, prior: Row) {
    let settled = false;
    if (Number.isSafeInteger(prior.pr) && prior.pr > 0) {
      let p: Awaited<ReturnType<API>> | undefined;
      try {
        p = await api("pulls/" + prior.pr);
      } catch (e) {
        this.activity?.record(prior.repo + " · Dependabot · Conciliación aplazada");
        console.warn(
          "Dependabot reconcile deferred",
          prior.repo,
          prior.pr,
          e instanceof GitHubError ? e.message : "unavailable",
        );
      }
      if (p?.number === prior.pr && p.state === "closed" && typeof p.merged === "boolean") {
        const mergedSameHead =
          p.merged &&
          typeof p.head?.sha === "string" &&
          oid.test(p.head.sha) &&
          p.head.sha === prior.head;
        this.save(prior, mergedSameHead ? "merged" : "closed");
        return true;
      }
      // A confirmed hold, draft or reassignment is idle. A failed read or
      // a candidate missed during pagination still needs the fast retry.
      settled = p?.number === prior.pr && p.state === "open" && !candidate(p, prior.repo);
    }
    if (running(prior.status)) this.save(prior, "blocked", undefined, "pr_unavailable");
    return settled;
  }
  // A project turn can outlive its original PR. Only advance that PR while
  // draining, even if it closes or becomes blocked during this scan.
  private admitted(old: Row | null) {
    return (
      !this.draining() || (old && running(old.status) && old.updated > dependencyCutoff(Date.now()))
    );
  }
  private async scan(repo: string, api: API, busy: (repo: string) => boolean) {
    const open = new Map<number, { head: string; branch: string }>();
    for (let page = 1; ; page++) {
      const list = await api("pulls?state=open&base=develop&per_page=100&page=" + page);
      if (!Array.isArray(list)) throw Error("Missing PR list");
      for (const p of list)
        if (candidate(p, repo)) open.set(p.number, { head: p.head.sha, branch: p.head.ref });
      if (list.length < 100) break;
    }
    const rows = this.db
      .query<Row, [string]>("SELECT * FROM dependency_prs WHERE repo=?")
      .all(repo);
    const rowsByPr = new Map(rows.map((r) => [r.pr, r]));
    const stale = rows.filter(
      (prior) => !open.has(prior.pr) && (running(prior.status) || attention(prior.status)),
    );
    let reconcilePending = false;
    if (stale.length) {
      const shouldStop = () => busy(repo) || !active(this.controls, repo);
      if (shouldStop()) return true;
      await mapWithConcurrency(
        stale,
        8,
        async (prior) => {
          if (shouldStop()) return;
          if (!(await this.reconcile(api, prior))) reconcilePending = true;
        },
        shouldStop,
      );
      if (shouldStop()) return true;
    }
    if (!open.size) return reconcilePending;
    const base = (await api("branches/develop")).commit?.sha;
    if (!oid.test(base)) throw Error("Missing base commit");
    // Only one dependency PR consumes a base at a time. Give a pending
    // check priority and rotate past held work so the rest can progress.
    const rank = (pr: number) => {
      const old = rowsByPr.get(pr);
      return old && running(old.status) ? -1 : (old?.updated ?? 0);
    };
    for (const [pr, ref] of [...open].sort(([a], [b]) => rank(a) - rank(b))) {
      if (busy(repo) || !active(this.controls, repo)) return true;
      const old = rowsByPr.get(pr) ?? null;
      if (!this.admitted(old)) continue;
      if (
        old &&
        old.head === ref.head &&
        !running(old.status) &&
        old.updated > Date.now() - 10 * minute
      )
        continue;
      const x = { repo, pr, base, ...ref };
      try {
        const state = await this.advance(api, x, old, busy);
        if (state !== "blocked" && state !== "unresolved") break;
      } catch (e) {
        if (e instanceof PersistenceError) throw e;
        this.save(
          x,
          "blocked",
          undefined,
          e instanceof GitHubError ? "github_error" : "invalid_evidence",
        );
        console.warn(
          "Dependabot deferred",
          repo,
          pr,
          e instanceof GitHubError ? e.message : "invalid evidence",
        );
      }
    }
    return true;
  }
  private async advance(api: API, x: Dependency, old: Row | null, busy: (repo: string) => boolean) {
    const { repo, pr, base, head } = x;
    const key = subject(x);
    const pull = "pulls/" + pr;
    const evidence = await inspect(api, this.effects, x);
    if (!this.admitted(old)) return;
    const stop = (reason: DependabotReasonCode) => this.save(x, "blocked", undefined, reason);
    if (!evidence) return stop("invalid_evidence");
    const { patch, p, change, stale } = evidence;
    const fresh = async (sync = false) => {
      const live = await current(api, x);
      return (sync || live?.base.sha === base) &&
        !busy(repo) &&
        active(this.controls, repo) &&
        projects(this.db, this.enabled).has(repo)
        ? live
        : undefined;
    };
    const repair = async (
      command: "rebase" | "recreate",
      exhaustedReason: DependabotReasonCode = "repair_exhausted",
    ) => {
      // One regeneration per PR, including across restarts, new heads
      // and uncertain GitHub replies. Never post free-form reviewer output.
      if (!(await fresh(command === "rebase"))) return stop("pr_or_base_changed");
      const receipt = await this.effects.once(repo, "dependency-repair", key, "once", async () => {
        await api("issues/" + pr + "/comments", "POST", { body: "@dependabot " + command });
        return command;
      });
      return receipt.state === "sent" && Date.now() - receipt.created < 10 * minute
        ? this.save(x, "repair")
        : stop(exhaustedReason);
    };
    if (stale) {
      if (p.mergeable === false) return repair("rebase", "merge_conflict");
      if (p.mergeable !== true) return stop("sync_failed");
      if (!(await fresh(true))) return stop("pr_or_base_changed");
      const record = await this.effects.once(
        repo,
        "dependency-sync",
        key,
        fingerprint(head, base),
        async () => {
          await api(pull + "/update-branch", "PUT", { expected_head_sha: head });
          return base;
        },
      );
      // Only a definite refusal allows the bot to try its own rebase.
      // An ambiguous write keeps its receipt until the new head appears.
      if (record.state === "retry" && record.attempts === 1) return repair("rebase", "sync_failed");
      return record.state === "sent" && Date.now() - record.created < 5 * minute
        ? this.save(x, "sync")
        : stop("sync_failed");
    }
    if (p.base.sha !== base) return stop("pr_or_base_changed");
    const review = {
      db: this.db,
      effects: this.effects,
      api,
      x,
      patch,
      env: this.env,
      request: this.request,
      paths: change.files.map((f) => f.filename),
    };
    const vote = await dependencyDecision({ ...review, fresh: async () => !!(await fresh()) });
    if (vote === "pending") return this.save(x, "review");
    if (vote === "unresolved" || vote.verdict === "wait")
      return this.save(x, "unresolved", undefined, "review_unresolved");
    if (vote.verdict === "repair" && vote.path === "bun.lock") {
      const file = change.files.find((f) => f.filename === "bun.lock");
      const lock = file && (await lockRepair(api, x, file));
      if (lock) {
        if (!(await fresh())) return stop("pr_or_base_changed");
        const record = await this.effects.once(repo, "dependency-lock", key, "once", () =>
          this.commit(x, lock),
        );
        return record.state === "sent" && Date.now() - record.created < 5 * minute
          ? this.save(x, "repair")
          : stop("repair_exhausted");
      }
    }
    if (vote.verdict === "repair") return repair("recreate", "repair_exhausted");
    const close = async () => {
      const live = await fresh();
      if (!live || live.base.sha !== base) return stop("pr_or_base_changed");
      const closed = await this.effects.once(repo, "dependency-close", key, head, async () => {
        const response = await api(pull, "PATCH", { state: "closed" });
        if (response.state !== "closed" || response.merged) throw Error("Unconfirmed closure");
        return head;
      });
      return closed.state === "sent" ? this.save(x, "closed") : stop("close_unconfirmed");
    };
    if (vote.verdict === "obsolete") return close();
    if (vote.verdict !== "approve") return stop("review_blocked");
    if (p.mergeable === false) return stop("merge_conflict");
    if (p.mergeable !== true) return stop("merge_blocked");
    const prior =
      old?.head === head && old.base === base && old.pc ? JSON.parse(old.pc) : undefined;
    const gate = await dependencyCI(api, x, prior, retryFloor(this.effects, x));
    if (gate.state === "failed") {
      const seen = await observeFailure(api, this.effects, x, patch, change.files, gate.failures);
      const currentFailure = async () => {
        const latest = await dependencyCI(api, x, prior);
        if (latest.state !== "failed" || failureKey(x, patch, latest.failures) !== seen.attempt)
          return;
        const live = await fresh();
        if (live?.mergeable === true) return live;
      };
      let verified = seen.evidence;
      const verify = async () => {
        const evidence =
          verified ?? (await diagnosisFor(api, this.effects, x, change.files, gate.failures));
        if (evidence.proof !== seen.proof || evidence.signature !== seen.signature)
          throw Error("Changed CI evidence");
        verified = evidence;
        return evidence;
      };
      const retry = async () => {
        if (change.files.some((f) => f.filename.startsWith(".github/")))
          return stop("workflow_edit");
        const first = this.effects.receipt(
          repo,
          "dependency-retry",
          key,
          fingerprint(x.base, x.head, x.branch, 1),
        );
        const second = this.effects.receipt(
          repo,
          "dependency-retry",
          key,
          fingerprint(x.base, x.head, x.branch, 2),
        );
        const exhausted = Boolean(first && (!seen.transient || second));
        let verifyCalled = false;
        let verifyLive = false;
        const state = await retryDependency(
          api,
          this.effects,
          x,
          gate.failures,
          seen,
          async () => {
            verifyCalled = true;
            await verify();
            const live = await currentFailure();
            verifyLive = Boolean(live);
            return live;
          },
          currentFailure,
        );
        if (state === "waiting") return this.save(x, "waiting");
        const reason: DependabotReasonCode = exhausted
          ? "retry_exhausted"
          : verifyCalled && !verifyLive
            ? "pr_or_base_changed"
            : "ci_failed";
        return this.save(x, "unresolved", undefined, reason);
      };
      if (seen.transient) return retry();
      const decision = await dependencyDecision({
        ...review,
        fresh: async () => !!(await currentFailure()),
        ci: {
          attempt: seen.attempt,
          revision: seen.revision,
          signature: seen.signature,
          proof: seen.proof,
          context: async () => (await verify()).context,
        },
      });
      if (decision === "pending") return this.save(x, "diagnosing");
      if (decision === "unresolved" || decision.verdict === "wait") return retry();
      if (decision.verdict !== "repair" && decision.verdict !== "obsolete")
        return stop("ci_failed");
      const evidence = await verify();
      if (!(await currentFailure())) return stop("pr_or_base_changed");
      if (decision.verdict === "obsolete")
        return evidence.context.canClose ? close() : stop("ci_failed");
      if (!evidence.context.fix || decision.path !== evidence.context.fix.path)
        return stop("ci_failed");
      if (evidence.context.fix.action === "regenerate")
        return repair("recreate", "repair_exhausted");
      const fix = evidence.fix;
      if (!fix) return stop("ci_failed");
      if (!(await fresh())) return stop("pr_or_base_changed");
      const result = await this.effects.once(repo, "dependency-fix", key, "once", () =>
        this.commit(x, fix.contents, fix.path),
      );
      return result.state === "sent" ? this.save(x, "repair") : stop("repair_exhausted");
    }
    if (gate.state === "waiting") {
      if (gate.pc && change.files.some((f) => f.filename.startsWith(".github/")))
        return stop("workflow_edit");
      if (gate.pc && !(await fresh())) return stop("pr_or_base_changed");
      return this.save(x, "waiting", gate.pc);
    }
    if (gate.state !== "passed") return stop("ci_blocked");
    const live = await fresh();
    if (!live || live.base.sha !== base) return stop("pr_or_base_changed");
    if (live.mergeable === false) return stop("merge_conflict");
    if (live.mergeable !== true || live.mergeable_state !== "clean") return stop("merge_blocked");
    const merged = await this.effects.once(
      repo,
      "dependency-merge",
      key,
      fingerprint(head, base),
      async () => {
        const response = await api(pull + "/merge", "PUT", { sha: head, merge_method: "merge" });
        if (response.merged !== true || !oid.test(response.sha)) throw Error("Unconfirmed merge");
        return response.sha;
      },
    );
    return merged.state === "sent" ? this.save(x, "merged") : stop("merge_unconfirmed");
  }
}
