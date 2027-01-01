import { randomBytes } from "node:crypto";
import { inspectConcurrency } from "../batch-limits";
import { createLimiter, mapWithConcurrency } from "../concurrency";
import type { API } from "../github";
import { fullName } from "../queue";
import type { BatchReason } from "../reasons";
import { fromGitHub, oid, type Source } from "../review-patch";
import type { Batch } from "../worker";
import { reviewAstra } from "./astra-review";
import { type CloudPlan, githubFeedback, githubPlan, requestCodex } from "./github-review";
import type { LoopBudget } from "./loop-budget";
import { ModelHTTPError } from "./openai-responses";
import { decision, type PrimaryReview, prepareReview } from "./primary-review";
import { astraKey, independentRoutine } from "./review-selector";
import { fireRoutine, isRejected, routineLimited } from "./routine";

export const MAX_ROUTINE_DISPATCH_RETRIES = 5;
const INITIAL_ROUTINE_BACKOFF_MINUTES = 2;
const MAX_ROUTINE_BACKOFF_MINUTES = 30;

export function routineDispatchRetryAt(failures: number, now = Date.now(), providerRetryAt = 0) {
  const backoffMinutes = Math.min(
    MAX_ROUTINE_BACKOFF_MINUTES,
    INITIAL_ROUTINE_BACKOFF_MINUTES * 2 ** Math.max(0, failures - 1),
  );
  return Math.max(providerRetryAt, now + backoffMinutes * 60_000);
}

export function classifyRoutineRejection(error: unknown, currentFailures = 0, now = Date.now()) {
  if (!isRejected(error)) return null;
  const detail = error.message;
  if (!routineLimited(error))
    return {
      kind: "hold" as const,
      clearFailures: true as const,
      detail,
      message: `Se rechazó el envío de la rutina (${detail}). Revisá credenciales o configuración de la rutina.`,
      reason: { code: "routine_dispatch_rejected" as const, params: { detail } },
    };
  const failures = currentFailures + 1;
  if (failures > MAX_ROUTINE_DISPATCH_RETRIES)
    return {
      kind: "hold" as const,
      clearFailures: false as const,
      failures,
      detail,
      message: `Se agotaron los reintentos de rutina (${detail}).`,
      reason: { code: "routine_retry_exhausted" as const, params: { detail } },
    };
  return {
    kind: "defer" as const,
    failures,
    detail,
    retryAt: routineDispatchRetryAt(failures, now, error.retryAt),
  };
}

type Settings = Record<string, string | undefined>;
type Task = { id: string; session: string; started: number };
type Feedback = Awaited<ReturnType<typeof githubFeedback>>;
type Prefetch = {
  source?: Source;
  feedback?: Feedback;
  reply?: Awaited<ReturnType<typeof routineResult>>;
  validatingReply?: Awaited<ReturnType<typeof routineResult>>;
};
type Job = CloudPlan & {
  retryAt?: number;
  failures?: number;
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
  budget: LoopBudget;
  deferRoutine: (until: number) => void;
  hold?: (message: string, reason?: BatchReason) => void;
  api: API;
  request: typeof fetch;
  env: Settings;
  save: () => void;
  beforeSend: (item: Batch["items"][number]) => Promise<void>;
  stopped?: () => boolean;
};

function feedbackKey(item: Pick<Job, "pr" | "head_sha">) {
  return `${item.pr}:${item.head_sha}`;
}

function routineRole(model: Job["reviewer"]) {
  if (model === "haiku" || model === "sonnet" || model === "opus")
    return `${model}-review` as const;
  throw Error("Modelo sin rutina de revisión");
}

async function fire(ctx: Context, b: CloudBatch, job: Job, validation: boolean): Promise<Task> {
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
  const session = await fireRoutine(ctx.budget, config.id, config.token, text, ctx.request);
  if (!session) throw Error("Sesión de revisión inválida");
  return { id, session, started };
}

export class EmptyReviewMessage extends Error {}

class AbortedBeforeSendError extends Error {
  constructor() {
    super("Revisión interrumpida");
  }
}

export async function routineResult(
  api: API,
  b: Pick<Batch, "base_sha">,
  job: Pick<Job, "pr" | "head_sha">,
  task: Task,
) {
  return routineCommit(
    api,
    b.base_sha,
    task,
    "review",
    "Stitch-Review: " + task.id + " " + job.pr + " " + job.head_sha,
  );
}

export async function routineCommit(
  api: API,
  parent: string,
  task: Task,
  mode: "review" | "select",
  header: string,
) {
  const branch = "claude/" + mode + "-" + task.id;
  const refs = await api("git/matching-refs/heads/" + branch);
  if (!Array.isArray(refs)) throw Error("Respuesta de GitHub inválida");
  const ref = refs.find((x: any) => x.ref === "refs/heads/" + branch);
  if (!ref) return;
  if (!oid.test(ref.object.sha) || ref.object.type !== "commit") throw Error("Referencia inválida");
  const commit = await api("commits/" + ref.object.sha);
  const lines = commit.commit.message.split("\n");
  if (
    commit.sha !== ref.object.sha ||
    commit.parents?.length !== 1 ||
    commit.parents[0].sha !== parent ||
    commit.files?.length !== 0 ||
    commit.stats?.total !== 0
  )
    throw Error("Resultado de rutina sin correlación");
  if (mode === "review" && commit.commit.message === "")
    throw new EmptyReviewMessage("Resultado de rutina sin correlación");
  if (
    lines[0] !== header ||
    !lines.includes(
      "Claude-Session: https://claude.ai/code/" + task.session.replace(/^cse_/, "session_"),
    ) ||
    lines.filter((s: string) => s.startsWith("Claude-Session:")).length !== 1
  )
    throw Error("Resultado de rutina sin correlación");
  if (mode === "select") {
    const [subject, body, footer, ...extra] = lines.filter((s: string) => s.trim());
    if (subject !== header || extra.length || !footer?.startsWith("Claude-Session:"))
      throw Error("Invalid selection message");
    return { body, durationMs: Date.now() - task.started };
  }
  return { body: lines[1], durationMs: Date.now() - task.started };
}

type SendFn = (
  item: Batch["items"][number],
  job: Job,
  fn: (api: API) => Promise<void>,
  shouldSend?: (api: API) => Promise<boolean>,
) => Promise<boolean>;

function clearJobRetry(job: Job) {
  delete job.retryAt;
  delete job.failures;
}

function holdOrThrow(ctx: Context, message: string, reason: BatchReason, error: unknown) {
  if (ctx.hold) return ctx.hold(message, reason);
  ctx.save();
  throw error;
}

async function prefetchJob(ctx: Context, b: CloudBatch, job: Job): Promise<Prefetch> {
  const item = b.items.find((i) => i.pr === job.pr && i.head_sha === job.head_sha)!;
  if (!job.primary) {
    if (job.reviewer === "codex") {
      return { feedback: await githubFeedback(ctx.api, item) };
    }
    if (job.reviewer === "astra") {
      astraKey(b.repo, ctx.env);
      if (b.astra) {
        const [source, feedback] = await Promise.all([
          fromGitHub(ctx.api, b.repo, b.base_sha, item),
          githubFeedback(ctx.api, item),
        ]);
        return { source, feedback };
      }
      return { source: await fromGitHub(ctx.api, b.repo, b.base_sha, item) };
    }
    if (job.task) {
      const reply = await routineResult(ctx.api, b, job, job.task);
      if (!reply) return { reply };
      return { reply, feedback: await githubFeedback(ctx.api, item) };
    }
    return {};
  }
  if (job.validating) {
    return { validatingReply: await routineResult(ctx.api, b, job, job.validating) };
  }
  if (job.reviewer !== "codex") {
    return { feedback: await githubFeedback(ctx.api, item) };
  }
  return {};
}

async function advanceJob(
  ctx: Context,
  b: CloudBatch,
  job: Job,
  pre: Prefetch | undefined,
  sendJob: SendFn,
) {
  const item = b.items.find((i) => i.pr === job.pr && i.head_sha === job.head_sha)!;
  let freshAstra = false;
  if (!job.primary) {
    if (job.reviewer === "codex") {
      job.feedback = pre?.feedback ?? (await githubFeedback(ctx.api, item));
      if (job.feedback.requested) throw Error("Cambios solicitados");
      if (job.feedback.verdict === "pending") return;
      if (job.feedback.verdict === undefined) {
        if (job.commentId || !job.requestCodex) return;
        const sent = await sendJob(
          item,
          job,
          async (sendApi) => {
            job.commentId = await requestCodex(sendApi, job);
          },
          async (sendApi) => {
            job.feedback = await githubFeedback(sendApi, item);
            if (job.feedback.requested) throw Error("Cambios solicitados");
            if (job.feedback.verdict === "pending") {
              ctx.save();
              return false;
            }
            return job.feedback.verdict === undefined;
          },
        );
        if (sent || job.feedback.verdict === "pending" || job.feedback.verdict === undefined) {
          return;
        }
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
      const keyValue = astraKey(b.repo, ctx.env);
      // Re-read pinned commits instead of persisting source text in SQLite.
      const source = pre?.source ?? (await fromGitHub(ctx.api, b.repo, b.base_sha, item));
      const plan = prepareReview(source, b.attempt, b.selector);
      if (plan.sha256 !== job.sha256 || plan.model !== "astra")
        throw Error("Cambió la revisión de Astra");
      if (b.astra) {
        if (b.astra.sha256 !== plan.sha256 || !b.astra.proposal)
          throw Error("Cambió la propuesta de Astra");
        job.primary = b.astra.proposal;
      } else {
        await sendJob(item, job, async () => {
          try {
            job.primary = await reviewAstra(ctx.request, keyValue, plan.evidence, item.paths);
            delete job.retryAt;
          } catch (err) {
            // Only a confirmed refusal can release the durable sending claim.
            // The next pass rechecks the pinned diff and beforeSend guards.
            if (!(err instanceof ModelHTTPError && err.status === 429)) throw err;
            job.retryAt = Date.now() + 5 * 60_000;
          }
        });
        if (!job.primary) return;
        freshAstra = true;
      }
    } else {
      if (!job.task) {
        await sendJob(item, job, async () => {
          job.task = await fire(ctx, b, job, false);
          clearJobRetry(job);
        });
        return;
      }
      const reply =
        pre && "reply" in pre ? pre.reply : await routineResult(ctx.api, b, job, job.task);
      if (!reply) return;
      job.primary = {
        model: job.reviewer,
        durationMs: reply.durationMs,
        ...decision(reply.body, ["ok", "block", "uncertain"] as const, item.paths),
      };
    }
    ctx.save();
  }
  // An existing Codex finding still counts for any primary reviewer.
  // Preserve the primary result while a concurrent GitHub review is running.
  if (job.reviewer !== "codex" && !job.validating) {
    job.feedback =
      !freshAstra && pre?.feedback ? pre.feedback : await githubFeedback(ctx.api, item);
    if (job.feedback.verdict === "pending") return;
  }
  if (job.feedback.requested || (job.feedback.path && !item.paths.includes(job.feedback.path)))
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
    primary.verdict === "uncertain" || (feedback.verdict === "uncertain" && !validateComment);
  let validation: PrimaryReview["validation"];
  if (primary.verdict === "block" || feedback.verdict === "block" || validateComment) {
    if (!job.validating) {
      await sendJob(item, job, async () => {
        job.validating = await fire(ctx, b, job, true);
        clearJobRetry(job);
      });
      return;
    }
    const reply =
      pre && "validatingReply" in pre
        ? pre.validatingReply
        : await routineResult(ctx.api, b, job, job.validating);
    if (!reply) return;
    validation = {
      model: "opus",
      durationMs: reply.durationMs,
      ...decision(reply.body, ["confirm", "dismiss", "uncertain"] as const, item.paths),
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
  const itemOrder = new Map(b.items.map((i, idx) => [feedbackKey(i), idx]));
  b.primaryReviews.sort(
    (a, c) => (itemOrder.get(feedbackKey(a)) ?? 0) - (itemOrder.get(feedbackKey(c)) ?? 0),
  );
  ctx.save();
}

export async function advanceCloud(b: CloudBatch, ctx: Context) {
  if (b.cloud.phase !== "review") throw Error("Envío sin confirmar");
  const limit = createLimiter(inspectConcurrency);
  const api = ctx.api;
  let sendingCount = 0;
  let ambiguousFailure = false;
  let aborted = false;
  const isInterrupted = () => aborted || b.state !== "awaiting" || Boolean(ctx.stopped?.());
  const directApi: API = async (path, method, data) => {
    if (isInterrupted()) throw new AbortedBeforeSendError();
    try {
      return await api(path, method, data);
    } catch (error) {
      aborted = true;
      throw error;
    }
  };
  ctx = {
    ...ctx,
    api: (path, method, data) => limit(() => directApi(path, method, data)),
  };
  // A restart after the outbound request but before persisting its receipt must
  // never duplicate a mention, validation or integration.
  const sendJob: SendFn = async (item, job, fn, shouldSend) => {
    if (isInterrupted()) throw Error("Revisión interrumpida");
    return await limit(async () => {
      const turnLimit = createLimiter(1);
      const turnApi: API = (path, method, data) => turnLimit(() => directApi(path, method, data));
      if (isInterrupted()) throw new AbortedBeforeSendError();
      try {
        await ctx.beforeSend(item);
      } catch (error) {
        aborted = true;
        throw error;
      }
      if (isInterrupted()) throw new AbortedBeforeSendError();
      if (shouldSend) {
        let proceed: boolean;
        try {
          proceed = await shouldSend(turnApi);
        } catch (error) {
          aborted = true;
          throw error;
        }
        if (!proceed) return false;
      }
      if (isInterrupted()) throw new AbortedBeforeSendError();
      sendingCount++;
      b.cloud.phase = "sending";
      ctx.save();
      try {
        await fn(turnApi);
      } catch (error) {
        if (error instanceof AbortedBeforeSendError) {
          sendingCount--;
          if (sendingCount === 0 && !ambiguousFailure) {
            b.cloud.phase = "review";
            ctx.save();
          }
          throw error;
        }
        const rejection = classifyRoutineRejection(error, job.failures);
        if (!rejection) {
          ambiguousFailure = true;
          aborted = true;
          throw error;
        }
        console.warn("Review dispatch rejected", b.repo, b.id, rejection.detail);
        sendingCount--;
        if (sendingCount === 0 && !ambiguousFailure) b.cloud.phase = "review";
        if (rejection.kind === "hold") {
          clearJobRetry(job);
          if (!rejection.clearFailures) job.failures = rejection.failures;
          aborted = true;
          holdOrThrow(ctx, rejection.message, rejection.reason, error);
          return false;
        }
        // Only defer this job. Other jobs may still have results to collect.
        job.failures = rejection.failures;
        job.retryAt = rejection.retryAt;
        ctx.deferRoutine(rejection.retryAt);
        ctx.save();
        return true;
      }
      sendingCount--;
      if (sendingCount === 0 && !ambiguousFailure) b.cloud.phase = "review";
      ctx.save();
      return true;
    });
  };
  const initialized = !b.cloud.jobs.length;
  const prefetched = new Map<string, Prefetch>();
  if (initialized) {
    if (isInterrupted()) throw Error("Revisión interrumpida");
    const results = await mapWithConcurrency(
      b.items,
      inspectConcurrency,
      async (item) => {
        if (isInterrupted()) throw Error("Revisión interrumpida");
        try {
          const [source, feedback] = await Promise.all([
            fromGitHub(ctx.api, b.repo, b.base_sha, item),
            githubFeedback(ctx.api, item),
          ]);
          return {
            item,
            source,
            feedback,
            job: githubPlan(source, feedback, b.attempt, b.selector),
          };
        } catch (error) {
          aborted = true;
          throw error;
        }
      },
      isInterrupted,
    );
    if (isInterrupted()) throw Error("Revisión interrumpida");
    const jobs: Job[] = [];
    for (const { item, source, feedback, job } of results) {
      jobs.push(job);
      prefetched.set(feedbackKey(item), { source, feedback });
    }
    // Preflight every route before notifying even the first PR.
    independentRoutine(b.repo, "opus-validation", ctx.env);
    for (const { reviewer } of jobs) {
      if (reviewer === "astra") astraKey(b.repo, ctx.env);
      else if (reviewer !== "codex") independentRoutine(b.repo, routineRole(reviewer), ctx.env);
    }
    b.cloud.jobs = jobs;
    ctx.save();
  }
  const now = Date.now();
  const pending = b.cloud.jobs.filter(
    (job) =>
      (!job.retryAt || job.retryAt <= now) &&
      !b.primaryReviews.some((r) => r.pr === job.pr && r.head_sha === job.head_sha),
  );
  if (!pending.length) return b.items.length === b.primaryReviews.length;
  await mapWithConcurrency(
    pending,
    inspectConcurrency,
    async (job) => {
      if (isInterrupted()) throw Error("Revisión interrumpida");
      try {
        const pre = initialized ? prefetched.get(feedbackKey(job)) : await prefetchJob(ctx, b, job);
        if (isInterrupted()) throw Error("Revisión interrumpida");
        await advanceJob(ctx, b, job, pre, sendJob);
      } catch (error) {
        aborted = true;
        throw error;
      }
    },
    isInterrupted,
  );
  if (isInterrupted()) throw Error("Revisión interrumpida");
  return b.items.length === b.primaryReviews.length;
}

export async function reviewsUnchanged(
  b: Batch,
  api: API,
  options?: { concurrency?: number; stopped?: () => boolean },
) {
  if (!b.cloud) return true;
  const checks: { item: Batch["items"][number]; job: Job }[] = [];
  for (const item of b.items) {
    const job = b.cloud.jobs.find((j) => j.pr === item.pr && j.head_sha === item.head_sha);
    if (
      !job ||
      !b.primaryReviews?.some(
        (r) => r.pr === item.pr && r.head_sha === item.head_sha && r.verdict === "ok",
      )
    )
      return false;
    checks.push({ item, job });
  }
  const concurrency = options?.concurrency ?? inspectConcurrency;
  const limit = createLimiter(concurrency);
  const limitedApi: API = (path, method, data) => limit(() => api(path, method, data));
  let ok = true;
  await mapWithConcurrency(checks, concurrency, async ({ item, job }) => {
    if (!ok) return;
    if (options?.stopped?.()) throw Error("Orquestador en pausa");
    const current = await githubFeedback(limitedApi, item);
    if (current.requested || current.digest !== job.feedback.digest) {
      ok = false;
      return;
    }
    // Keep the primary vote pinned to its input and also check new feedback
    // on the correction now visible on the same PR.
    if (b.direct && b.head && b.head !== item.head_sha) {
      if (!ok) return;
      if (options?.stopped?.()) throw Error("Orquestador en pausa");
      const final = await githubFeedback(limitedApi, {
        pr: item.pr,
        head_sha: b.head,
      });
      if (final.requested || (final.verdict && final.verdict !== "ok")) ok = false;
    }
  });
  return ok;
}
