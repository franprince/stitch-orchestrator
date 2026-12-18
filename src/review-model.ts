import type { Repo } from "./queue";
import { isTriggerId } from "./routine";

export type ReviewInput = {
  paths: string[];
  lines?: number;
  conflict?: boolean;
  incomplete?: boolean;
};
export const backendPath = (p: string) =>
  /(^|\/)(server|backend|api)|\.server\.[jt]sx?$/i.test(p);
export const inspectionOnly = (i: ReviewInput) =>
  i.paths.some(backendPath) &&
  ((i.lines ?? Infinity) > 1250 ||
    i.paths.some((p) => /database|backup|restore/i.test(p)));

export function classifyReview(items: ReviewInput[], attempt: number) {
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
  if (lines >= 400) reasons.push("large-diff");
  if (paths.length >= 8) reasons.push("many-files");
  if (
    paths.some((p) =>
      /^(helper\/|extension\/background\.)|\/(workers?|storage|sync|cache|state|queues?|native|ipc)([./-]|$)/i.test(
        p,
      ),
    )
  )
    reasons.push("shared-state-or-native");
  const model = reasons.length ? ("opus" as const) : ("sonnet" as const);
  return { model, reasons, lines, files: paths.length };
}

export function reviewCredentials(
  repo: Repo,
  model: "sonnet" | "opus" | "haiku-review" | "opus-validation",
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
