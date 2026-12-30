// Read-only by default. A negative receipt can only end a live inspection.
// Never send patches, tokens or routine details to the runner host.

import type { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actionsRunUrl, checks, workflows } from "./ci";
import { DEFAULT_GITHUB_OWNER, GITHUB_OWNER } from "./config";
import { projects } from "./dependency-review";
import { ownRepo } from "./loop-api";
import { pendingChecks, thermalDeclined, thermalId } from "./loop-checks";
import { managedJobs, managedWorkflow } from "./managed-ci";
import { waitingOnPC } from "./pc-ci";
import { knownRoutes, legacyGroup, verifiedProjects } from "./project-registry";
import { builtins, fullName, openDatabase } from "./queue";
import { directPCProjects, projectPolicies } from "./quota";
import { defaultPolicy } from "./release-policy";
import { type Release, releaseBranch, validSha } from "./release-recovery";
import { activeBookmarkGroup } from "./repo-turns";
import { hasTable } from "./schema";
import type { Batch } from "./worker";

// Only explicit registry entries can authorize additional PC targets.
// Read controls without initializing a writer on this read-only connection.
export function managedProjects(db: Database, enabled: string[]) {
  const members = verifiedProjects(db);
  if (members)
    return activeProjects(db, enabled).filter((repo) =>
      members.some((m) => m.repo === repo && (m.mode === "group" || m.mode === "individual")),
    );
  return activeProjects(db, enabled).filter(
    (repo) => repo !== ownRepo && !Object.hasOwn(builtins, repo),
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
  const routes = knownRoutes(db);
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
  return candidates(db, enabled, publish, registered).filter((item) => {
    const project =
      members?.find((m) => fullName(m.repo) === item.repo)?.repo ??
      (!members && item.repo === fullName(legacyGroup) ? legacyGroup : undefined);
    if (members && !project) return false;
    const group = project ? activeBookmarkGroup(db, project) : undefined;
    if (group && item.pr !== group.pr) return false;
    if (seen.has(item.repo)) return false;
    seen.add(item.repo);
    return true;
  });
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
      if (!waitingOnPC(b) || (!Object.hasOwn(builtins, b.repo) && !b.pc.custom)) continue;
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
  }
  ready.reverse();
  const repo = "asaichi-coffee";
  for (const project of active) {
    const store = project === repo;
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
        .all(project, Date.now() - 180000);
      for (const { pr, branch, base, head, pc } of rows) {
        const request = JSON.parse(pc);
        const { run, attempt, checkIds, custom, inactive, direct, thermal } = request;
        if (inactive || (direct === true && !routes.has(project))) continue;
        if (!custom && !store && (project === ownRepo || Object.hasOwn(builtins, project)))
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
  repo = "asaichi-coffee",
): Release | undefined {
  if (
    GITHUB_OWNER !== DEFAULT_GITHUB_OWNER ||
    !enabled.includes(repo) ||
    !publish.includes(repo) ||
    !activeProjects(db, enabled).includes(repo)
  )
    return;
  return latestRelease(db, repo);
}

function releaseRequest(x: Release) {
  const repo = "asaichi-coffee";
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
  const repo = "asaichi-coffee";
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
  const repo = "asaichi-coffee";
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
  const managed = managedProjects(db, enabled);
  return {
    ...runnerRouting(db, enabled),
    loopChecks: pendingChecks(db, managed),
    projects: managed.map(fullName),
    production: productionRequest(db, enabled, releases),
    releaseRecovery: disconnectRequest(db, enabled, releases),
    fallback: activeProjects(db, enabled).map(fullName),
    requests: requests(
      db,
      enabled.filter((r) => active.includes(r)),
      enabled.filter((r) => releases.includes(r)),
      enabled,
    ),
  };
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

if (import.meta.main) {
  const declining = process.argv[2] === "decline-thermal";
  const db = openDatabase(
    (process.env.DATA_DIR ?? "./data") + "/queue.sqlite",
    declining ? { readwrite: true, create: false } : { readonly: true },
  );
  try {
    const members = verifiedProjects(db);
    const enabled = members?.map((m) => m.repo) ?? (process.env.ENABLED_REPOS ?? "").split(",");
    if (declining) {
      if (!declineThermal(db, enabled, process.argv[3])) throw Error("Expired thermal inspection");
    } else {
      const active =
        members?.filter((m) => m.mode === "batch").map((m) => m.repo) ??
        (process.env.BATCH_REPOS ?? enabled.join(",")).split(",");
      const releases = (process.env.RELEASE_REPOS ?? "").split(",");
      const mode = process.argv[2];
      console.log(
        JSON.stringify(
          mode === "snapshot"
            ? snapshot(db, enabled, active, releases)
            : mode === "managed"
              ? {
                  ...runnerRouting(db, enabled),
                  loopChecks: pendingChecks(db, managedProjects(db, enabled)),
                  projects: managedProjects(db, enabled).map(fullName),
                  production: productionRequest(db, enabled, releases),
                  releaseRecovery: disconnectRequest(db, enabled, releases),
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
  } finally {
    db.close();
  }
}
