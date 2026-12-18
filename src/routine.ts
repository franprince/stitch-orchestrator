import { fullName, Queue, targets, type Repo } from "./queue";

export const triggerIdPattern = /^trig_[\w-]+$/;
export const sessionIdPattern = /^(?:session|cse)_[\w-]+$/;

export const isTriggerId = (value: unknown): value is string =>
  typeof value === "string" && triggerIdPattern.test(value);

export const isSessionId = (value: unknown): value is string =>
  typeof value === "string" && sessionIdPattern.test(value);

export async function fireRoutine(
  id: string,
  token: string,
  text: string,
  request: typeof fetch = fetch,
): Promise<string | undefined> {
  if (!isTriggerId(id) || !token)
    throw Error("Missing routine credentials");
  const res = await request(
    "https://api.anthropic.com/v1/claude_code/routines/" + id + "/fire",
    {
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
    },
  );
  if (!res.ok) throw Error("Routine HTTP " + res.status);
  const session = (await res.json())?.claude_code_session_id;
  return isSessionId(session) ? session : undefined;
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
  if (!isTriggerId(id) || !token)
    throw Error("Missing routine credentials");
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
    q.finish(repo, num, sha, "unknown");
    throw err;
  }
}
