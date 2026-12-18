import { fullName, Queue, targets, type Repo } from "./queue";

export async function dispatch(
  q: Queue,
  repo: Repo,
  num: number,
  sha: string,
  id: string,
  token: string,
  request: typeof fetch = fetch,
) {
  if (!/^trig_[A-Za-z0-9_-]+$/.test(id) || !token)
    throw Error("Missing routine credentials");
  q.claim(repo, num, sha);
  try {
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
        body: JSON.stringify({
          text: JSON.stringify({
            repository: fullName(repo),
            pr: num,
            head_sha: sha,
            base: targets[repo],
          }),
        }),
      },
    );
    if (!res.ok) throw Error("Routine HTTP " + res.status);
    const session = (await res.json()).claude_code_session_id;
    if (
      typeof session !== "string" ||
      !/^(?:session|cse)_[\w-]+$/.test(session)
    )
      throw Error("Missing session ID");
    q.finish(repo, num, sha, "running", session);
    return session;
  } catch (err) {
    // A timeout may follow a successful fire. Never retry it blindly.
    q.finish(repo, num, sha, "unknown");
    throw err;
  }
}
