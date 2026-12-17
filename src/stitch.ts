import type { Batch } from "./worker";
import type { Database } from "bun:sqlite";

// A context informs future analyses. It never marks a task complete or deployed.
export async function feedback(
  db: Database,
  b: Batch,
  workspace: string,
  token: string,
  request: typeof fetch = fetch,
) {
  if (b.state !== "done" || !b.pr || !workspace || !token) return;
  if (!/^[a-zA-Z0-9_-]+$/.test(workspace)) throw Error("Invalid workspace ID");
  db.exec(
    "CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY,state TEXT)",
  );
  if (db.query("SELECT 1 FROM feedback WHERE id=?").get(b.id)) return;
  const root = "https://jules.googleapis.com/v2alpha/workspaces/" + workspace;
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
  };
  const sources = b.items.map(
    (i) => "https://github.com/franprince/" + b.repo + "/pull/" + i.pr,
  );
  const tasks = new Set<string>();
  let page = "";
  for (let n = 0; n < 20; n++) {
    const res = await request(
      root + "/tasks?pageSize=50&pageToken=" + encodeURIComponent(page),
      { headers, redirect: "error", signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) throw Error("Stitch tasks " + res.status);
    const data = await res.json();
    for (const t of data.tasks || [])
      if (t.artifacts?.some((a: any) => sources.includes(a.pullRequest?.url)))
        tasks.add(t.name);
    page = data.nextPageToken;
    if (!page) break;
  }
  if (!tasks.size) throw Error("No matching Stitch task");
  if (
    !db.run("INSERT OR IGNORE INTO feedback VALUES(?,?)", [b.id, "sending"])
      .changes
  )
    return;
  const body = {
    dataSource: "Stitch Orchestrator",
    description: "Changes integrated into develop. Not a production release.",
    annotations: { batch: b.id },
    data: JSON.stringify({
      sources,
      tasks: [...tasks],
      integration: "https://github.com/franprince/" + b.repo + "/pull/" + b.pr,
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
  db.run("UPDATE feedback SET state=? WHERE id=?", [
    res.ok ? "sent" : "failed",
    b.id,
  ]);
  if (!res.ok) throw Error("Stitch contexts " + res.status);
}
