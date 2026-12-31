import type { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { busyProjects } from "./project-planner";
import { controlProject } from "./project-profiles";
import { candidatePhase, controllerOffline, readCandidate } from "./rollout-guard";

const minute = 60_000;
const wait = 30 * minute;
const hold = 60 * minute;
const sha = /^[a-f0-9]{40}$/;
const token = /^[a-f0-9]{32}$/;
const socket = "/tmp/stitch-worker-rollout.sock";

type Command =
  | { action: "stage"; revision: string; live: string; count: number }
  | { action: "clear"; revision: string }
  | { action: "seen"; revision: string; live: string }
  | { action: "lock" | "check" | "abort" | "done" | "reverted"; revision: string; token: string };

function parseCommand(args: string[]): Command {
  const [action, revision] = args;
  if (!sha.test(revision)) throw Error("Invalid revision");
  if (action === "stage" && args.length === 4) {
    const [, , live, raw] = args;
    const count = Number(raw);
    if (
      sha.test(live) &&
      live !== revision &&
      /^[1-9]\d*$/.test(raw) &&
      Number.isSafeInteger(count)
    )
      return { action, revision, live, count };
  }
  if (action === "clear" && args.length === 2) return { action, revision };
  if (action === "seen" && args.length === 3 && sha.test(args[2]) && args[2] !== revision)
    return { action, revision, live: args[2] };
  if (
    args.length === 3 &&
    token.test(args[2]) &&
    (action === "check" ||
      action === "lock" ||
      action === "abort" ||
      action === "done" ||
      action === "reverted")
  )
    return { action, revision, token: args[2] };
  throw Error("Invalid worker command");
}

// The queue stayed open while the controller was away, so the closure starts
// on its return. A closure that never reaches a reservation reopens the queue
// instead of holding it behind stuck work.
function deadline(c: NonNullable<ReturnType<typeof readCandidate>>, now: number) {
  if (c.drain > now) return c.drain;
  if (controllerOffline(c, now)) return now;
  return now - c.drain >= hold ? now + wait : c.drain;
}

export class WorkerRollout {
  constructor(
    private db: Database,
    private working: () => boolean,
    private now = Date.now,
    private waitingForCI: () => string[] = () => [],
    private beforeRelease?: (since: number, now: number) => void,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS worker_rollout(
      id INTEGER PRIMARY KEY CHECK(id=1),live TEXT NOT NULL,sha TEXT NOT NULL,count INTEGER NOT NULL,
      since INTEGER NOT NULL,seen INTEGER NOT NULL,drain INTEGER NOT NULL,postpone INTEGER NOT NULL,
      token TEXT,result TEXT)`);
  }
  private projects(now: number) {
    const busy = busyProjects(this.db, now);
    for (const repo of this.waitingForCI()) busy.add(repo);
    return [...busy].sort();
  }
  get locked() {
    return !!readCandidate(this.db)?.token;
  }
  get draining() {
    const c = readCandidate(this.db);
    return !!c && candidatePhase(c, this.now()) === "draining";
  }
  snapshot() {
    const c = readCandidate(this.db);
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
      phase: candidatePhase(c, now),
      repo: controlProject,
      projects: this.projects(now),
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
  command(args: string[]) {
    const command = parseCommand(args);
    const { action, revision } = command;
    if (action === "clear") {
      const c = readCandidate(this.db);
      if (c?.token) throw Error("Deployment active");
      if (!c || (c.result !== null && !(c.result === "reverted" && c.live !== revision))) {
        return "cleared";
      }
    }
    return this.db
      .transaction(() => {
        const now = this.now();
        const c = readCandidate(this.db);
        if (action === "stage") {
          const { live, count } = command;
          if (c?.token) throw Error("Deployment active");
          if (c?.result && c.sha === revision && c.live === live) return c.result;
          const keep = c && !c.result && c.live === live ? c : null;
          this.db.run("INSERT OR REPLACE INTO worker_rollout VALUES(1,?,?,?,?,?,?,?,NULL,NULL)", [
            live,
            revision,
            count,
            keep?.since ?? now,
            now,
            keep ? deadline(keep, now) : now + wait,
            keep?.postpone ?? 0,
          ]);
          return "staged";
        }
        if (action === "seen") {
          // The controller is waiting on a newer build. Keep the verified
          // candidate, its accumulated wait and the same admission deadline.
          if (!c || c.token || c.result || c.sha !== revision || c.live !== command.live)
            throw Error("Stale candidate");
          this.db.run("UPDATE worker_rollout SET seen=?,drain=? WHERE id=1", [
            now,
            deadline(c, now),
          ]);
          return "seen";
        }
        if (action === "clear") {
          if (c?.token) throw Error("Deployment active");
          // The controller verified this container and found no pending change.
          // A manual replacement can inherit a candidate for a different baseline.
          this.db.run(
            "DELETE FROM worker_rollout WHERE result IS NULL OR (result='reverted' AND live<>?)",
            [revision],
          );
          return "cleared";
        }
        const { token: reservation } = command;
        if (!c || c.sha !== revision) throw Error("Stale candidate");
        if (action === "check") {
          if (c.token !== reservation) throw Error("Reservation lost");
          return "confirmed";
        }
        if (action === "lock") {
          if (c.token) return c.token === reservation ? "locked" : "busy";
          if (
            c.result ||
            c.postpone > now ||
            controllerOffline(c, now) ||
            this.working() ||
            this.projects(now).length
          )
            return "busy";
          // The lock is the last controller contact until release. Persist its
          // time across replica replacement, without moving it on a retry.
          this.db.run("UPDATE worker_rollout SET token=?,seen=? WHERE id=1", [reservation, now]);
          return "locked";
        }
        if (c.token !== reservation) {
          if (!c.token && (c.result === action || (action === "abort" && !c.result))) return action;
          throw Error("Wrong deployment");
        }
        // Queue missed windows and clear the reservation in one transaction.
        this.beforeRelease?.(c.seen, now);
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
