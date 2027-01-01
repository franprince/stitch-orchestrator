import {
  autonomousHold,
  canYieldRetry,
  groupableRecovery,
  idleRecovery,
  projectOwner,
  reservations,
} from "./auto-recovery";
import { ownRepo } from "./loop-api";
import type { Row } from "./metrics";
import { waitingOnPC } from "./pc-ci";
import { liveSelections } from "./project-evidence";
import { reviewMessages } from "./review/contract";
import {
  blocked,
  eligible,
  manual,
  manualReview,
  type PendingReview,
  previousAttempt,
  protectedReview,
  queuedReview,
  scopeBlock,
  waitingForLoop,
} from "./review/progress";
import { exceedsGroupSize, largeChange } from "./review/review-model";
import type { Batch, NewerBatchLookup, Worker } from "./worker";

export type Processing = {
  status: "eligible" | "active" | "blocked" | "manual" | "closed";
  reason: string;
  until?: number;
  waitingForLoop?: true;
};

type Turn = {
  repo: string;
  eligible: number;
  loopWaiting?: number;
  status: "active" | "pc" | "blocked" | "full" | "waiting" | "planning" | "pending" | "idle";
  batchId?: string;
  reason?: string;
  pcUntil?: number;
};

export type ProcessingPull = Row & {
  integrated: boolean;
  batchId?: string;
  reviewAction?: { status: string; error?: string | null };
  resolution?: { status: string; reassess?: string };
  conflictFix?: { result: string };
  canMerge: boolean;
  pendingReview?:
    | PendingReview
    | "api"
    | "routine"
    | "running"
    | "stitch"
    | { reason: string; progress?: boolean; queued?: boolean };
  loopPR?: boolean;
  loopBlock?: string;
  loopRetryAt?: number;
  loopFailed?: boolean;
  loopManual?: boolean;
  loopReassess?: boolean;
};
type Pull = ProcessingPull;
type Context = {
  history: Batch[];
  batchRepos: string[];
  quota: ReturnType<Worker["budget"]> & { usedTurns?: number; reservedRepos?: string[] };
  credit?: { remaining: number; nextAt: number | null };
  stopped: string[];
  publishing: string[];
  worker: Worker;
  policies?: ReturnType<Worker["controls"]["read"]>["projects"];
  hasNewerBatch?: NewerBatchLookup;
};

const activeReasons: Record<string, string> = {
  awaiting: "El PR está en revisión.",
  checking: "Se comprueban el CI y las condiciones de merge.",
  merging: "Se está integrando en develop.",
  closing: "Se confirma el merge y el cierre de los PRs.",
};
const localTime = new Intl.DateTimeFormat("es-AR", {
  timeZone: "America/Argentina/Buenos_Aires",
  timeStyle: "short",
  hour12: false,
});

function reviewLimit(repo: string, quota: Context["quota"]) {
  if (quota.paused) return "Las revisiones nuevas están en pausa.";
  if (quota.caps[repo] === 0) return "El proyecto tiene el cupo de revisiones en cero.";
  if (quota.remaining === 0)
    return (
      "Se agotó el cupo global de las últimas 24 h." +
      (quota.nextAt ? " Próximo turno a las " + localTime.format(quota.nextAt) + " ART." : "")
    );
  if (quota.counts[repo] >= quota.caps[repo])
    return "El proyecto agotó su cupo de revisiones de las últimas 24 h.";
  if (!quota.order.includes(repo)) return "El cupo restante está reservado para otros proyectos.";
}

const githubOnly =
  "CI pendiente en GitHub. El respaldo en la PC está desactivado para los PRs de este proyecto.";

const full = "Todos los turnos están ocupados. Espera el próximo lugar libre.";

export function projectRetry(batches: Batch[], worker: Worker) {
  return batches.find((b) => {
    if (b.state !== "retryQueued") return b.state === "requeued";
    if (!canYieldRetry(b) || !b.pr || !b.head) return true;
    const note = worker.planningNote({ repo: b.repo, num: b.pr, sha: b.head });
    return note?.yieldedRetry !== b.id;
  });
}

// Read the selections at most once for all projects in a snapshot.
export function liveSelectionReader(worker: Worker) {
  let selections: ReturnType<typeof liveSelections> | undefined;
  return () => {
    selections ??= liveSelections(worker.q.db);
    return selections;
  };
}

// A queued replacement normally has project priority. Only a confirmed
// admission wait lets the planner consider unrelated PRs in this cycle.
export function displayReservation(
  reserved: Map<number, Batch>,
  worker: Worker,
  selections = liveSelectionReader(worker),
) {
  const first = projectOwner(reserved);
  // Only an idle recovery can yield, so other snapshots read no selection.
  const owner =
    first && idleRecovery(first)
      ? worker.projectOwner(first.repo, reserved, selections().get(first.repo) ?? [])
      : first;
  if (owner?.state === "recovering" && owner.items.length === 1) {
    const next = owner.recovery?.find((r) => r.pr === owner.items[0].pr && r.status === "queued");
    if (next?.sha) {
      const target = { repo: owner.repo, num: next.pr, sha: next.sha };
      const note = worker.planningNote(target);
      if (note?.waitingForLoop && worker.requests.get(target)?.error !== null)
        return { loopWait: { pr: next.pr, reason: note.reason } };
    }
  }
  return { owner };
}

// Classify a snapshot without making GitHub calls or changing dispatch decisions.
export function processingFor({
  history,
  batchRepos,
  quota,
  credit,
  stopped,
  publishing,
  worker,
  policies,
  hasNewerBatch,
}: Context) {
  const occupied =
    (quota.usedTurns ?? quota.activeRepos.length) + (quota.reservedRepos?.length ?? 0);
  const selections = liveSelectionReader(worker);
  const byId = new Map(history.map((b) => [b.id, b]));
  const byRepo = Map.groupBy(history, (batch) => batch.repo);
  const projects = new Map(
    batchRepos.map((repo) => {
      const stop = stopped.includes("*")
        ? "El orquestador está en pausa global."
        : stopped.includes(repo)
          ? "El proyecto está en pausa."
          : publishing.includes(repo)
            ? "El proyecto está preparando una release."
            : "";
      const batches = byRepo.get(repo) ?? [];
      const active = batches.find((b) => activeReasons[b.state]);
      const held = reservations(batches, repo);

      const retry = projectRetry(batches, worker);
      const pc = !stop && !active ? worker.projectCIWait(repo, batches, hasNewerBatch) : undefined;
      const pcReason =
        pc &&
        (policies?.[repo]?.ci === "github"
          ? githubOnly
          : `Espera el CI en la PC del PR #${pc.pr} hasta las ${localTime.format(pc.until)} ART como máximo.`);
      return [
        repo,
        {
          stop,
          active,
          retry: retry ?? displayReservation(held, worker, selections).owner,
          pc,
          pcReason,
          limit: reviewLimit(repo, quota),
          held,
        },
      ];
    }),
  );
  const exhausted: Processing | undefined =
    credit?.remaining === 0
      ? {
          status: "blocked",
          ...(credit.nextAt
            ? {
                until: credit.nextAt,
                reason:
                  "Cupo de modelos por API agotado. Próxima consulta a partir de las " +
                  localTime.format(credit.nextAt) +
                  " ART.",
              }
            : { reason: "Cupo de modelos por API en cero. Revisá los límites del worker." }),
        }
      : undefined;
  function reviewProgress(pending: Pull["pendingReview"], repo: string): Processing | undefined {
    if (typeof pending === "object" && pending.queued) return waitingForLoop(pending.reason);
    if (typeof pending === "object")
      return pending.progress
        ? { status: "active", reason: pending.reason }
        : blocked(pending.reason);
    if (pending === "api")
      return (
        exhausted ??
        (projects.has(repo) ? waitingForLoop("Espera la revisión de Loop por API.") : undefined)
      );
    if (pending === "stitch")
      return {
        status: "active",
        reason: "Stitch está trabajando en la tarea del PR. Se verificará el próximo commit.",
      };
    return queuedReview(pending, policies?.[repo]?.reviewer);
  }
  function processing(row: Pull): Processing | undefined {
    if (row.integrated) return;
    if (row.state === "CLOSED")
      return {
        status: "closed",
        reason: "Se cerró sin integrar. Quedó fuera de la cola.",
      };
    const { repo, scope } = row;
    switch (row.conflictFix?.result) {
      case "preparing":
        return {
          status: "active",
          reason: "Preparando una propuesta para resolver los conflictos.",
        };
      case "proposed":
        return manual("Revisá la propuesta antes de actualizar la rama del PR.");
      case "applying":
        return {
          status: "active",
          reason: "Aplicando la solución a la rama del PR.",
        };
      case "applied":
        return manual("Rama actualizada. El nuevo commit aparecerá en la próxima sincronización.");
      case "unknown":
        return manual("Actualización sin confirmar. Revisá la rama del PR en GitHub.");
    }
    if (row.loopBlock) {
      if (row.loopManual) return manual(row.loopBlock);
      if (row.loopFailed)
        return {
          status: "blocked",
          reason: row.loopBlock,
          ...(row.loopRetryAt && { until: row.loopRetryAt }),
        };
      if (row.loopRetryAt)
        return { status: "active", reason: row.loopBlock, until: row.loopRetryAt };
      return blocked(row.loopBlock);
    }
    const reviewWait = reviewProgress(row.pendingReview, row.repo);
    if (repo === ownRepo && row.loopPR) return protectedReview(row, reviewWait);
    if (
      repo === ownRepo &&
      typeof row.pendingReview === "object" &&
      row.pendingReview.queued &&
      reviewWait
    )
      return reviewWait;
    if (repo === ownRepo)
      return manualReview(row, quota.paused || stopped.includes("*") || stopped.includes(repo));
    const project = projects.get(repo);
    if (!project && row.loopPR)
      return (
        reviewWait ?? {
          status: "active",
          reason: "Loop verifica el cambio, la revisión y el CI antes de integrar en develop.",
        }
      );
    if (!project) return manual("La integración automática está desactivada para este proyecto.");
    if (row.resolution?.status === "closing") return manual("Verificando el cierre en GitHub.");
    const idle = project.held.get(row.num);
    if (
      idle &&
      autonomousHold(idle, row.num) &&
      reviewWait &&
      row.pendingReview !== "api" &&
      !row.draft &&
      !row.rejected &&
      !project.stop &&
      row.base === "develop"
    )
      return reviewWait;
    if (row.resolution?.status === "observing")
      return manual(
        project.held.get(row.num)?.recovery?.find((i) => i.pr === row.num)?.reason ??
          "En observación.",
      );
    const batch = row.batchId ? byId.get(row.batchId) : undefined;
    const { stop, limit, active, pc, pcReason } = project;
    if (batch && waitingOnPC(batch)) {
      if (stop) return blocked(stop);
      if (policies?.[row.repo]?.ci === "github") return blocked(githubOnly);
      const deadline = pc?.batchId === batch.id ? pc.until : undefined;
      return {
        status: "active",
        ...(deadline !== undefined ? { until: deadline } : {}),
        reason:
          "CI de respaldo en la PC. Se comprueba el bloqueo de GitHub y se esperan los resultados del mismo commit." +
          (deadline !== undefined
            ? ` Hasta las ${localTime.format(deadline)} ART como máximo.`
            : ""),
      };
    }
    if (batch && activeReasons[batch.state]) {
      if (stop) return blocked(stop);
      const reason =
        batch.state === "awaiting" &&
        (batch.reviewVerdict === "ok" || batch.scopeRepair) &&
        batch.message
          ? batch.message
          : activeReasons[batch.state];
      return { status: "active", reason };
    }
    if (row.draft) return blocked("Está en borrador. Marcalo como listo en GitHub.");
    if (row.base !== "develop")
      return blocked("Apunta a " + row.base + ". Debe apuntar a develop.");
    if (row.rejected)
      return blocked(
        row.reviewDecision === "CHANGES_REQUESTED"
          ? "GitHub registra cambios solicitados."
          : "El PR tiene una etiqueta de rechazo.",
      );
    const exclusion = scopeBlock(row);
    if (exclusion) return exclusion;
    if (scope?.status === "sensitive") return manual(scope.reason);
    if (scope?.status === "waiting") return blocked(scope.reason);
    const previous = project.held.get(row.num);
    const recovering = previous?.recovery?.some(
      (r) => r.pr === row.num && r.sha === row.sha && r.status === "queued",
    );
    const queued =
      row.loopReassess ||
      row.resolution?.status === "queued" ||
      row.reviewAction?.status === "queued" ||
      recovering;
    if (!queued && previous) return previousAttempt(previous, row);
    if (scope?.status === "inspection" && row.resolution?.status !== "queued")
      return manual(scope.reason);
    if (!queued && row.reviewAction?.error) return blocked(row.reviewAction.error);
    if (stop) return blocked(stop);
    if (limit) return blocked(limit);
    if (reviewWait && !row.reviewAction?.error && (recovering || !batch)) return reviewWait;
    if (row.eligibility?.status === "waiting" && row.eligibility.reason === "scope-repair")
      return eligible(
        reviewMessages.queuedCorrection +
          (pcReason ?? "Se verificará de nuevo el alcance antes de actualizar el PR."),
      );
    if (pcReason) return eligible(pcReason);
    const recorded = worker.planningNote(row);
    const note =
      recorded?.waitingForLoop && worker.requests.get(row)?.error === null ? undefined : recorded;
    if (note?.waitingForLoop) return waitingForLoop(note.reason);
    if (note?.status === "blocked") return note;
    if (active)
      return eligible(
        "Espera a que termine la integración de " +
          active.items.map((i) => "#" + i.pr).join(", ") +
          ".",
      );
    const owner = project.retry;
    if (owner && !owner.items.some((i) => i.pr === row.num))
      return eligible(
        "Espera a que termine la integración de " +
          owner.items.map((i) => "#" + i.pr).join(", ") +
          ".",
      );
    if (!queued && note?.until)
      return {
        status: "eligible",
        until: note.until,
        reason: note.reason + " las " + localTime.format(note.until) + " ART.",
      };
    if (occupied >= quota.parallelBatches) return eligible(full);
    if (queued) {
      if (row.loopReassess) return eligible(reviewMessages.automaticOpinion);
      if (row.resolution?.status === "queued")
        return eligible(
          row.resolution.reassess ? reviewMessages.reassessing : reviewMessages.resolving,
        );
      if (note) return eligible(note.reason);
      const size = row.preliminary;
      const priorItem = batch?.items.find((i) => i.pr === row.num);
      const individual =
        quota.batchSize === 1 ||
        row.conflict ||
        (previous && !groupableRecovery(previous, row.sha)) ||
        (priorItem && largeChange(priorItem)) ||
        (size && exceedsGroupSize(size.files, size.lines));
      return eligible(
        individual
          ? "Revisión individual en cola. El worker verificará el commit antes de enviarlo."
          : "Revisión en cola. El worker comprobará si puede revisarse junto con otros PRs.",
      );
    }
    if (batch?.state === "retryQueued") return eligible("Falló el CI. La corrección está en cola.");
    if (batch?.state === "requeued") return eligible("El PR está en cola para otra revisión.");
    if (!scope) return blocked("Faltan datos de archivos. Esperando la sincronización de GitHub.");
    if (note) return eligible(note.reason);
    if (row.preliminary?.individual && !row.conflict)
      return eligible("Por su tamaño, este PR se revisa por separado.");
    return eligible(
      row.conflict
        ? "Admite revisión con conflictos. El merge requiere resolverlos."
        : "El PR está listo para la próxima revisión.",
    );
  }

  // Count the same revisions as the PR chips, even if a batch is on
  // another page or its source PRs have not yet synced from GitHub.
  function turns(rows: (Pick<Row, "repo" | "num"> & { processing?: Processing })[]): Turn[] {
    const candidatesByRepo = Map.groupBy(
      rows.filter((r) => r.processing?.status === "eligible"),
      (r) => r.repo,
    );
    return Array.from(projects, ([repo, { active, retry, stop, limit, pc, pcReason }]): Turn => {
      const candidates = candidatesByRepo.get(repo) ?? [];
      const loop = candidates.filter((r) => r.processing?.waitingForLoop);
      const base = {
        repo,
        eligible: candidates.length,
        ...(loop.length && { loopWaiting: loop.length }),
      };
      if (active && quota.activeRepos.includes(repo))
        return {
          ...base,
          status: "active",
          batchId: active.id,
          reason: stop || undefined,
        };
      if (stop || limit)
        return {
          ...base,
          status: "blocked",
          reason: stop || limit,
          batchId: active?.id,
        };
      if (pc && policies?.[repo]?.ci === "github")
        return { ...base, status: "blocked", batchId: pc.batchId, reason: githubOnly };
      if (pc)
        return {
          ...base,
          status: "pc",
          batchId: pc.batchId,
          pcUntil: pc.until,
          reason: pcReason,
        };
      if (worker.isPlanning(repo)) return { ...base, status: "planning" };
      const note = worker.planningNote(repo);
      if (note?.status === "blocked") return { ...base, status: "blocked", reason: note.reason };
      if (retry)
        return {
          ...base,
          status: "waiting",
          batchId: retry.id,
          reason: "El proyecto queda reservado hasta que termine la integración.",
        };
      if (!candidates.length) return { ...base, status: "idle" };
      if (loop.length === candidates.length)
        return {
          ...base,
          status: "waiting",
          reason: `#${loop[0].num} · ${loop[0].processing!.reason}`,
        };
      if (occupied >= quota.parallelBatches) return { ...base, status: "full", reason: full };
      const timed = candidates.find((r) => r.processing?.until);
      if (timed)
        return {
          ...base,
          status: "waiting",
          reason: `#${timed.num} · ${timed.processing!.reason}`,
        };
      if (note) return { ...base, status: "waiting", reason: note.reason };
      return { ...base, status: "pending" };
    });
  }
  return { processing, turns };
}
