import { defaults, reviewCredentials } from "./review-model";

export { integrationPrefix, routineRead, selectionReady } from "./claude";
export { codexCommand as reviewCommand } from "./codex";

export const legacyBranch = "codex/stitch-queue";
export const workstationProvider = "codex";
export const standardIntegration = defaults.standardBatch;
export function selectionRead(path: string) {
  return /^git\/matching-refs\/heads\/claude\/select-[a-f0-9]{32}$/.test(path);
}
export function integrationId(ref?: string) {
  return ref?.match(/^claude\/stitch-([a-f0-9]{32})$/)?.[1];
}
export function reservedReviewName(name: string) {
  return name.endsWith("-opus");
}
export function sessionURL(id: string) {
  return "https://claude.ai/code/" + id;
}
export function defaultRoutine(repo: string, env: Record<string, string | undefined>) {
  return reviewCredentials(repo, standardIntegration, env);
}
export function scopeRejected(reason: string) {
  return (
    reason === "Astra requiere revisión manual del diff." ||
    reason.startsWith("Astra requiere revisión manual del diff: ") ||
    reason === "No se pudo confirmar la evaluación de Astra."
  );
}

// Stable fields and codes shared with stored requests, SQLite and the dashboard.
export const assessmentField = "astra";
export const assessmentTarget = "astraBatch";
export const scopeReason = "astraReason";
export const scopeModel = "astraModel";
export const feedbackField = "codexReview";
export const limitField = "claudeLimit";
export const routineRetryField = "claudeRetryAt";
export const feedbackKind = "codex";
export const repairReviewer = "opus";
export const scopeManual = "astra-manual";
export const scopeError = "astra-error";
export const scopePending = "astra-pending";
export const scopeBackoff = "astra-backoff";
export const scopeUnavailable = "astra-unavailable";
export const feedbackRunning = "codex-running";
export const missingRepairCode = "missing_opus_routine";
export const backendReviewCode = "backend_requires_opus";
export const feedbackRoute = "/dashboard/codex-review";
export const reviewMessages = {
  routineLimit: "Claude limitó las revisiones. Se reintentará al recuperar cupo.",
  scopeRequeued: "Vuelve a la cola sin esperar a Astra.",
  rejectionConfirmed: "Opus confirmó el bloqueo de ",
  alternateRepair: "Buscando una alternativa tras el rechazo de Opus.",
  preparingRepair: "Opus prepara una corrección aislada del riesgo detectado.",
  invalidRepair: "Opus no presentó una corrección verificable.",
  routineSetup: "Falta configurar la rutina de Claude.",
  uncertainRepair: "Astra no pudo determinar una solución segura. Revisar manualmente.",
  changedRepair: "Las condiciones cambiaron durante la revisión de Astra. Revisar manualmente.",
  failedRepair: "No se pudo confirmar la resolución de Astra. Revisar manualmente.",
  exhaustedUntil: "Cupo de Claude agotado hasta ",
  dispatchRejected: "Claude rechazó el envío. Se reintentará en el próximo ciclo.",
  noSession: "Claude no confirmó el ID de sesión.",
  sourceRepairQueued: "Falló el CI de origen. Corrección con Opus en cola.",
  unconfirmedAssessment: "Envío a Astra sin confirmar. Revisar antes de repetir.",
  inspectionRequired:
    "Revisado por Opus. Cambio de datos o de gran tamaño. Requiere inspección antes de integrar.",
  missingRepair: "Missing Opus routine",
  waitingForRepair: "Falló el CI. La corrección con Opus espera el turno del proyecto.",
  noConfirmedSession: "El lote no tiene una sesión de Claude confirmada.",
  assessmentFailed:
    "No se pudo confirmar la evaluación de Astra para este commit. Podés reintentarla manualmente.",
  feedbackActivity: " · Codex revisa #",
  observation: "En observación tras la evaluación de Astra.",
  requestFeedback: "Solicitar revisión de Codex",
  feedbackTitle: "Revisión de Codex",
  queuedCorrection: "Corrección aislada en cola con Opus. ",
  automaticOpinion: "Segunda opinión automática con Astra e integración con Opus.",
  reassessing: "Reevaluación con Astra en cola.",
  resolving: "Resolución con Astra en cola.",
  primaryLabel: "Astra",
  fallbackLabel: "Fable tras el límite de Astra.",
  noPrimary: "Sin Astra disponible o contexto demasiado extenso.",
} as const;
