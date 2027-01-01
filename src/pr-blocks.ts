import type { Database } from "bun:sqlite";
import { releaseSelection } from "./project-batch";
import { batchState } from "./project-evidence";
import { hasTable } from "./schema";

type PRBlock = {
  reason: string;
  manual: boolean;
  retryAt?: number;
  failed?: boolean;
  hideRetry?: boolean;
  retainTurn?: boolean;
  retainUntil?: number;
};

export function prBlocks(db: Database, repo: string) {
  const blocks = new Map<string, PRBlock>();
  if (!hasTable(db, "loop_pr_blocks")) return blocks;
  const rows = db
    .query<{ pr: number; sha: string; data: string }, [string]>(
      "SELECT pr,sha,data FROM loop_pr_blocks WHERE repo=?",
    )
    .all(repo);
  for (const row of rows) blocks.set(row.pr + ":" + row.sha, JSON.parse(row.data));
  return blocks;
}

// GitHub settles an unconfirmed write long before this. Afterwards the PR
// still needs a person, but the rest of the project must not wait for one.
export { uncertainWriteMs } from "./project-evidence";

export function retainsTurn(block: PRBlock | undefined, now: number) {
  return !!block?.retainTurn && (block.retainUntil === undefined || now < block.retainUntil);
}

export function defersPR(block: PRBlock | undefined, now: number) {
  return block && !retainsTurn(block, now) && (block.manual || (block.retryAt ?? 0) > now);
}

// The final writer may discover a restriction after Loop has admitted a
// source. Persist the decision and return its turn in one transaction.
export function savePRBlock(
  db: Database,
  repo: string,
  pr: number,
  sha: string,
  block: PRBlock | undefined,
  now: number,
) {
  db.transaction(() => {
    if (!block) {
      if (hasTable(db, "loop_pr_blocks"))
        db.run("DELETE FROM loop_pr_blocks WHERE repo=? AND pr=? AND sha=?", [repo, pr, sha]);
      return;
    }
    // Upgrade the old single-row-per-PR table under the same write lock.
    const upgrade = db
      .query("SELECT 1 FROM pragma_table_info('loop_pr_blocks') WHERE name='sha' AND pk=0")
      .get();
    if (upgrade) db.run("ALTER TABLE loop_pr_blocks RENAME TO previous_pr_blocks");
    db.run(
      "CREATE TABLE IF NOT EXISTS loop_pr_blocks(repo TEXT,pr INTEGER,sha TEXT,data TEXT,PRIMARY KEY(repo,pr,sha))",
    );
    if (upgrade) {
      db.run("INSERT INTO loop_pr_blocks SELECT repo,pr,sha,data FROM previous_pr_blocks");
      db.run("DROP TABLE previous_pr_blocks");
    }
    db.run("INSERT OR REPLACE INTO loop_pr_blocks VALUES(?,?,?,?)", [
      repo,
      pr,
      sha,
      JSON.stringify(block),
    ]);
    if (!defersPR(block, now) || !hasTable(db, "loop_imports")) return;
    const binding = db
      .query<{ workspace: string }, [string]>("SELECT workspace FROM loop_imports WHERE repo=?")
      .get(repo);
    if (!binding) return;
    const state = batchState(db, repo, binding.workspace);
    if (state?.active) return;
    if (state && releaseSelection(state, pr, sha, now))
      db.run("UPDATE project_batch_state SET data=? WHERE repo=? AND workspace=?", [
        JSON.stringify(state),
        repo,
        binding.workspace,
      ]);
    if (hasTable(db, "loop_approvals"))
      db.run("DELETE FROM loop_approvals WHERE key=?", [repo + "/" + pr + "/" + sha]);
  }).immediate();
}
