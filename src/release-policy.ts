import type { Database } from "bun:sqlite";

export const defaultPolicy = {
  revision: 0,
  scheduled: true,
  days: [1, 2, 3, 4, 5, 6, 0],
  time: "23:00",
  timeoutMinutes: 180,
  retries: 4,
  retryMinutes: 1,
};
type Policy = typeof defaultPolicy;
const minute = 60_000;
const day = 1440 * minute;
const local = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Argentina/Buenos_Aires",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  second: "2-digit",
});
function windows(now: Date, p: Policy, lookbackDays = 1) {
  if (!p.scheduled) return [];
  const parts = Object.fromEntries(
    local.formatToParts(now).map((part) => [part.type, Number(part.value)]),
  );
  const midnight = Date.UTC(parts.year, parts.month - 1, parts.day);
  const offset =
    +now -
    (now.getMilliseconds() +
      midnight +
      ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000);
  const [h, m] = p.time.split(":").map(Number);
  const result = [];
  for (let i = -lookbackDays; i <= 7; i++) {
    const date = new Date(midnight + i * day);
    if (!p.days.includes(date.getUTCDay())) continue;
    const start = +date + offset + (h * 60 + m) * minute;
    result.push({ start, version: "nightly-" + date.toISOString().slice(0, 10) });
  }
  return result;
}

export function nightly(now: Date, p = defaultPolicy, since = +now) {
  // Only one release can publish a repository's current develop. A week
  // covers the latest eligible window even after a longer interruption.
  return (
    windows(now, p, since < +now ? 7 : 1).findLast(
      (x) => x.start <= +now && since < x.start + 60 * minute,
    )?.version ?? null
  );
}

export class ReleasePolicies {
  constructor(private db: Database) {
    db.run(
      "CREATE TABLE IF NOT EXISTS release_settings(repo TEXT PRIMARY KEY, data TEXT NOT NULL)",
    );
  }
  get(repo: string): Policy {
    const row = this.db
      .query<{ data: string }, [string]>("SELECT data FROM release_settings WHERE repo=?")
      .get(repo);
    return row ? JSON.parse(row.data) : structuredClone(defaultPolicy);
  }
  view(repos: readonly string[], now = new Date()) {
    if (!repos.length) return {};
    const settings = this.db
      .query<{ repo: string; data: string }, []>("SELECT repo,data FROM release_settings")
      .all();
    const policies = new Map<string, Policy>(
      settings.map((row) => [row.repo, JSON.parse(row.data)]),
    );
    // Include yesterday for windows spanning midnight and next week for weekly schedules.
    const range = windows(now, defaultPolicy);
    const used = new Set(
      this.db
        .query<{ repo: string; version: string }, [string, string, string]>(
          "SELECT repo,version FROM releases WHERE repo IN (SELECT value FROM json_each(?)) AND version BETWEEN ? AND ?",
        )
        .all(JSON.stringify(repos), range[0].version, range[range.length - 1].version)
        .map((row) => row.repo + ":" + row.version),
    );
    return Object.fromEntries(
      repos.map((repo) => {
        const policy = policies.get(repo) ?? defaultPolicy;
        const next = windows(now, policy).find(
          (w) => w.start + 60 * minute > +now && !used.has(repo + ":" + w.version),
        );
        return [repo, { ...policy, nextAt: next?.start ?? null }] as const;
      }),
    );
  }
  change(repo: string, form: URLSearchParams) {
    const numeric = (key: string, min: number, max: number) => {
      const raw = form.get(key) ?? "";
      const value = Number(raw);
      return /^(0|[1-9]\d*)$/.test(raw) && value >= min && value <= max ? value : NaN;
    };
    const revision = numeric("revision", 0, Number.MAX_SAFE_INTEGER - 1);
    const timeoutMinutes = numeric("timeoutMinutes", 15, 1440);
    const retries = numeric("retries", 0, 10);
    const retryMinutes = numeric("retryMinutes", 1, 60);
    const mode = form.get("mode");
    const time = form.get("time") ?? "";
    const raw = form.get("days") ?? "";
    const days = raw.split(",").map(Number);
    if (
      ![timeoutMinutes, retries, retryMinutes, revision].every(Number.isInteger) ||
      !["manual", "scheduled"].includes(mode ?? "") ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !/^[0-6](,[0-6]){0,6}$/.test(raw) ||
      new Set(days).size !== days.length ||
      ["revision", "timeoutMinutes", "retries", "retryMinutes", "mode", "time", "days"].some(
        (key) => form.getAll(key).length !== 1,
      )
    )
      return "invalid";
    return this.db
      .transaction(() => {
        if (this.get(repo).revision !== revision) return "stale";
        const data: Policy = {
          revision: revision + 1,
          scheduled: mode === "scheduled",
          days,
          time,
          timeoutMinutes,
          retries,
          retryMinutes,
        };
        this.db.run("INSERT OR REPLACE INTO release_settings VALUES(?,?)", [
          repo,
          JSON.stringify(data),
        ]);
        return "saved" as const;
      })
      .immediate();
  }
}
