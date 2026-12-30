import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { matchesRunPR, prRunsPath } from "./ci-config";
import type { Dependency } from "./dependency-review";
import { type API, GitHubError } from "./github";
import { type LoopCheck, requestChecks, thermalDeclined, thermalId } from "./loop-checks";
import { type PCRequest, unstarted } from "./pc-ci";
import { fullName } from "./queue";

export const managedWorkflow = ".github/workflows/stitch-ci.yml";
export const managedJobs = ["Stitch verify"];
// Pin the reviewed file distributed with the dispatcher. A matching name
// alone is insufficient to admit a new project or a self-hosted execution.
const routedHash = "1368a63c9ca3570013c6615bde81338ee2a06f9c8b847334f0c94ea201557c4f";
const routedHashes = new Set([routedHash]);
const managedHashes = new Set([
  routedHash,
  "202d396e8e7edef227e66b3fa0aa6b0d3975aef9876d38f234a9872ee4e42f19",
  "319b9e38ceb72d83d2ddf37ccd26eabe5ce76e17ce9294a09b03d506b7e0b0a0",
  // Bookmark #98 predates native toolchain setup and uses single quotes.
  "08a404e5877bb4553b7582456c2ac8e29ea9bb5a6702659cac9810b80f8317b7",
]);
const workflowPath = "contents/" + managedWorkflow + "?ref=";
async function trustedBlob(api: API, base: string) {
  const source = await api(workflowPath + base);
  if (source?.type !== "file" || source.encoding !== "base64" || !source.content || !source.sha)
    return;
  const hash = createHash("sha256").update(Buffer.from(source.content, "base64")).digest("hex");
  if (managedHashes.has(hash)) return { sha: source.sha as string, direct: routedHashes.has(hash) };
}

// Discover eligibility from the live target. A PR still has to prove its own
// workflow, sources and checks on the exact commits before integration.
export async function managedProject(api: API, repo: string) {
  const info = await api("");
  if (
    info?.full_name !== fullName(repo) ||
    typeof info.private !== "boolean" ||
    info.fork !== false ||
    info.disabled !== false ||
    info.archived !== false
  )
    throw Error("Unverified repository");
  if (!info.private) return;
  const catalog = await api("actions/workflows?per_page=100");
  if (!Array.isArray(catalog?.workflows) || catalog.total_count !== catalog.workflows.length)
    throw Error("Incomplete workflow catalog");
  if (
    !catalog.workflows.some(
      (w: { path: string; state: string }) => w?.path === managedWorkflow && w.state === "active",
    )
  )
    return;
  const branch = await api("branches/develop");
  if (branch?.name !== "develop" || !/^[a-f0-9]{40}$/.test(branch?.commit?.sha))
    throw Error("Unverified develop");
  return trustedBlob(api, branch.commit.sha);
}

export async function trustedWorkflow(api: API, base: string, head: string) {
  const blob = await trustedBlob(api, base);
  if (!blob) return;
  const candidate = await api(workflowPath + head);
  if (candidate?.type === "file" && candidate.sha === blob.sha) return blob;
}

export async function trustedCI(api: API, base: string, head: string) {
  return !!(await trustedWorkflow(api, base, head));
}

// A PR opened on the previous pinned template may adopt only the reviewed
// upgrade from develop. Its own workflow must still equal its original base.
export async function canUpgradeCI(api: API, target: Dependency, live: string, changed: string) {
  const blob = await trustedBlob(api, live);
  return !!blob?.direct && blob.sha === changed && (await trustedCI(api, target.base, target.head));
}

// Only for a non-forced branch update. The verified ancestor comparison
// must show the exact pinned file being added after the PR's base.
export async function canAdoptCI(api: API, target: Dependency, live: string, added: string) {
  if ((await trustedBlob(api, live))?.sha !== added) return false;
  const { repo, pr, head, branch, base } = target;
  try {
    await api(workflowPath + head);
    return false;
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  const [catalog, runs] = await Promise.all([
    api("actions/workflows?per_page=100"),
    api(prRunsPath(head)),
  ]);
  if (
    catalog?.total_count !== 1 ||
    !Array.isArray(catalog.workflows) ||
    catalog.workflows.length !== 1 ||
    catalog.workflows[0]?.path !== managedWorkflow ||
    catalog.workflows[0]?.state !== "active" ||
    !Array.isArray(runs?.workflow_runs) ||
    runs.total_count !== runs.workflow_runs.length
  )
    return false;
  if (!runs.total_count) return true;
  const [run] = runs.workflow_runs;
  if (
    runs.total_count !== 1 ||
    run?.path !== managedWorkflow ||
    run.event !== "pull_request" ||
    run.head_branch !== branch ||
    run.head_repository?.full_name !== fullName(repo) ||
    run.pull_requests?.length !== 1 ||
    !matchesRunPR(run, pr, base, head)
  )
    return false;
  return !!(await unstarted(api, repo, head, run, managedJobs));
}

import { hasTable } from "./schema";
export function loopFallback(
  db: Database,
  repo: string,
  pr: number,
  branch: string,
  head: string,
  base: string,
) {
  db.run(
    "CREATE TABLE IF NOT EXISTS loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,created INTEGER,PRIMARY KEY(repo,pr))",
  );
  const cols = db
    .query<{ name: string }, []>("PRAGMA table_info(loop_pc)")
    .all()
    .map((c) => c.name);
  if (!cols.includes("created")) db.run("ALTER TABLE loop_pc ADD COLUMN created INTEGER");
  const row = db
    .query<{ pc: string }, [string, number, string, string, string]>(
      "SELECT pc FROM loop_pc WHERE repo=? AND pr=? AND branch=? AND head=? AND base=?",
    )
    .get(repo, pr, branch, head, base);
  return {
    observe: (running: boolean) => {
      if (!hasTable(db, "project_registry")) return;
      if (running)
        db.run("UPDATE project_registry SET ci_at=?,ci_pr=? WHERE repo=?", [Date.now(), pr, repo]);
      else
        db.run("UPDATE project_registry SET ci_at=NULL,ci_pr=NULL WHERE repo=? AND ci_pr=?", [
          repo,
          pr,
        ]);
    },
    confirm: (check: LoopCheck) => requestChecks(db, { repo, pr, branch, head, base }, check),
    declined: (pc: PCRequest) =>
      thermalDeclined(db, thermalId({ repo, pr, branch, head, base }, pc)),
    previous: row ? (JSON.parse(row.pc) as PCRequest) : undefined,
    save: (pc?: PCRequest) => {
      // Release the runner immediately but retain the original job set for
      // a later rollup check of the same PR, branch and commit pair.
      if (!pc) db.run("UPDATE loop_pc SET updated=0 WHERE repo=? AND pr=?", [repo, pr]);
      else {
        const now = Date.now();
        let created = now;
        const nextPc = pc as PCRequest & { inactive?: boolean };
        if (!nextPc.inactive) {
          const existing = db
            .query<
              {
                head: string;
                base: string;
                pc: string;
                updated: number;
                created: number | null;
              },
              [string, number]
            >("SELECT head,base,pc,updated,created FROM loop_pc WHERE repo=? AND pr=?")
            .get(repo, pr);
          if (
            existing &&
            existing.updated > 0 &&
            existing.head === head &&
            existing.base === base
          ) {
            try {
              const prev = JSON.parse(existing.pc) as PCRequest & { inactive?: boolean };
              if (prev && !prev.inactive && prev.run === pc.run && prev.attempt === pc.attempt) {
                const initial =
                  typeof existing.created === "number" && existing.created > 0
                    ? existing.created
                    : existing.updated;
                created = Math.min(initial, now);
              }
            } catch {
              // Ignore malformed previous payload and start a fresh wait timestamp.
            }
          }
        }
        db.run(
          "INSERT OR REPLACE INTO loop_pc(repo,pr,branch,head,base,pc,updated,created) VALUES(?,?,?,?,?,?,?,?)",
          [repo, pr, branch, head, base, JSON.stringify(pc), now, created],
        );
      }
    },
  };
}
