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
  if (!/^[a-zA-Z0-9_-]+$/.test(workspace)) throw Error("Invalid workspace ID");
  db.exec(
    "CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY,state TEXT)",
  );
  if (db.query("SELECT 1 FROM feedback WHERE id=?").get(b.id)) return;
  const root = "https://jules.googleapis.com/v2alpha/workspaces/" + workspace;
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
  const body = {
    dataSource: "Stitch Orchestrator",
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
  };
  const res = await request(root + "/contexts", {
    headers,
    method: "POST",
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if ([401, 403, 429].includes(res.status))
    db.run("DELETE FROM feedback WHERE id=?", [b.id]);
  else
    db.run("UPDATE feedback SET state=? WHERE id=?", [
      res.ok ? "sent" : "unknown",
      b.id,
    ]);
  if (res.ok) console.log("Stitch delivered", b.repo, b.pr, tasks.size);
  if (!res.ok) throw Error("Stitch contexts " + res.status);
}
