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
function summaryDetails(body: unknown):
  | {
      commit?: string;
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
  if (!header) return { state: "UNKNOWN" };
  try {
    const code = JSON.parse(header[1]).code_review;
    const commit = code?.commit_sha;
    if (typeof commit !== "string" || !oid.test(commit)) return { state: "UNKNOWN" };
    if (code.status === "running") return { commit, state: "RUNNING" };
    if (code.status !== "completed") return { commit, state: "UNKNOWN" };
    // The completed state ends the wait for the bot, but null is not a verdict.
    if (code.has_any_findings === null && code.has_unresolved_findings === null)
      return { commit, state: "UNKNOWN", completedWithoutVerdict: true };
    if (code.has_any_findings === false && code.has_unresolved_findings === false)
      return { commit, state: "CLEAN" };
    if (code.has_any_findings === true) return { commit, state: "FINDINGS" };
    return { commit, state: "UNKNOWN" };
  } catch {
    return { state: "UNKNOWN" };
  }
}

function codexSummary(body: unknown, head: string) {
  const summary = summaryDetails(body);
  if (!summary) return;
  if (!oid.test(head)) return "UNKNOWN";
  if (!summary.commit || summary.commit === head) return summary.state;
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

export async function githubFeedback(
  api: API,
  item: Pick<Item, "pr" | "head_sha">,
  orchestrator?: { includeEarlier: boolean; localCommand: () => number | null | undefined },
) {
  const path = "pulls/" + item.pr;
  const [issueComments, rawReviews] = await Promise.all([
    discussion(api, item.pr),
    api(path + "/reviews?per_page=100"),
  ]);
  const summaries = issueComments
    .filter((c) => codexBot(c.user.login, c.user.type))
    .map((c) => ({ id: c.id as number, ...summaryDetails(c.body) }))
    .filter((c) => c.state);
  // A maintainer can request review directly on GitHub, without a local
  // receipt. The bot edits its summary in place, so compare activity times.
  // Older summaries can remain after a new one answers the command.
  // at() below still rejects multiple summaries for the same head.
  const response =
    summaries.find((c) => c.commit === item.head_sha) ??
    (summaries.length === 1 ? summaries[0] : undefined);
  const summary = response && issueComments.find((c) => c.id === response.id);
  const commands = orchestrator
    ? issueComments.filter((c) => {
        if (
          c.user.type !== "User" ||
          !["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association) ||
          typeof c.body !== "string" ||
          c.body.trim() !== codexCommand
        )
          return false;
        if (!response || !summary) return true;
        const sent = Date.parse(c.created_at);
        const answered = Date.parse(summary.updated_at ?? summary.created_at);
        return Number.isFinite(sent) && Number.isFinite(answered)
          ? sent >= answered
          : response.commit !== item.head_sha && c.id > summary.id;
      })
    : [];
  const all = page(rawReviews);
  const requested = all.some((r) => r.state === "CHANGES_REQUESTED");
  // Classify both commits from the same read. A later request filtered to
  // the older commit could silently discard new feedback on the live head.
  const prior =
    orchestrator?.includeEarlier &&
    !requested &&
    !commands.length &&
    summaries.length === 1 &&
    summaries[0].state === "CLEAN" &&
    summaries[0].commit !== item.head_sha &&
    !all.some((r) => r.commit_id === item.head_sha || !oid.test(r.commit_id))
      ? summaries[0].commit
      : undefined;
  const relevant = all.filter(
    (r) =>
      codexBot(r.user.login, r.user.type) &&
      (r.commit_id === item.head_sha || (prior && r.commit_id === prior)) &&
      r.state !== "DISMISSED",
  );
  const inline = relevant.some((r) => r.state !== "PENDING")
    ? page(await api(path + "/comments?per_page=100"))
    : [];

  // Read once, after the last GitHub request. A local receipt (even an
  // unconfirmed one) rules out reuse. Only its exact command is local.
  const local = orchestrator?.localCommand();
  // Keep expired commands out of the current head's evidence. They still
  // veto the prior review above, but cannot invalidate a new second opinion.
  const now = Date.now();
  const waiting = commands.filter((c) => {
    const sent = Date.parse(c.created_at);
    return c.id !== local && sent <= now && now - sent < 3_600_000;
  });

  function at(head: string) {
    const matches = summaries.filter((c) => !c.commit || c.commit === head);
    if (matches.length > 1) throw Error("Resúmenes de Codex ambiguos");
    const summary = matches[0];
    const reviews = relevant.filter((r) => r.commit_id === head);
    const ids = reviews.map((r) => r.id);
    const notes = inline.filter(
      (n) =>
        ids.includes(n.pull_request_review_id) &&
        !n.in_reply_to_id &&
        codexBot(n.user.login, n.user.type),
    );
    if (notes.some((n) => n.commit_id !== head || !n.path || !n.body?.trim()))
      throw Error("Comentario de Codex sin evidencia verificable");
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          summary && { id: summary.id, state: summary.state },
          reviews.map((r) => [r.id, r.state, r.body, r.submitted_at]),
          notes.map((n) => [n.id, n.path, n.body, n.updated_at]),
          ...waiting.map((c) => c.id),
        ]),
      )
      .digest("hex");
    // COMMENTED is not approval. Forward all inline findings, independently
    // of severity icons or Markdown, to the validator for the same revision.
    // A command vetoes carried approval but only bot evidence proves an
    // active review. Do not continually renew the global execution slot.
    const running = summary?.state === "RUNNING" || reviews.some((r) => r.state === "PENDING");
    function classify(): "pending" | "block" | "ok" | "uncertain" | undefined {
      if (running || waiting.length) return "pending";
      if (notes.length) return "block";
      // The summary may arrive just before the inline comments.
      if (summary?.state === "FINDINGS") return "pending";
      if (summary?.state === "UNKNOWN" || reviews.some((r) => r.state !== "APPROVED"))
        return "uncertain";
      if (summary?.state === "CLEAN" || reviews.length) return "ok";
    }
    return {
      requested,
      ...(running ? { running: true } : {}),
      summary,
      digest,
      ids,
      comments: notes.map((n) => n.id as number),
      path: String(notes[0]?.path ?? ""),
      verdict: classify(),
    };
  }
  const previous = prior && local === undefined && at(prior);
  return {
    ...at(item.head_sha),
    ...(previous && previous.verdict === "ok"
      ? { earlier: { reviewed: prior, digest: previous.digest } }
      : {}),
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
    approved: row.codexReview === "CLEAN" || row.codexReview === "APPROVED",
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
