import type { Database } from "bun:sqlite";
import { maxBatchSize } from "./batch-limits";
import type { API } from "./github";
import type { Repo } from "./queue";
import { hasTable } from "./schema";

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
const roles = ["reviewer", "selection", "opinion"] as const;
export function parseNonNegativeInt(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const normalized = raw.replace(/^0+(?=\d)/, "");
  if (normalized.length > String(max).length) return null;
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}
export type LoopRole = (typeof roles)[number];
type Providers = Partial<Record<LoopRole, "claude" | "codex">>;
function providers(form: URLSearchParams, bulk: boolean) {
  const patch: Providers = {};
  for (const role of roles) {
    const values = form.getAll(role);
    if (!values.length) continue;
    if (values.length !== 1) return;
    const value = values[0];
    if (bulk && value === "keep") continue;
    if (value !== "claude" && value !== "codex") return;
    patch[role] = value;
  }
  return patch;
}
type ProjectPolicy = Providers & {
  claudeLimit?: number;
  ci: "auto" | "github";
};
type Controls = typeof scheduleDefaults & {
  projects?: Record<string, ProjectPolicy>;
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

// Queue readers and standalone Loop tools must not initialize a writer.
export function projectPolicies(db: Database): Partial<Record<string, ProjectPolicy>> {
  if (!hasTable(db, "review_controls")) return {};
  const row = db.query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1").get();
  return row ? (JSON.parse(row.data).projects ?? {}) : {};
}

export class ReviewControls {
  constructor(private db: Database) {
    db.run(
      "CREATE TABLE IF NOT EXISTS review_controls(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL)",
    );
    db.run(
      "CREATE TABLE IF NOT EXISTS pauses(scope TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER); CREATE UNIQUE INDEX IF NOT EXISTS active_pause ON pauses(scope) WHERE ended IS NULL;",
    );
    db.run("INSERT OR IGNORE INTO review_controls VALUES(1,?)", [JSON.stringify(defaults)]);
  }
  read(): Controls {
    const row = this.db
      .query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1")
      .get()!;
    // Older installations already have quotas and pauses in this record.
    return { ...scheduleDefaults, ...JSON.parse(row.data) };
  }
  stops() {
    return this.db
      .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
      .all()
      .map((x) => x.scope);
  }
  stopped(r: string) {
    return !!this.db
      .query("SELECT 1 FROM pauses WHERE scope IN ('*',?) AND ended IS NULL LIMIT 1")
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
      .query<{ started: number; ended: number | null }, [string, number, number]>(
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
  changeReviewers(form: URLSearchParams, targets: string[]) {
    return this.db
      .transaction(() => {
        const current = this.read();
        if (form.get("revision") !== String(current.revision)) return "stale";
        const allowed = ["action", "revision", "repo", "targets"];
        const patch = providers(form, true);
        if (
          allowed.some((k) => form.getAll(k).length !== 1) ||
          [...form.keys()].some((k) => !["csrf", ...allowed, ...roles].includes(k)) ||
          form.get("repo") !== "*" ||
          !patch ||
          !Object.keys(patch).length
        )
          return "invalid";
        if (!targets.length || form.get("targets") !== targets.toSorted().join(",")) return "stale";
        current.projects ??= {};
        for (const repo of targets)
          current.projects[repo] = { ...(current.projects[repo] ?? { ci: "auto" }), ...patch };
        current.revision++;
        this.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(current)]);
        return "reviewers";
      })
      .immediate();
  }
  changeProject(
    form: URLSearchParams,
    scopes: string[],
    batches: string[],
    ready: (repo: string) => boolean,
  ) {
    return this.db
      .transaction(() => {
        const current = this.read();
        if (form.get("revision") !== String(current.revision)) return "stale";
        const repo = form.get("repo");
        const ci = form.get("ci");
        if (!repo || !scopes.includes(repo) || (ci !== "auto" && ci !== "github")) return "invalid";
        const allowed = ["csrf", "action", "revision", "repo", "ci"];
        if (batches.includes(repo)) allowed.push("batchLimit");
        if (ready(repo)) {
          allowed.push("reviewer", "claudeLimit");
          for (const role of ["selection", "opinion"]) if (form.has(role)) allowed.push(role);
        }
        if (
          allowed.some((k) => k !== "csrf" && form.getAll(k).length !== 1) ||
          [...form.keys()].some((k) => !allowed.includes(k))
        )
          return "invalid";
        const patch = providers(form, false);
        if (!patch) return "invalid";
        const policy: ProjectPolicy = { ...current.projects?.[repo], ci, ...patch };
        for (const field of ["batchLimit", "claudeLimit"]) {
          const raw = form.get(field);
          if (raw === null) continue;
          const parsed = raw === "" ? null : parseNonNegativeInt(raw, 0, 9999);
          if (raw !== "" && parsed === null) return "invalid";
          if (field === "batchLimit") {
            if (raw === "") delete current.caps[repo];
            else current.caps[repo] = parsed!;
          } else policy.claudeLimit = raw === "" ? undefined : parsed!;
        }
        current.projects = { ...current.projects, [repo]: policy };
        current.revision++;
        this.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(current)]);
        return "project";
      })
      .immediate();
  }
  change(form: URLSearchParams, repos: Repo[], scopes = repos, now = Date.now()) {
    return this.db
      .transaction(() => {
        const current = this.read();
        if (form.get("revision") !== String(current.revision)) return "stale";
        const action = form.get("action");
        if (!action || !["pause", "save", "resume", "stop", "start"].includes(action))
          return "invalid";
        if (action === "stop" || action === "start") {
          const scope = form.get("scope");
          if (!scope || (scope !== "*" && !scopes.includes(scope))) return "invalid";
          if (action === "stop")
            this.db.run("INSERT OR IGNORE INTO pauses(scope,started) VALUES (?,?)", [scope, now]);
          else
            this.db.run("UPDATE pauses SET ended=? WHERE scope=? AND ended IS NULL", [now, scope]);
        } else if (action !== "pause") {
          const limit = parseNonNegativeInt(form.get("limit") ?? "", 0, 9999);
          if (limit === null) return "invalid";
          current.limit = limit;
          for (const key of Object.keys(ranges) as Setting[]) {
            const raw = form.get(key);
            if (raw === null) continue;
            const [min, max] = ranges[key];
            const parsed = parseNonNegativeInt(raw, min, max);
            if (parsed === null) return "invalid";
            current[key] = parsed;
          }
          if (current.busySeconds > current.idleSeconds) return "invalid";
          for (const k of form.keys())
            if (k.startsWith("cap.") && !repos.includes(k.slice(4))) return "invalid";
          for (const r of repos) {
            const raw = form.get("cap." + r);
            if (raw === null) continue;
            if (raw === "") delete current.caps[r];
            else {
              const parsed = parseNonNegativeInt(raw, 0, 9999);
              if (parsed === null) return "invalid";
              current.caps[r] = parsed;
            }
          }
        }
        if (action === "pause" || action === "resume") current.paused = action === "pause";
        current.revision++;
        this.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(current)]);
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
    repos.filter((r) => Object.hasOwn(settings.caps, r)).map((r) => [r, settings.caps[r]]),
  );
  const recent = history
    .filter((b) => b.started > now - windowMs)
    .sort((a, b) => a.started - b.started);
  const remaining = limit === 0 ? null : Math.max(0, limit - recent.length);
  const nextAt = remaining !== 0 ? null : recent[recent.length - limit].started + windowMs;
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
      counts[r] < (caps[r] ?? (limit || Infinity)),
  );
  const waiting = available.filter((r) => counts[r] === 0).length;
  const order = available
    .filter(
      (r) =>
        !paused && (remaining === null || (remaining > 0 && (!counts[r] || remaining > waiting))),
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
