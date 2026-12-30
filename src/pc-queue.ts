import { batchBranch } from "./pc-ci";
import { dependencyCutoff } from "./project-evidence";
import { groupOffers } from "./project-planner";
import { projectProfile, releaseRunner } from "./project-profiles";
import { rolloutLocked } from "./rollout-guard";
import { owns, storedRole } from "./worker-role";
// Read-only polling. Only a fresh combined request can claim a PR turn.
// Never send patches, tokens or routine details to the runner host.

import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actionsRunUrl, checks, workflows } from "./ci";
import { DEFAULT_GITHUB_OWNER, GITHUB_OWNER } from "./config";
import { projects } from "./dependency-review";
import { ownRepo } from "./loop-api";
import { pendingChecks, thermalDeclined, thermalId } from "./loop-checks";
import { managedJobs, managedWorkflow } from "./managed-ci";
import { waitingOnPC } from "./pc-ci";
import { knownRoutes, verifiedProjects } from "./project-registry";
import { fullName, openDatabase } from "./queue";
import { directPCProjects, projectPolicies } from "./quota";
import { defaultPolicy } from "./release-policy";
import { type Release, releaseBranch, validSha } from "./release-recovery";
import { activeProjectBatch } from "./repo-turns";
import { fingerprint } from "./review/receipts";
import { hasTable } from "./schema";
import type { Batch } from "./worker";

// Only explicit registry entries can authorize additional PC targets.
// Read controls without initializing a writer on this read-only connection.
export function managedProjects(db: Database, enabled: string[]) {
  if (verifiedProjects(db)) return activeProjects(db, enabled);
  return activeProjects(db, enabled).filter(
    (repo) => repo !== ownRepo && !(projectProfile(repo).fallback === "pinned"),
  );
}

function activeProjects(db: Database, enabled: string[], forPRs = false) {
  const settings = db
    .query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1")
    .get();
  if (!settings) return [];
  const controls = JSON.parse(settings.data);
  if (controls.paused) return [];
  const paused = db.query("SELECT 1 FROM pauses WHERE scope IN ('*',?) AND ended IS NULL");
  return [...projects(db, enabled)].filter(
    (repo) =>
      controls.caps[repo] !== 0 &&
      !paused.get(repo) &&
      (!forPRs || controls.projects?.[repo]?.ci !== "github"),
  );
}

export function runnerRouting(db: Database, enabled: string[]) {
  const direct = directPCProjects(db);
  const eligible = activeProjects(db, enabled, true).filter((repo) => direct.has(repo));
  const policies = projectPolicies(db);
  const role = storedRole(db);
  const routes = knownRoutes(db)?.filter((r) => owns(role, r));
  return {
    ...(routes && { billingManaged: routes.map(fullName) }),
    billingRouting: eligible.map(fullName),
    pcOnly: eligible.filter((repo) => policies[repo]?.ci === "pc").map(fullName),
  };
}

// Expand each relevant batch once, starting at the oldest pending request per repo.
// A newer batch in any state supersedes all requests sharing one of its PRs.
export function pcBatchQuery(count: number) {
  const repos = Array(count).fill("?").join(",");
  return `WITH candidates AS MATERIALIZED (
    SELECT rowid AS id, json_extract(data,'$.repo') AS repo, data FROM batches
    WHERE json_extract(data,'$.repo') IN (${repos})
      AND json_extract(data,'$.state') IN ('hold','waiting')
      AND json_extract(data,'$.pc') IS NOT NULL
  ), bounds AS (
    SELECT repo, MIN(id) AS first FROM candidates GROUP BY repo
  ), latest AS MATERIALIZED (
    SELECT bounds.repo, json_extract(item.value,'$.pr') AS pr, MAX(b.rowid) AS id
    FROM bounds CROSS JOIN batches b
    CROSS JOIN json_each(b.data,'$.items') item
    WHERE json_extract(b.data,'$.repo')=bounds.repo AND b.rowid>=bounds.first
      AND item.type='object'
    GROUP BY bounds.repo, json_extract(item.value,'$.pr')
  )
  SELECT c.data FROM candidates c
  CROSS JOIN json_each(c.data,'$.items') item
  CROSS JOIN latest l ON l.repo=c.repo AND l.pr=json_extract(item.value,'$.pr')
  GROUP BY c.id HAVING MAX(l.id)=c.id
  ORDER BY c.id DESC`;
}

export function requests(
  db: Database,
  enabled: string[],
  publish: string[] = [],
  registered = enabled,
) {
  const members = verifiedProjects(db);
  const seen = new Set<string>();
  const repos = members?.map((m) => m.repo) ?? [...projects(db, registered)];
  const byName = new Map(repos.map((repo) => [fullName(repo), repo]));
  let offerGroup: ReturnType<typeof groupOffers> | undefined;
  const offers: (ReturnType<typeof candidates>[number] & { groupOffer?: string })[] = [];
  if (rolloutLocked(db)) return offers;
  for (const item of candidates(db, enabled, publish, registered)) {
    const project = byName.get(item.repo);
    if (members && !project) continue;
    const group = project ? activeProjectBatch(db, project) : undefined;
    if (
      group &&
      (item.pr !== group.pr ||
        item.head !== group.head ||
        item.base !== group.base ||
        item.branch !== "stitch/integration-" + group.id)
    )
      continue;
    if (seen.has(item.repo)) continue;
    if (group && project) {
      offerGroup ??= groupOffers(db);
      if (!offerGroup(project)) continue;
      const binding = members?.find((m) => m.repo === project);
      offers.push({
        ...item,
        groupOffer: fingerprint(item, binding?.workspace, binding?.removed_at),
      });
    } else offers.push(item);
    seen.add(item.repo);
  }
  return offers;
}

// The read-only offer is not a reservation. Recompute the complete request,
// membership, pauses and capacity under the worker's SQLite write lock.
export function claimGroup(db: Database, id: string, enabled: string[]) {
  return db
    .transaction(() => {
      if (rolloutLocked(db)) return null;
      const registered = verifiedProjects(db)?.map((m) => m.repo) ?? enabled;
      const target = requests(db, registered).find((item) => item.groupOffer === id);
      const repo = target && registered.find((r) => fullName(r) === target.repo);
      if (!repo) return null;
      db.run(
        "CREATE TABLE IF NOT EXISTS pc_group_claims(repo TEXT PRIMARY KEY, token TEXT UNIQUE, expires INTEGER)",
      );
      // The agent waits up to 65 minutes for QEMU. Bound abandoned claims
      // across agent crashes and never let an old release clear a later claim.
      const token = randomBytes(32).toString("hex");
      db.run("INSERT OR REPLACE INTO pc_group_claims VALUES(?,?,?)", [
        repo,
        token,
        Date.now() + 70 * 60_000,
      ]);
      return token;
    })
    .immediate();
}

export function releaseGroup(db: Database, token: string) {
  if (!hasTable(db, "pc_group_claims")) return false;
  return db
    .transaction(() => {
      if (rolloutLocked(db)) return false;
      const released = db
        .query<{ repo: string }, [string]>(
          "DELETE FROM pc_group_claims WHERE token=? RETURNING repo",
        )
        .get(token);
      if (!released) return false;
      // Notify the worker on the same commit that makes this turn available.
      if (hasTable(db, "project_registry"))
        db.run("UPDATE project_registry SET completed=completed+1 WHERE repo=?", [released.repo]);
      return true;
    })
    .immediate();
}

function candidates(db: Database, enabled: string[], publish: string[] = [], registered = enabled) {
  const ready = [];
  const paused = new Set(
    db
      .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
      .all()
      .map((r) => r.scope),
  );
  if (paused.has("*")) return [];
  // This setting only controls new PR dispatches. Release and post-merge
  // verification have independent authorization and must keep running.
  const active = new Set(activeProjects(db, registered, true));
  const routes = directPCProjects(db);
  const eligibleRepos = [...active].filter((r) => enabled.includes(r));
  if (eligibleRepos.length && hasTable(db, "batches")) {
    const rows = db
      .query<{ data: string }, string[]>(pcBatchQuery(eligibleRepos.length))
      .all(...eligibleRepos);
    for (const row of rows) {
      const b = JSON.parse(row.data) as Batch;
      if (!waitingOnPC(b) || (!(projectProfile(b.repo).fallback === "pinned") && !b.pc.custom))
        continue;
      ready.push({
        repo: fullName(b.repo),
        pr: b.pr,
        branch: batchBranch(b),
        base: b.base_sha,
        head: b.head,
        ...(b.pc.custom
          ? { ...b.pc.custom[0], batch: true }
          : { workflow: ".github/workflows/" + workflows[b.repo], jobs: checks[b.repo] }),
        ...b.pc,
      });
    }
  }
  ready.reverse();
  const repo = releaseRunner;
  for (const project of active) {
    const store = projectProfile(project).releaseRunner;
    if (paused.has(project) || (store && !registered.includes(project))) continue;
    for (const table of ["dependency_prs", "loop_pc"]) {
      if (!hasTable(db, table)) continue;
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
        .all(project, dependency ? dependencyCutoff(Date.now()) : Date.now() - 180000);
      for (const { pr, branch, base, head, pc } of rows) {
        const request = JSON.parse(pc);
        const { run, attempt, checkIds, custom, inactive, direct, thermal } = request;
        if (inactive || (direct === true && !routes.has(project))) continue;
        if (
          !custom &&
          !store &&
          (project === ownRepo || projectProfile(project).fallback === "pinned")
        )
          continue;
        const inspection =
          !dependency && thermal
            ? thermalId({ repo: project, pr, branch, head, base }, request)
            : undefined;
        if (inspection && thermalDeclined(db, inspection)) continue;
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
          ...(direct === true && { direct: true }),
          ...(inspection && { thermal, thermalId: inspection }),
        });
      }
    }
  }
  if (!publish.includes(repo) || paused.has(repo)) return ready;
  const x = latestRelease(db, repo);
  if (!x) return ready;
  const request = x.state === "checking" && releaseRequest(x);
  return request ? [request, ...ready] : ready;
}

export function latestRelease(db: Database, repo: string): Release | undefined {
  const row = db
    .query<{ data: string }, [string]>(
      "SELECT data FROM releases WHERE repo=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(repo);
  if (!row) return;
  return JSON.parse(row.data);
}

function eligibleLatestRelease(
  db: Database,
  enabled: string[],
  publish: string[],
  repo = releaseRunner,
): Release | undefined {
  if (
    rolloutLocked(db) ||
    GITHUB_OWNER !== DEFAULT_GITHUB_OWNER ||
    !enabled.includes(repo) ||
    !publish.includes(repo) ||
    !activeProjects(db, enabled).includes(repo)
  )
    return;
  return latestRelease(db, repo);
}

function releaseRequest(x: Release) {
  const repo = releaseRunner;
  if (
    x.repo !== repo ||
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
    return;
  return {
    repo: fullName(repo),
    pr: x.pr,
    branch: releaseBranch(x),
    base: x.main,
    head: x.sha,
    releaseDevelop: x.dev,
    workflow: ".github/workflows/" + workflows[repo],
    jobs: checks[repo],
    ...x.pc,
    ...(x.recoveryRun !== undefined && { recoveryRun: x.recoveryRun }),
  };
}

// Diagnostic request only. The owner PC can inspect check annotations that
// the worker cannot read. A failed release never enters the ordinary queue.
export function disconnectRequest(
  db: Database,
  enabled: string[],
  publish: string[],
  now = Date.now(),
) {
  const repo = releaseRunner;
  const x = eligibleLatestRelease(db, enabled, publish, repo);
  if (!x) return;
  if (
    x.state !== "failed" ||
    x.reason?.code !== "release_ci" ||
    x.onlyPR ||
    x.recoveryRun !== undefined ||
    !/^nightly-\d{4}-\d{2}-\d{2}$/.test(x.version) ||
    !Number.isSafeInteger(x.start) ||
    x.start > now ||
    now - x.start > (x.policy ?? defaultPolicy).timeoutMinutes * 60_000
  )
    return;
  const policy = db
    .query<{ data: string }, [string]>("SELECT data FROM release_settings WHERE repo=?")
    .get(repo);
  if (policy && JSON.parse(policy.data).scheduled !== true) return;
  const request = releaseRequest(x);
  const disconnectRun = Number(x.ciUrl?.split("/").at(-1));
  if (
    !request ||
    !Number.isSafeInteger(disconnectRun) ||
    disconnectRun <= request.run ||
    actionsRunUrl(repo, { id: disconnectRun }) !== x.ciUrl
  )
    return;
  return { ...request, disconnectRun };
}

// Approval is scoped to one immutable merge and one existing Actions run.
// Read it again at completion so revocation also stops an outstanding retry.
function productionRecheck(dir: string, merge: string) {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(dir, `production-recheck-${merge}.txt`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 17 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    )
      return;
    const value = readFileSync(fd, "utf8");
    if (!/^[1-9]\d{0,15}\n?$/.test(value)) return;
    const id = Number(value);
    if (Number.isSafeInteger(id)) return id;
  } catch {
    // Missing or unreadable approval leaves ordinary production verification intact.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Production retries have no open PR. Never route them through the label dispatcher.
export function productionRequest(
  db: Database,
  enabled: string[],
  publish: string[],
  dir = process.env.DATA_DIR ?? "./data",
) {
  const repo = releaseRunner;
  const x = eligibleLatestRelease(db, enabled, publish, repo);
  if (!x) return;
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
  const recheckRun = productionRecheck(dir, x.merge);
  return {
    repo: fullName(repo),
    version: x.version,
    pr: x.pr,
    branch: releaseBranch(x),
    main: x.main,
    sha: x.sha,
    merge: x.merge,
    ...(recheckRun ? { recheckRun } : {}),
  };
}

export function snapshot(
  db: Database,
  enabled: string[],
  active: string[] = enabled,
  releases: string[] = [],
) {
  return db.transaction(() => ({
    ...managedQueue(db, enabled, releases),
    requests: requests(
      db,
      enabled.filter((r) => active.includes(r)),
      enabled.filter((r) => releases.includes(r)),
      enabled,
    ),
  }))();
}

export function declineThermal(db: Database, enabled: string[], id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid thermal inspection");
  return db
    .transaction(() => {
      // Re-read policy, pauses, active group and both commits under the write lock.
      const item = requests(db, [], [], enabled).find(
        (q) => "thermalId" in q && q.thermalId === id,
      );
      const now = Date.now();
      const until = item?.thermal?.until;
      if (!Number.isSafeInteger(until) || until <= now || until > now + 600000) return false;
      db.run(
        "CREATE TABLE IF NOT EXISTS loop_thermal_declines(id TEXT PRIMARY KEY, until INTEGER NOT NULL)",
      );
      db.run("DELETE FROM loop_thermal_declines WHERE until<=?", [now]);
      return (
        db.run("INSERT OR IGNORE INTO loop_thermal_declines VALUES(?,?)", [id, until]).changes === 1
      );
    })
    .immediate();
}

function managedQueue(db: Database, enabled: string[], releases: string[]) {
  // A reserved volume is temporarily unavailable. Do not revoke billing
  // routes, reset production backoff or advertise work from a partial read.
  if (rolloutLocked(db)) return { unavailable: true, fallback: [] };
  const managed = managedProjects(db, enabled);
  return {
    ...runnerRouting(db, enabled),
    loopChecks: pendingChecks(db, managed),
    projects: managed.map(fullName),
    production: productionRequest(db, enabled, releases),
    releaseRecovery: disconnectRequest(db, enabled, releases),
    fallback: activeProjects(db, enabled).map(fullName),
  };
}

if (import.meta.main) {
  const mode = process.argv[2];
  const declining = mode === "decline-thermal";
  const pickup = mode === "claim-group" || mode === "release-group";
  const db = openDatabase(
    (process.env.DATA_DIR ?? "./data") + "/queue.sqlite",
    declining || pickup ? { readwrite: true, create: false } : { readonly: true },
  );
  try {
    const members = verifiedProjects(db);
    const enabled = members?.map((m) => m.repo) ?? (process.env.ENABLED_REPOS ?? "").split(",");
    if (pickup) {
      const id = process.argv[3];
      if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid group request");
      console.log(
        JSON.stringify(mode === "claim-group" ? claimGroup(db, id, enabled) : releaseGroup(db, id)),
      );
    } else if (declining) {
      if (!declineThermal(db, enabled, process.argv[3])) throw Error("Expired thermal inspection");
    } else {
      const active =
        members?.map((m) => m.repo) ?? (process.env.BATCH_REPOS ?? enabled.join(",")).split(",");
      const releases = (process.env.RELEASE_REPOS ?? "").split(",");
      console.log(
        JSON.stringify(
          mode === "snapshot"
            ? snapshot(db, enabled, active, releases)
            : mode === "managed"
              ? db.transaction(() => managedQueue(db, enabled, releases))()
              : requests(
                  db,
                  enabled.filter((r) => active.includes(r)),
                  enabled.filter((r) => releases.includes(r)),
                  enabled,
                ).filter((item) => mode === "offers" || !item.groupOffer),
        ),
      );
    }
  } finally {
    db.close();
  }
}
