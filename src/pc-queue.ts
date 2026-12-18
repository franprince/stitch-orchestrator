// Read-only command invoked over the owner's existing SSH connection.
// Never send patches, tokens or routine details to the runner host.
import { Database } from "bun:sqlite";
import { pcWait } from "./pc-ci";
import { checks, workflows } from "./ci";
import { builtins, fullName } from "./queue";
import type { Batch } from "./worker";

export function requests(db: Database, enabled: string[]) {
  const covered = new Set<string>();
  const ready = [];
  const paused = new Set(
    db
      .query<{ scope: string }, []>(
        "SELECT scope FROM pauses WHERE ended IS NULL",
      )
      .all()
      .map((r) => r.scope),
  );
  if (paused.has("*")) return [];
  const rows = db
    .query<{ data: string }, []>("SELECT data FROM batches ORDER BY rowid DESC")
    .all();
  for (const row of rows) {
    const b: Batch = JSON.parse(row.data);
    if (
      !Object.hasOwn(builtins, b.repo) ||
      !enabled.includes(b.repo) ||
      paused.has(b.repo)
    )
      continue;
    const ids = b.items.map((i) => b.repo + "/" + i.pr);
    const newer = ids.some((id) => covered.has(id));
    ids.forEach((id) => covered.add(id));
    if (
      newer ||
      !b.pc ||
      !b.pr ||
      !b.head ||
      b.reviewVerdict !== "ok" ||
      !["hold", "waiting"].includes(b.state) ||
      b.message !== pcWait
    )
      continue;
    ready.push({
      repo: fullName(b.repo),
      pr: b.pr,
      branch: b.direct?.branch ?? "claude/stitch-" + b.id,
      base: b.base_sha,
      head: b.head,
      workflow: ".github/workflows/" + workflows[b.repo],
      jobs: checks[b.repo],
      ...b.pc,
    });
  }
  return ready.reverse();
}

if (import.meta.main) {
  const db = new Database(
    (process.env.DATA_DIR ?? "./data") + "/queue.sqlite",
    { readonly: true },
  );
  const enabled = (process.env.ENABLED_REPOS ?? "").split(",");
  const active = (process.env.BATCH_REPOS ?? enabled.join(",")).split(",");
  console.log(
    JSON.stringify(
      requests(
        db,
        enabled.filter((r) => active.includes(r)),
      ),
    ),
  );
}
