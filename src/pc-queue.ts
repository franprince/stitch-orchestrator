// Read-only command invoked over the owner's existing SSH connection.
// Never send patches, tokens or routine details to the runner host.
import { Database } from "bun:sqlite";
import { checks, workflows } from "./ci";
import { waitingOnPC } from "./pc-ci";
import { builtins, fullName } from "./queue";
import { type Release, releaseBranch, validSha } from "./release-recovery";
import type { Batch } from "./worker";

export function requests(db: Database, enabled: string[], publish: string[] = []) {
  const covered = new Set<string>();
  const ready = [];
  const paused = new Set(
    db
      .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
      .all()
      .map((r) => r.scope),
  );
  if (paused.has("*")) return [];
  const rows = db.query<{ data: string }, []>("SELECT data FROM batches ORDER BY rowid DESC").all();
  for (const row of rows) {
    const b: Batch = JSON.parse(row.data);
    if (!Object.hasOwn(builtins, b.repo) || !enabled.includes(b.repo) || paused.has(b.repo))
      continue;
    const ids = b.items.map((i) => b.repo + "/" + i.pr);
    const newer = ids.some((id) => covered.has(id));
    for (const id of ids) covered.add(id);
    if (newer || !waitingOnPC(b)) continue;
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
  ready.reverse();
  const repo = "asaichi-coffee";
  if (!publish.includes(repo) || paused.has(repo)) return ready;
  const row = db
    .query<{ data: string }, [string]>(
      "SELECT data FROM releases WHERE repo=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(repo);
  if (!row) return ready;
  const x: Release = JSON.parse(row.data);
  if (
    x.repo !== repo ||
    x.state !== "checking" ||
    !x.pc ||
    !x.pr ||
    x.merge ||
    x.write ||
    x.notesFrom ||
    x.retryAt ||
    (x.onlyPR && x.onlyPR !== x.pr) ||
    !validSha(x.main) ||
    !validSha(x.dev) ||
    !validSha(x.sha)
  )
    return ready;
  return [
    {
      repo: fullName(repo),
      pr: x.pr,
      branch: releaseBranch(x),
      base: x.main,
      head: x.sha,
      releaseDevelop: x.dev,
      workflow: ".github/workflows/" + workflows[repo],
      jobs: checks[repo],
      ...x.pc,
    },
    ...ready,
  ];
}

if (import.meta.main) {
  const db = new Database((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", { readonly: true });
  const enabled = (process.env.ENABLED_REPOS ?? "").split(",");
  const active = (process.env.BATCH_REPOS ?? enabled.join(",")).split(",");
  const releases = (process.env.RELEASE_REPOS ?? "").split(",");
  console.log(
    JSON.stringify(
      requests(
        db,
        enabled.filter((r) => active.includes(r)),
        enabled.filter((r) => releases.includes(r)),
      ),
    ),
  );
}
