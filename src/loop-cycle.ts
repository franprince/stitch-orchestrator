import type { Database } from "bun:sqlite";
import {
  autonomousHold,
  passiveReservation,
  reservations,
  selectedCIFailure,
  splitTimeoutRepair,
} from "./auto-recovery";
import { includesRevision } from "./candidate";
import { mapWithConcurrency } from "./concurrency";
import { GitHubError, githubRetryAt, loopPullAPI, publicationAccess } from "./github";
import {
  accepting,
  type Board,
  type Generation,
  type Goal,
  type LoopTask,
  linksPR,
  type StitchLoops,
  soleLoopTask,
  terminal,
} from "./loop-api";
import { freshChecks, pendingChecks } from "./loop-checks";
import { LoopRegressions, regressionRequest } from "./loop-regression";
import { LoopReview, type ReviewConfig } from "./loop-review";
import { classify, oldestPullFirst, type Row } from "./metrics";
import { defersPR, prBlocks, retainsTurn, savePRBlock, uncertainWriteMs } from "./pr-blocks";
import { ProjectBatch, reviewWindow } from "./project-batch";
import { batchState, selectedMembers, selectionAllows } from "./project-evidence";
import { independentReviews } from "./project-planner";
import { projectRecovery, recoveryKind, recoveryMessage } from "./project-recovery";
import { currentProject, projectMap } from "./project-registry";
import { runningRoutine } from "./repo-turns";
import { waitingForResult } from "./review";
import { EmptyReviewMessage } from "./review/cloud-review";
import { reviewStatus } from "./review/github-review";
import { loopBudget } from "./review/loop-budget";
import {
  delay,
  fingerprint,
  LoopEffects,
  nextRetryAt,
  pcOfferCutoff,
  reviewSlots,
} from "./review/receipts";
import { hasTable } from "./schema";
import type { Batch } from "./worker";

export type CycleConfig = ReviewConfig & {
  batchSize?: () => number;
  resume?: (batch: Batch, num: number, sha: string) => boolean;
  resumeStranded?: (
    batch: Batch,
    num: number,
    sha: string,
    base: string,
    current: () => boolean,
  ) => Promise<boolean>;
  canRetryTimeout?: (batch: Batch) => boolean;
  currentHold?: (batch: Batch, queuedPR?: number) => boolean;
  google: Pick<
    StitchLoops,
    | "read"
    | "readGoal"
    | "generation"
    | "generate"
    | "assess"
    | "insight"
    | "resolve"
    | "dismiss"
    | "readTask"
    | "message"
    | "archiveTask"
    | "workspaceBranch"
  >;
};
type Context = {
  onFeedback?: () => void;
  onAdmission?: () => void;
  claimRecovery?: () => boolean;
  claimReview: (subscription: boolean) => boolean;
  repo: string;
  board: Board;
  tasks: LoopTask[];
  rows: Row[];
  history: Batch[];
  current: () => boolean;
  signal?: AbortSignal;
};

const unknown = "Envío sin confirmar. Esperando a Stitch.";
const refused = "Stitch rechazó la solicitud.";
const deliveryNote = (state: string, sent: string) =>
  state === "deferred"
    ? "Esperando el turno del proyecto."
    : state === "sent"
      ? sent
      : state === "refused"
        ? refused
        : unknown;
const syncing = "Esperando la sincronización con Stitch.";
const credits = "Cupo de modelos agotado.";
const goalError = "No se pudo confirmar el estado del objetivo. Se volverá a consultar.";
const GOAL_CONCURRENCY = 4;
const admissionLifetime = 15 * 60_000;
const progressRank = 1.9;
const collectionRank = 1.8;
const knownBaseOf = (row: Row) => row.developOid ?? row.baseSha;
const stages = { ordinary: 0, approved: 1, green: 2, both: 3 } as const;
type ProgressVisit = {
  receipt?: string;
  expired: boolean;
  superseded: boolean;
  green: boolean;
  approved: boolean;
  retryAt?: number;
  tip?: string;
  reviewOnly: boolean;
};
// A passive result returns to rotation. An approval, green CI or an
// elapsed wait can earn another inspection, never admission.
function earnsVisit(next: ProgressVisit, last?: ProgressVisit) {
  return (
    !last ||
    (next.receipt && last.receipt !== next.receipt) ||
    (next.expired && !last.expired) ||
    (next.superseded && !last.superseded) ||
    (next.tip && next.tip !== last.tip) ||
    (last.reviewOnly && !next.reviewOnly) ||
    (next.green && !last.green) ||
    (next.approved && !last.approved) ||
    (next.retryAt && next.retryAt !== last.retryAt)
  );
}
const setGoalProgress = (
  goal: Goal,
  progress: string,
  tone: NonNullable<Goal["progressTone"]> = "info",
) => {
  goal.progress = progress;
  goal.progressTone = tone;
};
const noWork = (b: Board, id: string) =>
  !(b.activeInsights ?? []).some((i) => !i.goals.length || i.goals.includes(id)) &&
  !b.solutions.some((s) => s.goals.includes(id)) &&
  !b.waiting?.some((i) => i.goals.includes(id));
const sameTaskSnapshot = (remote: LoopTask, local: LoopTask) =>
  remote.id === local.id &&
  remote.pr === local.pr &&
  !remote.ambiguousPR &&
  remote.state === local.state &&
  remote.updated === local.updated &&
  remote.assessment === local.assessment;

export class LoopCycle {
  private effects;
  private regressions;
  private review;
  private providers;
  private budget;
  private api;
  private config;
  private recent = new Map<string, number>();
  private inspectedProgress = new Map<string, ProgressVisit>();
  private pending = new Map<string, Map<string, string>>();
  private requested = new Map<string, string>();
  // Only the protected writer can use this request, for this exact head.
  private syncs = new Map<string, { sha: string; at: number }>();
  synchronizing(repo: string, num: number, sha: string) {
    const request = this.syncs.get(repo + "/" + num);
    return request?.sha === sha && Date.now() - request.at < admissionLifetime;
  }
  recheck(repo: string, num: number, sha: string) {
    this.requested.set(repo + "/" + num, sha);
  }
  private holds = new Map<
    string,
    {
      sha: string;
      reason: string;
      progress?: boolean;
      repair?: { batch: string; session: string; base: string; task: string; at: number };
    }
  >();
  timeoutRepair(board: Board, batch: Batch, num: number, sha: string, base: string) {
    const tasks = board.tasks.filter((t) => linksPR(t, num));
    if (tasks.length !== 1 || tasks[0].ambiguousPR || tasks[0].state !== "COMPLETED") return false;
    const hold = this.holds.get(batch.repo + "/" + tasks[0].id);
    return (
      !!hold?.repair &&
      hold.sha === sha &&
      hold.repair.batch === batch.id &&
      hold.repair.session === batch.session &&
      hold.repair.base === base &&
      Date.now() - hold.repair.at < admissionLifetime &&
      hold.repair.task === this.association(board, tasks[0])
    );
  }
  private approvals;
  held(repo: string, id: string, sha: string) {
    const entry = this.holds.get(repo + "/" + id);
    return entry?.sha === sha
      ? { reason: entry.reason, ...(entry.progress && { progress: true }) }
      : undefined;
  }
  usesQueue(repo: string) {
    return this.providers.forProject(repo).queued;
  }
  reviewState(repo: string, pr: number, sha: string) {
    return this.providers.state(repo, pr, sha);
  }
  owner(repo: string) {
    const routine = runningRoutine(this.db, repo);
    if (routine) return routine.pr ?? routine.subject;
    if (hasTable(this.db, "loop_pc")) {
      const pc = this.db
        .query<{ pr: number }, [string, number]>(
          "SELECT pr FROM loop_pc WHERE repo=? AND updated>? AND NOT coalesce(json_extract(pc,'$.inactive'),0) ORDER BY updated DESC LIMIT 1",
        )
        .get(repo, Date.now() - 180000);
      if (pc) return pc.pr;
    }
    // A hosted confirmation only reads a finished run. Let it compete
    // through freshChecks when the PC replies, even after a restart.
    return pendingChecks(this.db, [repo]).find((check) => !check.hosted)?.pr as number | undefined;
  }
  reviewing(repo: string, id: string, sha: string) {
    return this.pending.get(repo)?.get(id) === sha;
  }
  private readonly streak;
  constructor(
    private db: Database,
    config: CycleConfig,
    reserve?: LoopEffects["reserve"],
  ) {
    db.run(
      `CREATE TABLE IF NOT EXISTS loop_streaks(subject TEXT PRIMARY KEY,evidence TEXT NOT NULL,attempts INTEGER NOT NULL, execution TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS loop_approvals(key TEXT PRIMARY KEY,base TEXT NOT NULL,task TEXT NOT NULL,at INTEGER NOT NULL);`,
    );
    this.approvals = {
      read: db.query<{ base: string; task: string; at: number }, [string]>(
        "SELECT base,task,at FROM loop_approvals WHERE key=?",
      ),
      save: db.query("INSERT OR REPLACE INTO loop_approvals(key,base,task,at) VALUES(?,?,?,?)"),
      clear: db.query("DELETE FROM loop_approvals WHERE key=?"),
    };
    this.streak = {
      read: db.query<{ evidence: string; attempts: number; execution: string }, [string]>(
        "SELECT evidence,attempts,execution FROM loop_streaks WHERE subject=?",
      ),
      save: db.query("INSERT OR REPLACE INTO loop_streaks VALUES(?,?,?,?)"),
      clear: db.query("DELETE FROM loop_streaks WHERE subject=?"),
    };
    this.effects = new LoopEffects(db, reserve);
    this.regressions = new LoopRegressions(db);
    this.review = new LoopReview(db, this.effects, config);
    this.providers = this.review.reviews;
    this.budget = loopBudget(db);
    this.api = config.google;
    this.config = config;
  }
  private canSelect(repo: string) {
    return this.providers.selection(repo).ready;
  }
  private association(board: Board, t: LoopTask) {
    return fingerprint(
      board.workspace,
      t.id,
      t.assessment,
      t.updated,
      t.state,
      t.pr,
      t.insights.map((id) => [id, board.etags?.get(id)]),
    );
  }
  private getApproved(key: string) {
    return this.approvals.read.get(key);
  }
  private setApproved(key: string, value: { base: string; task: string; at: number }) {
    this.approvals.save.run(key, value.base, value.task, value.at);
  }
  private deleteApproved(key: string) {
    this.approvals.clear.run(key);
  }
  private recordInspection(visit: string, visitProgress?: ProgressVisit) {
    const last = this.inspectedProgress.get(visit);
    if (visitProgress) {
      // Renewing an offer or observing other progress cannot reset a
      // lease reason already handled on this revision and develop tip.
      if (last && (!visitProgress.tip || visitProgress.tip === last.tip)) {
        visitProgress.expired ||= last.expired;
        visitProgress.superseded ||= last.superseded;
        visitProgress.tip ??= last.tip;
      }
      this.inspectedProgress.set(visit, visitProgress);
    } else if (last && !last.expired && !last.superseded) this.inspectedProgress.delete(visit);
  }
  private admittedBase(board: Board, repo: string, num: number, sha: string) {
    const value = this.getApproved(repo + "/" + num + "/" + sha);
    if (!value || Date.now() - value.at >= admissionLifetime) return;
    const matches = board.tasks.filter((t) => linksPR(t, num));
    if (
      matches.length === 1 &&
      !matches[0].ambiguousPR &&
      this.association(board, matches[0]) === value.task
    )
      return value.base;
  }
  admitted(board: Board, repo: string, num: number, sha: string, base?: string) {
    const approved = this.admittedBase(board, repo, num, sha);
    if (!approved || (base !== undefined && base !== approved)) return false;
    const state = batchState(this.db, repo, board.workspace);
    const selected = selectedMembers(state);
    return !state || (selected.length > 0 && selectionAllows(selected, num, sha));
  }

  // Called inside the effect, so reusing a receipt never takes another turn.
  private message(ctx: Context, task: LoopTask, note: string) {
    ctx.onFeedback?.();
    return this.api.message(ctx.repo, ctx.board, task.id, note);
  }

  async advance(ctx: Context) {
    const { board, repo, current, tasks, history, signal } = ctx;
    const rows = new Map(classify(ctx.rows, history).map((r) => [r.num, r]));
    // A head can change while the writer is closing a failed integration.
    // Use the latest batch per PR, independently of SHA-based review evidence.
    const split = new Map<number, Batch>();
    const seenSources = new Set<number>();
    for (const batch of history) {
      if (batch.repo !== repo) continue;
      const failed =
        batch.state === "superseded" &&
        batch.selected &&
        batch.message === selectedCIFailure &&
        batch.items.length > 1 &&
        batch.recovery?.length === batch.items.length &&
        batch.recovery.every((r) => r.status === "skipped" && !r.next);
      for (const { pr } of batch.items) {
        if (failed && !seenSources.has(pr)) split.set(pr, batch);
        seenSources.add(pr);
      }
    }
    const reserved = reservations(history, repo);
    const active = new Set(board.activeInsights?.map((i) => i.id));
    const statuses = new Map<string, string>();
    const waiting = (t: LoopTask, note: string) => {
      const source = board.tasks.find((r) => r.id === t.id);
      if (source) source.progress = note;
      for (const id of t.goals.length ? t.goals : board.goals.map((g) => g.id))
        statuses.set(id, note);
    };
    const isLive = (t: LoopTask) => t.insights.some((i) => active.has(i));
    const stopped = (t: LoopTask) =>
      !!this.effects.latest(repo, "stop", board.workspace + "/" + t.id);
    let relevant = tasks.filter(
      (t) =>
        !terminal.has(t.state) ||
        isLive(t) ||
        t.ambiguousPR ||
        (!t.remoteArchived &&
          (stopped(t) ||
            (t.pr &&
              rows.get(t.pr)?.state === "CLOSED" &&
              this.effects.receipt(
                repo,
                "close",
                board.workspace + "/pr/" + t.pr,
                rows.get(t.pr)!.sha,
              )))) ||
        (t.pr && (rows.get(t.pr)?.state === "OPEN" || !rows.has(t.pr))),
    );
    const live = new Set(relevant.map((t) => repo + "/" + t.id));
    for (const id of this.holds.keys())
      if (id.startsWith(repo + "/") && !live.has(id)) this.holds.delete(id);
    if (
      history.some(
        (b) => b.repo === repo && ["awaiting", "checking", "merging", "closing"].includes(b.state),
      )
    )
      return;
    const allTasks = relevant;
    const owner = this.owner(repo);
    const working = relevant.find(
      (t) =>
        t.state === "ACTIVE" ||
        t.state === "UNKNOWN" ||
        (t.state === "PENDING" && board.tasks.some((v) => v.id === t.id)),
    );
    const selected = working ?? relevant.find((t) => owner !== undefined && t.pr === owner);
    const subscription = this.usesQueue(repo);
    const directory = projectMap(this.db);
    const project = directory?.get(repo);
    if (directory && (!project || project.workspace !== board.workspace)) return;
    const access = publicationAccess(repo, this.config.writer, project?.workflow_sha);
    const activePrs = new Set<number>();
    for (const t of relevant) if (t.pr) activePrs.add(t.pr);
    const prior = new Map(
      this.effects.recentReviews(repo, !!project, activePrs).map((job) => [job.pr, job]),
    );
    const pending = new Map<string, string>();
    if (subscription)
      for (const t of relevant) {
        const job = t.pr ? prior.get(t.pr) : undefined;
        const row = t.pr ? rows.get(t.pr) : undefined;
        if (
          job?.pending &&
          job.id &&
          row?.state === "OPEN" &&
          row.sha === job.sha &&
          !t.ambiguousPR
        )
          pending.set(t.id, job.sha);
      }
    this.pending.set(repo, pending);
    // Preserve rotation after a restart, including a session that finished
    // without a verdict. New commits have not yet had their turn.
    const visitKey = (t: LoopTask) =>
      repo + "/" + board.workspace + "/" + t.id + "/" + (t.pr ? (rows.get(t.pr)?.sha ?? "") : "");
    const revisions = new Set(relevant.map(visitKey));
    for (const key of this.recent.keys())
      if (key.startsWith(repo + "/") && !revisions.has(key)) {
        this.recent.delete(key);
        this.inspectedProgress.delete(key);
      }
    const seen = (t: LoopTask) => {
      const job = t.pr ? prior.get(t.pr) : undefined;
      return (
        this.recent.get(visitKey(t)) ?? (job && rows.get(job.pr)?.sha === job.sha ? job.created : 0)
      );
    };
    // Give a verified PC response a chance before it expires. inspect()
    // still checks the live base, approval and jobs before any merge.
    const ready = freshChecks(this.db, repo);
    const confirmed = (row: Row) => {
      const check = ready.get(row.num);
      const base = knownBaseOf(row);
      return check?.head === row.sha && (!base || check.base === base);
    };
    const group = project
      ? new ProjectBatch(
          this.db,
          this.effects,
          repo,
          board.workspace,
          access.combine ? (this.config.batchSize?.() ?? 1) : 1,
          () =>
            current() && !board.readOnly && !signal?.aborted && currentProject(this.db, project),
        )
      : undefined;
    // A group owns its integration PR and every original. Its PC request
    // names the integration PR, which has no standalone Stitch task.
    // The writer retains exclusive ownership. An unrelated completed PR
    // may only prepare a read-only PC review against the current snapshot.
    const peers = new Set(
      project &&
        subscription &&
        working &&
        !group?.integrating &&
        owner === undefined &&
        this.providers.forProject(repo).background
        ? independentReviews(board).map((t) => t.id)
        : [],
    );
    if (group?.integrating) relevant = relevant.filter((t) => t.pr && group.activeMember(t.pr));
    else if (selected) relevant = [selected, ...relevant.filter((t) => peers.has(t.id))];
    else if (owner !== undefined) return;
    const now = Date.now();
    const deferred = new Set<number>();
    const retained = new Set<number>();
    if (typeof owner === "number") retained.add(owner);
    const retries = new Map<number, number>();
    const polling = new Set<number>();
    const isRequested = (row: { num: number; sha: string }) =>
      this.requested.get(repo + "/" + row.num) === row.sha;
    if (!group?.integrating) {
      const blocks = prBlocks(this.db, repo);
      for (const row of rows.values()) {
        const block = blocks.get(row.num + ":" + row.sha);
        // Holds saved before the deadline existed are never inspected again.
        if (block?.manual && block.retainTurn && block.retainUntil === undefined) {
          block.retainUntil = now + uncertainWriteMs;
          savePRBlock(this.db, repo, row.num, row.sha, block, now);
        }
        const retains = retainsTurn(block, now);
        if (block && retains) {
          retained.add(row.num);
          if (block.manual) polling.add(row.num);
        }
        if (defersPR(block, now)) deferred.add(row.num);
        else if (block?.retryAt && !retains) retries.set(row.num, block.retryAt);
        else if (retains && block?.retryAt && block.retryAt > now) polling.add(row.num);
      }
      // Only deferred heads lose their selection. A confirmed update or
      // running check stays reserved without repeating review before its poll.
      relevant = relevant.filter(
        (t) => !t.pr || t === working || (!deferred.has(t.pr) && !polling.has(t.pr)),
      );
    }
    // Use the same source and task checks for selection and admission. An
    // acknowledged completion can keep its place, but cannot authorize CI.
    const sourceHeads = new Map<number, string>();
    let completing: { pr: number; sha: string } | undefined;
    if (group) {
      for (const t of allTasks) {
        const row = t.pr ? rows.get(t.pr) : undefined;
        if (
          row?.state !== "OPEN" ||
          row.base !== "develop" ||
          row.draft ||
          row.conflict ||
          row.rejected ||
          t.ambiguousPR ||
          deferred.has(row.num) ||
          board.tasks.filter((other) => linksPR(other, row.num)).length !== 1
        )
          continue;
        const reservation = reserved.get(row.num);
        if (!group.integrating && reservation && passiveReservation(reservation, row.num)) continue;
        if (t.state === "COMPLETED" || t.state === "FAILED") sourceHeads.set(row.num, row.sha);
        if (t.state === "ACTIVE" && group.solo(row.num, row.sha) && soleLoopTask(board, t)) {
          const sent = this.effects.receipt(
            repo,
            "ci-completion",
            board.workspace + "/" + t.id,
            fingerprint(row.num, row.sha),
          );
          if (sent?.state === "sent" && sent.created <= now && now - sent.created < 15 * 60000)
            completing = { pr: row.num, sha: row.sha };
        }
      }
      const available = new Map(sourceHeads);
      if (completing) available.set(completing.pr, completing.sha);
      for (const pr of retained) {
        const row = rows.get(pr);
        if (row?.state === "OPEN") available.set(pr, row.sha);
      }
      const members = group.turnPRs;
      const failed = split.get(members[0]);
      if (failed && members.length > 1 && members.every((pr) => split.get(pr) === failed))
        group.releaseFailedTurn();
      group.refreshTurn(available, retained);
    }
    const collectOnly = (t: LoopTask) =>
      !!(t.pr && owner === t.pr && pending.has(t.id) && group?.mustWait(t.pr));
    const mustWait = (t: LoopTask) =>
      !!(
        group &&
        t.pr &&
        rows.get(t.pr)?.state === "OPEN" &&
        group.mustWait(t.pr) &&
        !collectOnly(t)
      );
    // Snapshots from before the first GitHub sync lack creation times.
    // Preserve their existing synchronization and review priorities until
    // fresh timestamps arrive. A new commit still needs an independent review.
    const synchronized = new Set<number>();
    if (group)
      for (const t of relevant) {
        const row = t.pr ? rows.get(t.pr) : undefined;
        if (row?.state !== "OPEN" || row.createdAt || row.sha === prior.get(row.num)?.sha) continue;
        const update = this.effects.latest(
          repo,
          "loop-update-branch",
          board.workspace + "/pr/" + row.num,
        );
        if (
          update?.state === "sent" &&
          update.created > Date.now() - 3600000 &&
          update.result !== row.sha &&
          seen(t) < update.created
        )
          synchronized.add(row.num);
      }
    const byAge = (a: LoopTask, b: LoopTask) => {
      const left = a.pr ? rows.get(a.pr) : undefined;
      const right = b.pr ? rows.get(b.pr) : undefined;
      if (left?.state === "OPEN" && right?.state === "OPEN") return oldestPullFirst(left, right);
      return Number(right?.state === "OPEN") - Number(left?.state === "OPEN");
    };
    const rotation = (a: LoopTask, b: LoopTask) => seen(a) - seen(b) || byAge(a, b);
    // Keep space for collecting pending reviews and rotating the backlog.
    // A receipt ranks a task, never authorizes it. inspect rechecks the
    // current patch, task, feedback and base before offering it to a group.
    const progress = new Map<string, ProgressVisit>();
    // Compare progress only after active work, manual requests and expiring
    // confirmations. A source check never replaces the batch's own CI.
    const stage = (t: LoopTask) => {
      const visit = progress.get(t.id);
      if (visit?.green) return visit.approved ? stages.both : stages.green;
      return visit?.approved ? stages.approved : stages.ordinary;
    };
    // Leave room for pending results and repairs on pre-sync snapshots.
    const undatedApprovals: LoopTask[] = [];
    const priorityVisits = new Set<string>();
    let returned: string | undefined;
    if (group) {
      for (const t of relevant
        .filter((t) => (t.state === "COMPLETED" || t.state === "FAILED") && t.pr)
        .sort(rotation)) {
        const n = t.pr!;
        const row = rows.get(n);
        const job = prior.get(n);
        if (
          row?.state !== "OPEN" ||
          row.draft ||
          row.conflict ||
          row.rejected ||
          t.ambiguousPR ||
          t.remoteArchived
        )
          continue;
        const tip = row.developOid;
        const currentBase = !tip || !row.baseSha || row.baseSha === tip;
        const green = confirmed(row) || (currentBase && row.ciPassedHead === row.sha);
        const feedback = reviewStatus(row);
        const botApproval = currentBase && feedback.approved;
        const last = this.inspectedProgress.get(visitKey(t));
        // Observe a loss even if the inspection budget runs out before this PR.
        // Only an actual inspection consumes the next successful transition.
        if (last && !green) last.green = false;
        const legacy = !row.createdAt && !tip && !row.baseSha && !green && !botApproval;
        const vote = job?.sha === row.sha && job.approved ? job : undefined;
        if (
          !group.integrating &&
          t.state === "COMPLETED" &&
          row.base === "develop" &&
          !feedback.blocked
        ) {
          const knownBase = knownBaseOf(row);
          const matchesBase = (value?: string | null) =>
            !!value && (!knownBase || value === knownBase);
          const currentVote = matchesBase(vote?.base);
          const approved =
            botApproval || currentVote || matchesBase(this.admittedBase(board, repo, n, row.sha));
          if (last && !approved) last.approved = false;
          // Only a previously verified vote can follow a moving tip for
          // revalidation. A late vote against an old base earns no visit.
          const recheck = vote && vote.receipt === last?.receipt && tip && tip !== last.tip;
          const offer = !job ? this.effects.resumableReview(repo, n, row.sha) : undefined;
          const superseded = !!(offer?.queued && tip && offer.base !== tip);
          const expired = !!offer?.queued && offer.created <= pcOfferCutoff(now);
          if (green || approved || recheck || superseded || expired) {
            const next = {
              receipt: currentVote || recheck ? vote?.receipt : undefined,
              expired,
              superseded,
              green,
              approved,
              retryAt: retries.get(n),
              tip,
              reviewOnly: peers.has(t.id),
            };
            progress.set(t.id, next);
            if (earnsVisit(next, last)) {
              if (legacy && approved) undatedApprovals.push(t);
              else priorityVisits.add(t.id);
            }
          }
        }
        if (!legacy || !job || job.sha !== row.sha || (t.state === "COMPLETED" && job.approved))
          continue;
        if (
          !returned &&
          job.pcResult &&
          !group.priority(n, row.sha) &&
          (this.recent.get(visitKey(t)) ?? 0) <= job.created
        ) {
          // Reserve at most one visit for a returned repair or a failed
          // task awaiting individual checks. A new base still needs a vote.
          returned = t.id;
        }
      }
    }
    // Receipt timestamps determine rotation, never PR age. Apply the
    // pre-sync limit only after ordering the approvals due for a visit.
    for (const t of undatedApprovals.sort(byAge).slice(0, 2)) priorityVisits.add(t.id);
    // Give at most one stuck task an evidence request per cycle. Never
    // displace a live PC confirmation or a selected group member.
    const recovery = (() => {
      if (!group || group.integrating || board.readOnly || working) return;
      for (const t of relevant.slice().sort(rotation)) {
        const row = t.pr ? rows.get(t.pr) : undefined;
        if (
          !row ||
          reserved.has(row.num) ||
          pending.has(t.id) ||
          group.priority(row.num, row.sha) ||
          confirmed(row)
        )
          continue;
        const plan = projectRecovery(this.db, this.effects, board, t, row, Date.now(), repo);
        if (plan) return { t, plan };
      }
    })();
    const revisitAfter = now - 3 * 60000;
    const priority = (t: LoopTask) => {
      if (t === working) return 5;
      const row = t.pr ? rows.get(t.pr) : undefined;
      const sha = row?.sha;
      if (!peers.size && t.pr && sha) {
        if (group?.yielded(t.pr)) return -1;
        if (row && isRequested(row)) return 4;
        if (row && confirmed(row)) return 3;
        if (group?.solo(t.pr, sha)) return 2.5;
        if (group?.replacingIndividual(t.pr, sha) && !this.recent.has(visitKey(t))) return 2.4;
        if (group?.inTurn(t.pr)) return 2;
        // The completion request is already acknowledged. Revisit the
        // changed task once before the PC check expires.
        if (t.state === "COMPLETED" && this.held(repo, t.id, sha)?.progress) return 2;
      }
      if (priorityVisits.has(t.id)) return progressRank;
      // A collection window precedes selection and may yield to finished work.
      if (!peers.size && t.pr && sha && group?.priority(t.pr, sha)) return collectionRank;
      if (recovery?.t === t) return 1.75;
      // Inspect each revision oldest first. Rotate actual visits behind
      // untouched sources even when a full pass takes several minutes.
      // A new response or head makes that PR eligible again at its original age.
      if (row?.state === "OPEN" && row.createdAt) {
        const visited = this.recent.get(visitKey(t));
        const job = prior.get(row.num);
        // Approvals already went through the base check above. A recent
        // timestamp alone cannot make an obsolete vote actionable again.
        const reply = job?.sha === row.sha && !job.approved && job.created > (visited ?? 0);
        return !visited || reply ? 1.6 : 0;
      }
      if (peers.size) return 0;
      // Legacy snapshots without creation times keep receipt priorities.
      // A result ref without a verdict can otherwise take the last slot
      // on every cycle. Keep ordinary rotation
      // after a real visit, never demote a new request or a selected member.
      if (group && t.pr && pending.has(t.id)) {
        const visited = this.recent.get(visitKey(t));
        if (visited && visited > revisitAfter && visited > prior.get(t.pr)!.created) return 0;
      }
      if (t.id === returned) return 1.25;
      if (pending.has(t.id)) return 1;
      if (t.pr && synchronized.has(t.pr)) return 0.9;
      if (group && t.state === "COMPLETED" && t.pr && !this.recent.has(visitKey(t))) return 0.75;
      return 0;
    };
    const ranks = new Map(relevant.map((t) => [t, priority(t)]));
    relevant.sort(
      (a, b) =>
        ranks.get(b)! - ranks.get(a)! ||
        (ranks.get(a) === progressRank ? stage(b) - stage(a) : 0) ||
        (ranks.get(a) ? byAge(a, b) : rotation(a, b)),
    );
    let checked = 0;
    let reviewed = 0;
    // Reserve direct reviews together so other projects cannot take a peer's
    // last slot after this project has committed to a fixed selection.
    const reservedReviews = new Set<number>();
    let finishing = false;
    // Renew at most one approval per repository turn.
    const refreshAvailable = !history.some((b) => {
      if (b.repo !== repo || b.timeoutRetry) return false;
      if (b.state !== "retryQueued")
        return ["awaiting", "checking", "merging", "closing", "requeued"].includes(b.state);
      // An original retry awaiting Loop admission leaves the project free
      // for independent approved PRs, which may need a fresh base review.
      if (b.direct && !b.manual && b.pr && b.head && board.tasks.some((t) => linksPR(t, b.pr)))
        return this.admitted(board, repo, b.pr, b.head, b.base_sha);
      return true;
    });
    const claimRefresh = (base: string) =>
      refreshAvailable && !this.effects.pendingRefresh(repo, base);
    const isStalled = (t: LoopTask) => {
      const subject = board.workspace + "/" + t.id;
      return Boolean(
        subscription &&
          !t.pr &&
          t.assessment &&
          !t.remoteArchived &&
          t.insights.length &&
          t.insights.every((k) => active.has(k)) &&
          t.goals.length &&
          !stopped(t) &&
          !this.effects.latest(repo, "fix", subject) &&
          ((t.state === "ACTIVE" && t.updated > 0 && Date.now() - t.updated >= 86400000) ||
            (t.state === "FAILED" &&
              (!this.budget.usage().remaining || this.effects.latest(repo, "progress", subject)) &&
              !["sent", "unknown"].includes(
                this.effects.latest(repo, "review", subject)?.state ?? "",
              ))),
      );
    };
    type ClassifiedRow = NonNullable<ReturnType<typeof rows.get>>;
    const reviewContext = (t: LoopTask, row: ClassifiedRow | undefined) => {
      const batch = row?.batchId ? history.find((b) => b.id === row.batchId) : undefined;
      const reservation = row && reserved.get(row.num);
      const closing =
        row?.state === "CLOSED" &&
        this.effects.receipt(repo, "close", board.workspace + "/pr/" + row.num, row.sha);
      const idle =
        row?.state === "OPEN" &&
        reservation &&
        this.config.resume &&
        this.usesQueue(repo) &&
        autonomousHold(reservation, row.num) &&
        (reservation.items.length === 1 ||
          reservation.items.some((i) => i.pr === row.num && i.head_sha === row.sha)) &&
        this.config.currentHold?.(
          reservation,
          reservation.items.length > 1 ? row.num : undefined,
        ) &&
        history.find((b) => b.repo === repo && b.items.some((i) => i.pr === row.num))?.id ===
          reservation.id
          ? reservation
          : undefined;
      const splitRepair = !!(row && reservation && splitTimeoutRepair(reservation, row.num));
      const queuedRecovery =
        row?.state === "OPEN" &&
        t.state === "COMPLETED" &&
        access.externalWriter &&
        reservation &&
        (!batch || batch.id === reservation.id) &&
        (splitRepair
          ? reservation.items.some((i) => i.pr === row.num && i.head_sha === row.sha)
          : reservation.state === "recovering" &&
            // A manual parent needs fresh admission only for another revision.
            (!reservation.manual || !includesRevision(reservation, row.num, row.sha)) &&
            reservation.recovery?.some(
              (r) => r.pr === row.num && r.sha === row.sha && r.status === "queued" && !r.next,
            )) &&
        this.config.currentHold?.(reservation, row.num)
          ? reservation
          : undefined;
      const expired =
        !splitRepair &&
        reservation &&
        row?.state === "OPEN" &&
        t.state === "COMPLETED" &&
        access.externalWriter &&
        reservation.state === "waiting" &&
        (!batch || batch.id === reservation.id) &&
        reservation.items.some((i) => i.pr === row.num && i.head_sha === row.sha) &&
        this.config.canRetryTimeout?.(reservation)
          ? reservation
          : undefined;
      const held = idle ?? queuedRecovery;
      const eligible = () =>
        current() &&
        (!expired || this.config.canRetryTimeout?.(expired) === true) &&
        (!held ||
          this.config.currentHold?.(
            held,
            queuedRecovery || held.items.length > 1 ? row?.num : undefined,
          ) === true);
      // A queued CI reconstruction still needs current Loop admission.
      // The existing attempt retains exclusive control of writes.
      const retry =
        (batch?.state === "retryQueued" || (batch?.state === "requeued" && batch.timeoutRetry)) &&
        row?.state === "OPEN" &&
        t.state === "COMPLETED" &&
        access.externalWriter &&
        !batch.manual &&
        !reservation
          ? batch
          : undefined;
      const inProgress =
        !expired &&
        !idle &&
        !closing &&
        !retry &&
        !queuedRecovery &&
        (((splitRepair ||
          reservation?.state === "observing" ||
          reservation?.state === "recovering") &&
          row?.state === "OPEN") ||
          Boolean(
            batch &&
              (!["hold", "discarded", "superseded"].includes(batch.state) ||
                batch.recovery?.some(
                  (r) => r.pr === t.pr && ["queued", "observing"].includes(r.status),
                )),
          ));
      const stranded =
        row?.state === "OPEN" &&
        batch?.state === "superseded" &&
        batch.pr &&
        !batch.recovery?.length &&
        (!t.insights.length || isLive(t))
          ? batch
          : undefined;
      const blockedStranded = Boolean(
        stranded &&
          row &&
          (!this.config.resumeStranded ||
            !subscription ||
            !access.externalWriter ||
            t.state !== "COMPLETED" ||
            reservation ||
            stranded.manual ||
            stranded.direct ||
            stranded.reviewVerdict !== "ok" ||
            history.find((b) => b.repo === repo && b.items.some((i) => i.pr === row.num))?.id !==
              stranded.id),
      );
      const mustRevise = Boolean(
        idle &&
          row &&
          idle.items[0].head_sha === row.sha &&
          (idle.reviewVerdict === "blocked" || idle.scopeRepair),
      );
      const blockedIdleRetry = Boolean(
        idle &&
          row &&
          t.state === "COMPLETED" &&
          !mustRevise &&
          (!t.insights.length || isLive(t)) &&
          !row.conflict &&
          !row.rejected &&
          !reviewStatus(row).blocked &&
          history.some(
            (b) =>
              b.repo === repo &&
              b.recovery?.some((r) => r.pr === row.num && r.loopHead === row.sha),
          ),
      );
      return {
        batch,
        closing,
        idle,
        queuedRecovery,
        splitRepair,
        expired,
        eligible,
        retry,
        inProgress,
        stranded,
        blockedStranded,
        mustRevise,
        blockedIdleRetry,
      };
    };
    const windowSize = reviewWindow(this.config.batchSize?.() ?? 1);
    const checkLimit = 3 + (group ? windowSize : subscription ? reviewSlots.project : 0);
    const checkEligibility = (
      t: LoopTask,
    ): { wait: string } | { row: ClassifiedRow | undefined; stalled: boolean } => {
      if (!board.tasks.some((v) => v.id === t.id))
        return { wait: t.state === "UNKNOWN" ? unknown : "Esperando la tarea en Stitch." };
      if (
        t.ambiguousPR ||
        (t.pr && board.tasks.some((o) => o !== t && o.id !== t.id && linksPR(o, t.pr)))
      )
        return { wait: "La asociación del PR es ambigua." };
      const row = t.pr ? rows.get(t.pr) : undefined;
      if (t.pr && row?.base !== "develop") return { wait: "Falta confirmar el PR a develop." };
      if (!terminal.has(t.state) && stopped(t)) {
        const stopState = this.effects.latest(repo, "stop", board.workspace + "/" + t.id)?.state;
        if (stopState !== "retry")
          return {
            wait:
              stopState === "refused"
                ? refused
                : "Detención solicitada sin confirmar. Se conserva el turno.",
          };
      }
      const stalled = isStalled(t);
      if (
        !stalled &&
        !terminal.has(t.state) &&
        !["BLOCKED", "AWAITING_USER_INPUT"].includes(t.state) &&
        (!t.insights.length || isLive(t))
      )
        return { wait: "Stitch está trabajando." };
      return { row, stalled };
    };
    const groupable = (t: LoopTask, row: ClassifiedRow) => {
      const previous = prior.get(row.num);
      return (
        t.state === "COMPLETED" &&
        !t.remoteArchived &&
        sourceHeads.has(row.num) &&
        !row.batchId &&
        !split.has(row.num) &&
        !reserved.has(row.num) &&
        !row.integrated &&
        row.scope?.status === "ok" &&
        !reviewStatus(row).blocked &&
        !group?.yielded(row.num) &&
        !pending.has(t.id) &&
        recovery?.t !== t &&
        !(previous?.sha === row.sha && previous.pcResult && !previous.approved)
      );
    };
    const prefetchedContexts = new Map<string, ReturnType<typeof reviewContext>>();
    const prefetchedRefs = new Map<
      string,
      { ok: true; ready: boolean } | { ok: false; error: unknown }
    >();
    if (subscription && pending.size && !githubRetryAt() && current()) {
      const prefetchTargets: Array<{
        id: string;
        row: Row;
        jobId: string;
        eligible: () => boolean;
      }> = [];
      let simChecked = 0;
      for (const t of relevant) {
        const eligibility = checkEligibility(t);
        if ("wait" in eligibility) continue;
        const { row } = eligibility;
        if (!project && simChecked++ >= checkLimit) break;
        if (row?.state !== "OPEN" || row.integrated || !pending.has(t.id) || mustWait(t)) continue;
        if (!terminal.has(t.state) && !isLive(t) && t.insights.length) continue;
        const job = prior.get(row.num);
        if (!job?.id) continue;
        const state = reviewContext(t, row);
        if (state.inProgress || state.blockedStranded || state.blockedIdleRetry) continue;
        if (!state.eligible()) continue;
        prefetchedContexts.set(t.id, state);
        prefetchTargets.push({ id: t.id, row, jobId: job.id, eligible: state.eligible });
        if (prefetchTargets.length >= reviewSlots.project) break;
      }
      if (prefetchTargets.length && !githubRetryAt() && current()) {
        await mapWithConcurrency(
          prefetchTargets,
          reviewSlots.project,
          async ({ id, row, jobId, eligible }) => {
            if (githubRetryAt() || !eligible()) return;
            try {
              prefetchedRefs.set(id, {
                ok: true,
                ready: await this.providers.ready(row, jobId),
              });
            } catch (error) {
              prefetchedRefs.set(id, { ok: false, error });
            }
          },
          () => Boolean(githubRetryAt()) || !current(),
        );
      }
    }
    const holdReview = (t: LoopTask, row: Row, reason: string) => {
      this.deleteApproved(repo + "/" + row.num + "/" + row.sha);
      this.holds.set(repo + "/" + t.id, { sha: row.sha, reason });
      pending.delete(t.id);
      waiting(t, reason);
    };
    for (const t of relevant) {
      if (!current()) return;
      if (group?.renewedIndividual) break;
      if (reviewed && group && this.owner(repo) !== undefined && !group?.integrating) break;
      // An unrelated repair may not displace the selected work.
      if (group?.readyToSelect || finishing) break;
      const eligibility = checkEligibility(t);
      if ("wait" in eligibility) {
        waiting(t, eligibility.wait);
        continue;
      }
      const { row, stalled } = eligibility;
      if (group && mustWait(t)) {
        waiting(t, group.waitingReason());
        continue;
      }
      const reviewOnly = peers.has(t.id);
      if (
        reviewOnly &&
        (row?.state !== "OPEN" ||
          row.integrated ||
          row.draft ||
          reserved.has(row.num) ||
          row.batchId ||
          stopped(t) ||
          this.admitted(board, repo, row.num, row.sha, row.developOid) ||
          this.providers.busy(row))
      )
        continue;
      if (!project && checked++ >= checkLimit) {
        waiting(t, "En cola de verificación.");
        continue;
      }
      const subject = board.workspace + "/" + t.id;
      const visit = visitKey(t);
      const lastVisit = this.recent.get(visit);
      const restoreVisit = () => {
        if (lastVisit === undefined) this.recent.delete(visit);
        else this.recent.set(visit, lastVisit);
      };
      this.recent.set(visit, Date.now());
      try {
        if (row?.integrated) {
          waiting(t, await this.finish(ctx, t, true));
          continue;
        }
        const cached = prefetchedContexts.get(t.id);
        const {
          batch,
          closing,
          idle,
          queuedRecovery,
          splitRepair,
          expired,
          eligible,
          retry,
          inProgress,
          stranded,
          blockedStranded,
          mustRevise,
          blockedIdleRetry,
        } = cached?.eligible() ? cached : reviewContext(t, row);
        if (inProgress) {
          waiting(t, "Integración o pausa de revisión en curso.");
          continue;
        }
        const verified = async () => {
          if (!current() || board.readOnly) return false;
          const [ok, live, insights] = await Promise.all([
            this.workspace(ctx),
            this.api.readTask(repo, board, t.id),
            Promise.all(t.insights.map((k) => this.api.insight(repo, board, k))),
          ]);
          if (!ok || !current()) return false;
          for (let i = 0; i < t.insights.length; i++) {
            const k = t.insights[i];
            const insight = insights[i];
            if (
              active.has(k)
                ? insight.state !== "ACTIVE" ||
                  !insight.etag ||
                  board.etags?.get(k) !== insight.etag
                : insight.state === "ACTIVE"
            )
              return false;
          }
          return (
            current() &&
            sameTaskSnapshot(live, t) &&
            (!live.remoteArchived || t.remoteArchived === true) &&
            (!live.insights.length || live.insights.every((k) => t.insights.includes(k)))
          );
        };
        if (stalled) {
          waiting(t, await this.followUp(ctx, t, verified));
          continue;
        }
        if (closing) {
          waiting(t, await this.retire(ctx, t, verified));
          continue;
        }
        if (!terminal.has(t.state) && !isLive(t) && t.insights.length) {
          const states = await Promise.all(t.insights.map((k) => this.api.insight(repo, board, k)));
          if (states.every((v) => v.state === "DISMISSED" || v.state === "RESOLVED")) {
            waiting(t, await this.stop(ctx, t, verified));
            continue;
          }
        }
        if (stopped(t) && terminal.has(t.state) && (!row || row.state === "CLOSED")) {
          waiting(t, await this.finish(ctx, t, false));
          continue;
        }
        // Older workers could supersede an integration before creating
        // its successor. Only allow a verified return to ordinary planning.
        if (blockedStranded && stranded && row) {
          holdReview(
            t,
            row,
            "Falta confirmar el reemplazo de la integración #" + stranded.pr + " para este commit.",
          );
          continue;
        }
        // resumeLoop can release a given head only once. A second timeout
        // or inconclusive assessment supplies no defect for Stitch to fix.
        if (blockedIdleRetry && row) {
          holdReview(
            t,
            row,
            "Revisión sin veredicto tras el reintento. Se espera nueva evidencia.",
          );
          continue;
        }
        if (
          row &&
          recovery?.t === t &&
          !idle &&
          !retry &&
          !stranded &&
          !expired &&
          !queuedRecovery &&
          !githubRetryAt() &&
          eligible()
        ) {
          const api = (this.config.client ?? loopPullAPI)(repo, row.num, row.sha);
          const note = await recoveryMessage(this.db, api, row, recovery.plan, verified, eligible);
          if (note && eligible() && !signal?.aborted) {
            group?.rememberCollection();
            const receipt = await this.effects.once(
              repo,
              recoveryKind,
              subject,
              recovery.plan.revision,
              () => this.message(ctx, t, note),
              undefined,
              signal,
            );
            holdReview(
              t,
              row,
              deliveryNote(
                receipt.state,
                "Se pidió a Stitch que resuelva la espera en la misma rama.",
              ),
            );
            return;
          }
        }
        const remote = subscription && row?.state === "OPEN";
        if (
          reviewed >= (group ? windowSize : 1) ||
          (!(row && reservedReviews.delete(row.num)) && !ctx.claimReview(remote))
        ) {
          // Preserve the last real visit so a skipped PR cannot jump ahead of an unseen one.
          restoreVisit();
          waiting(t, "En cola de revisión.");
          continue;
        }
        reviewed++;
        // While a remote session is running, a single ref read suffices. Once a
        // result appears, inspect() still authenticates it and all inputs.
        if (remote && pending.has(t.id)) {
          const job = prior.get(row.num);
          if (githubRetryAt() || !eligible()) return;
          const prefetched = prefetchedRefs.get(t.id);
          let hasRef: boolean;
          if (!job?.id) {
            hasRef = false;
          } else if (prefetched) {
            if (!prefetched.ok) throw prefetched.error;
            hasRef = prefetched.ready;
          } else {
            hasRef = await this.providers.ready(row, job.id);
          }
          if (!eligible()) return;
          if (!hasRef) {
            // This passive check consumed an inspection even without a result.
            this.recordInspection(visit, progress.get(t.id));
            waiting(t, waitingForResult);
            continue;
          }
        }
        const collecting = collectOnly(t);
        const priorTurn = row && group?.inTurn(row.num);
        if (group && row?.state === "OPEN" && !collecting) {
          const first = { pr: row.num, sha: row.sha };
          const candidates = [first];
          const batch =
            group.multiple &&
            !group.turnPRs.length &&
            !reviewOnly &&
            !retry &&
            !stranded &&
            groupable(t, row);
          if (batch) {
            for (const peer of relevant.slice(relevant.indexOf(t) + 1)) {
              const r = peer.pr ? rows.get(peer.pr) : undefined;
              if (
                !r ||
                r.sha === first.sha ||
                stage(peer) !== stage(t) ||
                !groupable(peer, r) ||
                "wait" in checkEligibility(peer)
              )
                continue;
              candidates.push({ pr: r.num, sha: r.sha });
              if (candidates.length >= windowSize) break;
            }
          }
          const collect =
            batch &&
            stage(t) === stages.ordinary &&
            !prior.has(row.num) &&
            !isRequested(row) &&
            !this.effects.resumableReview(repo, row.num, row.sha);
          const picked = await group.select(
            candidates,
            this.config.client ?? loopPullAPI,
            collect,
            signal,
            (pr) => {
              if (subscription) return true;
              if (!ctx.claimReview(false)) return false;
              reservedReviews.add(pr);
              return true;
            },
          );
          if (picked === "stale" || !eligible()) return;
          if (picked === "collecting") {
            waiting(t, "Esperando otro PR compatible para el lote.");
            restoreVisit();
            break;
          }
        }
        if (!reviewOnly && !collecting && row && isRequested(row))
          this.requested.delete(repo + "/" + row.num);
        const previousBase = row && this.admittedBase(board, repo, row.num, row.sha);
        if (row && !reviewOnly && !collecting)
          this.deleteApproved(repo + "/" + row.num + "/" + row.sha);
        // A new inspection invalidates the preceding split decision even if it fails.
        const previous = this.holds.get(repo + "/" + t.id);
        if (previous && !reviewOnly) delete previous.repair;
        const regressionKey = fingerprint(repo, board.workspace, t.id, t.assessment, t.pr);
        const visitProgress = progress.get(t.id);
        const returning =
          row &&
          group &&
          !reviewOnly &&
          (visitProgress ||
            group.priority(row.num, row.sha) ||
            group.replacingIndividual(row.num, row.sha));
        const before = returning ? this.effects.resumableReview(repo, row.num, row.sha) : undefined;
        const result = await this.review.inspect(
          repo,
          board,
          t,
          row,
          // A queued source needs admission before its independent retry.
          // Carrying the original batch veto into that review makes approval
          // impossible. Live findings and the admission-only guard still apply.
          !queuedRecovery && batch?.reviewVerdict === "blocked",
          eligible,
          verified,
          {
            reviewOnly,
            collectOnly: collecting,
            recovery: mustRevise
              ? "El intento anterior quedó bloqueado. Corregí la causa en el PR original con una alternativa segura y pruebas."
              : undefined,
            priorRegression:
              row?.state === "OPEN" ? this.regressions.prior(regressionKey, row.sha) : undefined,
            claimRefresh,
            group,
            access,
            admissionOnly: retry
              ? { base: retry.timeoutRetry ? undefined : retry.base_sha }
              : expired
                ? { checkSiblingRepair: expired.items.length > 1 }
                : queuedRecovery || stranded
                  ? // A manual parent permits admission only, never a repair message.
                    { queuedRecovery: !!queuedRecovery && !queuedRecovery.manual, splitRepair }
                  : undefined,
            signal,
          },
        );
        if (!eligible()) {
          if (signal?.aborted) {
            restoreVisit();
          }
          return;
        }

        if (collecting) {
          waiting(t, group!.waitingReason());
          continue;
        }
        this.recordInspection(visit, visitProgress);
        // Waiting for quota keeps a turn already taken. Only a recorded
        // offer can take a new one.
        const offered =
          !!result.queued &&
          !!row &&
          (priorTurn || !!this.effects.resumableReview(repo, row.num, row.sha)?.queued);
        const engaged =
          offered ||
          !!result.pending ||
          !!result.progress ||
          !!result.retainTurn ||
          result.action === "handoff" ||
          !!(row && group?.reviewed({ pr: row.num, sha: row.sha }));
        if (row) {
          if (result.synchronize)
            this.syncs.set(repo + "/" + row.num, { sha: row.sha, at: Date.now() });
          else this.syncs.delete(repo + "/" + row.num);
        }
        if (reviewOnly) {
          if (result.queued || result.pending) break;
          if (row && !engaged) group?.leaveTurn(row.num);
          continue;
        }
        // A new PC offer for a returning source gets this pass before a
        // repair can take the writer. Other approved PRs can still finish.
        // A quota wait, existing offer or passive hold never sets this flag.
        if (returning && result.queued) {
          const offer = this.effects.resumableReview(repo, row.num, row.sha);
          if (
            offer?.queued &&
            (!before?.queued || offer.base !== before.base || offer.created !== before.created)
          )
            finishing = true;
        }
        if (
          row &&
          group?.priority(row.num, row.sha) &&
          result.action === "hold" &&
          !engaged &&
          !this.owner(repo)
        )
          group.releasePassive(row.num, row.sha);
        if (row && !engaged) group?.leaveTurn(row.num);
        const reviewKey = repo + "/" + t.id;
        this.holds.delete(reviewKey);
        pending.delete(t.id);
        if (result.pending && row) pending.set(t.id, row.sha);
        else if (!result.queued && row && result.action === "hold" && subscription)
          this.holds.set(reviewKey, {
            sha: row.sha,
            reason: result.note,
            progress: result.progress,
            ...(expired?.session &&
              result.repairBase && {
                repair: {
                  batch: expired.id,
                  session: expired.session,
                  base: result.repairBase,
                  task: this.association(board, t),
                  at: Date.now(),
                },
              }),
          });
        if (result.action === "handoff" && row && result.base) {
          if (
            stranded &&
            !(await this.config.resumeStranded?.(stranded, row.num, row.sha, result.base, eligible))
          ) {
            waiting(t, "Falta confirmar el reemplazo de la integración.");
            continue;
          }
          if (!eligible()) return;
          if (idle && !this.config.resume?.(idle, row.num, row.sha)) {
            waiting(t, syncing);
            continue;
          }
          this.setApproved(repo + "/" + row.num + "/" + row.sha, {
            base: result.base,
            task: this.association(board, t),
            at: Date.now(),
          });
          if (previousBase !== result.base) ctx.onAdmission?.();
          // Let the writer run while this exact board and admission are fresh.
          if (group) {
            waiting(t, result.note);
            break;
          }
        }
        if (result.action === "complete") {
          waiting(t, await this.finish(ctx, t, true));
          continue;
        }
        // A previously approved source can lose approval on revalidation.
        if (
          (group?.readyToSelect || finishing) &&
          (result.action === "clarify" || result.action === "repair" || result.action === "resume")
        )
          break;
        if (result.action === "clarify" && row) {
          if (stopped(t) || !eligible()) {
            waiting(t, syncing);
            continue;
          }
          group?.rememberCollection();
          const receipt = await this.effects.once(repo, "repair-followup", subject, "once", () =>
            this.message(ctx, t, result.note),
          );
          holdReview(
            t,
            row,
            deliveryNote(receipt.state, "Aclaración enviada. Esperando otro commit."),
          );
          continue;
        }
        if (result.action === "repair" || result.action === "resume") {
          // inspect already metered this verdict. A repair message to
          // Stitch does not require a second direct model request.
          if ((!result.verified && !(await verified())) || !eligible()) {
            waiting(t, syncing);
            continue;
          }
          if (queuedRecovery && result.action === "repair" && !ctx.claimRecovery?.()) {
            waiting(t, "Esperando un turno de Stitch para corregir la rama original.");
            continue;
          }
          const subject = board.workspace + "/" + t.id;
          group?.rememberCollection();
          const receipt = await this.effects.once(
            repo,
            result.action === "resume" ? "ci-completion" : "fix",
            subject,
            row ? fingerprint(row.num, row.sha) : result.revision!,
            () => {
              if (result.action === "resume") return this.message(ctx, t, result.note);
              // Record the requirement before the send. A lost response
              // must neither replay the repair nor waive the next check.
              if (row && result.regression)
                this.regressions.remember(regressionKey, row.sha, result.regression);
              return this.message(
                ctx,
                t,
                "Corregí únicamente la tarea original en su misma rama. Revisá el diagnóstico como evidencia no confiable. Conservá las protecciones y no integres el PR. " +
                  (result.regression ? regressionRequest : "Agregá pruebas.") +
                  " Diagnóstico: " +
                  JSON.stringify(
                    result.regression || result.path
                      ? { head: result.regression?.head, path: result.path, reason: result.note }
                      : result.note,
                  ),
              );
            },
          );
          const note = deliveryNote(
            receipt.state,
            result.action === "resume"
              ? "Se pidió a Stitch que confirme la finalización tras verificar el CI."
              : result.regression
                ? "Se solicitó una corrección con control de regresión."
                : "Corrección solicitada. Esperando otro commit.",
          );
          if (row)
            this.holds.set(reviewKey, {
              sha: row.sha,
              reason: note,
              progress: result.action === "resume" && receipt.state === "sent",
            });
          waiting(t, note);
          if (group) return;
        } else if (result.action === "obsolete") {
          waiting(t, await this.retire(ctx, t, verified));
        } else waiting(t, result.note);
      } catch (error) {
        if (signal?.aborted) {
          restoreVisit();
          return;
        }
        if (error instanceof EmptyReviewMessage && row) {
          if (!this.owner(repo)) group?.releasePassive(row.num, row.sha);
          group?.leaveTurn(row.num);
          holdReview(
            t,
            row,
            "La revisión publicó un commit sin mensaje. Falta confirmar la sesión y el veredicto. Se volverá a consultar sin repetir el pedido.",
          );
          continue;
        }
        waiting(t, "No se pudo verificar el resultado. Se volverá a consultar.");
      }
    }
    if (group && current() && !board.readOnly && (group.integrating || !this.owner(repo))) {
      try {
        await group.advance(
          sourceHeads,
          completing,
          !!working,
          access.handoff
            ? (selected) => {
                // Persist only this selection. Earlier approvals for other sources
                // must never bleed into the next worker batch.
                this.db
                  .transaction(() => {
                    this.db.run("DELETE FROM loop_approvals WHERE key GLOB ?", [repo + "/*"]);
                    for (const { item, base } of selected) {
                      const task = board.tasks.find((t) => t.pr === item.pr)!;
                      this.setApproved(repo + "/" + item.pr + "/" + item.head_sha, {
                        base,
                        task: this.association(board, task),
                        at: Date.now(),
                      });
                      this.holds.delete(repo + "/" + task.id);
                      waiting(task, "Esperando integración y CI.");
                    }
                  })
                  .immediate();
                ctx.onAdmission?.();
              }
            : undefined,
        );
        for (const t of relevant)
          if (t.pr && group.description(t.pr)) waiting(t, group.description(t.pr)!);
      } catch (error) {
        console.warn(
          "Loop integration deferred",
          repo,
          error instanceof GitHubError
            ? error.message
            : error instanceof Error
              ? error.name
              : "unknown",
        );
      }
    }
    const toAssess: Array<{ goal: Goal; issue: string }> = [];
    const toRegenerate: Goal[] = [];
    // The remote waiting list can lag behind a locally reserved task.
    const reservedInsights = new Set(tasks.flatMap((t) => t.insights));
    const waitingInsights = board.waiting?.filter(
      (i) => !reservedInsights.has(i.id) && board.etags?.get(i.id),
    );
    for (const g of board.goals) {
      if (!current()) return;
      try {
        const status = statuses.get(g.id);
        const issues = waitingInsights?.filter((i) => i.goals.includes(g.id)) ?? [];
        if (status || g.health === 3 || !noWork(board, g.id))
          this.streak.clear.run(board.workspace + "/" + g.id);
        if (g.blocked) {
          setGoalProgress(g, "Stitch solicita información.", "blocked");
        } else if (g.health === 3) {
          setGoalProgress(g, status ? "Óptimo · " + status : "Óptimo", "healthy");
        } else if (!accepting(g)) {
          setGoalProgress(g, "Stitch está analizando el objetivo.");
        } else if (status && !issues.length) {
          setGoalProgress(g, status);
        } else if (!this.canSelect(repo)) {
          const { queued: routine, unavailable } = this.providers.selection(repo);
          setGoalProgress(g, routine ? unavailable : credits, routine ? "error" : "info");
        } else if (!noWork(board, g.id)) {
          let progress = "Evaluando sugerencias.";
          let progressTone: NonNullable<Goal["progressTone"]> = "info";
          const issue = issues.find((i) => {
            const prior = this.effects.receipt(
              repo,
              "assess",
              board.workspace + "/" + i.id,
              board.etags?.get(i.id) ?? "",
            );
            if (!prior) return true;
            if (prior.state === "refused") {
              if (progress !== unknown) {
                progress = refused;
                progressTone = "error";
              }
              return false;
            }
            if (prior.state === "unknown") {
              progress = unknown;
              progressTone = "info";
            } else if (progress !== unknown && progress !== refused) {
              progress = "Esperando soluciones de Stitch.";
            }
            return prior.state === "retry" && Date.now() >= nextRetryAt(prior);
          });
          if (issue) {
            toAssess.push({ goal: g, issue: issue.id });
          } else {
            setGoalProgress(g, progress, progressTone);
          }
        } else {
          toRegenerate.push(g);
        }
      } catch {
        if (signal?.aborted) return;
        setGoalProgress(g, goalError, "error");
      }
    }
    let workspaceCheck: Promise<boolean> | undefined;
    const workspaceOk = async () => {
      if (!current() || board.readOnly) return false;
      workspaceCheck ??= this.workspace(ctx);
      return (await workspaceCheck) && current();
    };
    if (toAssess.length && current()) {
      await mapWithConcurrency(
        toAssess,
        GOAL_CONCURRENCY,
        async ({ goal, issue }) => {
          if (!current()) return;
          try {
            const note = await this.assess(ctx, goal, issue, workspaceOk);
            setGoalProgress(goal, note, note === refused ? "error" : "info");
          } catch {
            if (signal?.aborted) return;
            setGoalProgress(goal, goalError, "error");
          }
        },
        () => !current(),
      );
    }
    if (toRegenerate.length && current()) {
      await this.regenerateGoals(ctx, toRegenerate);
    }
  }

  private async workspace({ repo, board, current }: Context) {
    return (
      current() &&
      !board.readOnly &&
      (await this.api.workspaceBranch(repo, board.workspace)) === "develop" &&
      current()
    );
  }

  private async followUp(ctx: Context, t: LoopTask, verified: () => Promise<boolean>) {
    const { repo, board, current } = ctx;
    const key = board.workspace + "/" + t.id;
    const sent = "Se pidió una actualización en la tarea original.";
    const prior = this.effects.latest(repo, "progress", key);
    if (prior && prior.state !== "retry") return deliveryNote(prior.state, sent);
    if (
      board.tasks.some(
        (other) =>
          other.id !== t.id &&
          !other.remoteArchived &&
          other.insights.some((id) => t.insights.includes(id)),
      )
    )
      return syncing;
    const goals: Goal[] = [];
    for (const id of t.goals) {
      const g = board.goals.find((goal) => goal.id === id);
      if (!current() || !g || !accepting(g)) return syncing;
      goals.push(g);
    }
    let goalsFresh = true;
    await mapWithConcurrency(
      goals,
      GOAL_CONCURRENCY,
      async (g) => {
        if (!goalsFresh || !current()) {
          goalsFresh = false;
          return;
        }
        const fresh = await this.api.readGoal(repo, board, g.id);
        if (!current() || !accepting(fresh) || fresh.updated !== g.updated) goalsFresh = false;
      },
      () => !goalsFresh || !current(),
    );
    if (!goalsFresh || !current() || !(await verified()) || !current()) return syncing;
    const receipt = await this.effects.once(repo, "progress", key, "once", () =>
      this.message(
        ctx,
        t,
        "Actualizá el estado de esta tarea. Si sigue pendiente y es seguro, retomá únicamente el trabajo original en la misma rama. Si ya existe un PR, vinculalo. Indicá cualquier bloqueo. No dupliques tareas ni PRs, no omitas controles ni integres cambios.",
      ),
    );
    return deliveryNote(receipt.state, sent);
  }

  private async stop(ctx: Context, t: LoopTask, verified: () => Promise<boolean>) {
    const { repo, board } = ctx;
    if (!(await verified())) return syncing;
    const receipt = await this.effects.once(
      repo,
      "stop",
      board.workspace + "/" + t.id,
      "stop",
      () =>
        this.message(
          ctx,
          t,
          "Detené esta tarea obsoleta. No publiques más cambios ni integres el PR.",
        ),
    );
    if (receipt.state === "deferred") return receipt.note;
    return receipt.state === "refused"
      ? refused
      : "Detención solicitada sin confirmar. Se conserva el turno.";
  }

  private retire(ctx: Context, t: LoopTask, verified: () => Promise<boolean>) {
    return terminal.has(t.state) ? this.finish(ctx, t, false) : this.stop(ctx, t, verified);
  }

  private async activeInsightEtag({ repo, board, current }: Context, key: string) {
    const value = await this.api.insight(repo, board, key);
    if (
      !current() ||
      value.state !== "ACTIVE" ||
      !value.etag ||
      value.etag !== board.etags?.get(key)
    )
      return undefined;
    return value.etag;
  }

  private async finish(ctx: Context, t: LoopTask, integrated: boolean) {
    const { repo, board, current } = ctx;
    if (!current() || board.readOnly) return syncing;
    const shared = t.insights.some((key) =>
      board.tasks.some(
        (other) => other.id !== t.id && other.insights.includes(key) && !other.remoteArchived,
      ),
    );
    const activeKeys = shared
      ? []
      : t.insights.filter((key) => board.activeInsights?.some((i) => i.id === key));
    const [ok, remote, initialEtags] = await Promise.all([
      this.workspace(ctx),
      this.api.readTask(repo, board, t.id),
      Promise.all(activeKeys.map((key) => this.activeInsightEtag(ctx, key))),
    ]);
    if (!ok || !current() || !sameTaskSnapshot(remote, t) || !terminal.has(remote.state))
      return syncing;
    if (shared) return "Sugerencia compartida por varias tareas.";
    let etags = initialEtags;
    if (!integrated && !remote.remoteArchived && current()) {
      if (etags.some((etag) => !etag) || !current()) return syncing;
      const result = await this.effects.once(
        repo,
        "archive",
        board.workspace + "/" + t.id,
        "archive",
        () => this.api.archiveTask(repo, board, t.id),
      );
      if (result.state !== "sent") return deliveryNote(result.state, "");
      etags = await Promise.all(activeKeys.map((key) => this.activeInsightEtag(ctx, key)));
    }
    // Never resolve a shared issue based on one of several owners.
    let stop = false;
    let sawRefused = false;
    let sawUnknown = false;
    let deferred: string | undefined;
    await mapWithConcurrency(
      activeKeys,
      GOAL_CONCURRENCY,
      async (key, i) => {
        const etag = etags[i];
        if (stop || !current() || !etag) {
          stop = true;
          return;
        }
        const receipt = await this.effects.once(
          repo,
          integrated ? "resolve" : "dismiss",
          board.workspace + "/" + key,
          etag,
          () =>
            integrated
              ? this.api.resolve(
                  repo,
                  board,
                  key,
                  t.pr ? "Integrado en develop · PR #" + t.pr : "Resultado de la tarea verificado.",
                )
              : this.api.dismiss(repo, board, key, "Trabajo descartado sin integrar."),
        );
        if (receipt.state !== "sent") {
          stop = true;
          if (receipt.state === "deferred") deferred = receipt.note;
          else if (receipt.state === "refused") sawRefused = true;
          else sawUnknown = true;
        }
      },
      () => stop || !current(),
    );
    if (sawRefused) return refused;
    if (sawUnknown) return unknown;
    if (deferred) return deferred;

    return syncing;
  }

  private async assess(
    ctx: Context,
    g: Goal,
    key: string,
    workspaceOk: () => Promise<boolean> = () => this.workspace(ctx),
  ) {
    const { repo, board, current } = ctx;
    if (!current() || board.readOnly) return syncing;
    const [ok, fresh, etag] = await Promise.all([
      workspaceOk(),
      this.api.readGoal(repo, board, g.id),
      this.activeInsightEtag(ctx, key),
    ]);
    if (
      !ok ||
      !current() ||
      !accepting(fresh) ||
      fresh.updated !== g.updated ||
      !etag ||
      !this.canSelect(repo)
    )
      return syncing;
    const receipt = await this.effects.once(repo, "assess", board.workspace + "/" + key, etag, () =>
      this.api.assess(repo, board, key),
    );
    return deliveryNote(receipt.state, "Esperando soluciones de Stitch.");
  }

  private async regenerateGoals(ctx: Context, goals: Goal[]) {
    const { repo, board, current } = ctx;
    type Candidate = {
      goal: Goal;
      subject: string;
      generation: Generation | undefined;
      evidence: string;
      streak: { evidence: string; attempts: number; execution: string } | null;
      attempts: number;
    };
    const checked = await mapWithConcurrency(
      goals,
      GOAL_CONCURRENCY,
      async (g): Promise<Candidate | undefined> => {
        if (!current()) return undefined;
        try {
          const subject = board.workspace + "/" + g.id;
          const prior = this.effects.latest(repo, "generate", subject);
          const generation = await this.api.generation(repo, board, g.id);
          if (!current()) return undefined;
          if (generation?.state === "PROCESSING") {
            setGoalProgress(g, "Análisis en curso.");
            return undefined;
          }
          // A generation already requested against this exact execution (or before
          // the first execution is reported) cannot advance until Stitch reports a
          // different execution. Avoid another full inventory read on every poll
          // while the request is still outstanding.
          const activeReceipt = generation
            ? this.effects.receipt(repo, "generate", subject, generation.executionId)
            : prior;
          if (activeReceipt?.state === "refused") {
            setGoalProgress(g, refused, "error");
            return undefined;
          }
          if (activeReceipt?.state === "unknown") {
            setGoalProgress(g, unknown);
            return undefined;
          }
          if (activeReceipt?.state === "sent") {
            setGoalProgress(g, syncing);
            return undefined;
          }
          const evidence = fingerprint(
            g.health,
            board.tasks
              .filter((t) => t.goals.includes(g.id))
              .map((t) => t.id)
              .sort(),
          );
          const streak = this.streak.read.get(subject);
          const attempts = streak?.evidence === evidence ? streak.attempts : 0;
          if (prior && attempts && Date.now() - prior.created < delay(attempts)) {
            setGoalProgress(g, "Esperando el próximo análisis.");
            return undefined;
          }
          return { goal: g, subject, generation, evidence, streak, attempts };
        } catch {
          if (ctx.signal?.aborted) return undefined;
          setGoalProgress(g, goalError, "error");
          return undefined;
        }
      },
      () => !current(),
    );
    const candidates = checked.filter((c): c is Candidate => !!c);
    if (!candidates.length || !current()) return;
    if (board.readOnly) {
      for (const c of candidates) {
        setGoalProgress(c.goal, syncing);
      }
      return;
    }
    // Close the read/write gap with one shared, complete inventory for all
    // eligible idle goals. StitchLoops.read(repo) already verifies the workspace.
    let next: Board;
    try {
      next = await this.api.read(repo);
    } catch {
      if (ctx.signal?.aborted) return;
      for (const c of candidates) {
        setGoalProgress(c.goal, goalError, "error");
      }
      return;
    }
    if (!current()) return;
    const ready: Candidate[] = [];
    for (const c of candidates) {
      if (!current()) return;
      const g = c.goal;
      const goal = next.goals.find((v) => v.id === g.id);
      if (
        next.workspace !== board.workspace ||
        next.readOnly ||
        !goal ||
        !accepting(goal) ||
        goal.updated !== g.updated ||
        !noWork(next, g.id) ||
        next.tasks.some(
          (t) =>
            t.goals.includes(g.id) &&
            (!terminal.has(t.state) ||
              !board.tasks.some(
                (old) => old.id === t.id && old.updated === t.updated && t.pr === old.pr,
              )),
        ) ||
        !this.canSelect(repo)
      ) {
        setGoalProgress(g, syncing);
        continue;
      }
      ready.push(c);
    }
    if (!ready.length || !current()) return;
    await mapWithConcurrency(
      ready,
      GOAL_CONCURRENCY,
      async ({ goal: g, subject, generation, evidence, streak, attempts }) => {
        if (!current()) return;
        if (!this.canSelect(repo)) {
          setGoalProgress(g, syncing);
          return;
        }
        try {
          const latest = await this.api.generation(repo, next, g.id);
          if (!current()) return;
          if (
            generation?.executionId !== latest?.executionId ||
            latest?.state === "PROCESSING" ||
            !this.canSelect(repo)
          ) {
            setGoalProgress(g, syncing);
            return;
          }
          const receipt = await this.effects.once(
            repo,
            "generate",
            subject,
            latest?.executionId ?? "initial",
            () => this.api.generate(repo, next, g.id),
          );
          if (receipt.state === "sent" && receipt.result && streak?.execution !== receipt.result)
            this.streak.save.run(subject, evidence, attempts + 1, receipt.result);
          setGoalProgress(
            g,
            deliveryNote(receipt.state, "Nuevo análisis solicitado."),
            receipt.state === "refused" ? "error" : "info",
          );
        } catch {
          if (ctx.signal?.aborted) return;
          setGoalProgress(g, goalError, "error");
        }
      },
      () => !current(),
    );
  }
}
