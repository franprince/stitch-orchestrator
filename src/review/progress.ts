import { includesRevision } from "../candidate";
import type { Processing, ProcessingPull as Pull } from "../processing";
import { type BatchReasonCode, formatBatchReason, formatKnownBatchReason } from "../reasons";
import type { Batch } from "../worker";
import { type Provider, providerFor } from "./providers";
import { blockedReview, mismatchedSession } from "./review-report";
export type PendingReview =
  "codex-queued" | "codex-expired" | "codex-result" | "codex-running" | "codex-unknown";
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

export function manualReview(row: Pull, paused: boolean) {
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

export function previousAttempt(batch: Batch, row: Pull): Processing {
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
    return blocked(reason || recovery?.reason || "La integración anterior sigue en espera.");
  }
  if (/manual|inspección/i.test(message)) return manual(recovery?.reason ?? message);
  return blocked(
    formatKnownBatchReason({ message }) ||
      recovery?.reason ||
      message ||
      "La integración anterior sigue en espera.",
  );
}

export function queuedReview(
  pending: Pull["pendingReview"],
  reviewer?: Provider,
): Processing | undefined {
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
      providerFor({ reviewer }, "reviewer").local
        ? "Pendiente de verificación antes de enviarlo a Codex en la PC."
        : "Pendiente de verificación antes de enviarlo a la rutina de Claude.",
    );
}
export function protectedReview(row: Pull, reviewWait?: Processing): Processing {
  if (row.reviewAction?.status === "unknown")
    return blocked("Pedido a Codex sin confirmar. No se repetirá.");
  if (row.reviewDecision === "REVIEW_REQUIRED")
    return blocked("GitHub requiere una revisión para integrar.");
  if (reviewWait && row.codexReview !== "RUNNING" && row.reviewAction?.status !== "sent")
    return reviewWait;
  if (row.codexReview === "CLEAN" || row.codexReview === "APPROVED")
    return {
      status: "active",
      reason: "Revisión aprobada. Se verifican ambos controles de CI antes de integrar en develop.",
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
export function scopeBlock(row: Pull) {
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
}
