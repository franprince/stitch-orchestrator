import type { Database } from "bun:sqlite";
import type { BaseBatchSummary, ClassifiedRow } from "./dashboard-query";
import { batchState } from "./project-evidence";
import { projectMap } from "./project-registry";
import { fullName } from "./queue";
import { assessmentField } from "./review/contract";
import { type Provider, receiptProvider } from "./review/providers";
import { fingerprint } from "./review/receipts";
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
  requested?: number;
};
type Vote = {
  base?: string;
  sha: string;
  pr: number;
  provider?: string;
  vote?: { verdict?: string };
};

function fresh(stamp?: number) {
  const now = Date.now();
  return !!stamp && stamp <= now && stamp > now - 180_000;
}

function checks(db: Database, repo: string) {
  const entries = new Map<number, Check>();
  if (hasTable(db, "loop_checks")) {
    for (const { pr, data, requested } of db
      .query<{ pr: number; data: string; requested: number }, [string]>(
        "SELECT pr,data,requested FROM loop_checks WHERE repo=? AND json_valid(data)",
      )
      .all(repo)) {
      const check = JSON.parse(data);
      if (check?.repo === fullName(repo) && check.pr === pr)
        entries.set(pr, {
          pr,
          head: check.head,
          base: check.base,
          branch: check.branch,
          run: check.run,
          requested,
        });
    }
  }
  if (hasTable(db, "loop_pc")) {
    for (const pc of db
      .query<Check, [string]>(
        `SELECT pr,head,base,branch,updated,CASE WHEN json_extract(pc,'$.direct') THEN json_extract(pc,'$.run') END run FROM loop_pc WHERE repo=? AND json_valid(pc) AND NOT coalesce(json_extract(pc,'$.inactive'),0)`,
      )
      .all(repo)) {
      const check = entries.get(pc.pr);
      if (!check || fresh(pc.updated))
        entries.set(pc.pr, {
          ...pc,
          run:
            pc.run ?? (check?.head === pc.head && check.base === pc.base ? check.run : undefined),
        });
    }
  }
  return entries;
}

// No raw model output, task IDs or workspace identifiers belong in a snapshot.
function reviews(db: Database, repo: string, project: Map<number, ClassifiedRow>) {
  const votes = new Map<
    number,
    { reviewer: Provider; verdict: string; created: number; base?: string }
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
      reviewer: receiptProvider(v.provider),
      verdict: v.vote.verdict,
      base: v.base,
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
    waitingOnPC: (state === "checking" && fresh(check?.updated)) || undefined,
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
    [assessmentField]: undefined,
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
  repo: string,
  rows: Map<number, ClassifiedRow>,
  receipts: Receipt[],
  checks: Map<number, Check>,
  bound?: string,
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
    const stored = g.pr ? checks.get(g.pr) : undefined;
    const check = stored?.head === g.head && stored?.base === g.base ? stored : undefined;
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
            : fresh(check?.updated)
              ? "Loop espera el resultado del CI en la PC para el cambio combinado."
              : g.pr
                ? "Loop verifica el CI del cambio combinado."
                : "Loop prepara el PR de integración.",
        },
        check,
      ),
    );
  };
  const selection = bound ? batchState(db, repo, bound) : undefined;
  if (bound && selection?.active) add(bound, selection.active);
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
  return { batches, selected: selection?.separate?.[0] as Member | undefined };
}

// Only dashboard copies get links. No Batch is enqueued, reserved or retried.
export function loopBatches(db: Database, rows: ClassifiedRow[]) {
  const batches: BaseBatchSummary[] = [];
  const directory = projectMap(db);
  const projects = new Map<string, Map<number, ClassifiedRow>>();
  for (const row of rows) {
    if (
      (directory && !directory.has(row.repo)) ||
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
    const bound =
      directory?.get(repo)?.workspace ??
      (hasTable(db, "loop_imports")
        ? db
            .query<{ workspace: string }, [string]>(
              "SELECT workspace FROM loop_imports WHERE repo=?",
            )
            .get(repo)?.workspace
        : undefined);
    const grouped = groups(db, repo, project, receipts, ci, bound);
    batches.push(...grouped.batches);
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
      const check =
        stored?.head === row.sha && (!vote?.base || stored.base === vote.base) ? stored : undefined;
      // A live request for this exact revision distinguishes a CI wait from
      // a generic Loop hold. An approval alone never implies running checks.
      const verifying =
        !row.loopBlock &&
        !row.conflict &&
        !row.rejected &&
        vote?.verdict === "approve" &&
        (fresh(check?.updated) || fresh(check?.requested));
      // A review or a task alone is not a batch. Only the selected source,
      // a verified CI request or a confirmed merge may leave Sin lote.
      const selected = grouped.selected;
      if (!merge && !verifying && !(selected?.pr === row.num && selected.sha === row.sha)) continue;
      const blocked = row.processing?.status === "blocked" || row.processing?.status === "manual";
      const repair = vote?.verdict === "repair";
      const active = row.processing?.status === "active";
      const waiting = row.processing?.waitingForLoop || repair || vote?.verdict === "wait";
      const state = merge
        ? "done"
        : verifying
          ? "checking"
          : active
            ? "awaiting"
            : blocked
              ? "hold"
              : waiting || vote?.verdict === "approve"
                ? "waiting"
                : "awaiting";
      const detail = merge
        ? "Loop integró este PR en develop."
        : verifying
          ? fresh(check?.updated)
            ? "Loop espera el resultado del CI en la PC para este commit."
            : "Loop verifica que los checks correspondan a este commit y a la base de develop."
          : (row.processing?.reason ??
            row.loopBlock ??
            "Loop verifica el cambio antes de integrarlo en develop.");
      batches.push(
        snapshot(
          [row],
          fingerprint("loop-map", repo, row.num, row.sha).slice(0, 32),
          row.num,
          merge?.created ??
            Math.max(
              Date.parse(row.updated) || 0,
              vote?.created ?? 0,
              verifying ? (check?.updated ?? check?.requested ?? 0) : 0,
            ),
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
            detail: !merge && repair && !active ? "La revisión pidió cambios. " + detail : detail,
          },
          check,
        ),
      );
    }
  }
  return batches;
}
