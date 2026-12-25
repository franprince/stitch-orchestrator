import { apiQuotas } from "./api-quotas";
import { fullName, type Queue, type Repo, targets } from "./queue";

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
  constructor(readonly status: number) {
    super("Routine HTTP " + status);
    this.rejected = rejectedStatuses.has(status);
  }
}

export const isRejected = (error: unknown): error is RoutineError =>
  error instanceof RoutineError && error.rejected;

export const routineLimited = (error: unknown) =>
  error instanceof RoutineError && error.status === 429;

export async function fireRoutine(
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
  if (!res.ok) throw new RoutineError(res.status);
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
) {
  if (!isTriggerId(id) || !token) throw Error("Missing routine credentials");
  q.claim(repo, num, sha);
  try {
    const session = await fireRoutine(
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
    q.finish(repo, num, sha, isRejected(err) ? "queued" : "unknown");
    throw err;
  }
}
