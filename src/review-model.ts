import type { Repo } from "./queue";
import { groupedSourceFiles, maxAutoMergeLines } from "./batch-limits";
import { isTriggerId } from "./routine";

export type PrimaryModel = "haiku" | "codex" | "astra" | "sonnet" | "opus";
export type IntegrationModel = "sonnet" | "opus";
export type Selector = {
  lines: number;
  files: number;
  simple: PrimaryModel;
  standard: PrimaryModel;
  complex: PrimaryModel;
  standardBatch: IntegrationModel;
  complexBatch: IntegrationModel;
};
export const defaults: Readonly<Selector> = {
  lines: 400,
  files: 8,
  simple: "haiku",
  standard: "codex",
  complex: "codex",
  standardBatch: "sonnet",
  complexBatch: "opus",
};

export function primaryTier(reasons: string[]) {
  if (
    reasons.some((r) => !["code", "style", "wording", "mechanical"].includes(r))
  )
    return "complex";
  return reasons.includes("code") ? "standard" : "simple";
}

export const thresholds = ({ lines, files } = defaults) => ({ lines, files });
export function sizeReasons(lines: number, files: number, selector = defaults) {
  const reasons: string[] = [];
  if (lines >= selector.lines) reasons.push("large-diff");
  if (files >= selector.files) reasons.push("many-files");
  return reasons;
}

export type ReviewInput = {
  paths: string[];
  lines?: number;
  conflict?: boolean;
  incomplete?: boolean;
};
export const backendPath = (p: string) =>
  /(^|\/)(server|backend|api)|\.server\.[jt]sx?$/i.test(p);
export const exceedsGroupSize = (files: number, lines: number) =>
  files > groupedSourceFiles || lines > maxAutoMergeLines;
export const largeChange = (i: ReviewInput) =>
  exceedsGroupSize(i.paths.length, i.lines ?? 0);
export const inspectionOnly = (i: ReviewInput) =>
  i.paths.some((p) => backendPath(p) && !p.startsWith("tests/")) &&
  ((i.lines ?? Infinity) > maxAutoMergeLines ||
    i.paths.some((p) => /database|backup|restore/i.test(p)));

export function requiresOpus(reasons: string[]) {
  return reasons.some((reason) =>
    [
      "backend",
      "ci-retry",
      "source-ci-failure",
      "isolated-recovery",
      "grouped-recovery",
    ].includes(reason),
  );
}

export function classifyReview(
  items: ReviewInput[],
  attempt: number,
  selector = defaults,
) {
  const paths = items.flatMap((i) => i.paths);
  const lines = items.reduce((sum, i) => sum + (i.lines ?? 0), 0);
  const reasons: string[] = [];
  if (paths.some(backendPath)) reasons.push("backend");
  if (attempt > 1) reasons.push("ci-retry");
  if (items.some((i) => i.conflict)) reasons.push("conflict");
  if (
    items.some(
      (i) => i.incomplete || !Number.isSafeInteger(i.lines) || i.lines! < 0,
    )
  )
    reasons.push("incomplete-diff");
  reasons.push(...sizeReasons(lines, paths.length, selector));
  if (
    paths.some((p) =>
      /^(helper\/|extension\/background\.)|\/(workers?|storage|sync|cache|state|queues?|native|ipc)([./-]|$)/i.test(
        p,
      ),
    )
  )
    reasons.push("shared-state-or-native");
  const model: IntegrationModel = requiresOpus(reasons)
    ? "opus"
    : reasons.length
      ? selector.complexBatch
      : selector.standardBatch;
  return { model, reasons, lines, files: paths.length };
}

export function integrationReview(
  batch: {
    items: (ReviewInput & { queuedReview?: { parent?: string } })[];
    attempt: number;
    sourceFailures?: unknown[];
    isolatedFrom?: string;
  },
  selector = defaults,
) {
  const result = classifyReview(batch.items, batch.attempt, selector);
  if (batch.sourceFailures?.length) result.reasons.push("source-ci-failure");
  if (batch.isolatedFrom) result.reasons.push("isolated-recovery");
  if (batch.items.some((i) => i.queuedReview?.parent))
    result.reasons.push("grouped-recovery");
  if (requiresOpus(result.reasons) || batch.items.some(largeChange))
    result.model = "opus";
  return result;
}

export function reviewCredentials(
  repo: Repo,
  model:
    | IntegrationModel
    | "haiku-review"
    | "sonnet-review"
    | "opus-review"
    | "opus-validation",
  env: Record<string, string | undefined>,
) {
  const prefix =
    repo.toUpperCase().replaceAll("-", "_") +
    (model === "sonnet" ? "" : "_" + model.toUpperCase().replaceAll("-", "_")) +
    "_ROUTINE_";
  const id = env[prefix + "ID"],
    token = env[prefix + "TOKEN"];
  if (!isTriggerId(id) || !token)
    throw Error("Missing " + model + " routine for " + repo);
  return { id, token };
}
