import { createHash } from "node:crypto";
import type { Item } from "../candidate";
import type { API } from "../github";
import type { Row } from "../metrics";
import type { Source } from "../review-patch";
import { oid } from "../review-patch";
import { codexCommand } from "./codex";
import { prepareReview } from "./primary-review";
import { defaults } from "./review-model";

// GraphQL returns Bot.login without the REST [bot] suffix. Do not trust
// display names, ordinary issue comments or text in the PR description.
function codexBot(login: unknown, type: unknown) {
  return (
    type === "Bot" &&
    (login === "chatgpt-codex-connector[bot]" || login === "chatgpt-codex-connector")
  );
}

// Codex posts a mutable issue comment even when no formal review is
// submitted. Only accept the observed, versioned code_review header from
// the GitHub App. Its receipt and its reactions do not bind a full SHA.
function summaryDetails(
  body: unknown,
  head: string,
):
  | {
      state: "UNKNOWN" | "RUNNING" | "CLEAN" | "FINDINGS";
      completedWithoutVerdict?: boolean;
    }
  | undefined {
  if (typeof body !== "string" || !body.startsWith("<!-- codex-pull-request-review-summary -->"))
    return;
  const header =
    /^<!-- codex-pull-request-review-summary -->\r?\n<!-- codex-review-state:v1 (\{[^\r\n]+\}) -->(?:\r?\n|$)/.exec(
      body,
    );
  if (!header || !oid.test(head)) return { state: "UNKNOWN" };
  try {
    const code = JSON.parse(header[1]).code_review;
    if (!code || !oid.test(code.commit_sha)) return { state: "UNKNOWN" };
    if (code.commit_sha !== head) return;
    if (code.status === "running") return { state: "RUNNING" };
    if (code.status !== "completed") return { state: "UNKNOWN" };
    // The completed state ends the wait for the bot, but null is not a verdict.
    if (code.has_any_findings === null && code.has_unresolved_findings === null)
      return { state: "UNKNOWN", completedWithoutVerdict: true };
    if (code.has_any_findings === false && code.has_unresolved_findings === false)
      return { state: "CLEAN" };
    if (code.has_any_findings === true) return { state: "FINDINGS" };
    return { state: "UNKNOWN" };
  } catch {
    return { state: "UNKNOWN" };
  }
}

// A clean summary names the full commit it covers. This is only a candidate
// for reuse. The caller must read that revision's feedback and compare both diffs.
function reviewedCommit(body: unknown, head: string) {
  const sha =
    typeof body === "string"
      ? /^<!-- codex-review-state:v1 \{.*?"commit_sha":\s*"([a-f0-9]{40})"/m.exec(body)?.[1]
      : undefined;
  return sha && sha !== head && codexSummary(body, sha) === "CLEAN" ? sha : undefined;
}

function codexSummary(body: unknown, head: string) {
  return summaryDetails(body, head)?.state;
}

function page(data: any, allowFull = false): any[] {
  if (
    !Array.isArray(data) ||
    data.length > (allowFull ? 100 : 99) ||
    data.some((r) => !Number.isSafeInteger(r?.id) || r.id < 1 || !r.user?.login)
  )
    throw Error("Listado de reviews incompleto");
  return data;
}
// The review bot edits a single old comment in place. Read through the
// first short page, refusing overlaps or a full last page at our read limit.
async function discussion(api: API, pr: number) {
  const path = "issues/" + pr + "/comments?per_page=100";
  const comments = [];
  const ids = new Set<number>();
  for (let n = 1; n <= 3; n++) {
    const rows = page(await api(n === 1 ? path : path + "&page=" + n), n < 3);
    for (const row of rows) {
      if (ids.has(row.id)) throw Error("Comentarios de GitHub duplicados");
      ids.add(row.id);
      comments.push(row);
    }
    if (rows.length < 100) break;
  }
  return comments;
}

export async function githubFeedback(api: API, item: Pick<Item, "pr" | "head_sha">) {
  const path = "pulls/" + item.pr;
  const [issueComments, rawReviews] = await Promise.all([
    discussion(api, item.pr),
    api(path + "/reviews?per_page=100"),
  ]);
  const botComments = issueComments.filter((c) => codexBot(c.user.login, c.user.type));
  const earlier = botComments.map((c) => reviewedCommit(c.body, item.head_sha)).filter(Boolean);
  const summaries = botComments
    .map((c) => ({
      id: c.id as number,
      ...summaryDetails(c.body, item.head_sha),
    }))
    .filter((c) => c.state);
  if (summaries.length > 1) throw Error("Resúmenes de Codex ambiguos");
  const summary = summaries[0];
  const prior = earlier.length === 1 && !summary ? earlier[0] : undefined;
  const all = page(rawReviews);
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
  if (notes.some((n) => n.commit_id !== item.head_sha || !n.path || !n.body?.trim()))
    throw Error("Comentario de Codex sin evidencia verificable");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        summary && { id: summary.id, state: summary.state },
        reviews.map((r) => [r.id, r.state, r.body, r.submitted_at]),
        notes.map((n) => [n.id, n.path, n.body, n.updated_at]),
      ]),
    )
    .digest("hex");
  // COMMENTED is not approval. Forward all inline findings, independently
  // of severity icons or Markdown, to the validator for the same revision.
  function classify(): "pending" | "block" | "ok" | "uncertain" | undefined {
    if (summary?.state === "RUNNING") return "pending";
    if (notes.length) return "block";
    // The summary may arrive just before the inline comments.
    if (summary?.state === "FINDINGS") return "pending";
    if (summary?.state === "UNKNOWN" || reviews.some((r) => r.state !== "APPROVED"))
      return "uncertain";
    if (summary?.state === "CLEAN" || reviews.length) return "ok";
  }
  return {
    requested,
    summary,
    ...(prior ? { earlier: prior } : {}),
    digest,
    ids,
    comments: notes.map((n) => n.id as number),
    path: String(notes[0]?.path ?? ""),
    verdict: classify(),
  };
}

export function githubPlan(
  source: Source,
  feedback: Awaited<ReturnType<typeof githubFeedback>>,
  attempt = 1,
  selector = defaults,
) {
  const { model, reasons, sha256 } = prepareReview(source, attempt, selector);
  const item = source.item;
  if (feedback.requested || (feedback.path && !item.paths.includes(feedback.path)))
    throw Error("El PR requiere revisión de GitHub");
  return {
    pr: item.pr,
    head_sha: item.head_sha,
    reviewer: model,
    reasons,
    sha256,
    feedback,
    requestCodex: model === "codex" && feedback.verdict === undefined,
  };
}

export type CloudPlan = ReturnType<typeof githubPlan>;

export async function requestCodex(api: API, job: CloudPlan) {
  if (
    job.reviewer !== "codex" ||
    !job.requestCodex ||
    job.feedback.verdict !== undefined ||
    job.feedback.ids.length ||
    job.feedback.requested
  )
    throw Error("El clasificador no autorizó el pedido");
  return postCodexReview(api, job.pr);
}

export async function postCodexReview(api: API, pr: number) {
  const body = codexCommand;
  const response = await api("issues/" + pr + "/comments", "POST", {
    body,
  });
  if (!Number.isSafeInteger(response?.id) || response.id < 1 || response.body !== body)
    throw Error("Pedido sin confirmar");
  return response.id as number;
}

export function reviewStatus(row: Row) {
  const finding = row.codexReview === "FINDINGS";
  return {
    pending: row.codexReview === "RUNNING",
    finding,
    blocked:
      finding ||
      row.codexReview === "CHANGES_REQUESTED" ||
      row.reviewDecision === "CHANGES_REQUESTED",
  };
}

export type FeedbackState =
  "APPROVED" | "COMMENTED" | "CHANGES_REQUESTED" | ReturnType<typeof codexSummary>;
export function feedbackSummary(p: any): FeedbackState {
  const formal = p.reviews.nodes?.findLast(
    (review: any) =>
      review.commit?.oid === p.headRefOid &&
      codexBot(review.author?.login, review.author?.__typename),
  )?.state;
  // For display only. The worker checks the full REST evidence separately.
  const summaries = (p.comments?.nodes ?? [])
    .filter((c: any) => codexBot(c?.author?.login, c?.author?.__typename))
    .map((c: any) => codexSummary(c.body, p.headRefOid))
    .filter(Boolean);
  return formal ?? (summaries.length > 1 ? "UNKNOWN" : summaries[0]);
}
