import type { EligibilityStatus } from "../eligibility";
import type { PlanNote } from "../planning-notes";
import type { Batch } from "../worker";
import { reviewAstra } from "./astra-review";
import type { AstraScope, ScopeResult } from "./astra-scope";
import type { LoopBudget } from "./loop-budget";
import type { reviewMode } from "./primary-review";
import { primaryTier, reviewCredentials, type Selector } from "./review-model";
import { astraKey } from "./review-selector";

export { AstraScope as ScopeReviews, type ScopeFinding, type ScopeResult } from "./astra-scope";

type Environment = Record<string, string | undefined>;
export const assessmentModel = "astra";
export const repairModel = "opus";
export type Assessment = {
  interrupted?: boolean;
  reassess?: "manual" | "inspection";
  sha256?: string;
  proposal?: Awaited<ReturnType<typeof reviewAstra>>;
};

// Never mutate the saved project selector when escalating one attempt.
export function resolutionSelector(
  saved: Selector,
  mode: ReturnType<typeof reviewMode>,
  reassess?: Assessment["reassess"],
): Selector {
  const override =
    mode === "github"
      ? assessmentModel
      : mode === "codex" && reassess === "manual"
        ? repairModel
        : undefined;
  return override
    ? { ...saved, simple: override, standard: override, complex: override }
    : { ...saved };
}
export function canAssess(repo: string, env: Environment, budget: LoopBudget) {
  return budget.canSelect() && !budget.cooling("OpenAI", astraKey(repo, env));
}
export function proposeRepair(
  request: typeof fetch,
  repo: string,
  env: Environment,
  evidence: Parameters<typeof reviewAstra>[2],
  paths: string[],
  automatic: boolean,
) {
  return reviewAstra(request, astraKey(repo, env), evidence, paths, true, automatic);
}
function repairCredentials(repo: string, env: Environment) {
  return reviewCredentials(repo, repairModel, env);
}
export function routinesReady(repo: string, env: Environment) {
  try {
    return reviewCredentials(repo, "sonnet", env).id !== repairCredentials(repo, env).id;
  } catch {
    return false;
  }
}
export function scopeOutcome(
  result: Exclude<ScopeResult, "allow">,
  detail: ReturnType<AstraScope["latest"]> | null,
  reject?: (reason: string) => void,
) {
  const astraReason = detail?.verdict === "manual" && detail.reason ? detail.reason : undefined;
  if (result === "manual")
    reject?.(
      astraReason
        ? "Astra requiere revisión manual del diff: " + astraReason
        : "Astra requiere revisión manual del diff.",
    );
  if (result === "error") reject?.("No se pudo confirmar la evaluación de Astra.");
  const eligibility: EligibilityStatus =
    result === "manual"
      ? {
          status: "excluded",
          source: "worker",
          reasons: ["astra-manual"],
          ...(detail?.model && detail.model !== "Astra" ? { astraModel: detail.model } : {}),
          ...(astraReason ? { astraReason } : {}),
        }
      : result === "error"
        ? { status: "excluded", source: "worker", reasons: ["astra-error"] }
        : {
            status: "waiting",
            source: "worker",
            reason:
              result === "pending"
                ? "astra-pending"
                : result === "backoff"
                  ? "astra-backoff"
                  : "astra-unavailable",
          };
  const note: PlanNote = {
    status: result === "pending" || result === "backoff" ? "eligible" : "blocked",
    reason:
      result === "manual"
        ? astraReason
          ? "Astra requiere revisión manual del diff: " + astraReason
          : "Astra requiere revisión manual del diff."
        : result === "error"
          ? "No se pudo confirmar la evaluación de Astra. Podés reintentarla manualmente."
          : result === "pending"
            ? "Astra está evaluando el diff."
            : result === "backoff"
              ? "El proveedor limitó las consultas. El worker reintentará la evaluación automáticamente."
              : "No se pudo confirmar la evaluación del diff. Se volverá a intentar.",
  };
  return { eligibility, note };
}
// A completed escalation is evidence for the same reviewer and tier only.
// Adapt this batch's snapshot, leaving the owner's saved selectors intact.
export function applyLoopHistory(history: Batch[], selector: Selector) {
  const attempts = new Map(history.map((batch) => [batch.id, batch]));
  const cutoff = Date.now() - 30 * 86_400_000;
  for (const batch of history) {
    if (
      batch.started < cutoff ||
      batch.state !== "done" ||
      batch.manual !== false ||
      batch.astra?.reassess !== "manual" ||
      batch.astra.proposal?.verdict !== "ok" ||
      !batch.isolatedFrom ||
      batch.items.length !== 1
    )
      continue;
    const item = batch.items[0];
    const prior = attempts
      .get(batch.isolatedFrom)
      ?.primaryReviews?.find(
        (v) => v.pr === item.pr && v.head_sha === item.head_sha && v.verdict === "manual",
      );
    if (!prior || !["haiku", "sonnet", "codex"].includes(prior.reviewer)) continue;
    const tier = primaryTier(prior.reasons);
    if (selector[tier] === prior.reviewer) selector[tier] = "astra";
  }
}
