import { autonomousHold, groupableRecovery, projectOwner, reservations } from "./auto-recovery";
import { includesRevision } from "./candidate";
import { ownRepo } from "./loop-api";
import type { Row } from "./metrics";
import { waitingOnPC } from "./pc-ci";
import { type BatchReasonCode, formatBatchReason, formatKnownBatchReason } from "./reasons";
import { exceedsGroupSize, largeChange } from "./review/review-model";
import { blockedReview, mismatchedSession } from "./review-report";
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

type Pull = Row & {
  integrated: boolean;
  batchId?: string;
  reviewAction?: { status: string; error?: string | null };
  resolution?: { status: string; reassess?: string };
  conflictFix?: { result: string };
  canMerge: boolean;
  pendingReview?:
    | "codex-queued"
    | "codex-expired"
    | "codex-result"
    | "codex-running"
    | "codex-unknown"
    | "api"
    | "routine"
    | "running"
    | "stitch"
    | { reason: string; progress?: boolean };
  loopPR?: boolean;
  loopBlock?: string;
  loopRetryAt?: number;
  loopFailed?: boolean;
  loopManual?: boolean;
  loopReassess?: boolean;
};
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
  awaiting: "El lote está en revisión.",
  checking: "Se comprueban el CI y las condiciones de merge.",
  merging: "Se está integrando en develop.",
  closing: "Se confirma el merge y el cierre de los PRs.",
};
const blocked = (reason: string): Processing => ({ status: "blocked", reason });
const manual = (reason: string): Processing => ({ status: "manual", reason });
const eligible = (reason: string): Processing => ({
  status: "eligible",
  reason,
});
const waitingForLoop = (reason: string): Processing => ({
  status: "eligible",
  reason,
  waitingForLoop: true,
});

function manualReview(row: Pull, paused: boolean) {
  if (row.draft)
    return manual("Está en borrador. Marcalo como listo para pedir la revisión de Codex.");
  if (row.base !== "develop")
    return manual("Apunta a " + row.base + ". El panel solo permite el merge manual en develop.");
  if (row.rejected || row.codexReview === "FINDINGS" || row.codexReview === "CHANGES_REQUESTED")
    return manual("Revisá los cambios solicitados en GitHub antes del merge manual.");
  if (row.conflict) return manual("Resolvé los conflictos con develop antes del merge manual.");
  if (row.canMerge)
    return manual("Codex no dejó problemas pendientes. Falta confirmar el merge manual.");
  if (paused) return manual("El pedido a Codex y el merge manual están en pausa.");
  if (row.reviewAction?.status === "sent")
    return manual("Se pidió la revisión de Codex. El merge es manual.");
  if (row.reviewAction?.status === "unknown")
    return manual("No se pudo confirmar el pedido a Codex. Revisá el PR en GitHub.");
  if (row.reviewDecision === "REVIEW_REQUIRED")
    return manual("GitHub requiere una revisión antes del merge manual.");
  if (row.codexReview)
    return manual("El resultado de Codex no habilita el merge. Revisá el PR en GitHub.");
  return manual("El orquestador requiere revisión de Codex y merge manual.");
}

const manualReasonCodes = new Set<BatchReasonCode>([
  "inspection_required",
  "backend_inspection_required",
  "recovery_inputs_changed",
]);

function previousAttempt(batch: Batch, row: Pull): Processing {
  const recovery = batch.recovery?.find((r) => r.pr === row.num);
  if (recovery?.sha ? recovery.sha !== row.sha : !includesRevision(batch, row.num, row.sha))
    return blocked("El worker está comprobando el intento de la versión anterior.");
  if (recovery?.timeoutRepair) return blocked(recovery.reason);
  if (recovery?.status === "sensitive") return manual(recovery.reason);
  const code = batch.reason?.code;
  const message = batch.message ?? "";
  if (code === "review_blocked" || (!code && message === blockedReview)) {
    if (recovery?.reason.includes("Opus")) return blocked(recovery.reason);
    const model =
      batch.review?.model === "opus"
        ? "Opus"
        : batch.review?.model === "sonnet"
          ? "Sonnet"
          : "Claude";
    return blocked(model + " bloqueó la revisión. Se espera un cambio o una nueva revisión.");
  }
  if (code === "session_mismatch") return blocked(formatBatchReason(batch));
  if (!code && message === mismatchedSession)
    return blocked(message + " Se descartó el resultado para este commit.");
  if (
    batch.primaryReviews?.some(
      (v) => v.pr === row.num && v.head_sha === row.sha && v.verdict === "manual",
    )
  )
    return manual("La revisión de este commit quedó sin una decisión concluyente.");
  if (code) {
    const reason = formatBatchReason(batch);
    if (manualReasonCodes.has(code)) return manual(recovery?.reason || reason);
    return blocked(reason || recovery?.reason || "El lote anterior sigue en espera.");
  }
  if (/manual|inspección/i.test(message)) return manual(recovery?.reason ?? message);
  return blocked(
    formatKnownBatchReason({ message }) ||
      recovery?.reason ||
      message ||
      "El lote anterior sigue en espera.",
  );
}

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

// A queued replacement normally has project priority. Only a confirmed
// admission wait lets the planner consider unrelated PRs in this cycle.
export function displayReservation(reserved: Map<number, Batch>, worker: Worker) {
  const owner = projectOwner(reserved);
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

      const retry = batches.find((b) => b.state === "retryQueued" || b.state === "requeued");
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
          retry: retry ?? displayReservation(held, worker).owner,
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
    if (pending === "codex-queued") return waitingForLoop("En cola para Codex en la PC.");
    if (pending === "codex-result")
      return waitingForLoop(
        "Revisión recibida. Loop verificará la tarea y la versión actual de develop antes de continuar.",
      );
    if (pending === "codex-expired")
      return waitingForLoop(
        "La PC no tomó la revisión en 5 minutos. Loop volverá a verificar el PR antes de ofrecerlo a Codex.",
      );
    if (pending === "codex-running")
      return {
        status: "active",
        reason: "Codex está revisando el PR con la suscripción de ChatGPT.",
      };
    if (pending === "codex-unknown")
      return blocked("Revisión de Codex sin confirmar. No se repetirá.");
    if (pending === "running")
      return { status: "active", reason: "Esperando el resultado de la rutina de Claude." };
    if (pending === "routine")
      return waitingForLoop(
        policies?.[repo]?.reviewer === "codex"
          ? "Pendiente de verificación antes de enviarlo a Codex en la PC."
          : "Pendiente de verificación antes de enviarlo a la rutina de Claude.",
      );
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
    if (repo === ownRepo && row.loopPR) {
      if (row.reviewAction?.status === "unknown")
        return blocked("Pedido a Codex sin confirmar. No se repetirá.");
      if (row.reviewDecision === "REVIEW_REQUIRED")
        return blocked("GitHub requiere una revisión para integrar.");
      if (reviewWait && row.codexReview !== "RUNNING" && row.reviewAction?.status !== "sent")
        return reviewWait;
      if (row.codexReview === "CLEAN" || row.codexReview === "APPROVED")
        return {
          status: "active",
          reason:
            "Revisión aprobada. Se verifican ambos controles de CI antes de integrar en develop.",
        };
      if (row.codexReview === "COMMENTED" || row.codexReview === "UNKNOWN")
        return {
          status: "active",
          reason: "Se verifica el resultado de Codex y se evalúa una segunda opinión.",
        };
      if (row.reviewAction?.status === "sent" || row.codexReview === "RUNNING")
        return { status: "active", reason: "Esperando la revisión de Codex para este commit." };
      return eligible("El worker pedirá la revisión de Codex antes de integrar en develop.");
    }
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
    if (!project) return manual("Este proyecto tiene los lotes automáticos desactivados.");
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
    if (row.eligibility?.status === "excluded") {
      if (row.eligibility.reasons.includes("astra-error"))
        return blocked(
          "No se pudo confirmar la evaluación de Astra por un error del proveedor. Podés reintentarla manualmente.",
        );
      if (row.eligibility.reasons.includes("astra-manual"))
        return manual(
          row.eligibility.astraReason
            ? (row.eligibility.astraModel ?? "Astra") +
                " solicitó revisión manual: " +
                row.eligibility.astraReason
            : "Astra no confirmó que el diff pueda procesarse automáticamente.",
        );
    }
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
        "Corrección aislada en cola con Opus. " +
          (pcReason ?? "Se verificará de nuevo el alcance antes de actualizar el PR."),
      );
    if (pcReason) return eligible(pcReason);
    const recorded = worker.planningNote(row);
    const note =
      recorded?.waitingForLoop && worker.requests.get(row)?.error === null ? undefined : recorded;
    if (note?.waitingForLoop) return waitingForLoop(note.reason);
    if (note?.status === "blocked") return note;
    if (active)
      return eligible("Espera a que termine el lote " + active.id.slice(0, 7) + " del proyecto.");
    const owner = project.retry;
    if (owner && !owner.items.some((i) => i.pr === row.num))
      return eligible("Espera a que termine el lote " + owner.id.slice(0, 7) + " del proyecto.");
    if (!queued && note?.until)
      return {
        status: "eligible",
        until: note.until,
        reason: note.reason + " las " + localTime.format(note.until) + " ART.",
      };
    if (occupied >= quota.parallelBatches) return eligible(full);
    if (queued) {
      if (row.loopReassess)
        return eligible("Segunda opinión automática con Astra e integración con Opus.");
      if (row.resolution?.status === "queued")
        return eligible(
          row.resolution.reassess
            ? "Reevaluación con Astra en cola."
            : "Resolución con Astra en cola.",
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
          : "Revisión en cola. El worker comprobará si puede compartir lote con otros PRs.",
      );
    }
    if (batch?.state === "retryQueued") return eligible("Falló el CI. La corrección está en cola.");
    if (batch?.state === "requeued") return eligible("El lote está en cola para otra revisión.");
    if (!scope) return blocked("Faltan datos de archivos. Esperando la sincronización de GitHub.");
    if (note) return eligible(note.reason);
    return eligible(
      row.conflict
        ? "Admite revisión con conflictos. El merge requiere resolverlos."
        : "Puede entrar en el próximo lote compatible.",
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
          reason: "El proyecto queda reservado hasta que termine este lote.",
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
