import type { Batch } from "../worker";
import { integrationPayload, repairPayload } from "./integration";
import type { LoopBudget } from "./loop-budget";
import {
  assessmentModel,
  canAssess,
  proposeRepair,
  repairModel,
  resolutionSelector,
} from "./manual";
import { reviewMode } from "./primary-review";
import {
  inspectionOnly,
  integrationReview,
  reviewCredentials,
  type Selector,
} from "./review-model";
import { fireRoutine } from "./routine";

type Integration = NonNullable<Batch["review"]>;
type Mode = ReturnType<typeof reviewMode>;
// The operator picks a mode. Execution capabilities, including whether to
// checkpoint a pending external job, stay inside the adapter.
const execution = {
  github: { primary: true, queued: true },
  codex: { primary: true, queued: false },
  routine: { primary: false, queued: false },
} satisfies Record<Mode, { primary: boolean; queued: boolean }>;

export function batchReviews(env: Record<string, string | undefined>) {
  return {
    queued(repo: string) {
      return execution[reviewMode(repo, env)].queued;
    },
    tracksDelay(selector: Selector, tier?: "simple" | "standard" | "complex") {
      return tier
        ? selector[tier] === assessmentModel
        : [selector.simple, selector.standard, selector.complex].includes(assessmentModel);
    },
    canAssess(repo: string, budget: LoopBudget) {
      return canAssess(repo, env, budget);
    },
    reassess: resolutionSelector,
    classify: integrationReview,
    isRepair(b: Batch) {
      return b.review?.model === repairModel;
    },
    repairPlan(batch: Batch): Integration {
      const plan = integrationReview(batch);
      return { ...plan, model: repairModel, reasons: [...plan.reasons, "scope-repair"] };
    },
    start(batch: Batch, mode: Mode, fix: boolean) {
      const { primary, queued } = execution[mode];
      if (!primary || batch.items.some(inspectionOnly)) return;
      if (fix) batch.reviewFix = true;
      if (!fix || queued) batch.primaryReviews = [];
      if (queued) batch.cloud = { phase: fix ? "sending" : "review", jobs: [] };
    },
    propose(
      batch: Batch,
      budget: LoopBudget,
      request: typeof fetch,
      evidence: Parameters<typeof proposeRepair>[3],
      automatic: boolean,
    ) {
      return proposeRepair(
        budget.meter(request, batch.repo, "repair"),
        batch.repo,
        env,
        evidence,
        batch.items[0].paths,
        automatic,
      );
    },
    session(repo: string, plan?: Integration) {
      const model = plan?.model ?? repairModel;
      const { id, token } = reviewCredentials(repo, model, env);
      return {
        id,
        send(
          batch: Batch,
          budget: LoopBudget,
          request: typeof fetch,
          proposal?: { path?: string; reason: string },
        ) {
          if (batch.repo !== repo || batch.review?.model !== model)
            throw Error("Review target changed");
          const payload = batch.scopeRepair
            ? repairPayload(batch, proposal)
            : integrationPayload(batch);
          return fireRoutine(budget, id, token, payload, request);
        },
      };
    },
  };
}
export type BatchReviews = ReturnType<typeof batchReviews>;
