import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { API } from "./github";
import { type LoopCheck, requestChecks } from "./loop-checks";
import type { PCRequest } from "./pc-ci";

export const managedWorkflow = ".github/workflows/stitch-ci.yml";
export const managedJobs = ["Stitch verify"];
// Pin the reviewed file distributed with the dispatcher. A matching name
// alone is insufficient to admit a new project or a self-hosted execution.
const managedHashes = new Set([
  "202d396e8e7edef227e66b3fa0aa6b0d3975aef9876d38f234a9872ee4e42f19",
  "319b9e38ceb72d83d2ddf37ccd26eabe5ce76e17ce9294a09b03d506b7e0b0a0",
  // Bookmark #98 predates native toolchain setup and uses single quotes.
  "08a404e5877bb4553b7582456c2ac8e29ea9bb5a6702659cac9810b80f8317b7",
]);
export async function trustedCI(api: API, base: string, head: string) {
  const path = "contents/" + managedWorkflow + "?ref=";
  const [sourceResult, candidateResult] = await Promise.allSettled([
    api(path + base),
    api(path + head),
  ]);
  if (sourceResult.status === "rejected") throw sourceResult.reason;
  const source = sourceResult.value;
  if (
    source?.type !== "file" ||
    source.encoding !== "base64" ||
    !source.content ||
    !source.sha ||
    !managedHashes.has(
      createHash("sha256").update(Buffer.from(source.content, "base64")).digest("hex"),
    )
  )
    return false;
  if (candidateResult.status === "rejected") throw candidateResult.reason;
  const candidate = candidateResult.value;
  return candidate?.type === "file" && candidate.sha === source.sha;
}

export function loopFallback(
  db: Database,
  repo: string,
  pr: number,
  branch: string,
  head: string,
  base: string,
) {
  db.run(
    "CREATE TABLE IF NOT EXISTS loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
  );
  const row = db
    .query<{ pc: string }, [string, number, string, string, string]>(
      "SELECT pc FROM loop_pc WHERE repo=? AND pr=? AND branch=? AND head=? AND base=?",
    )
    .get(repo, pr, branch, head, base);
  return {
    confirm: (check: LoopCheck) => requestChecks(db, { repo, pr, branch, head, base }, check),
    previous: row ? (JSON.parse(row.pc) as PCRequest) : undefined,
    save: (pc?: PCRequest) => {
      // Release the runner immediately but retain the original job set for
      // a later rollup check of the same PR, branch and commit pair.
      if (!pc) db.run("UPDATE loop_pc SET updated=0 WHERE repo=? AND pr=?", [repo, pr]);
      else
        db.run("INSERT OR REPLACE INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
          repo,
          pr,
          branch,
          head,
          base,
          JSON.stringify(pc),
          Date.now(),
        ]);
    },
  };
}
