import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  batchDetailData,
  type ClassifiedRow,
  computeSummary,
  prDetailData,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { loopBatches } from "./loop-map";
import { classify } from "./metrics";
import { ensureBatchState } from "./project-evidence";
import { fullName } from "./queue";
import { fingerprint } from "./review/receipts";

const repo = "bookmark-save";
const workspace = "private-workspace";
const merge = "b".repeat(40),
  base = "a".repeat(40);
function source(num: number, state = "OPEN"): ClassifiedRow {
  return classify(
    [
      {
        repo,
        num,
        state,
        title: "Title " + num,
        sha: num.toString(16).padStart(40, "0"),
        base: "develop",
        updated: "2026-12-29T12:00:00Z",
        draft: false,
        reviewed: false,
        modified: false,
        rejected: false,
      },
    ],
    [],
  )[0];
}
function store() {
  const db = new Database();
  ensureBatchState(db);
  db.run(
    "CREATE TABLE loop_effects(id TEXT,repo TEXT,kind TEXT,subject TEXT,created INTEGER,state TEXT,result TEXT); CREATE TABLE loop_checks(repo TEXT,pr INTEGER,data TEXT,requested INTEGER);",
  );
  function add(kind: string, subject: string, result: string, revision = "v", state = "sent") {
    db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,?,?)", [
      fingerprint(repo, kind, subject, revision),
      repo,
      kind,
      subject,
      1234,
      state,
      result,
    ]);
  }
  db.run("CREATE TABLE loop_imports(repo TEXT PRIMARY KEY,workspace TEXT);");
  db.run("INSERT INTO loop_imports VALUES(?,?)", [repo, workspace]);
  const select = (row: ClassifiedRow) => {
    db.run("INSERT OR REPLACE INTO project_batch_state VALUES(?,?,?)", [
      repo,
      workspace,
      JSON.stringify({ since: Date.now(), separate: [{ pr: row.num, sha: row.sha }] }),
    ]);
  };
  return { db, add, select };
}

test("individual Loop batches require the worker receipt plus a confirmed merge and never expose a workspace or vote text", () => {
  const { db, add } = store();
  const merged = source(12, "MERGED");
  const rows = [
    merged,
    source(13, "MERGED"),
    source(14, "MERGED"),
    source(15),
    source(16, "MERGED"),
    source(17, "MERGED"),
  ];
  rows[5].batchId = "native";
  add("merge", workspace + "/pr/12", merge);
  add("merge", workspace + "/pr/14", merge, "v", "pending");
  add("merge", workspace + "/pr/15", merge);
  add("merge", workspace + "/pr/16", "invalid");
  add("merge", workspace + "/pr/17", merge);
  add(
    "routine-review",
    repo + "/12",
    JSON.stringify({
      pr: 12,
      sha: merged.sha,
      provider: "codex",
      vote: { verdict: "approve", reason: "private-reason" },
    }),
  );
  const before = db.query("SELECT total_changes()").get();

  const batches = loopBatches(db, rows);
  expect(db.query("SELECT total_changes()").get()).toEqual(before);
  expect(batches).toHaveLength(1);
  const [batch] = batches;
  expect(batch).toMatchObject({
    pr: 12,
    state: "done",
    started: 1234,
    verdict: "ok",
    loop: { merge, kind: "individual", reviewer: "codex" },
  });
  expect(JSON.stringify(batch)).not.toContain("private-");
  expect(rows[5].batchId).toBe("native");
  expect(
    queryBatches(
      batches,
      rows,
      new URLSearchParams("repo=" + repo + "&latest=1&q=%2312&model=codex&stage=done"),
    ).items[0].items[0].title,
  ).toBe(merged.title);
  expect(prDetailData(repo, 12, rows, batches)?.batch?.id).toBe(batch.id);
  expect(batchDetailData(batch.id, batches, rows)?.batch.items[0].prRow).toBeUndefined();
  expect(computeSummary([repo], rows, batches)[repo].integratedBatches).toBe(1);
  db.close();
});

test("only assigned live Loop work leaves Sin lote and previous revisions cannot supply the review or CI", () => {
  const { db, add, select } = store();
  const open = { ...source(15), loopPR: true };
  const wait = {
    ...source(16),
    loopPR: true,
    processing: { status: "blocked" as const, reason: "Falta evidencia" },
  };
  select(wait);
  const rows = [open, wait, source(17), { ...source(18), loopPR: true, base: "main" }];
  add(
    "routine-review",
    repo + "/15",
    JSON.stringify({ pr: 15, sha: base, vote: { verdict: "approve" } }),
  );
  add(
    "routine-review",
    repo + "/16",
    JSON.stringify({ pr: 16, sha: wait.sha, vote: { verdict: "repair" } }),
  );
  db.run("INSERT INTO loop_checks VALUES(?,?,?,0)", [
    repo,
    15,
    JSON.stringify({ repo: fullName(repo), pr: 15, head: base, run: 123 }),
  ]);
  const batches = loopBatches(db, rows);
  expect(batches).toHaveLength(1);
  expect(batches[0].ciUrl).toBeUndefined();
  expect(rows[0].batchId).toBeUndefined();
  expect(batches[0].verdict).toBe("blocked");
  expect(batches[0].loop?.detail).toContain("Falta evidencia");
  const repairing = {
    ...wait,
    batchId: undefined,
    processing: { status: "active" as const, reason: "Stitch está trabajando." },
  };
  expect(loopBatches(db, [repairing])[0]).toMatchObject({
    state: "awaiting",
    verdict: "blocked",
    loop: { detail: "Stitch está trabajando." },
  });
  expect(queryBatches(batches, rows, new URLSearchParams("q=evidencia")).total).toBe(1);
  expect(queryPRs(rows, batches, new URLSearchParams("loose=1")).items.map((r) => r.num)).toEqual([
    15, 17, 18,
  ]);
  expect(computeSummary([repo], rows, batches)[repo]).toMatchObject({
    open: 4,
    unassigned: 3,
    integratedBatches: 0,
  });
  db.close();
});

test("active and merged Loop groups share one identity and require exact members, base, branch and receipts", () => {
  const { db, add } = store();
  const members = [source(8), source(7)].map((r) => ({ pr: r.num, sha: r.sha }));
  const id = fingerprint(workspace, base, members).slice(0, 32);
  const head = source(19).sha;
  const active = { id, base, created: 1200, members, pr: 19, head };

  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    repo,
    workspace,
    JSON.stringify({ active }),
  ]);
  const rows = [source(7), source(8), source(19)];
  const live = loopBatches(db, rows);
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({ id, pr: 19, state: "checking" });
  expect(rows[2].originBatchId).toBe(id);
  expect(computeSummary([repo], rows, live)[repo]).toMatchObject({
    integrations: 1,
    open: 2,
    unassigned: 0,
  });
  db.run("DROP TABLE project_batch_state");
  const done = [
    source(7, "MERGED"),
    source(8, "MERGED"),
    { ...source(19, "MERGED"), title: "Stitch · #8, #7" },
  ];
  db.run("INSERT INTO loop_checks VALUES(?,?,?,0)", [
    repo,
    19,
    JSON.stringify({
      repo: fullName(repo),
      pr: 19,
      branch: "stitch/integration-" + id,
      head,
      base,
      run: 111,
    }),
  ]);
  add("group-open", workspace, "19", id);
  expect(loopBatches(db, done)).toHaveLength(0);
  add("group-merge", workspace, merge, id);
  expect(loopBatches(db, [{ ...done[0], sha: base }, done[1], done[2]])).toHaveLength(0);
  const merged = loopBatches(db, done);
  expect(merged).toHaveLength(1);
  expect(merged[0].items.map((i) => i.pr)).toEqual([8, 7]);
  expect(merged[0].loop?.merge).toBe(merge);
  expect(merged[0].ciUrl).toEndWith("/actions/runs/111");
  expect(queryBatches(merged, done, new URLSearchParams("q=7")).items[0].id).toBe(id);
  expect(queryBatches(merged, done, new URLSearchParams("q=19")).items[0].id).toBe(id);
  db.close();
});

test("live PC requests outrank the generic CI hold only for the reviewed revision and expire without crediting a pass", () => {
  const { db, add, select } = store();
  select(source(24));
  const pr = 24,
    head = source(pr).sha;
  const project = () =>
    loopBatches(db, [
      { ...source(pr), loopPR: true, processing: { status: "blocked", reason: "CI pendiente" } },
    ])[0];
  add(
    "routine-review",
    repo + "/" + pr,
    JSON.stringify({ pr, sha: head, base, vote: { verdict: "approve" } }),
  );
  db.run(
    "CREATE TABLE loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER)",
  );
  const start = Date.now();
  db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    repo,
    pr,
    "stitch/topic",
    head,
    base,
    JSON.stringify({ direct: true, run: 415 }),
    start,
  ]);
  const live = project();
  expect(live).toMatchObject({ state: "checking", waitingOnPC: true, started: start });
  expect(live.loop?.detail).toContain("CI en la PC");
  expect(live.ciUrl).toEndWith("/actions/runs/415");
  expect(live.loop?.merge).toBeUndefined();
  db.run("UPDATE loop_pc SET base=?", [merge]);
  expect(project().state).toBe("hold");
  db.run("UPDATE loop_pc SET base=?,updated=?", [base, start - 181000]);
  expect(project().waitingOnPC).toBeUndefined();
  db.run("INSERT INTO loop_checks VALUES(?,?,?,?)", [
    repo,
    pr,
    JSON.stringify({ repo: fullName(repo), pr, head, base, run: 415 }),
    Date.now(),
  ]);
  expect(project().state).toBe("checking");
  expect(project().waitingOnPC).toBeUndefined();
  db.close();
});

test("an open task without a selection stays unassigned on every project", () => {
  const { db } = store();
  const rows = ["bookmark-save", "garden", "nihongo-renshuu", "stitch-orchestrator"].map(
    (repo) => ({ ...source(18), repo, loopPR: true }),
  );
  expect(loopBatches(db, rows)).toEqual([]);
  expect(queryPRs(rows, [], new URLSearchParams("loose=1")).total).toBe(4);
});
