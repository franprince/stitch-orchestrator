import type { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { activeProjectBatch, runningRoutine } from "./project-evidence";
import { projectUsage } from "./project-planner";
import { controlProject } from "./project-profiles";
import { activeSql, hasTable } from "./schema";

const minute = 60_000;
const sha = /^[a-f0-9]{40}$/;
const token = /^[a-f0-9]{32}$/;
const socket = "/tmp/stitch-worker-rollout.sock";

type Candidate = {
  live: string;
  sha: string;
  count: number;
  since: number;
  seen: number;
  drain: number;
  postpone: number;
  token: string | null;
  result: string | null;
};

// The planner omits paused projects and separates PR turns from background work.
// An update has to wait for both, including PC jobs claimed on another connection.
function busyProjects(db: Database, now: number) {
  const usage = projectUsage(db, now);
  const busy = new Set([
    ...usage.reserved,
    ...usage.locked,
    ...usage.active.map((p) => p.repo),
    ...usage.background.map((p) => p.repo),
  ]);
  const collect = (table: string, query: string, ...params: number[]) => {
    if (hasTable(db, table))
      for (const row of db.query<{ repo: string }, number[]>(query).all(...params))
        busy.add(row.repo);
  };
  collect(
    "batches",
    `SELECT json_extract(data,'$.repo') repo FROM batches WHERE json_extract(data,'$.state') IN (${activeSql})`,
  );
  collect(
    "releases",
    "SELECT repo FROM releases WHERE json_extract(data,'$.state') IN ('creating','checking','merging','monitoring')",
  );
  collect("pc_group_claims", "SELECT repo FROM pc_group_claims WHERE expires>?", now);
  collect(
    "dependency_prs",
    "SELECT repo FROM dependency_prs WHERE status IN ('sync','review','waiting','diagnosing') AND updated>?",
    now - 3 * minute,
  );
  collect(
    "loop_pc",
    "SELECT repo FROM loop_pc WHERE updated>? AND pc IS NOT NULL AND NOT coalesce(json_extract(pc,'$.inactive'),0)",
    now - 3 * minute,
  );
  collect("loop_orders", "SELECT repo FROM loop_orders WHERE state='UNKNOWN'");
  collect(
    "project_registry",
    "SELECT repo FROM project_registry WHERE lease>? OR (status!='removed' AND (tasks>0 OR (ci_pr IS NOT NULL AND ci_at>?)))",
    now,
    now - 3 * minute,
  );
  if (hasTable(db, "project_registry")) {
    for (const { repo } of db
      .query<{ repo: string }, []>("SELECT repo FROM project_registry")
      .all())
      if (runningRoutine(db, repo) || activeProjectBatch(db, repo)) busy.add(repo);
  }
  return [...busy].sort();
}

export class WorkerRollout {
  constructor(
    private db: Database,
    private working: () => boolean,
    private now = Date.now,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS worker_rollout(
      id INTEGER PRIMARY KEY CHECK(id=1),live TEXT NOT NULL,sha TEXT NOT NULL,count INTEGER NOT NULL,
      since INTEGER NOT NULL,seen INTEGER NOT NULL,drain INTEGER NOT NULL,postpone INTEGER NOT NULL,
      token TEXT,result TEXT)`);
  }
  private read() {
    return this.db.query<Candidate, []>("SELECT * FROM worker_rollout WHERE id=1").get();
  }
  get locked() {
    return !!this.read()?.token;
  }
  private phase(c: Candidate, now: number) {
    if (c.result) return c.result;
    if (c.token) return "deploying";
    if (c.postpone > now) return "postponed";
    if (now - c.seen > 5 * minute) return "offline";
    return now >= c.drain ? "draining" : "pending";
  }
  get draining() {
    const c = this.read();
    return !!c && this.phase(c, this.now()) === "draining";
  }
  snapshot() {
    const c = this.read();
    if (!c || c.result === "done") return;
    const now = this.now();
    const { sha, live, count, since, postpone, drain } = c;
    return {
      sha,
      live,
      count,
      since,
      postpone,
      drain,
      phase: this.phase(c, now),
      repo: controlProject,
      projects: busyProjects(this.db, now),
    };
  }
  decide(revision: string, action: string) {
    if (action !== "drain" && action !== "postpone") return false;
    const now = this.now();
    const until = action === "postpone" ? now + 60 * minute : now;
    return (
      this.db.run(
        "UPDATE worker_rollout SET drain=?,postpone=? WHERE sha=? AND token IS NULL AND result IS NULL",
        [until, action === "postpone" ? until : 0, revision],
      ).changes === 1
    );
  }

  // Called synchronously by the serving process. No timer or dashboard request
  // can start between the in-memory idle check and the SQLite reservation.
  command([action, revision, argument, number]: string[]) {
    if (!sha.test(revision)) throw Error("Invalid revision");
    return this.db
      .transaction(() => {
        const now = this.now();
        const c = this.read();
        if (action === "stage") {
          const count = Number(number);
          if (
            !sha.test(argument) ||
            argument === revision ||
            !Number.isSafeInteger(count) ||
            count < 1 ||
            c?.token
          )
            throw Error("Invalid candidate");
          if (c?.result && c.sha === revision && c.live === argument) return c.result;
          const keep = c && !c.result && c.live === argument ? c : null;
          this.db.run("INSERT OR REPLACE INTO worker_rollout VALUES(1,?,?,?,?,?,?,?,NULL,NULL)", [
            argument,
            revision,
            count,
            keep?.since ?? now,
            now,
            keep?.drain ?? now + 30 * minute,
            keep?.postpone ?? 0,
          ]);
          return "staged";
        }
        if (action === "clear") {
          if (c?.token) throw Error("Deployment active");
          this.db.run("DELETE FROM worker_rollout WHERE live=? AND result IS NULL", [revision]);
          return "cleared";
        }
        if (!c || c.sha !== revision || !token.test(argument)) throw Error("Stale candidate");
        if (action === "check") {
          if (c.token !== argument) throw Error("Reservation lost");
          return "confirmed";
        }
        if (action === "lock") {
          if (c.token) return c.token === argument ? "locked" : "busy";
          if (
            c.result ||
            c.postpone > now ||
            now - c.seen > 5 * minute ||
            this.working() ||
            busyProjects(this.db, now).length
          )
            return "busy";
          this.db.run("UPDATE worker_rollout SET token=? WHERE id=1", [argument]);
          return "locked";
        }
        if (!["abort", "done", "reverted"].includes(action)) throw Error("Invalid result");
        if (c.token !== argument) {
          if (!c.token && (c.result === action || (action === "abort" && !c.result))) return action;
          throw Error("Wrong deployment");
        }
        this.db.run("UPDATE worker_rollout SET token=NULL,result=? WHERE id=1", [
          action === "abort" ? null : action,
        ]);
        return action;
      })
      .immediate();
  }
}

// Only reachable from inside the container. No deployment authority on HTTP.
export function serveRollout(gate: WorkerRollout, wake: () => void, path = socket) {
  const server = Bun.serve({
    unix: path,
    maxRequestBodySize: 512,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      try {
        const command = (await req.text()).split(" ");
        const result = gate.command(command);
        if (["abort", "done", "reverted"].includes(result)) wake();
        return new Response(result);
      } catch {
        return new Response(null, { status: 409 });
      }
    },
  });
  chmodSync(path, 0o600);
  return server;
}

if (import.meta.main) {
  const response = await fetch("http://localhost/", {
    unix: socket,
    method: "POST",
    body: Bun.argv.slice(2).join(" "),
  });
  if (!response.ok) throw Error("Worker reservation denied");
  console.log(await response.text());
}
