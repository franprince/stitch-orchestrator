import type { Database } from "bun:sqlite";
import { mapWithConcurrency } from "./concurrency";
import { dependencyCI } from "./dependency-ci";
import { failureKey } from "./dependency-diagnosis";
import { commitDependency, lockRepair } from "./dependency-lock";
import {
  active,
  candidate,
  current,
  type Dependency,
  diagnosisFor,
  inspect,
  offer,
  projects,
  subject,
} from "./dependency-review";
import { type API, dependencyAPI, GitHubError } from "./github";
import { fingerprint, LoopEffects } from "./loop-effects";
import type { routineVote } from "./loop-routine";
import type { PCRequest } from "./pc-ci";
import { ReviewControls } from "./quota";
import { oid } from "./review-patch";

type Status =
  "diagnosing" | "sync" | "review" | "waiting" | "repair" | "blocked" | "closed" | "merged";
type Row = Dependency & { status: Status; started: number; updated: number; pc: string | null };
const minute = 60000;
const running = (s: Status) => ["sync", "review", "waiting", "diagnosing"].includes(s);

export class Dependencies {
  private effects: LoopEffects;
  private controls: ReviewControls;
  constructor(
    private db: Database,
    private enabled: string[],
    private client: (repo: string) => API = dependencyAPI,
    private commit = commitDependency,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS dependency_prs(
    repo TEXT,pr INTEGER,branch TEXT,base TEXT,head TEXT,status TEXT,started INTEGER,updated INTEGER,pc TEXT,PRIMARY KEY(repo,pr))`);
    this.effects = new LoopEffects(db);
    this.controls = new ReviewControls(db);
  }
  private row(repo: string, pr: number) {
    return this.db
      .query<Row, [string, number]>("SELECT * FROM dependency_prs WHERE repo=? AND pr=?")
      .get(repo, pr);
  }
  private save(x: Dependency, status: Status, pc?: PCRequest) {
    const old = this.row(x.repo, x.pr);
    const now = Date.now();
    const start =
      old && old.base === x.base && old.head === x.head && running(old.status) ? old.started : now;
    const state = running(status) && now - start > 35 * minute ? "blocked" : status;
    this.db.run("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
      x.repo,
      x.pr,
      x.branch,
      x.base,
      x.head,
      state,
      start,
      now,
      state === "waiting" && pc ? JSON.stringify(pc) : null,
    ]);
    if (old?.status !== state || old.head !== x.head)
      console.log("Dependabot", x.repo, x.pr, x.head.slice(0, 8), state);
    return state;
  }
  busy(repo: string) {
    return !!this.db
      .query(
        "SELECT 1 FROM dependency_prs WHERE repo=? AND status IN ('sync','review','waiting','diagnosing') AND updated>?",
      )
      .get(repo, Date.now() - 3 * minute);
  }
  async tick(busy: (repo: string) => boolean = () => false) {
    await mapWithConcurrency([...projects(this.db, this.enabled)], 3, async (repo) => {
      if (!active(this.controls, repo) || busy(repo)) return;
      try {
        await this.scan(repo, this.controls.guard(repo, this.client(repo)), busy);
      } catch (e) {
        console.warn(
          "Dependabot deferred",
          repo,
          e instanceof GitHubError ? e.message : "unavailable",
        );
      }
    });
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
    for (const prior of rows)
      if (running(prior.status) && !open.has(prior.pr)) this.save(prior, "blocked");
    if (!open.size) return;
    const base = (await api("branches/develop")).commit?.sha;
    if (!oid.test(base)) return;
    // Only one dependency PR consumes a base at a time. Give a pending
    // check priority and rotate past held work so the rest can progress.
    const rank = (pr: number) => {
      const old = rows.find((r) => r.pr === pr);
      return old && running(old.status) ? -1 : (old?.updated ?? 0);
    };
    for (const [pr, ref] of [...open].sort(([a], [b]) => rank(a) - rank(b))) {
      if (busy(repo) || !active(this.controls, repo)) return;
      const old = this.row(repo, pr);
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
        if (state !== "blocked") break;
      } catch (e) {
        this.save(x, "blocked");
        console.warn(
          "Dependabot deferred",
          repo,
          pr,
          e instanceof GitHubError ? e.message : "invalid evidence",
        );
      }
    }
  }
  private async advance(api: API, x: Dependency, old: Row | null, busy: (repo: string) => boolean) {
    const { repo, pr, base, head } = x;
    const key = subject(x);
    const pull = "pulls/" + pr;
    const evidence = await inspect(api, this.effects, x);
    const stop = () => this.save(x, "blocked");
    if (!evidence) return stop();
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
    const repair = async (command: "rebase" | "recreate") => {
      // One regeneration per PR, including across restarts, new heads
      // and uncertain GitHub replies. Never post free-form reviewer output.
      if (!(await fresh(command === "rebase"))) return stop();
      const receipt = await this.effects.once(repo, "dependency-repair", key, "once", async () => {
        await api("issues/" + pr + "/comments", "POST", { body: "@dependabot " + command });
        return command;
      });
      return receipt.state === "sent" && Date.now() - receipt.created < 10 * minute
        ? this.save(x, "repair")
        : stop();
    };
    if (stale) {
      if (p.mergeable === false) return repair("rebase");
      if (p.mergeable !== true || !(await fresh(true))) return stop();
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
      if (record.state === "retry" && record.attempts === 1) return repair("rebase");
      return record.state === "sent" && Date.now() - record.created < 5 * minute
        ? this.save(x, "sync")
        : stop();
    }
    if (p.base.sha !== base) return stop();
    const receipt = this.effects.receipt(repo, "dependency-review", key, patch);
    if (!receipt || receipt.state === "retry") {
      if (!(await fresh())) return stop();
      offer(this.db, x, patch);
      return this.save(x, "review");
    }
    if (receipt.state !== "sent") return stop();
    const result = JSON.parse(receipt.result ?? "{}");
    const vote: ReturnType<typeof routineVote> | undefined = result.vote;
    if (!vote)
      return result.failed || Date.now() - receipt.created > 15 * minute
        ? stop()
        : this.save(x, "review");
    if (vote.verdict === "repair" && vote.path === "bun.lock") {
      const file = change.files.find((f) => f.filename === "bun.lock");
      const lock = file && (await lockRepair(api, x, file));
      if (lock) {
        if (!(await fresh())) return stop();
        const record = await this.effects.once(repo, "dependency-lock", key, "once", () =>
          this.commit(x, lock),
        );
        return record.state === "sent" && Date.now() - record.created < 5 * minute
          ? this.save(x, "repair")
          : stop();
      }
    }
    if (vote.verdict === "repair") return repair("recreate");
    const close = async () => {
      const live = await fresh();
      if (!live || live.base.sha !== base) return stop();
      const closed = await this.effects.once(repo, "dependency-close", key, head, async () => {
        const response = await api(pull, "PATCH", { state: "closed" });
        if (response.state !== "closed" || response.merged) throw Error("Unconfirmed closure");
        return head;
      });
      return closed.state === "sent" ? this.save(x, "closed") : stop();
    };
    if (vote.verdict === "obsolete") return close();
    if (vote.verdict !== "approve" || p.mergeable !== true) return stop();
    const prior =
      old?.head === head && old.base === base && old.pc ? JSON.parse(old.pc) : undefined;
    const gate = await dependencyCI(api, x, prior);
    if (gate.state === "failed") {
      const failure = failureKey(x, patch, gate.failures);
      const prior = this.effects.receipt(repo, "dependency-diagnosis", key, failure);
      if (!prior || prior.state === "retry") {
        if (!(await fresh())) return stop();
        offer(this.db, x, patch, gate.failures);
        return this.save(x, "diagnosing");
      }
      if (prior.state !== "sent") return stop();
      const task = JSON.parse(prior.result ?? "{}");
      const decision: ReturnType<typeof routineVote> | undefined = task.vote;
      if (!decision)
        return task.failed || Date.now() - prior.created > 15 * minute
          ? stop()
          : this.save(x, "diagnosing");
      if (decision.verdict !== "repair" && decision.verdict !== "obsolete") return stop();
      // Read the failed job again after the model returns. A newer rerun,
      // replaced log, changed file or newly raised review invalidates the action.
      const evidence = await diagnosisFor(api, this.effects, x, change.files, gate.failures);
      if (evidence.proof !== task.proof) return stop();
      const latest = await dependencyCI(api, x);
      if (latest.state !== "failed" || failureKey(x, patch, latest.failures) !== failure)
        return stop();
      if (decision.verdict === "obsolete") return evidence.context.canClose ? close() : stop();
      if (!evidence.context.fix || decision.path !== evidence.context.fix.path) return stop();
      if (evidence.context.fix.action === "regenerate") return repair("recreate");
      const fix = evidence.fix;
      if (!fix || !(await fresh())) return stop();
      const result = await this.effects.once(repo, "dependency-fix", key, "once", () =>
        this.commit(x, fix.contents, fix.path),
      );
      return result.state === "sent" ? this.save(x, "repair") : stop();
    }
    if (gate.state === "waiting") {
      if (
        gate.pc &&
        (change.files.some((f) => f.filename.startsWith(".github/")) || !(await fresh()))
      )
        return stop();
      return this.save(x, "waiting", gate.pc);
    }
    if (gate.state !== "passed") return stop();
    const live = await fresh();
    if (
      !live ||
      live.base.sha !== base ||
      live.mergeable !== true ||
      live.mergeable_state !== "clean"
    )
      return stop();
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
    return merged.state === "sent" ? this.save(x, "merged") : stop();
  }
}
