import type { Database } from "bun:sqlite";
import type { BaseBatchSummary, ClassifiedRow } from "./dashboard-query";
import { ownRepo } from "./loop-api";
import { fingerprint } from "./loop-effects";
import { fullName } from "./queue";
import { oid } from "./review-patch";
import { hasTable } from "./schema";

type Receipt = { id: string; kind: string; subject: string; result: string; created: number };
type Member = { pr: number; sha: string };
type Group = {
  id: string;
  members: Member[];
  pr?: number;
  head?: string;
  created: number;
  base: string;
};
type Check = {
  pr: number;
  head: string;
  base: string;
  branch: string;
  run?: number;
  updated?: number;
};
type Vote = { sha: string; pr: number; provider?: string; vote?: { verdict?: string } };

function checks(db: Database, repo: string) {
  const entries = new Map<number, Check>();
  if (hasTable(db, "loop_checks")) {
    for (const { pr, data } of db
      .query<{ pr: number; data: string }, [string]>(
        "SELECT pr,data FROM loop_checks WHERE repo=? AND json_valid(data)",
      )
      .all(repo)) {
      const check = JSON.parse(data);
      if (check?.repo === fullName(repo) && check.pr === pr) entries.set(pr, check);
    }
  }
  if (hasTable(db, "loop_pc")) {
    for (const pc of db
      .query<Check, [string]>("SELECT pr,head,base,branch,updated FROM loop_pc WHERE repo=?")
      .all(repo)) {
      const check = entries.get(pc.pr);
      if (!check || pc.updated)
        entries.set(pc.pr, {
          ...pc,
          run: check?.head === pc.head && check.base === pc.base ? check.run : undefined,
        });
    }
  }
  return entries;
}

// No raw model output, task IDs or workspace identifiers belong in a snapshot.
function reviews(db: Database, repo: string, project: Map<number, ClassifiedRow>) {
  const votes = new Map<
    number,
    { reviewer: "codex" | "claude"; verdict: string; created: number }
  >();
  const latest = db
    .query<{ pr: number; result: string; created: number }, [string, string]>(
      `SELECT p.value pr,e.result,e.created FROM json_each(?1) p JOIN loop_effects e ON e.rowid=(
       SELECT rowid FROM loop_effects WHERE repo=?2 AND kind='routine-review' AND subject=?2||'/'||p.value
       AND state='sent' ORDER BY created DESC,rowid DESC LIMIT 1
     ) WHERE json_valid(e.result)`,
    )
    .all(JSON.stringify([...project.keys()]), repo);
  for (const result of latest) {
    const v: Vote = JSON.parse(result.result);
    if (v?.pr !== result.pr || v.sha !== project.get(result.pr)?.sha || !v.vote?.verdict) continue;
    votes.set(v.pr, {
      reviewer: v.provider === "codex" ? "codex" : "claude",
      verdict: v.vote.verdict,
      created: result.created,
    });
  }
  return votes;
}

function snapshot(
  rows: ClassifiedRow[],
  id: string,
  pr: number | undefined,
  started: number,
  state: string,
  verdict: BaseBatchSummary["verdict"],
  loop: NonNullable<BaseBatchSummary["loop"]>,
  check?: Check,
): BaseBatchSummary {
  for (const row of rows) {
    row.batchId = id;
    row.batch = pr;
  }
  const repo = rows[0].repo;
  return {
    id,
    repo,
    pr,
    started,
    state,
    verdict,
    loop,
    waitingOnPC:
      (state === "checking" && !!check?.updated && check.updated > Date.now() - 180_000) ||
      undefined,
    ciUrl:
      check?.run && Number.isSafeInteger(check.run) && check.run > 0
        ? "https://github.com/" + fullName(repo) + "/actions/runs/" + check.run
        : undefined,
    items: rows.map((row) => ({
      pr: row.num,
      sha: row.sha,
      files: row.preliminary?.files ?? 0,
      classification: row.preliminary,
      primary: undefined,
      parentBatch: undefined,
      finalSha: undefined,
      failedRun: undefined,
    })),
    attempt: 1,
    cli: false,
    cloud: false,
    integrationSent: false,
    originalBranch: undefined,
    inspected: undefined,
    previous_pr: undefined,
    manual: undefined,
    reassess: undefined,
    astra: undefined,
    isolatedFrom: undefined,
    scopeRepair: undefined,
    recovery: undefined,
    message: undefined,
    reason: undefined,
    review: undefined,
  };
}

// Group receipts are keyed by the exact ordered members and base. A title
// alone cannot identify an integration, even when it looks like Stitch's.
function groups(
  db: Database,
  rows: Map<number, ClassifiedRow>,
  receipts: Receipt[],
  checks: Map<number, Check>,
) {
  const batches: BaseBatchSummary[] = [];
  const add = (workspace: string, g: Group, merged?: Receipt) => {
    if (
      !Array.isArray(g.members) ||
      g.members.length < 2 ||
      !oid.test(g.base) ||
      g.id !== fingerprint(workspace, g.base, g.members).slice(0, 32)
    )
      return;
    const sources: ClassifiedRow[] = [];
    for (const m of g.members) {
      const row = rows.get(m.pr);
      if (
        !row ||
        row.batchId ||
        row.sha !== m.sha ||
        row.state !== (merged ? "MERGED" : "OPEN") ||
        sources.includes(row)
      )
        return;
      sources.push(row);
    }
    const target = g.pr ? rows.get(g.pr) : undefined;
    if (target && (target.sha !== g.head || target.batchId || sources.includes(target))) return;
    if (target) {
      target.integration = true;
      target.originBatchId = g.id;
    }
    const check = g.pr ? checks.get(g.pr) : undefined;
    batches.push(
      snapshot(
        sources,
        g.id,
        g.pr,
        merged?.created ?? g.created,
        merged ? "done" : g.pr ? "checking" : "awaiting",
        "ok",
        {
          kind: "group",
          merge: merged?.result,
          detail: merged
            ? "Loop integró los PRs juntos en develop."
            : g.pr
              ? "Loop verifica el CI del cambio combinado."
              : "Loop prepara el PR de integración.",
        },
        check?.head === g.head ? check : undefined,
      ),
    );
  };
  if (hasTable(db, "bookmark_groups")) {
    for (const { workspace, data } of db
      .query<{ workspace: string; data: string }, []>(
        "SELECT workspace,data FROM bookmark_groups WHERE json_valid(data)",
      )
      .all()) {
      const active = JSON.parse(data)?.active;
      if (active) add(workspace, active);
    }
  }
  const merges = new Map(
    receipts.filter((r) => r.kind === "group-merge" && oid.test(r.result)).map((r) => [r.id, r]),
  );
  for (const open of receipts) {
    if (open.kind !== "group-open") continue;
    const pr = Number(open.result);
    const target = rows.get(pr);
    const check = checks.get(pr);
    if (
      target?.state !== "MERGED" ||
      check?.head !== target.sha ||
      !/^Stitch · #\d+(?:, #\d+)+$/.test(target.title)
    )
      continue;
    const members = target.title
      .slice("Stitch · #".length)
      .split(", #")
      .map((num) => ({ pr: Number(num), sha: rows.get(Number(num))?.sha ?? "" }));
    const id = fingerprint(open.subject, check.base, members).slice(0, 32);
    if (
      check.branch !== "stitch/integration-" + id ||
      open.id !== fingerprint(target.repo, open.kind, open.subject, id)
    )
      continue;
    const merged = merges.get(fingerprint(target.repo, "group-merge", open.subject, id));
    if (merged)
      add(
        open.subject,
        { id, pr, head: target.sha, base: check.base, members, created: open.created },
        merged,
      );
  }
  return batches;
}

// Only dashboard copies get links. No Batch is enqueued, reserved or retried.
export function loopBatches(db: Database, rows: ClassifiedRow[], native: readonly string[]) {
  const batches: BaseBatchSummary[] = [];
  const projects = new Map<string, Map<number, ClassifiedRow>>();
  for (const row of rows) {
    if (
      row.repo === ownRepo ||
      native.includes(row.repo) ||
      row.batchId ||
      row.originBatchId ||
      row.integration ||
      row.base !== "develop" ||
      !oid.test(row.sha) ||
      (row.state !== "OPEN" && row.state !== "MERGED")
    )
      continue;
    let project = projects.get(row.repo);
    if (!project) {
      project = new Map();
      projects.set(row.repo, project);
    }
    project.set(row.num, row);
  }
  if (!projects.size || !hasTable(db, "loop_effects")) return batches;
  for (const [repo, project] of projects) {
    const receipts = db
      .query<Receipt, [string]>(
        `SELECT id,kind,subject,result,created FROM loop_effects WHERE repo=? AND state='sent'
        AND kind IN ('merge','group-open','group-merge') ORDER BY created`,
      )
      .all(repo);
    const votes = reviews(db, repo, project);
    const ci = checks(db, repo);
    if (repo === "bookmark-save") batches.push(...groups(db, project, receipts, ci));
    const merges = new Map<number, Receipt>();
    for (const receipt of receipts) {
      const num = receipt.subject.match(/^.+\/pr\/(\d+)$/)?.[1];
      if (num && receipt.kind === "merge" && oid.test(receipt.result))
        merges.set(Number(num), receipt);
    }
    for (const row of project.values()) {
      if (row.batchId || row.integration) continue;
      const merge = merges.get(row.num);
      if (merge ? row.state !== "MERGED" : row.state !== "OPEN" || !row.loopPR) continue;
      const vote = votes.get(row.num);
      const stored = ci.get(row.num);
      const check = stored?.head === row.sha ? stored : undefined;
      const blocked = row.processing?.status === "blocked" || row.processing?.status === "manual";
      const repair = vote?.verdict === "repair";
      const waiting = row.processing?.waitingForLoop || repair || vote?.verdict === "wait";
      const state = merge
        ? "done"
        : blocked
          ? "hold"
          : waiting
            ? "waiting"
            : vote?.verdict === "approve"
              ? "checking"
              : "awaiting";
      const detail = merge
        ? "Loop integró este PR en develop."
        : (row.processing?.reason ??
          row.loopBlock ??
          "Loop verifica el cambio antes de integrarlo en develop.");
      batches.push(
        snapshot(
          [row],
          fingerprint("loop-map", repo, row.num, row.sha).slice(0, 32),
          row.num,
          merge?.created ?? Math.max(Date.parse(row.updated) || 0, vote?.created ?? 0),
          state,
          vote?.verdict === "approve"
            ? "ok"
            : repair
              ? "blocked"
              : state === "awaiting"
                ? "pending"
                : "unknown",
          {
            kind: "individual",
            reviewer: vote?.reviewer,
            merge: merge?.result,
            detail: !merge && repair ? "La revisión pidió cambios. " + detail : detail,
          },
          check,
        ),
      );
    }
  }
  return batches;
}
