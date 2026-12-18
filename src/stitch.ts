import { slug } from "./queue";
import type { Batch } from "./worker";
import type { Database } from "bun:sqlite";

export function stitchHeaders(token: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (/^(AQ\.|AIza)/.test(token)) headers["x-goog-api-key"] = token;
  else headers.Authorization = "Bearer " + token;
  return headers;
}

export const workspaceKey = (repo: string) =>
  repo.toUpperCase().replaceAll("-", "_") + "_STITCH_WORKSPACE";

export function stitchWorkspaceUrl(workspace: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspace)) throw Error("Invalid workspace ID");
  return "https://jules.googleapis.com/v2alpha/workspaces/" + workspace;
}

export async function postStitchContext(
  root: string,
  token: string,
  context: {
    description: string;
    annotations: Record<string, string>;
    data: string;
  },
  request: typeof fetch = fetch,
): Promise<{ state: "sent" | "retry" | "unknown"; status: number }> {
  const res = await request(root + "/contexts", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: stitchHeaders(token),
    body: JSON.stringify({
      dataSource: "Stitch Orchestrator",
      ...context,
    }),
  });
  const state = res.ok
    ? "sent"
    : [401, 403, 429].includes(res.status)
      ? "retry"
      : "unknown";
  return { state, status: res.status };
}

// A context informs future analyses. It never marks a task complete or deployed.
export async function feedback(
  db: Database,
  b: Batch,
  workspace: string,
  token: string,
  request: typeof fetch = fetch,
  stopped = () => false,
) {
  if (b.state !== "done" || !b.pr || !workspace || !token) return;
  const root = stitchWorkspaceUrl(workspace);
  db.exec(
    "CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY,state TEXT)",
  );
  if (db.query("SELECT 1 FROM feedback WHERE id=?").get(b.id)) return;
  const headers = stitchHeaders(token);
  const link = (repo: string, pr: number) =>
    "https://github.com/franprince/" + repo + "/pull/" + pr;
  const sources = b.items.map((i) => link(slug(b.repo), i.pr));
  const aliases = new Set([
    ...sources,
    ...b.items.map((i) => link(b.repo, i.pr)),
  ]);
  const tasks = new Set<string>();
  let page = "";
  for (let n = 0; n < 20; n++) {
    if (stopped()) return;
    const res = await request(
      root + "/tasks?pageSize=50&pageToken=" + encodeURIComponent(page),
      { headers, redirect: "error", signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) throw Error("Stitch tasks " + res.status);
    const data = await res.json();
    for (const t of data.tasks || [])
      if (t.artifacts?.some((a: any) => aliases.has(a.pullRequest?.url)))
        tasks.add(t.name);
    page = data.nextPageToken;
    if (!page || tasks.size >= sources.length) break;
  }
  if (stopped()) return;
  if (!tasks.size) throw Error("No matching Stitch task");
  if (
    !db.run("INSERT OR IGNORE INTO feedback VALUES(?,?)", [b.id, "sending"])
      .changes
  )
    return;
  const { state, status } = await postStitchContext(
    root,
    token,
    {
      description:
        "Integración en develop · " +
        slug(b.repo) +
        " #" +
        b.pr +
        " · Producción pendiente de verificación",
      annotations: { batch: b.id },
      data: JSON.stringify({
        sources,
        tasks: [...tasks],
        integration: link(slug(b.repo), b.pr),
        branch: "develop",
        status: "merged",
      }),
    },
    request,
  );
  if (state === "retry") db.run("DELETE FROM feedback WHERE id=?", [b.id]);
  else db.run("UPDATE feedback SET state=? WHERE id=?", [state, b.id]);
  if (state === "sent") console.log("Stitch delivered", b.repo, b.pr, tasks.size);
  else throw Error("Stitch contexts " + status);
}
