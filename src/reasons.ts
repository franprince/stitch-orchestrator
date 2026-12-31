import { backendReviewCode, missingRepairCode } from "./review/contract";
import { uiText } from "./ui/frame";

export type BatchReasonCode =
  | "result_timeout"
  | "missing_session_id"
  | "review_blocked"
  | typeof backendReviewCode
  | "session_mismatch"
  | "unexpected_base"
  | "invalid_result_header"
  | "empty_result"
  | "unexpected_file"
  | "incomplete_patch"
  | "missing_files"
  | "missing_files_unverified"
  | "invalid_diff_size"
  | "diff_too_large"
  | "verified_test_changed"
  | "requeued_develop_advanced"
  | "inputs_changed"
  | "inspection_required"
  | "backend_inspection_required"
  | "candidate_changed"
  | "externally_merged"
  | "candidate_or_inputs_stale"
  | "ci_timeout"
  | "too_many_checks"
  | "external_ci_failure"
  | "required_ci_unavailable"
  | "ci_failed_twice"
  | typeof missingRepairCode
  | "ci_retry_queued"
  | "ci_state_changed"
  | "review_required"
  | "merge_declined"
  | "requeued_equivalent_test"
  | "superseded_equivalent_test"
  | "recovery_inputs_changed"
  | "routine_dispatch_rejected"
  | "routine_retry_exhausted";

export const BATCH_REASON_CODES: readonly BatchReasonCode[] = [
  "result_timeout",
  "missing_session_id",
  "review_blocked",
  backendReviewCode,
  "session_mismatch",
  "unexpected_base",
  "invalid_result_header",
  "empty_result",
  "unexpected_file",
  "incomplete_patch",
  "missing_files",
  "missing_files_unverified",
  "invalid_diff_size",
  "diff_too_large",
  "verified_test_changed",
  "requeued_develop_advanced",
  "inputs_changed",
  "inspection_required",
  "backend_inspection_required",
  "candidate_changed",
  "externally_merged",
  "candidate_or_inputs_stale",
  "ci_timeout",
  "too_many_checks",
  "external_ci_failure",
  "required_ci_unavailable",
  "ci_failed_twice",
  missingRepairCode,
  "ci_retry_queued",
  "ci_state_changed",
  "review_required",
  "merge_declined",
  "requeued_equivalent_test",
  "superseded_equivalent_test",
  "recovery_inputs_changed",
  "routine_dispatch_rejected",
  "routine_retry_exhausted",
] as const;

type BatchReasonParams = {
  path?: string;
  paths?: string[];
  limit?: number;
  next?: string;
  detail?: string;
};

export type BatchReason = {
  code: BatchReasonCode;
  params?: BatchReasonParams;
};

type ReleaseReasonCode =
  | "develop_changed"
  | "cannot_refresh"
  | "release_refused"
  | "retry_exhausted"
  | "prepared"
  | "write_unconfirmed"
  | "timeout"
  | "no_changes"
  | "open_release"
  | "ci_disabled"
  | "existing_branch"
  | "unexpected_branch"
  | "branches_moved_during_pause"
  | "cannot_reconcile_main"
  | "branches_moved_preparing_notes"
  | "creation_interrupted"
  | "production_deployment"
  | "production_workflow_failed"
  | "production_missing_jobs"
  | "production_unexpected_commit"
  | "production_vercel_failed"
  | "candidate_changed"
  | "base_or_pr_changed"
  | "release_ci"
  | "review_requested"
  | "branches_moved"
  | "merge_rejected";

export const RELEASE_REASON_CODES: readonly ReleaseReasonCode[] = [
  "develop_changed",
  "cannot_refresh",
  "release_refused",
  "retry_exhausted",
  "prepared",
  "write_unconfirmed",
  "timeout",
  "no_changes",
  "open_release",
  "ci_disabled",
  "existing_branch",
  "unexpected_branch",
  "branches_moved_during_pause",
  "cannot_reconcile_main",
  "branches_moved_preparing_notes",
  "creation_interrupted",
  "production_deployment",
  "production_workflow_failed",
  "production_missing_jobs",
  "production_unexpected_commit",
  "production_vercel_failed",
  "candidate_changed",
  "base_or_pr_changed",
  "release_ci",
  "review_requested",
  "branches_moved",
  "merge_rejected",
] as const;

type ReleaseReasonParams = {
  state?: string;
  detail?: string;
  workflow?: string;
  jobs?: string[];
  conclusion?: string;
  sha?: string;
  target?: "status" | "production";
  vercelState?: string;
  technicalDetail?: string;
};

export type ReleaseReason = {
  code: ReleaseReasonCode;
  params?: ReleaseReasonParams;
};

export type DependabotReasonCode =
  | "timeout"
  | "workflow_edit"
  | "merge_conflict"
  | "ci_failed"
  | "ci_blocked"
  | "retry_exhausted"
  | "repair_exhausted"
  | "review_blocked"
  | "review_unresolved"
  | "sync_failed"
  | "merge_blocked"
  | "merge_unconfirmed"
  | "close_unconfirmed"
  | "pr_or_base_changed"
  | "pr_unavailable"
  | "invalid_evidence"
  | "github_error";

export const DEPENDABOT_REASON_CODES: readonly DependabotReasonCode[] = [
  "timeout",
  "workflow_edit",
  "merge_conflict",
  "ci_failed",
  "ci_blocked",
  "retry_exhausted",
  "repair_exhausted",
  "review_blocked",
  "review_unresolved",
  "sync_failed",
  "merge_blocked",
  "merge_unconfirmed",
  "close_unconfirmed",
  "pr_or_base_changed",
  "pr_unavailable",
  "invalid_evidence",
  "github_error",
] as const;

type FormatReleaseReasonInput = {
  state?: string;
  reason?: ReleaseReason;
  message?: string;
  pr?: number;
  merge?: string;
  recoverable?: boolean;
};

type SharedReasonsModule = {
  formatKnownBatchReason: (b: { reason?: BatchReason; message?: string }) => string;
  formatBatchReason: (b: { reason?: BatchReason; message?: string }) => string;
  formatReleaseReason: (x: FormatReleaseReasonInput) => string;
  formatDependabotReason: (x: {
    status?: string;
    reason?: DependabotReasonCode | string | null;
  }) => string;
};

const sharedReasons = (() => {
  const scope: Record<string, unknown> = {};
  new Function("globalThis", uiText("reasons.js"))(scope);
  return scope as unknown as SharedReasonsModule;
})();

export function formatKnownBatchReason(b: { reason?: BatchReason; message?: string }): string {
  return sharedReasons.formatKnownBatchReason(b);
}

export function formatBatchReason(b: { reason?: BatchReason; message?: string }): string {
  return sharedReasons.formatBatchReason(b);
}

export function formatReleaseReason(x: FormatReleaseReasonInput): string {
  return sharedReasons.formatReleaseReason(x);
}

export function formatDependabotReason(x: {
  status?: string;
  reason?: DependabotReasonCode | string | null;
}): string {
  return sharedReasons.formatDependabotReason(x);
}

export type PolicyDeliveryState = "sent" | "pending" | "sending" | "retry" | "unknown";

type OnboardingErrorCode =
  | "invalid_workspace_id"
  | "github_auth_error"
  | "github_not_found"
  | "github_rate_limited"
  | "github_api_error"
  | "invalid_repo"
  | "invalid_ci_config"
  | "repo_not_ready"
  | "invalid_sha"
  | "ci_validation_failed"
  | "ci_workflow_inactive"
  | "develop_changed"
  | "default_branch_change_required"
  | "retarget_failed"
  | "onboarding_failed";

export type OnboardingStatus =
  | {
      status: "ok";
      routinesReady: boolean;
      redirectedPRs: number;
      policyDelivery: PolicyDeliveryState;
    }
  | {
      status: "error";
      errorCode: OnboardingErrorCode;
    };

export function classifyOnboardingError(error: unknown): OnboardingErrorCode {
  const message = error instanceof Error ? error.message : "";
  if (message === "Invalid workspace ID") return "invalid_workspace_id";
  if (message === "Missing GITHUB_TOKEN") return "github_auth_error";
  if (
    message === "Unknown repo" ||
    message === "Nombre de proyecto no válido" ||
    message === "Se requiere un proyecto nuevo"
  )
    return "invalid_repo";
  if (message === "Configuración de CI inválida") return "invalid_ci_config";
  if (message === "Verificar propietario, estado y rama inicial") return "repo_not_ready";
  if (message === "SHA inválido") return "invalid_sha";
  if (message === "Workflow de CI inactivo") return "ci_workflow_inactive";
  if (message === "Cambió develop durante el alta") return "develop_changed";
  if (message.startsWith("Completar el cambio de rama con bun run onboard"))
    return "default_branch_change_required";
  if (message === "Respuesta de PRs inválida" || message === "Verificar cambio de base del PR")
    return "retarget_failed";
  if (
    message === "Falta el workflow configurado" ||
    message === "Workflow no válido" ||
    message === "No se pudo leer el workflow" ||
    message === "Revisar YAML de CI" ||
    /^(CI |Falta |Los jobs|El CI |Inspeccionar )/.test(message)
  )
    return "ci_validation_failed";
  const http = message.match(/\bHTTP (\d{3})$/);
  if (http) {
    const code = Number(http[1]);
    if (code === 401 || code === 403) return "github_auth_error";
    if (code === 404) return "github_not_found";
    if (code === 429) return "github_rate_limited";
    return "github_api_error";
  }
  return "onboarding_failed";
}
