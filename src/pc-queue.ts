// Read-only command invoked over the owner's existing SSH connection.
// Never send patches, tokens or routine details to the runner host.
import { Database } from "bun:sqlite";
import { checks, workflows } from "./ci";
import { projects } from "./dependency-review";
import { ownRepo } from "./loop-api";
import { pendingChecks } from "./loop-checks";
import { managedJobs, managedWorkflow } from "./managed-ci";
import { waitingOnPC } from "./pc-ci";
import { builtins, fullName } from "./queue";
import { type Release, releaseBranch, validSha } from "./release-recovery";
import type { Batch } from "./worker";

// Only explicit registry entries can authorize additional PC targets.
// Read controls without initializing a writer on this read-only connection.
export function managedProjects(db: Database, enabled: string[]) {
  return activeProjects(db, enabled).filter(
    (repo) => repo !== ownRepo && !Object.hasOwn(builtins, repo),
  );
}

function activeProjects(db: Database, enabled: string[]) {
  const settings = db
    .query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1")
    .get();
  if (!settings) return [];
  const controls = JSON.parse(settings.data);
  if (controls.paused) return [];
  const paused = db.query("SELECT 1 FROM pauses WHERE scope IN ('*',?) AND ended IS NULL");
  return [...projects(db, enabled)].filter(
    (repo) => controls.caps[repo] !== 0 && !paused.get(repo),
  );
}

export function requests(
  db: Database,
  enabled: string[],
  publish: string[] = [],
  registered = enabled,
) {
  const ready = [];
  const paused = new Set(
    db
      .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
      .all()
      .map((r) => r.scope),
  );
  if (paused.has("*")) return [];
  const active = new Set(activeProjects(db, registered));
  const batchRepos = [...new Set(enabled)].filter((r) => active.has(r));
  if (batchRepos.length) {
    const placeholders = batchRepos.map(() => "?").join(",");
    const rows = db
      .query<{ rowid: number; data: string }, string[]>(
        `SELECT rowid, data FROM batches
         WHERE json_extract(data, '$.repo') IN (${placeholders})
           AND json_extract(data, '$.state') IN ('hold', 'waiting')
           AND json_extract(data, '$.pc') IS NOT NULL
         ORDER BY rowid DESC`,
      )
      .all(...batchRepos);
    const candidates = [];
    for (const row of rows) {
      const b: Batch = JSON.parse(row.data);
      if (!waitingOnPC(b) || (!Object.hasOwn(builtins, b.repo) && !b.pc.custom)) continue;
      candidates.push({ rowid: row.rowid, batch: b });
    }
    if (candidates.length) {
      const minCandidateRowid = candidates[candidates.length - 1].rowid;
      const candidateRepos = [...new Set(candidates.map(({ batch }) => batch.repo))];
      const newerPlaceholders = candidateRepos.map(() => "?").join(",");
      const latestRowidByPR = new Map<string, number>();
      const newerRows = db
        .query<{ rowid: number; data: string }, (string | number)[]>(
          `SELECT rowid, data FROM batches
           WHERE rowid > ?
             AND +json_extract(data, '$.repo') IN (${newerPlaceholders})`,
        )
        .all(minCandidateRowid, ...candidateRepos);
      for (const row of newerRows) {
        const b: Batch = JSON.parse(row.data);
        for (const item of b.items) {
          const key = b.repo + "/" + item.pr;
          const prev = latestRowidByPR.get(key);
          if (prev === undefined || row.rowid > prev) latestRowidByPR.set(key, row.rowid);
        }
      }
      for (const { rowid, batch: b } of candidates) {
        const superseded = b.items.some(
          (item) => (latestRowidByPR.get(b.repo + "/" + item.pr) ?? -1) > rowid,
        );
        if (superseded) continue;
        ready.push({
          repo: fullName(b.repo),
          pr: b.pr,
          branch: b.direct?.branch ?? "claude/stitch-" + b.id,
          base: b.base_sha,
          head: b.head,
          ...(b.pc.custom
            ? { ...b.pc.custom[0], batch: true }
            : { workflow: ".github/workflows/" + workflows[b.repo], jobs: checks[b.repo] }),
          ...b.pc,
        });
      }
      ready.reverse();
    }
  }
  const repo = "asaichi-coffee";
  for (const project of active) {
    const store = project === repo;
    if (paused.has(project) || (store && !registered.includes(project))) continue;
    for (const table of ["dependency_prs", "loop_pc"]) {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
        continue;
      const dependency = table === "dependency_prs";
      const condition = dependency ? "status='waiting' AND " : "";
      const rows = db
        .query<
          { pr: number; branch: string; base: string; head: string; pc: string },
          [string, number]
        >(
          "SELECT pr,branch,base,head,pc FROM " +
            table +
            " WHERE repo=? AND " +
            condition +
            "pc IS NOT NULL AND updated>? ORDER BY updated DESC LIMIT 12",
        )
        .all(project, Date.now() - 180000);
      for (const { pr, branch, base, head, pc } of rows) {
        const { run, attempt, checkIds, custom, inactive } = JSON.parse(pc);
        if (inactive) continue;
        if (!custom && !store && (project === ownRepo || Object.hasOwn(builtins, project)))
          continue;
        ready.push({
          repo: fullName(project),
          pr,
          branch,
          head,
          base,
          ...(dependency ? { dependabot: true } : { loop: true }),
          ...(custom
            ? { custom, workflow: custom[0].workflow, jobs: custom[0].jobs }
            : {
                workflow: store ? ".github/workflows/" + workflows[repo] : managedWorkflow,
                jobs: store ? checks[repo] : managedJobs,
              }),
          run,
          attempt,
          checkIds,
        });
      }
    }
  }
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

// Production retries have no open PR. Never route them through the label dispatcher.
export function productionRequest(db: Database, enabled: string[], publish: string[]) {
  const repo = "asaichi-coffee";
  if (
    !enabled.includes(repo) ||
    !publish.includes(repo) ||
    !activeProjects(db, enabled).includes(repo)
  )
    return;
  const row = db
    .query<{ data: string }, [string]>(
      "SELECT data FROM releases WHERE repo=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(repo);
  if (!row) return;
  const x: Release = JSON.parse(row.data);
  if (
    x.repo !== repo ||
    x.state !== "failed" ||
    x.reason?.code !== "production_workflow_failed" ||
    x.reason.params?.conclusion !== "failure" ||
    x.write ||
    x.onlyPR ||
    !x.pr ||
    !Number.isSafeInteger(x.pr) ||
    x.pr < 1 ||
    !validSha(x.merge) ||
    !validSha(x.main) ||
    !validSha(x.sha)
  )
    return;
  return {
    repo: fullName(repo),
    version: x.version,
    pr: x.pr,
    branch: releaseBranch(x),
    main: x.main,
    sha: x.sha,
    merge: x.merge,
  };
}

if (import.meta.main) {
  const db = new Database((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", { readonly: true });
  const enabled = (process.env.ENABLED_REPOS ?? "").split(",");
  const active = (process.env.BATCH_REPOS ?? enabled.join(",")).split(",");
  const releases = (process.env.RELEASE_REPOS ?? "").split(",");
  console.log(
    JSON.stringify(
      process.argv[2] === "managed"
        ? {
            loopChecks: pendingChecks(db, managedProjects(db, enabled)),
            projects: managedProjects(db, enabled).map(fullName),
            production: productionRequest(db, enabled, releases),
            fallback: activeProjects(db, enabled).map(fullName),
          }
        : requests(
            db,
            enabled.filter((r) => active.includes(r)),
            enabled.filter((r) => releases.includes(r)),
            enabled,
          ),
    ),
  );
}
