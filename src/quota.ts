import type { API } from "./github";
import type { Repo } from "./queue";
import type { Database } from "bun:sqlite";
import { maxBatchSize } from "./batch-limits";
const windowMs = 86_400_000;
const scheduleDefaults = {
  batchSize: 5,
  parallelBatches: 4,
  busySeconds: 30,
  idleSeconds: 120,
  singleMinutes: 60,
};
type Setting = keyof typeof scheduleDefaults;
const ranges: Record<Setting, [number, number]> = {
  batchSize: [1, maxBatchSize],
  parallelBatches: [1, 4],
  busySeconds: [15, 120],
  idleSeconds: [30, 240],
  singleMinutes: [0, 120],
};
type Controls = typeof scheduleDefaults & {
  limit: number;
  caps: Record<Repo, number>;
  paused: boolean;
  revision: number;
};
const defaults: Controls = {
  limit: 6,
  ...scheduleDefaults,
  caps: {},
  paused: false,
  revision: 0,
};

export class ReviewControls {
  constructor(private db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS review_controls(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS pauses(scope TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER); CREATE UNIQUE INDEX IF NOT EXISTS active_pause ON pauses(scope) WHERE ended IS NULL;",
    );
    db.run("INSERT OR IGNORE INTO review_controls VALUES(1,?)", [
      JSON.stringify(defaults),
    ]);
  }
  read(): Controls {
    const row = this.db
      .query<{ data: string }, []>(
        "SELECT data FROM review_controls WHERE id=1",
      )
      .get()!;
    // Older installations already have quotas and pauses in this record.
    return { ...scheduleDefaults, ...JSON.parse(row.data) };
  }
  stops() {
    return this.db
      .query<{ scope: string }, []>(
        "SELECT scope FROM pauses WHERE ended IS NULL",
      )
      .all()
      .map((x) => x.scope);
  }
  stopped(r: string) {
    return !!this.db
      .query(
        "SELECT 1 FROM pauses WHERE scope IN ('*',?) AND ended IS NULL LIMIT 1",
      )
      .get(r);
  }
  guard(r: string, api: API): API {
    return async (...args) => {
      if (this.stopped(r)) throw Error("Orquestador en pausa");
      return api(...args);
    };
  }
  // Subtract overlapping global and per-repo pauses once. Keep the real
  // timestamps intact for matching CI runs and computing the rolling quota.
  elapsed(r: string, start: number, now = Date.now()) {
    const periods = this.db
      .query<
        { started: number; ended: number | null },
        [string, number, number]
      >(
        "SELECT started,ended FROM pauses WHERE scope IN ('*',?) AND started<? AND (ended IS NULL OR ended>?) ORDER BY started",
      )
      .all(r, now, start);
    let cursor = start,
      total = 0;
    for (const p of periods) {
      total += Math.max(0, p.started - cursor);
      cursor = Math.max(cursor, p.ended ?? now);
    }
    return total + Math.max(0, now - cursor);
  }
  change(
    form: URLSearchParams,
    repos: Repo[],
    scopes = repos,
    now = Date.now(),
  ) {
    return this.db
      .transaction(() => {
        const current = this.read();
        if (form.get("revision") !== String(current.revision)) return "stale";
        const action = form.get("action");
        if (
          !action ||
          !["pause", "save", "resume", "stop", "start"].includes(action)
        )
          return "invalid";
        if (action === "stop" || action === "start") {
          const scope = form.get("scope");
          if (!scope || (scope !== "*" && !scopes.includes(scope)))
            return "invalid";
          if (action === "stop")
            this.db.run(
              "INSERT OR IGNORE INTO pauses(scope,started) VALUES (?,?)",
              [scope, now],
            );
          else
            this.db.run(
              "UPDATE pauses SET ended=? WHERE scope=? AND ended IS NULL",
              [now, scope],
            );
        } else if (action !== "pause") {
          const limit = form.get("limit") ?? "";
          if (!/^[1-9]\d{0,3}$/.test(limit)) return "invalid";
          current.limit = Number(limit);
          for (const key of Object.keys(ranges) as Setting[]) {
            const raw = form.get(key);
            if (raw === null) continue;
            const [min, max] = ranges[key];
            if (
              !/^(0|[1-9]\d*)$/.test(raw) ||
              Number(raw) < min ||
              Number(raw) > max
            )
              return "invalid";
            current[key] = Number(raw);
          }
          if (current.busySeconds > current.idleSeconds) return "invalid";
          for (const k of form.keys())
            if (k.startsWith("cap.") && !repos.includes(k.slice(4)))
              return "invalid";
          for (const r of repos) {
            const raw = form.get("cap." + r);
            if (raw === null) continue;
            if (raw === "") delete current.caps[r];
            else if (/^(0|[1-9]\d{0,3})$/.test(raw))
              current.caps[r] = Number(raw);
            else return "invalid";
          }
        }
        if (action === "pause" || action === "resume")
          current.paused = action === "pause";
        current.revision++;
        this.db.run("UPDATE review_controls SET data=? WHERE id=1", [
          JSON.stringify(current),
        ]);
        return action;
      })
      .immediate();
  }
}

export function quota(
  history: { repo: Repo; started: number }[],
  participants: Repo[],
  now = Date.now(),
  settings: Controls = defaults,
  stopped: string[] = [],
) {
  const { limit, paused, revision } = settings;
  const repos = [...new Set(participants)];
  const caps = Object.fromEntries(
    repos
      .filter((r) => Object.hasOwn(settings.caps, r))
      .map((r) => [r, settings.caps[r]]),
  );
  const recent = history
    .filter((b) => b.started > now - windowMs)
    .sort((a, b) => a.started - b.started);
  const remaining = Math.max(0, limit - recent.length);
  const nextAt = remaining
    ? null
    : recent[recent.length - limit].started + windowMs;
  const counts = Object.fromEntries(
    repos.map((r) => [r, recent.filter((b) => b.repo === r).length]),
  );
  const last = (r: Repo) =>
    history.reduce((t, b) => (b.repo === r ? Math.max(t, b.started) : t), 0);
  // A repo can use a flex slot only if everyone still waiting keeps a first turn.
  const available = repos.filter(
    (r) =>
      !stopped.includes("*") &&
      !stopped.includes(r) &&
      counts[r] < (caps[r] ?? limit),
  );
  const waiting = available.filter((r) => counts[r] === 0).length;
  const order = available
    .filter(
      (r) => !paused && remaining > 0 && (!counts[r] || remaining > waiting),
    )
    .sort((a, b) => counts[a] - counts[b] || last(a) - last(b));
  return {
    limit,
    batchSize: settings.batchSize,
    parallelBatches: settings.parallelBatches,
    busySeconds: settings.busySeconds,
    idleSeconds: settings.idleSeconds,
    singleMinutes: settings.singleMinutes,
    ranges,
    maxBatchSize,
    caps,
    paused,
    revision,
    used: recent.length,
    remaining,
    nextAt,
    counts,
    order,
  };
}
