import { createHash } from "node:crypto";
import type { API } from "./github";
import type { Item } from "./candidate";
import { prepareReview } from "./primary-review";
import type { Source } from "./review-patch";

// GraphQL returns Bot.login without the REST [bot] suffix. Do not trust
// display names, ordinary issue comments or text in the PR description.
export function codexBot(login: unknown, type: unknown) {
  return (
    type === "Bot" &&
    (login === "chatgpt-codex-connector[bot]" ||
      login === "chatgpt-codex-connector")
  );
}

function page(data: any): any[] {
  if (
    !Array.isArray(data) ||
    data.length >= 100 ||
    data.some((r) => !Number.isSafeInteger(r?.id) || r.id < 1 || !r.user?.login)
  )
    throw Error("Listado de reviews incompleto");
  return data;
}
export async function githubFeedback(
  api: API,
  item: Pick<Item, "pr" | "head_sha">,
) {
  const path = "pulls/" + item.pr;
  const all = page(await api(path + "/reviews?per_page=100"));
  const requested = all.some((r) => r.state === "CHANGES_REQUESTED");
  const reviews = all.filter(
    (r) =>
      codexBot(r.user.login, r.user.type) &&
      r.commit_id === item.head_sha &&
      !["PENDING", "DISMISSED"].includes(r.state),
  );
  const ids = reviews.map((r) => r.id);
  const notes = reviews.length
    ? page(await api(path + "/comments?per_page=100")).filter(
        (n) =>
          ids.includes(n.pull_request_review_id) &&
          !n.in_reply_to_id &&
          codexBot(n.user.login, n.user.type),
      )
    : [];
  if (
    notes.some(
      (n) => n.commit_id !== item.head_sha || !n.path || !n.body?.trim(),
    )
  )
    throw Error("Comentario de Codex sin evidencia verificable");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        reviews.map((r) => [r.id, r.state, r.body, r.submitted_at]),
        notes.map((n) => [n.id, n.path, n.body, n.updated_at]),
      ]),
    )
    .digest("hex");
  // COMMENTED is not approval. Forward all inline findings, independently
  // of severity icons or Markdown, to the validator for the same revision.
  const verdict = !reviews.length
    ? undefined
    : notes.length
      ? ("block" as const)
      : reviews.every((r) => r.state === "APPROVED")
        ? ("ok" as const)
        : ("uncertain" as const);
  return {
    requested,
    digest,
    ids,
    comments: notes.map((n) => n.id as number),
    path: String(notes[0]?.path ?? ""),
    verdict,
  };
}

export function githubPlan(
  source: Source,
  feedback: Awaited<ReturnType<typeof githubFeedback>>,
  attempt = 1,
) {
  const { model, reasons, sha256 } = prepareReview(source, attempt);
  const item = source.item;
  if (
    feedback.requested ||
    (feedback.path && !item.paths.includes(feedback.path))
  )
    throw Error("El PR requiere revisión de GitHub");
  return {
    pr: item.pr,
    head_sha: item.head_sha,
    reviewer: model,
    reasons,
    sha256,
    feedback,
    requestCodex: model === "codex" && !feedback.ids.length,
  };
}

export type CloudPlan = ReturnType<typeof githubPlan>;

export async function requestCodex(api: API, job: CloudPlan) {
  if (
    job.reviewer !== "codex" ||
    !job.requestCodex ||
    job.feedback.ids.length ||
    job.feedback.requested
  )
    throw Error("El clasificador no autorizó el pedido");
  const body = "@codex review";
  const response = await api("issues/" + job.pr + "/comments", "POST", {
    body,
  });
  if (
    !Number.isSafeInteger(response?.id) ||
    response.id < 1 ||
    response.body !== body
  )
    throw Error("Pedido sin confirmar");
  return response.id as number;
}
