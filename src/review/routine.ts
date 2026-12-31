import { fullName, type Queue, type Repo, targets } from "../queue";
import { apiQuotas } from "./api-quotas";
import { type LoopBudget, loopBudget } from "./loop-budget";

const triggerIdPattern = /^trig_[\w-]+$/;
const sessionIdPattern = /^(?:session|cse)_[\w-]+$/;

export const isTriggerId = (value: unknown): value is string =>
  typeof value === "string" && triggerIdPattern.test(value);

const isSessionId = (value: unknown): value is string =>
  typeof value === "string" && sessionIdPattern.test(value);

// Documented rejections: Claude did not create a session, so firing again is safe.
const rejectedStatuses = new Set([400, 401, 403, 404, 429]);

class RoutineError extends Error {
  readonly rejected: boolean;
  constructor(
    readonly status: number,
    readonly retryAt?: number,
  ) {
    super("Routine HTTP " + status);
    this.rejected = rejectedStatuses.has(status);
  }
}

export const isRejected = (error: unknown): error is RoutineError =>
  error instanceof RoutineError && error.rejected;

export const routineLimited = (error: unknown) => isRejected(error) && !!error.retryAt;

const hour = 3600_000;

// Read only the provider's error message. Never log or persist the body.
function refusalMessage(body: string): string {
  try {
    const value = JSON.parse(body);
    const message = value?.error?.message ?? value?.message ?? value?.error ?? value;
    return typeof message === "string" ? message : "";
  } catch {
    return body;
  }
}

function retryAfter(value: string | null, now: number) {
  if (!value) return 0;
  const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return at > now && at <= now + 24 * hour ? at : 0;
}

function resetTime(message: string, now: number) {
  const match = /\bresets?\s+(?:at\s+)?(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\s*\(UTC\)/i.exec(
    message,
  );
  if (!match) return 0;
  const hours = (Number(match[1]) % 12) + (match[3].toLowerCase() === "pm" ? 12 : 0);
  const reset = new Date(now).setUTCHours(hours, Number(match[2] ?? 0), 0, 0);
  const next = reset > now ? reset : reset + 24 * hour;
  return next <= now + 5 * hour ? next : 0;
}

async function rejection(budget: LoopBudget, id: string, response: Response) {
  const { status } = response;
  if (!rejectedStatuses.has(status)) return new RoutineError(status);
  const message = refusalMessage(await response.text().catch(() => ""));
  const subscription = /\b5[- ]hour (?:usage )?limit\b/i.test(message);
  if (status !== 429 && !subscription) return new RoutineError(status);
  const now = Date.now();
  const header = retryAfter(response.headers.get("retry-after"), now);
  const reset = subscription ? resetTime(message, now) : 0;
  const until = Math.max(header, reset) || now + (subscription ? 5 * hour : 300_000);
  const account = subscription || /\baccount\b/i.test(message);
  budget.limitRoutine(account ? undefined : id, until);
  return new RoutineError(status, until);
}

export async function fireRoutine(
  budget: LoopBudget,
  id: string,
  token: string,
  text: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!isTriggerId(id) || !token) throw Error("Missing routine credentials");
  // Check cancellation only before sending; once the POST is in flight, let it
  // finish within its 30s timeout so the session ID and receipt are never lost.
  signal?.throwIfAborted();
  const retryAt = budget.routineRetryAt(id);
  if (retryAt) throw new RoutineError(429, retryAt);
  const res = await request("https://api.anthropic.com/v1/claude_code/routines/" + id + "/fire", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: "Bearer " + token,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "experimental-cc-routine-2026-04-01",
    },
    body: JSON.stringify({ text }),
  });
  apiQuotas.observe("Claude Code Routines", res);
  if (!res.ok) throw await rejection(budget, id, res);
  const session = (await res.json())?.claude_code_session_id;
  if (isSessionId(session)) return session;
  // Correlate with the provider without logging an untrusted response field.
  const trace = res.headers.get("request-id");
  console.warn(
    "Unexpected routine session ID",
    trace && /^req_[\w-]{1,96}$/.test(trace) && !trace.includes(token) ? trace : "",
  );
  return undefined;
}

export async function dispatch(
  q: Queue,
  repo: Repo,
  num: number,
  sha: string,
  id: string,
  token: string,
  request: typeof fetch = fetch,
  maxConcurrent = 1,
  hooks?: {
    beforeClaim?: () => void;
    afterClaim?: () => void;
    onRejected?: () => void;
  },
) {
  if (!isTriggerId(id) || !token) throw Error("Missing routine credentials");
  if (hooks?.beforeClaim || hooks?.afterClaim) {
    q.db
      .transaction(() => {
        hooks.beforeClaim?.();
        q.claim(repo, num, sha, maxConcurrent);
        if (hooks.afterClaim) {
          hooks.afterClaim();
          const reserved = q.db
            .query<{ 1: number }, [Repo, number, string]>(
              "SELECT 1 FROM jobs WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='starting'",
            )
            .get(repo, num, sha);
          if (!reserved) throw Error("Busy, draft, stale or already dispatched");
        }
      })
      .immediate();
  } else {
    q.claim(repo, num, sha, maxConcurrent);
  }
  try {
    const session = await fireRoutine(
      loopBudget(q.db),
      id,
      token,
      JSON.stringify({
        repository: fullName(repo),
        pr: num,
        head_sha: sha,
        base: targets[repo],
      }),
      request,
    );
    if (!session) throw Error("Missing session ID");
    q.finish(repo, num, sha, "running", session);
    return session;
  } catch (err) {
    // A timeout may follow a successful fire. Never retry it blindly.
    if (isRejected(err)) {
      if (hooks?.onRejected) {
        q.db
          .transaction(() => {
            hooks.onRejected?.();
            q.finish(repo, num, sha, "queued");
          })
          .immediate();
      } else {
        q.finish(repo, num, sha, "queued");
      }
    } else {
      q.finish(repo, num, sha, "unknown");
    }
    throw err;
  }
}
