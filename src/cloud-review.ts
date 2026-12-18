import { randomBytes } from "node:crypto";
import type { API } from "./github";
import type { Batch } from "./worker";
import { fullName } from "./queue";
import { independentRoutine, astraKey } from "./review-selector";
import { reviewAstra } from "./astra-review";
import { decision, prepareReview, type PrimaryReview } from "./primary-review";
import { fromGitHub, oid } from "./review-patch";
import {
  githubFeedback,
  githubPlan,
  requestCodex,
  type CloudPlan,
} from "./github-review";

type Settings = Record<string, string | undefined>;
type Task = { id: string; session: string; started: number };
type Job = CloudPlan & {
  commentId?: number;
  task?: Task;
  primary?: PrimaryReview["primary"];
  validating?: Task;
};
export type CloudState = {
  phase: "review" | "sending" | "integration";
  jobs: Job[];
};
export type CloudBatch = Batch & {
  cloud: CloudState;
  primaryReviews: PrimaryReview[];
};
type Context = {
  api: API;
  request: typeof fetch;
  env: Settings;
  save: () => void;
  beforeSend: () => Promise<void>;
};

function routineRole(model: Job["reviewer"]) {
  if (model === "haiku" || model === "sonnet" || model === "opus")
    return `${model}-review` as const;
  throw Error("Modelo sin rutina de revisión");
}

async function fire(
  ctx: Context,
  b: CloudBatch,
  job: Job,
  validation: boolean,
): Promise<Task> {
  const model = job.reviewer;
  const role = validation ? ("opus-validation" as const) : routineRole(model);
  const config = independentRoutine(b.repo, role, ctx.env);
  const id = randomBytes(16).toString("hex");
  // The routine reads the pinned diff from GitHub. A primary proposal is
  // untrusted evidence, never a field that controls where to publish.
  const text = JSON.stringify({
    mode: role,
    id,
    repository: fullName(b.repo),
    pr: job.pr,
    head_sha: job.head_sha,
    base: "develop",
    base_sha: b.base_sha,
    branch: "claude/review-" + id,
    ...(validation
      ? {
          codex_reviews: job.feedback.ids,
          codex_comments: job.feedback.comments,
          primary_model: job.primary?.model,
          haiku:
            job.reviewer !== "codex" && job.primary?.verdict === "block"
              ? // Existing Opus routines read proposals from the legacy haiku field.
                {
                  path: job.primary.path,
                  reason:
                    job.reviewer === "haiku"
                      ? job.primary.reason
                      : "[" + job.primary.model + "] " + job.primary.reason,
                }
              : undefined,
        }
      : {}),
  });
  const started = Date.now();
  const res = await ctx.request(
    "https://api.anthropic.com/v1/claude_code/routines/" + config.id + "/fire",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: "Bearer " + config.token,
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
      },
      body: JSON.stringify({ text }),
    },
  );
  if (!res.ok) throw Error("No se confirmó la rutina");
  const session = (await res.json()).claude_code_session_id;
  if (typeof session !== "string" || !/^(?:session|cse)_[\w-]+$/.test(session))
    throw Error("Sesión de revisión inválida");
  return { id, session, started };
}

async function result(api: API, b: CloudBatch, job: Job, task: Task) {
  const branch = "claude/review-" + task.id;
  const refs = await api("git/matching-refs/heads/" + branch);
  if (!Array.isArray(refs)) throw Error("Respuesta de GitHub inválida");
  const ref = refs.find((x: any) => x.ref === "refs/heads/" + branch);
  if (!ref) return;
  if (!oid.test(ref.object.sha) || ref.object.type !== "commit")
    throw Error("Referencia inválida");
  const commit = await api("commits/" + ref.object.sha);
  const lines = commit.commit.message.split("\n");
  if (
    commit.sha !== ref.object.sha ||
    commit.parents?.length !== 1 ||
    commit.parents[0].sha !== b.base_sha ||
    commit.files?.length !== 0 ||
    commit.stats?.total !== 0 ||
    lines[0] !==
      "Stitch-Review: " + task.id + " " + job.pr + " " + job.head_sha ||
    !lines.includes(
      "Claude-Session: https://claude.ai/code/" +
        task.session.replace(/^cse_/, "session_"),
    ) ||
    lines.filter((s: string) => s.startsWith("Claude-Session:")).length !== 1
  )
    throw Error("Resultado de rutina sin correlación");
  return { body: lines[1], durationMs: Date.now() - task.started };
}

// A restart after the outbound request but before persisting its receipt must
// never duplicate a mention, validation or integration.
async function send(ctx: Context, b: CloudBatch, fn: () => Promise<void>) {
  await ctx.beforeSend();
  b.cloud.phase = "sending";
  ctx.save();
  await fn();
  b.cloud.phase = "review";
  ctx.save();
}

async function advanceJob(ctx: Context, b: CloudBatch, job: Job) {
  const item = b.items.find(
    (i) => i.pr === job.pr && i.head_sha === job.head_sha,
  )!;
  if (!job.primary) {
    if (job.reviewer === "codex") {
      job.feedback = await githubFeedback(ctx.api, item);
      if (job.feedback.requested) throw Error("Cambios solicitados");
      if (job.feedback.verdict === "pending") return;
      if (job.feedback.verdict === undefined) {
        if (job.commentId || !job.requestCodex) return;
        await send(ctx, b, async () => {
          job.commentId = await requestCodex(ctx.api, job);
        });
        return;
      }
      job.primary = {
        model: "codex-cloud",
        durationMs: Date.now() - b.started,
        verdict: job.feedback.verdict,
        path: job.feedback.path,
        reason: job.feedback.summary
          ? "GitHub · resumen de Codex " + job.feedback.summary.id
          : "GitHub · reviews " + job.feedback.ids.join(", "),
      };
    } else if (job.reviewer === "astra") {
      const key = astraKey(b.repo, ctx.env);
      // Re-read pinned commits instead of persisting source text in SQLite.
      const source = await fromGitHub(ctx.api, b.repo, b.base_sha, item);
      const plan = prepareReview(source, b.attempt, b.selector);
      if (plan.sha256 !== job.sha256 || plan.model !== "astra")
        throw Error("Cambió la revisión de Astra");
      if (b.astra) {
        if (b.astra.sha256 !== plan.sha256 || !b.astra.proposal)
          throw Error("Cambió la propuesta de Astra");
        job.primary = b.astra.proposal;
      } else {
        await send(ctx, b, async () => {
          job.primary = await reviewAstra(
            ctx.request,
            key,
            plan.evidence,
            item.paths,
          );
        });
      }
    } else {
      if (!job.task) {
        await send(ctx, b, async () => {
          job.task = await fire(ctx, b, job, false);
        });
        return;
      }
      const reply = await result(ctx.api, b, job, job.task);
      if (!reply) return;
      job.primary = {
        model: job.reviewer,
        durationMs: reply.durationMs,
        ...decision(
          reply.body,
          ["ok", "block", "uncertain"] as const,
          item.paths,
        ),
      };
    }
    ctx.save();
  }
  // An existing Codex finding still counts for any primary reviewer.
  // Preserve the primary result while a concurrent GitHub review is running.
  if (job.reviewer !== "codex" && !job.validating) {
    job.feedback = await githubFeedback(ctx.api, item);
    if (job.feedback.verdict === "pending") return;
  }
  if (
    job.feedback.requested ||
    (job.feedback.path && !item.paths.includes(job.feedback.path))
  )
    throw Error("Revisión fuera de alcance");
  const { primary, feedback, pr, head_sha, reviewer, reasons, sha256 } = job;
  if (!primary) throw Error("Revisión primaria incompleta");
  // A Codex COMMENTED review without inline findings can leave the original
  // vote inconclusive. On explicit reassessment, send its review IDs to Opus
  // for a separate decision. Unknown summaries still require inspection.
  const validateComment =
    b.astra?.reassess === "manual" &&
    primary.verdict === "ok" &&
    feedback.verdict === "uncertain" &&
    feedback.ids.length > 0 &&
    feedback.summary?.state !== "UNKNOWN";
  const uncertain =
    primary.verdict === "uncertain" ||
    (feedback.verdict === "uncertain" && !validateComment);
  let validation: PrimaryReview["validation"];
  if (
    primary.verdict === "block" ||
    feedback.verdict === "block" ||
    validateComment
  ) {
    if (!job.validating) {
      await send(ctx, b, async () => {
        job.validating = await fire(ctx, b, job, true);
      });
      return;
    }
    const reply = await result(ctx.api, b, job, job.validating);
    if (!reply) return;
    validation = {
      model: "opus",
      durationMs: reply.durationMs,
      ...decision(
        reply.body,
        ["confirm", "dismiss", "uncertain"] as const,
        item.paths,
      ),
    };
  }
  const entry = { pr, head_sha, reviewer, reasons, sha256, primary };
  b.primaryReviews.push(
    validation
      ? {
          ...entry,
          validation,
          verdict:
            validation.verdict === "confirm"
              ? "blocked"
              : uncertain || validation.verdict === "uncertain"
                ? "manual"
                : "ok",
        }
      : {
          ...entry,
          validation: undefined,
          verdict: uncertain ? "manual" : "ok",
        },
  );
  ctx.save();
}

export async function advanceCloud(b: CloudBatch, ctx: Context) {
  if (b.cloud.phase !== "review") throw Error("Envío sin confirmar");
  if (!b.cloud.jobs.length) {
    const jobs: Job[] = [];
    for (const item of b.items) {
      const source = await fromGitHub(ctx.api, b.repo, b.base_sha, item);
      const feedback = await githubFeedback(ctx.api, item);
      jobs.push(githubPlan(source, feedback, b.attempt, b.selector));
    }
    // Preflight every route before notifying even the first PR.
    independentRoutine(b.repo, "opus-validation", ctx.env);
    for (const { reviewer } of jobs) {
      if (reviewer === "astra") astraKey(b.repo, ctx.env);
      else if (reviewer !== "codex")
        independentRoutine(b.repo, routineRole(reviewer), ctx.env);
    }
    b.cloud.jobs = jobs;
    ctx.save();
  }
  for (const job of b.cloud.jobs) {
    if (
      !b.primaryReviews.some(
        (r) => r.pr === job.pr && r.head_sha === job.head_sha,
      )
    )
      await advanceJob(ctx, b, job);
  }
  return b.items.length === b.primaryReviews.length;
}

export async function reviewsUnchanged(b: Batch, api: API) {
  if (!b.cloud) return true;
  for (const item of b.items) {
    const job = b.cloud.jobs.find(
      (j) => j.pr === item.pr && j.head_sha === item.head_sha,
    );
    if (
      !job ||
      !b.primaryReviews?.some(
        (r) =>
          r.pr === item.pr &&
          r.head_sha === item.head_sha &&
          r.verdict === "ok",
      )
    )
      return false;
    const current = await githubFeedback(api, item);
    if (current.requested || current.digest !== job.feedback.digest)
      return false;
    // Keep the primary vote pinned to its input and also check new feedback
    // on the correction now visible on the same PR.
    if (b.direct && b.head && b.head !== item.head_sha) {
      const final = await githubFeedback(api, {
        pr: item.pr,
        head_sha: b.head,
      });
      if (final.requested || (final.verdict && final.verdict !== "ok"))
        return false;
    }
  }
  return true;
}
