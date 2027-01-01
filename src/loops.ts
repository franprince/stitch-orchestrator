import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mapWithConcurrency } from "./concurrency";
import { githubRetryAt } from "./github";
import { advisorFor, recentSync, titleKey } from "./loop-advisor";
import {
  accepting,
  type Board,
  closed,
  type LoopAPI,
  type LoopTask,
  linkedPRs,
  linksPR,
  occupiesTurn,
  Refused,
  type Solution,
  StitchContractError,
  terminal,
  WrongProject,
} from "./loop-api";
import {
  type DismissalRecord,
  type LoopAutomation,
  LoopDecisions,
  type Plan,
  type SelectionTask,
} from "./loop-automation";
import { LoopCycle } from "./loop-cycle";
import { classify, type Metrics } from "./metrics";
import { waitingOnPC } from "./pc-ci";
import { hasReviewTurn } from "./project-batch";
import {
  liveSelection,
  queueReason,
  selectionAdvancing,
  selectionAllows,
  selectionIdle,
} from "./project-evidence";
import {
  clearIndependentReviews,
  dispatched,
  recordTasks,
  rotateProjects,
} from "./project-planner";
import { activeProjectBatch, RepoTurns } from "./repo-turns";
import { isFinalReview, reviewActivity } from "./review";
import { assessmentField, feedbackField, routineRetryField } from "./review/contract";
import { loopBudget } from "./review/loop-budget";
import { reviewSlots } from "./review/receipts";
import {
  DEFAULT_STITCH_BACKOFF_MS,
  recordStitchLimit,
  StitchLimitCollector,
  stitchBackoffUntil,
} from "./stitch";
import type { Batch } from "./worker";

type DismissalError = {
  insight: string;
  title: string;
  goals: string[];
  error: string;
  state: "RETRY" | "REFUSED" | "UNKNOWN";
  at: number;
};
type LoopPRStatus = {
  conflict?: boolean;
  rejected?: boolean;
  reviewed?: boolean;
  base?: string;
  batchStage?: string;
  waitingOnPC?: boolean;
  [feedbackField]?: string;
  stale?: boolean;
};

type DisplayTask = LoopTask & {
  archiveKey?: string;
  archived?: boolean;
  readyForReview?: boolean;
  prStatus?: LoopPRStatus;
};
type Snapshot = { board: Board; work?: string; at: number; error?: string; readFailed?: boolean };

const manualEvents = {
  archived: "Tareas archivadas",
  restored: "Tareas restauradas",
  saved: "Configuración guardada",
  cancelled: "Pedido cancelado",
  retried: "Reintento solicitado",
  cleared: "Error de descarte reconocido",
  queued: "Pedido en cola",
};
const verifyConcurrency = 4;

// The overview needs counts, never the workspace, task text or advisor inventory.
function loopProgress({ board, at, error }: Snapshot, active: number, pending: number) {
  let optimal = 0;
  let blocked = 0;
  let errors = 0;
  for (const goal of board.goals) {
    if (goal.blocked || goal.progressTone === "blocked") blocked++;
    else if (goal.progressTone === "error") errors++;
    else if (goal.health === 3) optimal++;
  }
  return {
    at,
    failed: Boolean(error),
    readOnly: Boolean(board.readOnly),
    goals: board.goals.length,
    optimal,
    blocked,
    errors,
    active,
    pending,
  };
}

type Order = {
  repo: string;
  workspace: string;
  item: Solution & { automatic?: string };
  created: number;
  state: "PENDING" | "UNKNOWN" | "ACCEPTED" | "REFUSED" | "SKIPPED" | "SEEN" | "CANCELLED";
};
type Settings = { limit: number; revision: number };
const initial: Settings = { limit: 5, revision: 0 };
export const validLoopLimit = (raw: string) =>
  /^\d+$/.test(raw) && /^([1-9]|1[0-9]|20)$/.test(raw.replace(/^0+(?=\d)/, ""));
export const LOOP_SYNC_COOLDOWN_MS = 20_000;
function backlogLimit(env: Record<string, string | undefined> = process.env) {
  const raw = env.LOOP_OPEN_PR_LIMIT?.trim();
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) return 10;
  return Number(raw);
}
const busy = (t: LoopTask) => !terminal.has(t.state) && t.state !== "PENDING";
const overlaps = (a: Solution, b: Solution) =>
  a.id === b.id || a.insights.some((i) => b.insights.includes(i));
type AutomaticPlan = {
  draining: boolean;
  repo: string;
  githubAt: number;
  plan: Plan;
  tasks: SelectionTask[];
};
const local = (o: Order): LoopTask => ({
  id: o.item.key,
  title: o.item.title,
  problem: o.item.problem,
  assessment: o.item.id,
  insights: o.item.insights,
  goals: o.item.goals,
  updated: o.created,
  state: o.state,
  automatic: o.item.automatic,
});

// Compare work identity and progress, excluding the observation timestamp.
function boardWork(board: Board) {
  return JSON.stringify([
    board.tasks.map((t) => [t.id, t.state, t.pr, t.progress]).sort(),
    board.solutions.map((s) => s.key).sort(),
    (board.waiting ?? []).map((w) => w.id).sort(),
  ]);
}

export class Loops {
  turns = new RepoTurns();
  occupied(repo: string) {
    const tasks = this.boards.get(repo)?.board.tasks ?? [];
    return (
      tasks.some(occupiesTurn) ||
      !!this.db.query("SELECT 1 FROM loop_busy WHERE repo=?").get(repo) ||
      this.activeOrdersStmt
        .all()
        .some(
          (o) =>
            o.repo === repo &&
            o.state !== "PENDING" &&
            !tasks.some((t) => t.assessment === o.assessment),
        ) ||
      !!activeProjectBatch(this.db, repo) ||
      !!this.cycle?.owner(repo)
    );
  }
  draining = () => false;
  get busy() {
    return !!this.running || !!this.githubSyncing;
  }
  private canStart(repo: string, source: "automatic" | "manual" = "automatic") {
    if (this.draining()) return false;
    return (
      !this.occupied(repo) &&
      !hasReviewTurn(this.db, repo, this.boards.get(repo)?.board.workspace, Date.now(), source) &&
      !this.batches?.([repo]).some((batch) => {
        if (batch.repo !== repo) return false;
        if (batch.state !== "waiting" && batch.state !== "recovering")
          return ["awaiting", "checking", "merging", "closing", "retryQueued", "requeued"].includes(
            batch.state,
          );
        // A parked recovery owns the original PR, not every future task.
        // Keep real CI and dispatch fences even when a recovery row exists.
        return (
          !this.turns.planner ||
          !batch.recovery?.length ||
          !!batch.localDispatchPending ||
          (batch.publishingSince !== undefined &&
            (this.turns.planner.elapsed?.(repo, batch.publishingSince) ??
              Date.now() - batch.publishingSince) < 120000) ||
          !!batch.scopeRepair?.publishing ||
          !!batch.direct?.ci?.pending ||
          waitingOnPC(batch)
        );
      })
    );
  }
  activity?: import("./activity").Activity;
  readonly budget;
  private cycle?: LoopCycle;
  private boards = new Map<string, Snapshot>();
  private repoGeneration = new Map<string, number>();
  private dismissalErrors = new Map<string, Map<string, DismissalError>>();
  private decisions?: LoopDecisions;
  private running?: Promise<void>;
  private automationAbort?: AbortController;
  private syncing = false;
  private stopping = false;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private lastManualSync = 0;
  private manualRevision = 0;
  private syncCycle = 0;
  private activeOrdersStmt;
  private allOrdersStmt;
  private unseenOrdersStmt;
  private pendingOrdersStmt;
  private dataVersionStmt;
  private totalChangesStmt;
  private cachedView?: { key: string; value: ReturnType<Loops["withAdvice"]> };
  refreshGitHub?: () => Promise<void>;
  afterProject?: (repo: string) => Promise<void>;
  parallelProjects?: () => number;
  onBatchReady?: () => void;
  private githubSyncing?: Promise<void>;
  syncRevision = 0;
  wake = () => {};
  constructor(
    private db: Database,
    readonly repos: string[],
    private api: LoopAPI,
    private stopped: (repo: string) => boolean,
    private metrics?: Metrics,
    private syncConcurrency = 4,
    private batches?: (repos: string[]) => Batch[],
    private automation?: LoopAutomation,
  ) {
    api.bindBackoff?.(db);
    this.budget = loopBudget(db);
    if (automation?.cycle)
      this.cycle = new LoopCycle(db, automation.cycle, (repo, flow) =>
        this.turns.reserveLoop(repo, flow),
      );
    if (automation) this.decisions = new LoopDecisions(db, automation);
    db.run(`
      CREATE TABLE IF NOT EXISTS loop_settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS loop_backoff(id INTEGER PRIMARY KEY,until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS loop_cursor(id INTEGER PRIMARY KEY,repo TEXT NOT NULL);
      UPDATE loop_settings SET data=json_remove(data,'$.manualRepos') WHERE json_type(data,'$.manualRepos') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS loop_busy(repo TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS loop_archive (key TEXT PRIMARY KEY, archived INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS loop_orders (
        repo TEXT NOT NULL, workspace TEXT NOT NULL, assessment TEXT NOT NULL,
        item TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(workspace,assessment)
      );
      CREATE INDEX IF NOT EXISTS idx_loop_orders_state_repo_workspace
        ON loop_orders(state, repo, workspace);
      CREATE INDEX IF NOT EXISTS idx_loop_orders_unseen
        ON loop_orders(repo, workspace, created)
        WHERE state != 'SEEN';
      CREATE INDEX IF NOT EXISTS idx_loop_orders_created
        ON loop_orders(created);
    `);
    db.run("INSERT OR IGNORE INTO loop_settings VALUES(1,?)", [JSON.stringify(initial)]);
    this.activeOrdersStmt = db.query<
      { repo: string; workspace: string; assessment: string; state: Order["state"] },
      []
    >(
      "SELECT repo, workspace, assessment, state FROM loop_orders WHERE state IN ('PENDING', 'ACCEPTED', 'UNKNOWN')",
    );
    this.allOrdersStmt = db.query<Omit<Order, "item"> & { item: string }, []>(
      "SELECT * FROM loop_orders ORDER BY created, rowid",
    );
    this.unseenOrdersStmt = db.query<Omit<Order, "item"> & { item: string }, [string, string]>(
      "SELECT * FROM loop_orders WHERE repo=? AND workspace=? AND state != 'SEEN' ORDER BY created, rowid",
    );
    this.pendingOrdersStmt = db.query<Omit<Order, "item"> & { item: string }, [string, string]>(
      "SELECT * FROM loop_orders WHERE state='PENDING' AND repo=? AND workspace=?",
    );
    this.dataVersionStmt = db.query<{ data_version: number }, []>("PRAGMA data_version");
    this.totalChangesStmt = db.query<{ changes: number }, []>("SELECT total_changes() AS changes");
  }

  settings(): Settings {
    const row = this.db
      .query<{ data: string }, []>("SELECT data FROM loop_settings WHERE id=1")
      .get()!;
    return JSON.parse(row.data);
  }

  private retryAt(now = Date.now()) {
    return stitchBackoffUntil(this.db, now);
  }
  workspaceFor(repo: string): string {
    if (!this.repos.includes(repo)) return "";
    return this.boards.get(repo)?.board.workspace || "";
  }
  private unseen() {
    return this.activeOrdersStmt
      .all()
      .filter(
        (o) =>
          o.state !== "PENDING" &&
          this.repos.includes(o.repo) &&
          !this.boards.get(o.repo)?.board.workspace,
      ).length;
  }
  capacity(now = Date.now()) {
    const settings = this.settings();
    const grouped = new Map<
      string,
      { repo: string; workspace: string; assessment: string; state: Order["state"] }[]
    >();
    for (const row of this.activeOrdersStmt.all()) {
      const key = row.repo + "\0" + row.workspace;
      const list = grouped.get(key);
      if (list) list.push(row);
      else grouped.set(key, [row]);
    }
    let active = this.unseen();
    let pending = 0;
    const projects: Record<string, ReturnType<typeof loopProgress>> = {};
    for (const repo of this.repos) {
      const snapshot = this.boards.get(repo);
      if (!snapshot) continue;
      const { board } = snapshot;
      let projectActive = 0;
      let projectPending = 0;
      const assessments = new Set<string>();
      for (const t of board.tasks) {
        if (t.assessment) assessments.add(t.assessment);
        if (busy(t)) projectActive++;
        else if (t.state === "PENDING") projectPending++;
      }
      const orders = grouped.get(repo + "\0" + board.workspace);
      for (const o of orders ?? []) {
        if (o.state === "PENDING") projectPending++;
        else if (o.state === "UNKNOWN") projectActive++;
        else if (o.state === "ACCEPTED" && !assessments.has(o.assessment)) projectActive++;
      }
      active += projectActive;
      pending += projectPending;
      projects[repo] = loopProgress(snapshot, projectActive, projectPending);
    }
    return {
      limit: settings.limit,
      revision: settings.revision,
      automation: this.modes(),
      credit: this.budget.usage(now),
      stitchRetryAt: this.retryAt(now),
      active,
      pending,
      projects,
    };
  }

  // Caller holds the settings transaction and wakes the poller after commit.
  saveLimit(limit: number, revision: number, credit = this.budget.limit) {
    this.budget.setLimit(credit);
    this.db.run("UPDATE loop_settings SET data=? WHERE id=1", [
      JSON.stringify({ limit, revision: revision + 1 }),
    ]);
  }

  canAutomate(repo: string) {
    return (
      this.repos.includes(repo) &&
      !!this.automation?.repos.includes(repo) &&
      !this.boards.get(repo)?.board.readOnly
    );
  }

  // Only a verified workspace artifact can opt a PR into Loop automation.
  // Neither a branch prefix nor text in a PR is sufficient.
  loopPRs(repo: string, now = Date.now()) {
    return this.linkedPRs(repo, now, false);
  }

  // An accepted repair changes a completed task to ACTIVE. Show its progress
  // without changing the set eligible for integration.
  dashboardPRs(repo: string) {
    return this.linkedPRs(repo, Date.now(), this.routineEnabled(repo));
  }

  private linkedPRs(
    repo: string,
    now: number,
    display: boolean,
  ): { linked: Set<number>; wait?: string } | undefined {
    const snapshot = this.boards.get(repo);
    if (!snapshot || !this.canAutomate(repo)) return;
    const linked = new Set<number>();
    for (const task of snapshot.board.tasks) {
      if (
        !task.pr ||
        task.ambiguousPR ||
        snapshot.board.tasks.some((other) => other.id !== task.id && linksPR(other, task.pr))
      )
        continue;
      if (
        task.state === "COMPLETED" ||
        (display &&
          ["ACTIVE", "PENDING", "FAILED", "BLOCKED", "AWAITING_USER_INPUT"].includes(task.state))
      )
        linked.add(task.pr);
    }
    if (!linked.size) return;
    // A pause or failed refresh suspends work without handing the PR back to Manual.
    if (this.stopped(repo) || this.automation?.ready?.(repo) === false)
      return { linked, wait: "La automatización de Loop está en pausa o sin configurar." };
    if (snapshot.error || !recentSync(snapshot.at, now))
      return { linked, wait: "Se espera una sincronización reciente de Stitch." };
    const github = this.githubFreshness(now);
    if (!github.fresh.has(repo) || github.errors.has(repo))
      return { linked, wait: "Se espera una sincronización reciente de GitHub." };
    return { linked };
  }

  timeoutRepair(batch: Batch, num: number, sha: string, base: string) {
    const project = this.loopPRs(batch.repo);
    const snapshot = this.boards.get(batch.repo);
    return !!(
      snapshot &&
      project?.linked.has(num) &&
      !project.wait &&
      this.cycle?.timeoutRepair(snapshot.board, batch, num, sha, base)
    );
  }
  selected(repo: string, num: number, sha: string, base: string) {
    const snapshot = this.boards.get(repo);
    return (
      !!snapshot &&
      !!this.cycle?.admitted(snapshot.board, repo, num, sha, base) &&
      this.allowsReview(repo, num, sha, base)
    );
  }
  allowsReview(repo: string, num: number, sha: string, base: string) {
    if (!this.cycle || !this.repos.includes(repo)) return true;
    const snap = this.boards.get(repo);
    if (!snap || snap.error || !recentSync(snap.at, Date.now())) return false;
    if (!snap.board.tasks.some((t) => linksPR(t, num)))
      return selectionAllows(liveSelection(this.db, repo), num, sha);
    const project = this.loopPRs(repo);
    return (
      !!project &&
      !project.wait &&
      project.linked.has(num) &&
      this.cycle.admitted(snap.board, repo, num, sha, base)
    );
  }
  // For display on a freshly linked PR. A handoff may still proceed after
  // spending the last credit. Dispatch also checks the current base above.
  routineEnabled(repo: string) {
    return !!this.cycle?.usesQueue(repo);
  }
  recheck(repo: string, num: number, sha: string) {
    const project = this.dashboardPRs(repo);
    if (!this.cycle || !project?.linked.has(num) || project.wait) return false;
    this.cycle.recheck(repo, num, sha);
    return true;
  }
  pendingReview(repo: string, num: number, sha: string, selected = liveSelection(this.db, repo)) {
    const board = this.boards.get(repo)?.board;
    if (selected.length && !selected.some((m) => m.pr === num))
      return { queued: true, reason: queueReason(selected) };
    if (!this.cycle || !board || this.cycle.admitted(board, repo, num, sha)) return;
    if (!this.routineEnabled(repo)) return "api" as const;
    const task = board.tasks.find((t) => linksPR(t, num));
    if (task?.state === "ACTIVE" || task?.state === "PENDING") return "stitch" as const;
    const fallback = this.cycle.reviewState(repo, num, sha);
    if (fallback && !isFinalReview(fallback)) return fallback;
    if (task && this.cycle.reviewing(repo, task.id, sha)) return "running" as const;
    const hold = task && this.cycle.held(repo, task.id, sha);
    if (hold?.progress && task?.state === "COMPLETED")
      return {
        progress: true,
        reason: "Stitch confirmó la tarea. Se volverán a verificar el commit y el CI.",
      };
    return hold ?? fallback ?? ("routine" as const);
  }

  automaticPRs(repo: string, now = Date.now()) {
    const project = this.loopPRs(repo, now);
    if (!project || project.wait) return new Set<number>();
    if (!this.cycle) return project.linked;
    return new Set(
      this.metrics
        ?.loopPRRows([...project.linked].map((num) => ({ repo, num })))
        .filter((r) => this.cycle!.admitted(this.boards.get(repo)!.board, repo, r.num, r.sha))
        .map((r) => r.num),
    );
  }

  // An outdated branch can be updated before its review. This is not an
  // admission, so it must never be used to review or merge.
  synchronizing(repo: string, num: number, sha: string, now = Date.now()) {
    if (!this.cycle?.synchronizing(repo, num, sha)) return false;
    const project = this.loopPRs(repo, now);
    return !!project && !project.wait && project.linked.has(num);
  }

  private modes() {
    return Object.fromEntries(
      this.repos
        .filter((r) => this.canAutomate(r))
        .map((r) => [
          r,
          {
            enabled: true,
            [assessmentField]: this.decisions!.available(r),
            ...(this.routineEnabled(r) && { reviewRoutine: true }),
          },
        ]),
    );
  }

  private unseenOrders(repo: string, workspace: string): Order[] {
    return this.unseenOrdersStmt
      .all(repo, workspace)
      .map((o) => ({ ...o, item: JSON.parse(o.item) }));
  }

  private pendingOrders(repo: string, workspace: string): Order[] {
    return this.pendingOrdersStmt
      .all(repo, workspace)
      .map((o) => ({ ...o, item: JSON.parse(o.item) }));
  }

  private reserve(repo: string, item: Solution) {
    this.db.run(
      `INSERT INTO loop_orders VALUES(?,?,?,?,?,?)
      ON CONFLICT(workspace,assessment) DO UPDATE SET item=excluded.item,created=excluded.created,state='PENDING'
      WHERE loop_orders.state IN ('SKIPPED','CANCELLED','REFUSED')`,
      [
        repo,
        this.boards.get(repo)!.board.workspace,
        item.id,
        JSON.stringify(item),
        Date.now(),
        "PENDING",
      ],
    );
  }

  private move(order: Pick<Order, "workspace" | "item">, state: Order["state"]) {
    this.db.run("UPDATE loop_orders SET state=? WHERE workspace=? AND assessment=?", [
      state,
      order.workspace,
      order.item.id,
    ]);
  }

  // The archive is only a display preference. A reopened PR, changed task,
  // or stale GitHub sync brings the entry back into the visible history.
  private taskStatus(targets: { repo: string; num: number }[], freshSet: Set<string>) {
    const states = targets.length ? this.metrics?.loopPRStates(targets) : undefined;
    const reviewTargets = targets.filter((t) => states?.get(t.repo + "/" + t.num) === "review");
    const classifiedByKey = new Map<string, ReturnType<typeof classify>[number]>();
    const batchById = new Map<string, Batch>();
    if (reviewTargets.length && this.metrics) {
      const reviewRepos = [...new Set(reviewTargets.map((t) => t.repo))];
      const batches = this.batches?.(reviewRepos) ?? [];
      for (const b of batches) batchById.set(b.id, b);
      for (const row of classify(this.metrics.loopPRRows(reviewTargets), batches)) {
        classifiedByKey.set(row.repo + "/" + row.num, row);
      }
    }
    const saved = new Set(
      this.db
        .query<{ key: string }, []>("SELECT key FROM loop_archive")
        .all()
        .map((r) => r.key),
    );
    return (repo: string, workspace: string, t: LoopTask) => {
      if (!terminal.has(t.state) || t.ambiguousPR) return;
      const key = repo + "/" + t.pr;
      const status = t.pr && states?.get(key);
      const isFresh = freshSet.has(repo);
      if (status === "review" && t.state === "COMPLETED") {
        const info = classifiedByKey.get(key);
        const batch = info?.batchId ? batchById.get(info.batchId) : undefined;
        const prStatus: LoopPRStatus = {
          ...(info?.conflict ? { conflict: true } : {}),
          ...(info?.rejected ? { rejected: true } : {}),
          ...(info?.reviewed ? { reviewed: true } : {}),
          ...(info?.base ? { base: info.base } : {}),
          ...(batch?.state ? { batchStage: batch.state } : {}),
          ...(batch && waitingOnPC(batch) ? { waitingOnPC: true } : {}),
          ...(info?.[feedbackField] ? { [feedbackField]: info[feedbackField] } : {}),
          ...(!isFresh ? { stale: true } : {}),
        };
        return { readyForReview: true, prStatus };
      }
      if (t.pr && !isFresh) return;
      if (t.pr ? status !== "closed" : !closed.has(t.state)) return;
      const hash = createHash("sha256")
        .update(JSON.stringify([repo, workspace, t.id, t.updated, t.state, t.pr]))
        .digest("hex");
      return { archiveKey: hash, archived: saved.has(hash) };
    };
  }

  private githubStamps() {
    const stamps = new Map<string, number>();
    for (const row of this.metrics?.stamps() ?? []) {
      if (!this.repos.includes(row.repo)) continue;
      const parsed = Date.parse(row.stamp);
      stamps.set(row.repo, Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
    }
    return stamps;
  }

  private githubFreshness(now: number) {
    const stamps = this.githubStamps();
    const errors = new Map<string, string>();
    for (const status of this.metrics?.syncStatuses() ?? []) {
      if (!this.repos.includes(status.repo) || status.state !== "error") continue;
      errors.set(status.repo, status.error || "Error de sincronización");
    }
    const fresh = new Set<string>();
    for (const [repo, at] of stamps) {
      if (at && recentSync(at, now) && !errors.has(repo)) fresh.add(repo);
    }
    return { stamps, errors, fresh };
  }

  private allOrders(): Map<string, Order[]> {
    const grouped = new Map<string, Order[]>();
    for (const row of this.allOrdersStmt.all()) {
      const key = row.repo + "\0" + row.workspace;
      const list = grouped.get(key);
      const order: Order = { ...row, item: JSON.parse(row.item) };
      if (list) list.push(order);
      else grouped.set(key, [order]);
    }
    return grouped;
  }

  private snapshot(withArchive = false, now = Date.now(), fresh?: Set<string>) {
    const settings = this.settings();
    const grouped = this.allOrders();
    const pending: Order[] = [];
    const entries = this.repos.map((repo) => {
      const snapshot = this.boards.get(repo);
      const board = snapshot?.board;
      const paused = this.stopped(repo);
      const error = snapshot?.error;
      const ready = !!board && !paused && !error;
      const orders = board ? (grouped.get(repo + "\0" + board.workspace) ?? []) : [];
      const taskAssessments = new Set<string>();
      for (const t of board?.tasks ?? []) {
        if (t.assessment !== undefined) taskAssessments.add(t.assessment);
      }
      const automatic = new Map<string, string>();
      const reservedAssessments = new Set<string>();
      const reservedInsights = new Set<string>();
      const localTasks: LoopTask[] = [];
      const queuePending = ready && !board.readOnly;
      for (const o of orders) {
        if (queuePending && o.state === "PENDING") pending.push(o);
        if (o.item.automatic) automatic.set(o.item.id, o.item.automatic);
        if (o.state !== "SEEN" && !(o.state === "ACCEPTED" && taskAssessments.has(o.item.id))) {
          localTasks.push(local(o));
        }
        if (o.state !== "SKIPPED" && o.state !== "CANCELLED" && o.state !== "REFUSED") {
          reservedAssessments.add(o.item.id);
          for (const id of o.item.insights) reservedInsights.add(id);
        }
      }
      const all = [
        ...(board?.tasks ?? []).map((t) =>
          t.assessment && automatic.has(t.assessment)
            ? { ...t, automatic: automatic.get(t.assessment) }
            : t,
        ),
        ...localTasks,
      ];
      const solutions =
        board?.solutions.filter(
          (s) =>
            !reservedAssessments.has(s.id) && !s.insights.some((id) => reservedInsights.has(id)),
        ) ?? [];
      const waiting = board?.waiting?.filter((i) => !reservedInsights.has(i.id)) ?? [];
      return { repo, snapshot, board, paused, error, ready, all, solutions, waiting };
    });
    let statusFor: ReturnType<Loops["taskStatus"]> | undefined;
    if (withArchive) {
      const freshSet = fresh ?? this.githubFreshness(now).fresh;
      const targets: { repo: string; num: number }[] = [];
      for (const entry of entries) {
        if (!entry.ready) continue;
        for (const t of entry.all) {
          if (t.pr && terminal.has(t.state) && !t.ambiguousPR) {
            targets.push({ repo: entry.repo, num: t.pr });
          }
        }
      }
      statusFor = this.taskStatus(targets, freshSet);
    }
    const projects = entries.map(
      ({ repo, snapshot, board, paused, error, ready, all, solutions, waiting }) => {
        const tasks: DisplayTask[] = all.map((t) => ({
          ...t,
          ...(board && ready && statusFor?.(repo, board.workspace, t)),
        }));
        return {
          repo,
          paused,
          error,
          ready,
          ...(board?.readOnly && { readOnly: true }),
          ...(board?.baseBranch && { baseBranch: board.baseBranch }),
          at: snapshot?.at ?? 0,
          goals: board?.goals ?? [],
          waiting,
          solutions,
          tasks,
        };
      },
    );
    pending.sort((a, b) => a.created - b.created);
    const active = this.unseen() + projects.reduce((n, p) => n + p.tasks.filter(busy).length, 0);
    return {
      projects,
      active,
      pending,
      limit: settings.limit,
      revision: settings.revision,
      automation: this.modes(),
      credit: this.budget.usage(now),
      stitchRetryAt: this.retryAt(now),
      [routineRetryField]: this.budget.routineRetryAt(undefined, now),
    };
  }

  private withAdvice(
    inventory: Omit<ReturnType<Loops["snapshot"]>, "pending">,
    github: ReturnType<Loops["githubFreshness"]>,
    now: number,
    actions?: AutomaticPlan[],
  ) {
    const pending = inventory.projects
      .filter(
        (p) =>
          p.ready && p.solutions.length && github.fresh.has(p.repo) && !github.errors.has(p.repo),
      )
      .map((p) => p.repo);
    const pulls = pending.length
      ? classify(this.metrics?.rowsForRepos(pending) ?? [], this.batches?.(pending) ?? [])
      : [];
    const byRepo = Map.groupBy(pulls, (r) => r.repo);
    const allDismissals = this.decisions?.allDismissals();
    const limit = backlogLimit(this.automation?.env);
    const projects = inventory.projects.map((p) => {
      const prs = pending.includes(p.repo) ? (byRepo.get(p.repo) ?? []) : undefined;
      const advise = advisorFor(p, prs, now);
      const githubAt = github.stamps.get(p.repo) ?? 0;
      const githubStale = !githubAt || !recentSync(githubAt, now);
      const githubError = github.errors.get(p.repo);
      const openPRs = new Map(
        prs
          ?.filter((r) => r.base === "develop" && r.state === "OPEN" && !r.integrated)
          .map((r) => [r.num, r.title]),
      );
      const other = prs && this.metrics?.otherOpenPRs(p.repo);
      const linked = p.tasks.flatMap(linkedPRs);
      // Old sync stamps predate the inventory of branches outside the writer.
      // Wait for the next complete sync if it could affect a task's PR count.
      const incomplete = !other && linked.length > 0;
      const sources = new Set(linked.filter((pr) => openPRs.has(pr) || other?.has(pr)));
      const draining = incomplete || (limit > 0 && sources.size >= limit);
      const solutions = p.solutions.map((s) => {
        const advice = advise(s);
        return {
          ...s,
          advice,
          ...(advice.verdict === "review" &&
            advice.pr &&
            openPRs.has(advice.pr) && { sharedGoalPR: true }),
        };
      });
      const board = this.boards.get(p.repo)?.board;
      const dismissals: DismissalRecord[] =
        board && allDismissals ? (allDismissals.get(p.repo + "\0" + board.workspace) ?? []) : [];
      const activeErrors = new Map<string, DismissalError>();
      const visibleInsights = new Set(solutions.flatMap((s) => s.insights));
      for (const d of dismissals) {
        if ((d.state === "REFUSED" || d.state === "UNKNOWN") && visibleInsights.has(d.insight)) {
          activeErrors.set(d.insight, {
            insight: d.insight,
            title: d.title,
            goals: d.goals,
            state: d.state,
            error:
              d.state === "REFUSED"
                ? "Stitch rechazó el descarte."
                : "Descarte sin confirmar. Revisá la sugerencia en Stitch.",
            at: d.created,
          });
        }
      }
      for (const [insight, err] of this.dismissalErrors.get(p.repo) ?? []) {
        if (
          visibleInsights.has(insight) &&
          !(board && this.decisions?.isDismissalActive(board.workspace, insight))
        )
          activeErrors.set(insight, err);
      }
      const dismissalErrors = [...activeErrors.values()].sort((a, b) => b.at - a.at);
      const notes = new Map<string, string>();
      const retryable = new Set<string>();
      if (
        inventory.automation[p.repo]?.enabled &&
        p.ready &&
        !githubStale &&
        !githubError &&
        recentSync(p.at, now) &&
        solutions.length
      ) {
        const ready = this.automation?.ready?.(p.repo) !== false;
        const tasks = p.tasks.map((t) =>
          t.pr && !t.ambiguousPR && openPRs.has(t.pr)
            ? { ...t, openPRTitle: openPRs.get(t.pr) }
            : t,
        );
        for (const options of Map.groupBy(solutions, (s) => s.insights.join("/")).values()) {
          const first = options[0];
          const goals = [...new Set(options.flatMap((s) => s.goals))];
          const reason = inventory.stitchRetryAt
            ? "Stitch limitó los pedidos."
            : !inventory.credit.remaining && !this.decisions!.subscription(p.repo)
              ? "Cupo de modelos agotado."
              : (this.cycle && !goals.length) ||
                  goals.some((id) => {
                    const g = p.goals.find((g) => g.id === id);
                    return g ? !accepting(g) : !!this.cycle;
                  })
                ? "Objetivo en pausa, en análisis o Great."
                : "";
          if (reason) {
            for (const s of options) notes.set(s.key, reason);
            continue;
          }
          if (!ready) {
            for (const s of options)
              notes.set(
                s.key,
                "Inicio automático en espera. Revisá las pausas, los cupos y las rutinas.",
              );
            continue;
          }
          const past = p.tasks.find((t) => first.insights.some((i) => t.insights.includes(i)));
          if (past) {
            const message =
              past.state === "REFUSED"
                ? "Stitch rechazó el pedido."
                : past.state === "CANCELLED"
                  ? "Pedido cancelado."
                  : "Esperando sincronización de un pedido anterior.";
            for (const s of options) notes.set(s.key, message);
            continue;
          }
          const plan = this.decisions!.plan(p.repo, board!, tasks, options, now);
          // Collect outstanding decisions even while new automatic starts are
          // suspended. Manual orders and the PR cycle use independent paths.
          if (
            draining &&
            (plan.action === "start" || (plan.action === "ask" && !plan.question.routine?.poll))
          ) {
            for (const option of options)
              notes.set(
                option.key,
                incomplete
                  ? "Esperando la sincronización de los PRs vinculados en GitHub."
                  : "Primero se procesan los PRs abiertos de Stitch (" +
                      sources.size +
                      "/" +
                      limit +
                      ").",
              );
            continue;
          }
          if (plan.action !== "wait")
            actions?.push({ repo: p.repo, githubAt, plan, tasks, draining });
          const label = {
            start:
              inventory.active >= inventory.limit ? "Espera turno de Stitch" : "Inicio automático",
            ask:
              plan.action === "ask" && plan.question.routine && !plan.question.routine.poll
                ? "Por evaluar"
                : "En evaluación",
            discard: "Descartar",
            wait: "En espera",
          }[plan.action];
          for (const s of options) {
            if (plan.action !== "start" || plan.item === s)
              notes.set(s.key, label + " · " + plan.reason);
            if (plan.retryable) retryable.add(s.key);
          }
        }
      }
      return {
        ...p,
        githubAt,
        githubStale,
        ...(githubError ? { githubError } : {}),
        dismissals,
        dismissalErrors,
        solutions: solutions.map((s) => ({
          ...s,
          automatic: notes.get(s.key),
          ...(retryable.has(s.key) ? { retryConsultation: true } : {}),
        })),
      };
    });
    return {
      ...inventory,
      projects,
      syncCycle: this.syncCycle,
      githubSyncing: !!this.githubSyncing,
      githubRetryAt: githubRetryAt(),
    };
  }

  private dbVersion() {
    return {
      dataVersion: this.dataVersionStmt.get()?.data_version ?? 0,
      totalChanges: this.totalChangesStmt.get()?.changes ?? 0,
    };
  }

  viewVersion(now = Date.now()) {
    const credit = this.budget.usage(now);
    const { dataVersion, totalChanges } = this.dbVersion();
    const githubStamps = this.githubStamps();
    const repoState = this.repos
      .map((repo) => {
        const snap = this.boards.get(repo);
        const paused = this.stopped(repo) ? 1 : 0;
        const ready = this.automation?.ready?.(repo) === false ? 0 : 1;
        const available = this.decisions ? (this.decisions.available(repo) ? 1 : 0) : 0;
        const stitchFresh = snap && snap.at > 0 && recentSync(snap.at, now) ? 1 : 0;
        const githubAt = githubStamps.get(repo) ?? 0;
        const githubFresh = githubAt > 0 && recentSync(githubAt, now) ? 1 : 0;
        return `${repo}:${paused}:${ready}:${available}:${stitchFresh}:${githubFresh}:${snap?.error ?? ""}`;
      })
      .join(",");
    return [
      dataVersion,
      totalChanges,
      this.syncRevision,
      this.syncCycle,
      this.githubSyncing ? 1 : 0,
      githubRetryAt(),
      credit.used,
      this.retryAt(now),
      this.budget.routineRetryAt(undefined, now),
      this.decisions?.retryCooldownKey(now) ?? "",
      this.decisions?.activeDismissalsKey() ?? "",
      repoState,
    ].join("|");
  }

  // Views describe the worker's choices without sending requests.
  view(withArchive = true, now = Date.now()) {
    const key = `${withArchive ? 1 : 0}|${this.viewVersion(now)}`;
    if (this.cachedView?.key === key) return this.cachedView.value;
    const github = this.githubFreshness(now);
    const { pending: _, ...inventory } = this.snapshot(withArchive, now, github.fresh);
    const value = this.withAdvice(inventory, github, now);
    this.cachedView = { key, value };
    return value;
  }

  private runRevisionTx<T>(
    expectedRevision: string | null,
    fn: (revision: number) => T,
  ): T | "stale" {
    return this.db
      .transaction((): T | "stale" => {
        const { revision } = this.settings();
        if (expectedRevision !== String(revision)) return "stale";
        return fn(revision);
      })
      .immediate();
  }

  private runOptimisticTx<T>(
    revision: number,
    version: { dataVersion: number; totalChanges: number },
    fn: () => T,
  ): T | "stale" {
    return this.db
      .transaction((): T | "stale" => {
        if (this.settings().revision !== revision) return "stale";
        const current = this.dbVersion();
        if (
          current.dataVersion !== version.dataVersion ||
          current.totalChanges !== version.totalChanges
        )
          return "stale";
        return fn();
      })
      .immediate();
  }

  private runChange(form: URLSearchParams, withBoard: boolean) {
    const action = form.get("action");
    const expectedRevision = form.get("revision");
    function findReadySolution(snap: ReturnType<Loops["snapshot"]>, key: string) {
      for (const p of snap.projects) {
        if (!p.ready) continue;
        const item = p.solutions.find((s) => s.key === key);
        if (item) return { p, item };
      }
      return {};
    }
    let archivedState:
      | {
          inventory: Omit<ReturnType<Loops["snapshot"]>, "pending">;
          github: ReturnType<Loops["githubFreshness"]>;
          now: number;
        }
      | undefined;
    let result:
      | "stale"
      | "invalid"
      | "archived"
      | "restored"
      | "saved"
      | "cancelled"
      | "retried"
      | "cleared"
      | "queued";

    if (action === "settings") {
      result = this.runRevisionTx(expectedRevision, (revision) => {
        const raw = form.get("limit") ?? "";
        if (!validLoopLimit(raw) || form.get("confirm") !== "settings") return "invalid";
        this.saveLimit(Number(raw), revision);
        return "saved";
      });
    } else if (action === "cancel") {
      result = this.runRevisionTx(expectedRevision, () => {
        const key = form.get("confirm");
        for (const repo of this.repos) {
          const board = this.boards.get(repo)?.board;
          if (!board) continue;
          const order = this.pendingOrders(repo, board.workspace).find((o) => o.item.key === key);
          if (!order) continue;
          this.move(order, "CANCELLED");
          return "cancelled";
        }
        return "stale";
      });
    } else if (expectedRevision !== String(this.settings().revision)) {
      result = "stale";
    } else if (action === "archive" || action === "restore") {
      const keys = form.getAll("pick");
      if (
        !keys.length ||
        keys.length > 50 ||
        form.get("confirm") !== action + ":" + keys.length ||
        new Set(keys).size !== keys.length
      ) {
        result = "invalid";
      } else {
        const version = this.dbVersion();
        const now = Date.now();
        const github = this.githubFreshness(now);
        const snap = this.snapshot(true, now, github.fresh);
        const allowed = new Set(
          snap.projects
            .flatMap((p) => p.tasks)
            .filter((t) => t.archived === (action === "restore"))
            .map((t) => t.archiveKey),
        );
        if (expectedRevision !== String(snap.revision) || !keys.every((key) => allowed.has(key))) {
          result = "stale";
        } else {
          result = this.runOptimisticTx(snap.revision, version, () => {
            for (const key of keys) {
              if (action === "archive")
                this.db.run("INSERT INTO loop_archive VALUES(?,?)", [key, Date.now()]);
              else this.db.run("DELETE FROM loop_archive WHERE key=?", [key]);
            }
            return action === "archive" ? "archived" : "restored";
          });
          if (withBoard && result !== "stale") {
            const toggled = new Set(keys);
            const nextArchived = action === "archive";
            const { pending: _, ...rest } = snap;
            archivedState = {
              inventory: {
                ...rest,
                projects: rest.projects.map((p) => ({
                  ...p,
                  tasks: p.tasks.map((t) =>
                    t.archiveKey && toggled.has(t.archiveKey)
                      ? { ...t, archived: nextArchived }
                      : t,
                  ),
                })),
              },
              github,
              now,
            };
          }
        }
      }
    } else if (action === "retry") {
      const key = form.get("pick") ?? "";
      if (!key || form.get("confirm") !== "retry:" + key) {
        result = "invalid";
      } else if (!this.decisions) {
        result = "stale";
      } else {
        const version = this.dbVersion();
        const snap = this.snapshot(false);
        const { p, item } = findReadySolution(snap, key);
        const board = p ? this.boards.get(p.repo)?.board : undefined;
        if (
          expectedRevision !== String(snap.revision) ||
          !p ||
          !item ||
          !board ||
          !snap.automation[p.repo]?.enabled
        ) {
          result = "stale";
        } else {
          const group = item.insights.join("/");
          const optionKeys = p.solutions
            .filter((s) => s.insights.join("/") === group)
            .map((s) => s.key);
          result = this.runOptimisticTx(snap.revision, version, () =>
            this.decisions!.retry(p.repo, board.workspace, optionKeys) ? "retried" : "stale",
          );
        }
      }
    } else if (action === "retry_dismissal" || action === "clear_dismissal") {
      const repo = form.get("repo") ?? "";
      const insight = form.get("insight") ?? "";
      if (!repo || !insight || form.get("confirm") !== action + ":" + repo + ":" + insight) {
        result = "invalid";
      } else if (!this.decisions) {
        result = "stale";
      } else {
        const version = this.dbVersion();
        const snap = this.snapshot(false);
        const p = snap.projects.find((proj) => proj.repo === repo && proj.ready && !proj.readOnly);
        const board = p ? this.boards.get(p.repo)?.board : undefined;
        if (expectedRevision !== String(snap.revision) || !p || !board) {
          result = "stale";
        } else {
          result = this.runOptimisticTx(snap.revision, version, () =>
            action === "retry_dismissal"
              ? this.decisions!.retryDismissal(p.repo, board.workspace, insight)
                ? "retried"
                : "stale"
              : this.decisions!.acknowledgeDismissal(p.repo, board.workspace, insight)
                ? "cleared"
                : "stale",
          );
          if (result === "retried" || result === "cleared") {
            const repoErrors = this.dismissalErrors.get(p.repo);
            if (repoErrors) {
              repoErrors.delete(insight);
              if (!repoErrors.size) this.dismissalErrors.delete(p.repo);
            }
          }
        }
      }
    } else {
      const picks = form.getAll("pick");
      if (
        action !== "start" ||
        !picks.length ||
        picks.length > 50 ||
        form.get("confirm") !== String(picks.length)
      ) {
        result = "invalid";
      } else {
        const version = this.dbVersion();
        const snap = this.snapshot(false);
        if (expectedRevision !== String(snap.revision)) {
          result = "stale";
        } else {
          const selected: { repo: string; item: Solution }[] = [];
          let validation: "ok" | "stale" | "invalid" = "ok";
          for (const key of picks) {
            const { p, item } = findReadySolution(snap, key);
            if (!p || p.readOnly || !item) {
              validation = "stale";
              break;
            }
            if (selected.some((x) => x.repo === p.repo && overlaps(x.item, item))) {
              validation = "invalid";
              break;
            }
            selected.push({ repo: p.repo, item });
          }
          if (validation !== "ok") {
            result = validation;
          } else {
            result = this.runOptimisticTx(snap.revision, version, () => {
              for (const { repo, item } of selected) this.reserve(repo, item);
              return "queued";
            });
          }
        }
      }
    }

    if (result === "invalid" || result === "stale") return { result };
    this.activity?.record("Loop · " + manualEvents[result]);
    if (result === "queued" || result === "cancelled") this.manualRevision++;
    if (result === "queued" || result === "saved" || result === "retried" || result === "cancelled")
      this.automationAbort?.abort();
    if (result === "queued" || result === "saved" || result === "retried") this.wake();
    if (!withBoard) return { result };
    const board = archivedState
      ? this.withAdvice(archivedState.inventory, archivedState.github, archivedState.now)
      : this.view();
    return { result, board };
  }

  change(form: URLSearchParams) {
    return this.runChange(form, false).result;
  }

  mutate(form: URLSearchParams) {
    return this.runChange(form, true);
  }

  syncCooldownRemainingMs(now = Date.now(), cooldownMs = LOOP_SYNC_COOLDOWN_MS): number {
    if (this.lastManualSync <= 0) return 0;
    return Math.max(0, Math.min(cooldownMs, this.lastManualSync + cooldownMs - now));
  }

  requestSync(now = Date.now(), cooldownMs = LOOP_SYNC_COOLDOWN_MS): "syncing" | "cooldown" {
    if (this.syncCooldownRemainingMs(now, cooldownMs) > 0) return "cooldown";
    this.lastManualSync = now;
    this.activity?.record("Loop · Sincronización solicitada");
    this.automationAbort?.abort();
    this.syncProjects();
    return "syncing";
  }

  syncProjects(imported = false) {
    if (this.stopping) return;
    if (this.refreshGitHub && !this.githubSyncing)
      this.githubSyncing = this.refreshGitHub()
        .catch(() => {
          console.warn("Loop GitHub sync failed");
        })
        .finally(() => {
          this.githubSyncing = undefined;
        });
    if (imported || !this.syncing) this.wake();
  }

  forgetRepo(repo: string) {
    this.repoGeneration.set(repo, (this.repoGeneration.get(repo) ?? 0) + 1);
    this.boards.delete(repo);
    this.db.run("DELETE FROM loop_busy WHERE repo=?", [repo]);
    this.dismissalErrors.delete(repo);
    this.decisions?.clearDismissalRetries(repo);
    this.db.run("UPDATE loop_orders SET state='CANCELLED' WHERE repo=? AND state='PENDING'", [
      repo,
    ]);
    this.cachedView = undefined;
    this.syncRevision++;
  }

  private async sync(repo: string) {
    if (this.stopped(repo) || !this.repos.includes(repo) || this.retryAt()) return;
    const generation = this.repoGeneration.get(repo) ?? 0;
    const current = () =>
      !this.stopped(repo) &&
      this.repos.includes(repo) &&
      (this.repoGeneration.get(repo) ?? 0) === generation;
    const previous = this.boards.get(repo);
    try {
      const board = await this.api.read(repo);
      if (!current()) return;
      const tasksByAssessment = new Map<string, LoopTask>();
      for (const t of board.tasks) {
        if (t.assessment && !tasksByAssessment.has(t.assessment)) {
          tasksByAssessment.set(t.assessment, t);
        }
      }
      const solutionKeys = new Set<string>();
      for (const s of board.solutions) {
        solutionKeys.add(s.key);
      }
      this.db.transaction(() => {
        // The PC claims offers from another process. Keep the last successful
        // observation through restarts and failed polls.
        recordTasks(this.db, repo, board.tasks, board);
        if (board.tasks.some(occupiesTurn))
          this.db.run("INSERT OR IGNORE INTO loop_busy VALUES(?)", [repo]);
        else this.db.run("DELETE FROM loop_busy WHERE repo=?", [repo]);
        for (const order of this.unseenOrders(repo, board.workspace)) {
          const found = tasksByAssessment.get(order.item.id);
          if (found) {
            this.move(order, busy(found) ? "ACCEPTED" : "SEEN");
          } else if (order.state === "PENDING" && !solutionKeys.has(order.item.key)) {
            this.move(order, "SKIPPED");
          }
        }
      })();
      const repoDismissalErrors = this.dismissalErrors.get(repo);
      if (repoDismissalErrors) {
        const activeInsights = new Set(board.solutions.flatMap((s) => s.insights));
        const now = Date.now();
        for (const [insight, err] of repoDismissalErrors) {
          const coolingDown =
            (this.decisions?.dismissalRetryAt(board.workspace, insight) ?? 0) > now;
          if ((err.state === "RETRY" && !coolingDown) || !activeInsights.has(insight))
            repoDismissalErrors.delete(insight);
        }
        if (!repoDismissalErrors.size) this.dismissalErrors.delete(repo);
      }
      // Planning annotates the board in place after sync.
      const work = boardWork(board);
      this.boards.set(repo, { board, at: Date.now(), work });
      this.syncRevision++;
      if (previous?.readFailed)
        this.activity?.record(repo + " · Sincronización de Loop restablecida");
      if (
        previous?.work !== undefined
          ? previous.work !== work
          : board.tasks.length || board.solutions.length || board.waiting?.length
      ) {
        this.activity?.record(repo + " · Tareas de Loop actualizadas");
        console.log(
          "Stitch Loop sync",
          repo,
          `goals=${board.goals.length} waiting=${board.waiting?.length ?? 0} solutions=${board.solutions.length} tasks=${board.tasks.length}`,
        );
      }
    } catch (err) {
      recordStitchLimit(this.db, err);
      if (!current()) return;
      if (!previous?.readFailed) {
        this.activity?.record(repo + " · Error al sincronizar tareas de Loop");
        const status = err instanceof Error && /^Stitch (\d{3})$/.exec(err.message);
        const reason =
          err instanceof Refused && err.status
            ? "status=" + err.status
            : err instanceof StitchContractError
              ? "contract=" + err.code
              : err instanceof WrongProject
                ? "wrong_project"
                : status
                  ? "status=" + status[1]
                  : "unknown";
        console.warn("Stitch Loop sync failed", repo, reason);
      }
      this.syncRevision++;
      this.boards.set(repo, {
        board: previous?.board ?? { workspace: "", goals: [], solutions: [], tasks: [] },
        at: previous?.at ?? 0,
        work: previous?.work,
        readFailed: true,
        error:
          err instanceof WrongProject
            ? "Verificá el workspace, el repositorio y la rama develop."
            : "No se pudo actualizar Stitch.",
      });
    }
  }

  private shouldSkipRepo(repo: string, snapshot: Snapshot) {
    return (
      !this.repos.includes(repo) ||
      this.boards.get(repo) !== snapshot ||
      Boolean(snapshot.error) ||
      this.stopped(repo) ||
      this.automation?.ready?.(repo) === false
    );
  }

  private isAutomationFresh(
    repo: string,
    snapshot: Snapshot,
    manualRevision: number,
    settingsRevision: number,
    syncAt: number,
    githubStamp: number | undefined,
    signal?: AbortSignal,
  ) {
    if (signal?.aborted || this.shouldSkipRepo(repo, snapshot)) return false;
    const now = Date.now();
    const latest = this.githubFreshness(now);
    return (
      this.canAutomate(repo) &&
      !this.retryAt() &&
      this.manualRevision === manualRevision &&
      this.settings().revision === settingsRevision &&
      recentSync(syncAt, now) &&
      latest.fresh.has(repo) &&
      !latest.errors.has(repo) &&
      latest.stamps.get(repo) === githubStamp
    );
  }

  private operationError(repo: string, snapshot: Snapshot, message: string) {
    if (this.boards.get(repo) !== snapshot) return;
    snapshot.error = message;
    this.activity?.record(repo + " · Loop · " + message);
  }

  private handleVerificationFailure(repo: string, snapshot: Snapshot, err: unknown) {
    if (recordStitchLimit(this.db, err)) {
      this.activity?.record(repo + " · Loop · Verificación aplazada por límite de Stitch");
      return true;
    }
    this.operationError(repo, snapshot, "No se pudo verificar la solución.");
    return false;
  }

  // Other workers honor a saved selection only while Loop can still finish it.
  // A Stitch backoff is temporary and proves nothing about the project.
  trackSelections(now = Date.now(), repos = this.repos) {
    if (this.retryAt(now)) return;
    for (const repo of repos) {
      const snapshot = this.boards.get(repo);
      if (
        snapshot &&
        !snapshot.error &&
        recentSync(snapshot.at, now) &&
        this.canAutomate(repo) &&
        !this.stopped(repo) &&
        this.automation?.ready?.(repo) !== false
      )
        selectionAdvancing(this.db, repo);
      else selectionIdle(this.db, repo, now);
    }
  }

  private async run() {
    if (this.retryAt()) return;
    // Isolate this poll from the worker's CI and release timers.
    const cap = Math.max(1, Math.min(4, Math.floor(this.syncConcurrency) || 1));
    this.syncing = true;
    try {
      await mapWithConcurrency(
        [...this.repos],
        cap,
        async (repo) => {
          await this.sync(repo);
          if (this.repos.includes(repo)) this.trackSelections(Date.now(), [repo]);
        },
        () => Boolean(this.retryAt()),
      );
    } finally {
      this.syncing = false;
    }
    if (this.retryAt()) return;
    const snap = this.snapshot();
    let active = snap.active;
    let first = true;
    for (const order of snap.pending) {
      const { repo, item } = order;
      if (!this.canStart(repo, "manual")) continue;
      const done = this.turns.claim(repo, "task");
      if (!done) continue;
      try {
        const snapshot = this.boards.get(repo);
        if (!snapshot || this.shouldSkipRepo(repo, snapshot)) continue;
        const { board } = snapshot;
        const limitBefore = first ? snap.limit : this.settings().limit;
        first = false;
        if (active >= limitBefore || this.retryAt()) break;
        let valid: boolean;
        try {
          valid = await this.api.check(repo, board, item);
        } catch (err) {
          if (this.handleVerificationFailure(repo, snapshot, err)) return;
          continue;
        }
        if (this.retryAt()) return;
        if (this.shouldSkipRepo(repo, snapshot)) continue;
        if (!valid) {
          this.move(order, "SKIPPED");
          board.solutions = board.solutions.filter((s) => !overlaps(s, item));
          continue;
        }
        if (this.draining() || active >= this.settings().limit) break;
        // Commit before the network call. A crash or an ambiguous response must
        // never result in a second POST, even after the process restarts.
        const claimed = this.db.run(
          "UPDATE loop_orders SET state='UNKNOWN' WHERE workspace=? AND assessment=? AND state='PENDING'",
          [board.workspace, item.id],
        ).changes;
        if (!claimed) continue;
        if (await this.submit(repo, snapshot, item)) active++;
        if (this.boards.get(repo)?.error) break;
      } finally {
        done();
      }
    }
    let inventory = snap.pending.length ? this.snapshot() : snap;
    const revision = this.manualRevision;
    // A backlog of reviews could otherwise take every newly freed slot.
    // Alternate priority when the remaining credits fit in one review pass.
    const selectFirst =
      this.cycle &&
      inventory.credit.remaining > 0 &&
      inventory.credit.remaining <= 3 &&
      inventory.active < inventory.limit &&
      this.db
        .query(
          "SELECT 1 FROM (SELECT purpose FROM loop_model_calls ORDER BY id DESC LIMIT 1) WHERE purpose IN ('review','scope','repair')",
        )
        .get();
    const abort = new AbortController();
    this.automationAbort = abort;
    let recoveries = 0;
    try {
      if (selectFirst) {
        await this.automate(inventory, abort.signal);
        inventory = this.snapshot();
      }
      if (this.cycle && this.metrics && !this.retryAt() && !abort.signal.aborted) {
        const github = this.githubFreshness(Date.now());
        const last = this.db
          .query<{ repo: string }, []>("SELECT repo FROM loop_cursor WHERE id=2")
          .get();
        // Rotate before filtering so a pause doesn't reset the previous starting position.
        const start = last ? inventory.projects.findIndex((p) => p.repo === last.repo) + 1 : 0;
        const projects = inventory.projects
          .slice(start)
          .concat(inventory.projects.slice(0, start))
          .filter((p) => p.ready && this.canAutomate(p.repo) && github.fresh.has(p.repo));
        let started = false;
        let reviews = 0;
        let subscriptions = 0;
        const repos = projects.map((p) => p.repo);
        const rows = Map.groupBy(this.metrics.rowsForRepos(repos), (r) => r.repo);
        const history = Map.groupBy(this.batches?.(repos) ?? [], (b) => b.repo);
        const parallel = this.parallelProjects?.() ?? cap;
        await mapWithConcurrency(rotateProjects(this.db, projects), parallel, async (p) => {
          const repo = p.repo;
          const snapshot = this.boards.get(repo);
          if (!snapshot) return;
          const current = () =>
            this.isAutomationFresh(
              repo,
              snapshot,
              revision,
              snap.revision,
              p.at,
              github.stamps.get(repo),
              abort.signal,
            );
          if (!current()) return;
          // Persist the first eligible project before any async work. A late direct
          // claim must not reset rotation after the subscription budget fills.
          if (!started) {
            this.db.run("INSERT OR REPLACE INTO loop_cursor VALUES(2,?)", [repo]);
            started = true;
          }
          // A historical link needs no PR turn. Keep missing evidence and live
          // integrations on the PR path until their ownership is reconciled.
          const pulls = rows.get(repo) ?? [];
          const finished = new Set(
            pulls.filter((r) => r.state === "MERGED" || r.state === "CLOSED").map((r) => r.num),
          );
          const scan =
            p.tasks.some((t) => linkedPRs(t).some((pr) => !finished.has(pr))) ||
            !!activeProjectBatch(this.db, repo);
          const done = this.turns.planner
            ? await this.turns.acquire(repo, scan ? "scan" : "task", current)
            : this.turns.claim(repo, "loop");
          if (!done) return;
          let batchReady = false;
          try {
            const claimReview = (subscription: boolean) => {
              if (subscription) {
                if (!this.turns.planner && subscriptions >= reviewSlots.worker) return false;
                subscriptions++;
              } else {
                if (reviews >= (this.turns.planner?.limit() ?? 3)) return false;
                reviews++;
              }
              return true;
            };
            let recovering = false;
            await this.cycle!.advance({
              onFeedback: () => {
                // The task can turn active before we see it in the board.
                clearIndependentReviews(this.db, repo);
                this.db.run("INSERT OR IGNORE INTO loop_busy VALUES(?)", [repo]);
              },
              onAdmission: () => {
                batchReady = true;
              },
              claimRecovery: () => {
                if (recovering || inventory.active + recoveries >= inventory.limit) return false;
                recovering = true;
                recoveries++;
                return true;
              },
              repo,
              claimReview,
              board: snapshot.board,
              tasks: p.tasks,
              rows: pulls,
              history: history.get(repo) ?? [],
              current,
              signal: abort.signal,
            });
          } catch {
            if (!abort.signal.aborted)
              this.operationError(repo, snapshot, "Error de verificación. Se volverá a intentar.");
          } finally {
            done();
            if (batchReady) this.onBatchReady?.();
          }
          if (current()) await this.afterProject?.(repo);
        });
      }
      if (
        !selectFirst &&
        !abort.signal.aborted &&
        revision === this.manualRevision &&
        Object.values(snap.automation).some((mode) => mode.enabled)
      )
        await this.automate({ ...inventory, active: inventory.active + recoveries }, abort.signal);
    } finally {
      if (this.automationAbort === abort) this.automationAbort = undefined;
    }
  }

  private async submit(repo: string, snapshot: Snapshot, item: Solution, automatic = false) {
    const { board } = snapshot;
    const order = { workspace: board.workspace, item };
    try {
      const task = await this.api.start(repo, board, item);
      // A removal during the POST invalidates the board, but the original
      // workspace still needs its receipt to prevent a duplicate submission.
      if (this.repos.includes(repo) && this.boards.get(repo) === snapshot) {
        board.tasks.unshift(task);
        recordTasks(this.db, repo, board.tasks);
        dispatched(this.db, repo);
        if (occupiesTurn(task)) this.db.run("INSERT OR IGNORE INTO loop_busy VALUES(?)", [repo]);
      }
      const active = busy(task);
      this.move(order, active ? "ACCEPTED" : "SEEN");
      this.activity?.record(repo + " · Loop · Tarea enviada a Stitch");
      return active;
    } catch (err) {
      const refused = err instanceof Refused;
      if (refused && err.status === 429) {
        this.activity?.record(repo + " · Loop · Envío aplazado por límite de Stitch");
        this.db
          .transaction(() => {
            recordStitchLimit(this.db, err);
            if (automatic)
              this.db.run(
                "DELETE FROM loop_orders WHERE workspace=? AND assessment=? AND state='UNKNOWN'",
                [board.workspace, item.id],
              );
            else
              this.move(
                order,
                this.repos.includes(repo) && this.boards.get(repo) === snapshot
                  ? "PENDING"
                  : "CANCELLED",
              );
          })
          .immediate();
        return false;
      }
      if (refused) this.move(order, "REFUSED");
      this.operationError(
        repo,
        snapshot,
        refused
          ? "Stitch rechazó la solicitud."
          : "Envío sin confirmar. Revisá la tarea en Stitch.",
      );
      return !refused;
    }
  }

  private async automate(snap: ReturnType<Loops["snapshot"]>, signal?: AbortSignal) {
    const actions: AutomaticPlan[] = [];
    const manualRevision = this.manualRevision;
    const now = Date.now();
    this.withAdvice(snap, this.githubFreshness(now), now, actions);
    // Honor explicit requests and cached decisions first. Rotate selection
    // across the live registry, including after restart.
    const priority = (plan: Plan) =>
      plan.action === "ask" && plan.question.routine?.poll
        ? 2
        : { start: 0, discard: 1, ask: 3, wait: 4 }[plan.action];
    const cursor = this.db
      .query<{ repo: string }, []>("SELECT repo FROM loop_cursor WHERE id=1")
      .get();
    const start = cursor ? this.repos.indexOf(cursor.repo) + 1 : 0;
    const rank = (r: string) =>
      (this.repos.indexOf(r) + this.repos.length - start) % this.repos.length;
    // A changing goal can invalidate a consultation on every poll. Let
    // untouched groups go first, then revisit the oldest consultation.
    const lastAsked = (p: Plan) => (p.action === "ask" ? (p.question.routine?.lastAsked ?? 0) : 0);
    actions.sort(
      (a, b) =>
        priority(a.plan) - priority(b.plan) ||
        rank(a.repo) - rank(b.repo) ||
        lastAsked(a.plan) - lastAsked(b.plan),
    );
    let active = snap.active;
    const asked = new Set<string>();
    // Count a linked open branch once, including a completed task that
    // still needs integration. Explicit orders and review collection continue.
    const room = new Map<string, number>();
    const cycle = this.automation?.cycle;
    if (cycle?.batchSize && this.metrics) {
      for (const { repo, tasks } of snap.projects) {
        // The integration size is not a project or task budget. In the shared
        // planner a held source PR cannot prevent an independent task.
        if (this.turns.planner || !cycle.writer?.(repo)) continue;
        const open = new Set(
          this.metrics
            .openPullRows(repo)
            .filter((r) => r.base === "develop")
            .map((r) => r.num),
        );
        for (const pr of this.metrics.otherOpenPRs(repo) ?? []) open.add(pr);
        const branches = new Set<number>();
        let preparing = 0;
        for (const task of tasks) {
          const linked = linkedPRs(task).filter((pr) => open.has(pr));
          for (const pr of linked) branches.add(pr);
          if (!linked.length && (busy(task) || task.state === "PENDING")) preparing++;
        }
        room.set(repo, cycle.batchSize() - branches.size - preparing);
      }
    }
    const startsByRepo = new Map<string, Solution[]>();
    for (const { repo, githubAt, plan: initial, tasks, draining } of actions) {
      if (signal?.aborted) break;
      if (initial.action === "start" && active >= snap.limit) continue;
      const poll = initial.action === "ask" && initial.question.routine?.poll;
      if (initial.action === "ask" && !poll) {
        if (asked.has(repo)) continue;
        if (asked.size && !this.turns.planner) break;
        // Routine decisions can wait for a Stitch slot. Keep metered
        // model calls behind the existing capacity gate.
        if (active >= snap.limit && !initial.question.routine) continue;
      }
      const snapshot = this.boards.get(repo);
      if (!snapshot || !this.repos.includes(repo)) continue;
      const { board } = snapshot;
      if (!poll && !this.canStart(repo)) continue;
      const done = this.turns.claim(repo, "task");
      if (!done) continue;
      try {
        const first = initial.options[0];
        const started = startsByRepo.get(repo) ?? [];

        if (
          (initial.action === "start" || (initial.action === "ask" && !poll)) &&
          started.length >= (room.get(repo) ?? Infinity)
        )
          continue;

        // Never reuse a choice evaluated before related work started.
        if (
          started.some(
            (s) =>
              overlaps(s, first) ||
              s.goals.some((g) => first.goals.includes(g)) ||
              initial.options.some((o) => titleKey(o.title) === titleKey(s.title)),
          )
        )
          continue;
        // A selection may spend the last model credit. Its verdict still
        // authorizes this one action, subject to all live policy checks.
        let evaluated = false;
        const current = () =>
          this.isAutomationFresh(
            repo,
            snapshot,
            manualRevision,
            snap.revision,
            snapshot.at,
            githubAt,
            signal,
          ) &&
          (evaluated || this.decisions!.subscription(repo) || this.budget.canSelect()) &&
          !snap.pending.some((o) => o.repo === repo);
        if (!current()) continue;
        const verifyGoals = async () => {
          const google = this.automation?.cycle?.google;
          if (!google) return current();
          const goalIds = [...new Set(initial.options.flatMap((o) => o.goals))];
          return this.verifyEach(goalIds, current, async (id) => {
            const g = await google.readGoal(repo, board, id);
            return accepting(g) && board.goals.find((i) => i.id === id)?.updated === g.updated;
          });
        };
        let plan = initial;
        if (plan.action === "ask") {
          if (!poll) {
            try {
              if (
                !(await this.verifyParallel([
                  this.verifyOptions(repo, board, plan.options, current),
                  verifyGoals(),
                ]))
              )
                continue;
            } catch (err) {
              if (this.handleVerificationFailure(repo, snapshot, err)) return;
              continue;
            }
            this.db.run("INSERT OR REPLACE INTO loop_cursor VALUES(1,?)", [repo]);
            asked.add(repo);
          }
          await this.decisions!.ask(repo, plan.question, current, signal);
          evaluated = true;
          if (!current()) continue;
          plan = this.decisions!.plan(repo, board, tasks, plan.options);
        }
        try {
          if (plan.action === "wait" || plan.action === "ask") continue;
          if (plan.action === "discard") {
            await this.dismiss(repo, board, plan, current, verifyGoals);
            continue;
          }
          if (
            plan.action !== "start" ||
            draining ||
            !this.canStart(repo) ||
            active >= snap.limit ||
            started.length >= (room.get(repo) ?? Infinity)
          )
            continue;
          // Recheck all alternatives for a delayed decision. A rejected or
          // superseded alternative changes the question the reviewer answered.
          const options = this.decisions!.subscription(repo) ? plan.options : [plan.item];
          if (
            !(await this.verifyParallel([
              verifyGoals(),
              this.verifyOptions(repo, board, options, current),
            ])) ||
            this.draining() ||
            !current()
          )
            continue;
          const { advice: _, ...item } = plan.item;
          // Automatic work never becomes a pending manual order. Reserve only
          // after rechecking the policy, capacity and current solution.
          if (
            !this.db.run("INSERT OR IGNORE INTO loop_orders VALUES(?,?,?,?,?,'UNKNOWN')", [
              repo,
              board.workspace,
              item.id,
              JSON.stringify({ ...item, automatic: plan.reason }),
              Date.now(),
            ]).changes
          )
            continue;
          started.push(item);
          startsByRepo.set(repo, started);
          if (await this.submit(repo, snapshot, item, true)) active++;
        } catch (err) {
          if (this.handleVerificationFailure(repo, snapshot, err)) return;
        }
      } finally {
        done();
      }
    }
  }

  private async verifyEach<T>(
    items: readonly T[],
    current: () => boolean,
    check: (item: T) => Promise<boolean>,
  ) {
    if (!current()) return false;
    let ok = true;
    const errors = new StitchLimitCollector(this.db);
    await mapWithConcurrency(
      items,
      verifyConcurrency,
      async (item) => {
        if (!ok || errors.hasError || !current()) {
          ok = false;
          return;
        }
        try {
          if (!(await check(item)) || !current()) ok = false;
        } catch (err) {
          errors.add(err);
        }
      },
      () => {
        if (errors.hasError || !current()) ok = false;
        return !ok || errors.hasError;
      },
    );
    errors.throwIfFailed();
    return ok && current();
  }

  private async verifyParallel(checks: readonly Promise<boolean>[]) {
    const results = await Promise.allSettled(checks);
    const errors = new StitchLimitCollector(this.db);
    errors.addSettled(results);
    errors.throwIfFailed();
    return results.every((res) => res.status === "fulfilled" && res.value);
  }

  private verifyOptions(
    repo: string,
    board: Board,
    options: Plan["options"],
    current: () => boolean,
  ) {
    return this.verifyEach(options, current, (option) => this.api.check(repo, board, option));
  }

  private async dismiss(
    repo: string,
    board: Board,
    plan: Plan,
    current: () => boolean,
    verifyGoals?: () => Promise<boolean>,
  ) {
    if (!this.api.dismiss) return;
    const first = plan.options[0];
    if (this.cycle && first.insights.some((id) => !board.etags?.get(id))) return;
    const title = first.problem || first.title;
    if (
      !(await this.verifyParallel([
        verifyGoals ? verifyGoals() : Promise.resolve(true),
        this.verifyOptions(repo, board, plan.options, current),
      ])) ||
      !current()
    )
      return;
    let stop = false;
    await mapWithConcurrency(
      first.insights,
      verifyConcurrency,
      async (insight) => {
        if (stop || !current()) {
          stop = true;
          return;
        }
        if ((this.decisions?.dismissalRetryAt(board.workspace, insight) ?? 0) > Date.now()) return;
        if (
          !this.decisions!.claimDismissal(
            repo,
            board.workspace,
            insight,
            plan.reason,
            title,
            first.goals,
          )
        )
          return;
        const release = this.decisions!.trackDismissal(board.workspace, insight);
        try {
          await this.api.dismiss!(repo, board, insight, plan.reason, "suggestion");
          this.decisions!.finishDismissal(board.workspace, insight, "SENT");
          this.dismissalErrors.get(repo)?.delete(insight);
          board.solutions = board.solutions.filter((s) => !s.insights.includes(insight));
        } catch (err) {
          stop = true;
          let state: DismissalError["state"];
          let message: string;
          if (err instanceof Refused && err.status === 429) {
            const retryAt =
              (err.receivedAt ?? Date.now()) + (err.retryAfterMs ?? DEFAULT_STITCH_BACKOFF_MS);
            this.decisions!.finishDismissal(board.workspace, insight, "RETRY", retryAt);
            state = "RETRY";
            message = "Stitch limitó los pedidos. Se volverá a verificar el descarte.";
          } else if (err instanceof Refused) {
            this.decisions!.finishDismissal(board.workspace, insight, "REFUSED");
            state = "REFUSED";
            message = "Stitch rechazó el descarte.";
          } else {
            state = "UNKNOWN";
            message = "Descarte sin confirmar. Revisá la sugerencia en Stitch.";
          }
          if (!this.repos.includes(repo) || !this.boards.has(repo)) return;
          let repoErrors = this.dismissalErrors.get(repo);
          if (!repoErrors) {
            repoErrors = new Map();
            this.dismissalErrors.set(repo, repoErrors);
          }
          repoErrors.set(insight, {
            insight,
            title,
            goals: [...first.goals],
            error: message,
            state,
            at: Date.now(),
          });
        } finally {
          release();
        }
      },
      () => stop || !current(),
    );
  }

  tick() {
    if (this.stopping) return this.running ?? Promise.resolve();
    if (!this.running)
      this.running = this.run().finally(() => {
        this.running = undefined;
        this.syncCycle++;
      });
    return this.running;
  }

  private clearPollTimer() {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  async stop() {
    this.stopping = true;
    this.clearPollTimer();
    await Promise.allSettled([this.running, this.githubSyncing]);
  }

  activeTasks(now = Date.now()) {
    // This endpoint is polled every five seconds. Avoid the full order archive and advisor.
    const orders = this.db
      .query<
        {
          repo: string;
          workspace: string;
          assessment: string;
          title: string;
          state: string;
          created: number;
        },
        []
      >(`SELECT repo, workspace, assessment, json_extract(item, '$.title') title, state, created
        FROM loop_orders WHERE state IN ('ACCEPTED', 'UNKNOWN')`)
      .all();
    const byRepo = Map.groupBy(orders, (o) => o.repo);
    const github = this.githubFreshness(now);
    return this.repos.flatMap((repo) => {
      const snapshot = this.boards.get(repo);
      const board = snapshot?.board;
      const paused = this.stopped(repo);
      const stale = !snapshot || !!snapshot.error || !recentSync(snapshot.at, now);
      const assessments = new Set<string>();
      const completed = new Map<number, string>();
      const jobs: { title: string; state: string; updated: number; stale: boolean }[] = [];
      for (const task of board?.tasks ?? []) {
        if (task.assessment) assessments.add(task.assessment);
        if (busy(task)) {
          const { title, state, updated } = task;
          jobs.push({ title, state, updated, stale });
        } else if (task.state === "COMPLETED" && task.pr && !task.ambiguousPR) {
          completed.set(task.pr, task.title);
        }
      }
      // An accepted order can be live before the first board refresh after restart.
      for (const o of byRepo.get(repo) ?? []) {
        if (board?.workspace && o.workspace !== board.workspace) continue;
        if (!assessments.has(o.assessment))
          jobs.push({ title: o.title, state: o.state, updated: o.created, stale });
      }
      // A completed Stitch task can still have a remote review of the open PR's current head.
      if (completed.size && this.metrics && this.routineEnabled(repo)) {
        for (const row of this.metrics.openPullRows(repo)) {
          const title = completed.get(row.num);
          if (title === undefined) continue;
          const review = this.pendingReview(repo, row.num, row.sha);
          const state = reviewActivity(review);
          if (!state) continue;
          jobs.push({
            title: "#" + row.num + " · " + title,
            state,
            // Task completion predates the review. Don't report it as the review start.
            updated: 0,
            stale: stale || !github.fresh.has(repo),
          });
        }
      }
      return jobs.map((job) => ({ repo, paused, ...job }));
    });
  }

  poll() {
    if (this.stopping) return;
    let again = false;
    const cycle = async () => {
      if (this.stopping) return;
      this.clearPollTimer();
      try {
        const work = () => this.tick();
        await (this.activity ? this.activity.poll("Sincronizar tareas de Loop", work) : work());
      } catch {
        console.warn("Stitch Loop sync failed");
      }
      if (this.stopping) return;
      const view = this.snapshot();
      const working =
        view.active ||
        view.projects.some(
          (p) =>
            !p.paused &&
            (p.waiting.length ||
              p.solutions.length ||
              p.tasks.some((t) => t.state === "PENDING" || (t.problem && t.pr))),
        );
      this.pollTimer = setTimeout(cycle, again ? 0 : working ? 60000 : 300000);
      again = false;
    };
    this.wake = () => {
      if (this.stopping) return;
      if (this.running) again = true;
      else void cycle();
    };
    void cycle();
  }
}
