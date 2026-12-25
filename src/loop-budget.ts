import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ModelHTTPError } from "./openai-responses";

const defaultModelLimit = 48;
const day = 86_400_000;
type Purpose = "selection" | "review" | "scope" | "repair" | "escalation";
type Entry = { repo: string; purpose: Purpose; started: number; outcome: string };
const providerId = (url: string, credential: string) =>
  createHash("sha256")
    .update(url + "\0" + credential)
    .digest("hex");

// Count attempts, including interrupted requests. Deleting a failed decision
// for an operator retry must never refund a possibly billed request.
export class LoopBudget {
  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS loop_credit (
      id INTEGER PRIMARY KEY CHECK(id=1), maximum INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS loop_provider_cooldown (id TEXT PRIMARY KEY,until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS loop_model_calls (
      id INTEGER PRIMARY KEY, repo TEXT NOT NULL, purpose TEXT NOT NULL,
      started INTEGER NOT NULL, outcome TEXT NOT NULL DEFAULT 'unknown'
    );
    CREATE INDEX IF NOT EXISTS loop_call_time ON loop_model_calls(started)`);
    db.transaction(() => {
      if (!db.run("INSERT OR IGNORE INTO loop_credit VALUES(1,?)", [defaultModelLimit]).changes)
        return;
      // Bring forward identifiable calls from the previous deployment once.
      const existing = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
      if (existing.get("loop_decisions"))
        db.run(
          `INSERT INTO loop_model_calls(repo,purpose,started)
          SELECT repo,CASE WHEN key LIKE '%strong:%' THEN 'escalation' ELSE 'selection' END,created
          FROM loop_decisions WHERE created>?`,
          [Date.now() - day],
        );
      if (existing.get("astra_scope_details"))
        db.run(
          `INSERT INTO loop_model_calls(repo,purpose,started)
          SELECT repo,'scope',started FROM astra_scope_details WHERE started>?`,
          [Date.now() - day],
        );
    }).immediate();
  }
  setLimit(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 9999)
      throw Error("Invalid credit limit");
    this.db.run("UPDATE loop_credit SET maximum=? WHERE id=1", [limit]);
  }
  canSelect() {
    return this.usage().remaining > 0;
  }
  cooling(provider: "OpenAI" | "Anthropic", key: string, now = Date.now()) {
    const id =
      provider === "OpenAI"
        ? providerId("https://api.openai.com/v1/responses", "Bearer " + key)
        : providerId("https://api.anthropic.com/v1/messages", key);
    return !!this.db
      .query("SELECT 1 FROM loop_provider_cooldown WHERE id=? AND until>?")
      .get(id, now);
  }
  // All subscription routines share an account. An hourly trigger refusal
  // without an account limit only affects the specific trigger.
  routineRetryAt(trigger?: string, now = Date.now()) {
    return this.db
      .query<{ until: number }, [string, number]>(
        "SELECT until FROM loop_provider_cooldown WHERE id IN ('claude-account',?) AND until>? ORDER BY until DESC LIMIT 1",
      )
      .get(trigger ? providerId("claude-trigger", trigger) : "claude-account", now)?.until;
  }
  limitRoutine(trigger: string | undefined, until: number) {
    this.defer(trigger ? providerId("claude-trigger", trigger) : "claude-account", until);
  }
  private defer(id: string, until: number) {
    this.db.run(
      "INSERT INTO loop_provider_cooldown VALUES(?,?) ON CONFLICT(id) DO UPDATE SET until=max(until,excluded.until)",
      [id, until],
    );
  }
  get limit() {
    return this.db
      .query<{ maximum: number }, []>("SELECT maximum FROM loop_credit WHERE id=1")
      .get()!.maximum;
  }
  usage(now = Date.now()) {
    const limit = this.limit;
    const rows = this.db
      .query<Entry, [number]>(
        "SELECT repo,purpose,started,outcome FROM loop_model_calls WHERE started>? ORDER BY started,id",
      )
      .all(now - day);
    const used = rows.length;
    const counts: Record<string, number> = Object.create(null);
    const purposes: Record<string, number> = Object.create(null);
    for (const row of rows) {
      counts[row.repo] = (counts[row.repo] ?? 0) + 1;
      purposes[row.purpose] = (purposes[row.purpose] ?? 0) + 1;
    }
    return {
      limit,
      used,
      remaining: Math.max(0, limit - used),
      counts,
      purposes,
      nextAt: limit && used >= limit ? rows[used - limit].started + day : null,
      unconfirmed: rows.filter((r) => r.outcome === "unknown").length,
      errors: rows.filter((r) => r.outcome === "error").length,
    };
  }

  // Restrict the meter to direct inference endpoints. Routine sessions,
  // Codex mentions, Stitch jobs and ordinary reads have separate quotas.
  meter(
    request: typeof fetch,
    repo: string,
    purpose: Purpose | "selection-escalation",
  ): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (
        input !== "https://api.openai.com/v1/responses" &&
        input !== "https://api.anthropic.com/v1/messages"
      )
        return request(input, init);
      const headers = new Headers(init?.headers);
      const credential = headers.get("authorization") ?? headers.get("x-api-key");
      const provider = credential ? providerId(input, credential) : undefined;
      const id = this.db
        .transaction(() => {
          const now = Date.now();
          if (
            provider &&
            this.db
              .query("SELECT 1 FROM loop_provider_cooldown WHERE id=? AND until>?")
              .get(provider, now)
          )
            throw new ModelHTTPError(429, "Provider cooldown");
          const credit = this.usage(now);
          if (!credit.remaining) throw new ModelHTTPError(429, "Loop budget");
          return this.db.run("INSERT INTO loop_model_calls(repo,purpose,started) VALUES(?,?,?)", [
            repo,
            purpose === "selection-escalation" ? "escalation" : purpose,
            now,
          ]).lastInsertRowid;
        })
        .immediate();
      const response = await request(input, init);
      if (provider && response.status === 429) {
        const retry = Number(response.headers?.get("retry-after"));
        const duration = Number.isSafeInteger(retry) ? Math.max(300, Math.min(retry, 86400)) : 300;
        this.defer(provider, Date.now() + 1000 * duration);
      }
      this.db.run("UPDATE loop_model_calls SET outcome=? WHERE id=?", [
        response.ok ? "received" : "error",
        id,
      ]);
      return response;
    }) as typeof fetch;
  }
}

const budgets = new WeakMap<Database, LoopBudget>();
export function loopBudget(db: Database) {
  let budget = budgets.get(db);
  if (!budget) {
    budget = new LoopBudget(db);
    budgets.set(db, budget);
  }
  return budget;
}
