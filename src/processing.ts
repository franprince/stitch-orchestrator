import { ownRepo } from "./loop-api";
import { groupableRecovery, reservations } from "./auto-recovery";
import { exceedsGroupSize, largeChange } from "./review-model";
import { includesRevision } from "./candidate";
import { blockedReview, mismatchedSession } from "./review-report";
import { waitingOnPC } from "./pc-ci";
import type { Row } from "./metrics";
import type { Batch, Worker } from "./worker";

export type Processing = {
  status: "eligible" | "active" | "blocked" | "manual" | "closed";
  reason: string;
  until?: number;
};

type Turn = {
  repo: string;
  eligible: number;
  status:
    | "active"
    | "pc"
    | "blocked"
    | "full"
    | "waiting"
    | "planning"
    | "pending"
    | "idle";
  batchId?: string;
  reason?: string;
};

type Pull = Row & {
  integrated: boolean;
  batchId?: string;
  reviewAction?: { status: string; error?: string | null };
  resolution?: { status: string; reassess?: string };
  conflictFix?: { result: string };
  canMerge: boolean;
};
type Context = {
  history: Batch[];
  batchRepos: string[];
  quota: ReturnType<Worker["budget"]>;
  stopped: string[];
  publishing: string[];
  worker: Worker;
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

function manualReview(row: Pull, paused: boolean) {
  if (row.draft)
    return manual(
      "Está en borrador. Marcalo como listo para pedir la revisión de Codex.",
    );
  if (row.base !== "develop")
    return manual(
      "Apunta a " +
        row.base +
        ". El panel solo permite el merge manual en develop.",
    );
  if (
    row.rejected ||
    row.codexReview === "FINDINGS" ||
    row.codexReview === "CHANGES_REQUESTED"
  )
    return manual(
      "Revisá los cambios solicitados en GitHub antes del merge manual.",
    );
  if (row.conflict)
    return manual("Resolvé los conflictos con develop antes del merge manual.");
  if (row.canMerge)
    return manual(
      "Codex no dejó problemas pendientes. Falta confirmar el merge manual.",
    );
  if (paused)
    return manual("El pedido a Codex y el merge manual están en pausa.");
  if (row.reviewAction?.status === "sent")
    return manual("Se pidió la revisión de Codex. El merge es manual.");
  if (row.reviewAction?.status === "unknown")
    return manual(
      "No se pudo confirmar el pedido a Codex. Revisá el PR en GitHub.",
    );
  if (row.reviewDecision === "REVIEW_REQUIRED")
    return manual("GitHub requiere una revisión antes del merge manual.");
  if (row.codexReview)
    return manual(
      "El resultado de Codex no habilita el merge. Revisá el PR en GitHub.",
    );
  return manual("El orquestador requiere revisión de Codex y merge manual.");
}

const holdReasons: Record<string, string> = {
  "No result after 1h":
    "Claude no devolvió un resultado en una hora. Se espera la sesión original.",
  "Review required": "GitHub requiere revisión antes del merge.",
  "CI timeout": "Venció la espera del CI. Se volverá a consultar GitHub.",
  "CI failed twice": "El CI falló en ambos intentos.",
  "Required CI unavailable":
    "GitHub no confirmó los controles de CI requeridos.",
  "Too many checks": "No se pudieron verificar todos los controles de CI.",
  "Missing Opus routine": "Falta configurar la rutina de Opus.",
  "External or infrastructure failure": "Falló la infraestructura del CI.",
  "Merge declined": "GitHub no permitió el merge.",
  "Inputs changed": "El PR o la rama base cambiaron durante la revisión.",
  "Candidate or inputs stale":
    "Cambió el candidato de integración o uno de sus PRs.",
  "Blocked or unexpected result":
    "El resultado quedó bloqueado o fuera del alcance del lote.",
};

function previousAttempt(batch: Batch, row: Pull): Processing {
  const recovery = batch.recovery?.find((r) => r.pr === row.num);
  if (
    recovery?.sha
      ? recovery.sha !== row.sha
      : !includesRevision(batch, row.num, row.sha)
  )
    return blocked(
      "El worker está comprobando el intento de la versión anterior.",
    );
  if (recovery?.status === "sensitive") return manual(recovery.reason);
  const message = batch.message ?? "";
  if (message === blockedReview) {
    if (recovery?.reason.includes("Opus")) return blocked(recovery.reason);
    const model =
      batch.review?.model === "opus"
        ? "Opus"
        : batch.review?.model === "sonnet"
          ? "Sonnet"
          : "Claude";
    return blocked(
      model + " bloqueó la revisión. Se espera un cambio o una nueva revisión.",
    );
  }
  if (message === mismatchedSession)
    return blocked(message + " Se descartó el resultado para este commit.");
  if (
    batch.primaryReviews?.some(
      (v) =>
        v.pr === row.num && v.head_sha === row.sha && v.verdict === "manual",
    )
  )
    return manual(
      "La revisión de este commit quedó sin una decisión concluyente.",
    );
  if (/manual|inspección/i.test(message))
    return manual(recovery?.reason ?? message);
  return blocked(
    holdReasons[message] ||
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
  if (quota.caps[repo] === 0)
    return "El proyecto tiene el cupo de revisiones en cero.";
  if (quota.remaining === 0)
    return (
      "Se agotó el cupo global de las últimas 24 h." +
      (quota.nextAt
        ? " Próximo turno a las " + localTime.format(quota.nextAt) + " ART."
        : "")
    );
  if (quota.counts[repo] >= quota.caps[repo])
    return "El proyecto agotó su cupo de revisiones de las últimas 24 h.";
  if (!quota.order.includes(repo))
    return "El cupo restante está reservado para otros proyectos.";
}

const full = "Todos los turnos están ocupados. Espera el próximo lugar libre.";

// Classify a snapshot without making GitHub calls or changing dispatch decisions.
export function processingFor({
  history,
  batchRepos,
  quota,
  stopped,
  publishing,
  worker,
}: Context) {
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
      const retry = batches.find(
        (b) => b.state === "retryQueued" || b.state === "requeued",
      );
      const pc =
        !stop && !active ? worker.projectCIWait(repo, batches) : undefined;
      const pcReason =
        pc &&
        `Espera el CI en la PC del PR #${pc.pr} hasta las ${localTime.format(pc.until)} ART como máximo.`;
      return [
        repo,
        {
          stop,
          active,
          retry,
          pc,
          pcReason,
          limit: reviewLimit(repo, quota),
          held: reservations(batches, repo),
        },
      ];
    }),
  );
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
        return manual(
          "Revisá la propuesta antes de actualizar la rama del PR.",
        );
      case "applying":
        return {
          status: "active",
          reason: "Aplicando la solución a la rama del PR.",
        };
      case "applied":
        return manual(
          "Rama actualizada. El nuevo commit aparecerá en la próxima sincronización.",
        );
      case "unknown":
        return manual(
          "Actualización sin confirmar. Revisá la rama del PR en GitHub.",
        );
    }
    if (repo === ownRepo)
      return manualReview(
        row,
        quota.paused || stopped.includes("*") || stopped.includes(repo),
      );
    const project = projects.get(repo);
    if (!project)
      return manual("Este proyecto tiene los lotes automáticos desactivados.");
    if (row.resolution?.status === "closing")
      return manual("Verificando el cierre en GitHub.");
    if (row.resolution?.status === "observing")
      return manual(
        project.held.get(row.num)?.recovery?.find((i) => i.pr === row.num)
          ?.reason ?? "En observación.",
      );
    const batch = row.batchId ? byId.get(row.batchId) : undefined;
    const { stop, limit, active, pcReason } = project;
    if (batch && waitingOnPC(batch)) {
      if (stop) return blocked(stop);
      return {
        status: "active",
        reason:
          "CI de respaldo en la PC. Se comprueba el bloqueo de GitHub y se esperan los resultados del mismo commit.",
      };
    }
    if (batch && activeReasons[batch.state]) {
      if (stop) return blocked(stop);
      const reason =
        batch.state === "awaiting" &&
        batch.reviewVerdict === "ok" &&
        batch.message
          ? batch.message
          : activeReasons[batch.state];
      return { status: "active", reason };
    }
    if (row.draft)
      return blocked("Está en borrador. Marcalo como listo en GitHub.");
    if (row.base !== "develop")
      return blocked("Apunta a " + row.base + ". Debe apuntar a develop.");
    if (row.rejected)
      return blocked(
        row.reviewDecision === "CHANGES_REQUESTED"
          ? "GitHub registra cambios solicitados."
          : "El PR tiene una etiqueta de rechazo.",
      );
    if (scope?.status === "sensitive") return manual(scope.reason);
    if (scope?.status === "waiting") return blocked(scope.reason);
    const previous = project.held.get(row.num);
    const queued =
      row.resolution?.status === "queued" ||
      row.reviewAction?.status === "queued" ||
      previous?.recovery?.some(
        (r) => r.pr === row.num && r.sha === row.sha && r.status === "queued",
      );
    if (!queued && previous) return previousAttempt(previous, row);
    if (scope?.status === "inspection" && row.resolution?.status !== "queued")
      return manual(scope.reason);
    if (!queued && row.reviewAction?.error)
      return blocked(row.reviewAction.error);
    if (stop) return blocked(stop);
    if (limit) return blocked(limit);
    const note = worker.planningNote(row);
    if (note?.status === "blocked") return note;
    if (pcReason) return eligible(pcReason);
    if (active)
      return eligible(
        "Espera a que termine el lote " +
          active.id.slice(0, 7) +
          " del proyecto.",
      );
    if (!queued && note?.until)
      return {
        status: "eligible",
        until: note.until,
        reason: note.reason + " las " + localTime.format(note.until) + " ART.",
      };
    if (quota.activeRepos.length >= quota.parallelBatches)
      return eligible(full);
    if (queued) {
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
    if (batch?.state === "retryQueued")
      return eligible("Falló el CI. La corrección está en cola.");
    if (batch?.state === "requeued")
      return eligible("El lote está en cola para otra revisión.");
    if (!scope)
      return blocked(
        "Faltan datos de archivos. Esperando la sincronización de GitHub.",
      );
    if (note) return eligible(note.reason);
    return eligible(
      row.conflict
        ? "Admite revisión con conflictos. El merge requiere resolverlos."
        : "Puede entrar en el próximo lote compatible.",
    );
  }

  // Count the same revisions as the PR chips, even if a batch is on
  // another page or its source PRs have not yet synced from GitHub.
  function turns(
    rows: (Pick<Row, "repo" | "num"> & { processing?: Processing })[],
  ): Turn[] {
    const candidatesByRepo = Map.groupBy(
      rows.filter((r) => r.processing?.status === "eligible"),
      (r) => r.repo,
    );
    return Array.from(
      projects,
      ([repo, { active, retry, stop, limit, pc, pcReason }]): Turn => {
        const candidates = candidatesByRepo.get(repo) ?? [];
        const base = { repo, eligible: candidates.length };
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
        if (pc)
          return {
            ...base,
            status: "pc",
            batchId: pc.batchId,
            reason: pcReason,
          };
        if (worker.isPlanning(repo)) return { ...base, status: "planning" };
        const note = worker.planningNote(repo);
        if (note?.status === "blocked")
          return { ...base, status: "blocked", reason: note.reason };
        if (retry)
          return {
            ...base,
            status: "waiting",
            batchId: retry.id,
            reason:
              "El worker comprueba este reintento antes de armar otro lote.",
          };
        if (!candidates.length) return { ...base, status: "idle" };
        if (quota.activeRepos.length >= quota.parallelBatches)
          return { ...base, status: "full", reason: full };
        const timed = candidates.find((r) => r.processing?.until);
        if (timed)
          return {
            ...base,
            status: "waiting",
            reason: `#${timed.num} · ${timed.processing!.reason}`,
          };
        if (note) return { ...base, status: "waiting", reason: note.reason };
        return { ...base, status: "pending" };
      },
    );
  }
  return { processing, turns };
}
