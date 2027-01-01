import type { Database } from "bun:sqlite";
import type { diagnosis } from "../dependency-diagnosis";
import { type Dependency, type Failure, offer, subject } from "../dependency-review";
import type { API } from "../github";
import { routineCredentials, selectionReady } from "./claude";
import { routineResult } from "./cloud-review";
import { fingerprint, type LoopEffects } from "./receipts";
import { routineVote, triggerRoutine } from "./sessions";

type Context = Awaited<ReturnType<typeof diagnosis>>["context"];
type Vote = ReturnType<typeof routineVote>;
type Result = Vote | "pending" | "unresolved";
type Review = {
  db: Database;
  effects: LoopEffects;
  api: API;
  x: Dependency;
  patch: string;
  env: Record<string, string | undefined>;
  request: typeof fetch;
  paths: string[];
  fresh: () => Promise<boolean>;
  ci?: Failure & { context: () => Promise<Context> };
};
const timeout = 15 * 60_000;

// The claim is consumed even on a malformed answer or a lost PC connection.
// Seal a timed out proposal atomically, so a late PC cannot race Claude.
export async function dependencyDecision(params: Review): Promise<Result> {
  const { db, effects, x, ci, patch, fresh } = params;
  const kind = ci ? "dependency-diagnosis" : "dependency-review";
  const key = subject(x);
  const revision = ci?.revision ?? patch;
  const prior = effects.receipt(x.repo, kind, key, revision);
  const task = JSON.parse(prior?.result ?? "{}");
  if (prior?.state === "sent" && task.vote && task.vote.verdict !== "wait") {
    if (
      ci &&
      (task.signature
        ? task.signature !== ci.signature
        : task.failure !== ci.attempt || task.proof !== ci.proof)
    )
      return "unresolved";
    return task.vote;
  }
  if (
    !prior ||
    (!task.failed &&
      !task.vote &&
      Date.now() - (task.started ?? task.offered ?? prior.created) < timeout)
  ) {
    if (!prior || prior.state === "retry") {
      if (!(await fresh())) return "unresolved";
      offer(db, x, patch, ci);
    }
    return "pending";
  }
  if (!task.failed && !task.vote) {
    const id = fingerprint(x.repo, kind, key, revision);
    if (
      !db.run(
        "UPDATE loop_effects SET state='sent',result=? WHERE id=? AND state=? AND result IS ?",
        [JSON.stringify({ ...task, failed: true }), id, prior.state, prior.result],
      ).changes
    )
      return "pending";
  }
  return secondOpinion(params, revision);
}

async function secondOpinion(
  { api, effects, x, env, request, paths, ci, fresh }: Review,
  revision: string,
): Promise<Result> {
  const { repo, pr, head, base } = x;
  const mode = ci ? "dependency-ci" : "dependency-review";
  const key = subject(x);
  const kind = "routine-dependency";
  const digest = fingerprint(mode, revision);
  const receiptKey = { repo, kind, subject: key, revision: digest };
  const prior = effects.receipt(repo, kind, key, digest);
  let receipt = prior;
  if (!prior || prior.state === "retry") {
    if (!selectionReady(repo, env)) return "unresolved";
    const config = routineCredentials(repo, env);
    if (prior && prior.attempts >= 3) return "unresolved";
    const context = await ci?.context();
    if (!(await fresh())) return "unresolved";
    const { receipt: sent } = await triggerRoutine(effects, {
      key: receiptKey,
      config,
      request,
      payload: { mode, pr, head_sha: head, base_sha: base, context },
      meta: {
        pr,
        sha: head,
        base,
        paths: context ? (context.fix ? [context.fix.path] : []) : paths,
        canClose: context ? context.canClose : true,
      },
    });
    if (sent.state === "deferred" || sent.state === "retry" || sent.state === "aborted")
      return "pending";
    receipt = sent;
  }
  if (receipt?.state !== "sent" || !receipt.result) return "unresolved";
  const vote = await collectOpinion(
    api,
    effects,
    fingerprint(repo, kind, key, digest),
    receipt.result,
  );
  // A diagnosis can choose a fix, never authorize a merge.
  if (ci && typeof vote === "object" && vote.verdict === "approve") return "unresolved";
  return vote;
}

// A restored Loop selection permits only reading and sealing a dispatched
// result. Normal admission must still revalidate evidence before any action.
export async function collectDependencyOpinion(
  db: Database,
  effects: LoopEffects,
  api: API,
  repo: string,
  id: string,
) {
  const sent = db
    .query<{ result: string }, [string, string]>(
      "SELECT result FROM loop_effects WHERE repo=? AND id=? AND kind='routine-dependency' AND state='sent' AND result IS NOT NULL",
    )
    .get(repo, id);
  if (sent) await collectOpinion(api, effects, id, sent.result);
}

async function collectOpinion(
  api: API,
  effects: LoopEffects,
  id: string,
  result: string,
): Promise<Result> {
  const task = JSON.parse(result);
  const seal = (update: Record<string, unknown>) =>
    effects.confirmById(id, result, JSON.stringify({ ...task, ...update }));
  if (task.vote) return task.vote;
  if (task.empty) return "unresolved";
  if (Date.now() - task.started >= timeout) {
    seal({ empty: true });
    return "unresolved";
  }
  const reply = await routineResult(
    api,
    { base_sha: task.base },
    { pr: task.pr, head_sha: task.sha },
    task,
  );
  if (!reply) return "pending";
  let vote: Vote | undefined;
  try {
    vote = routineVote(reply.body, task.paths, task.canClose);
  } catch {
    // An invalid correlated answer is terminal. Do not accept a rewritten ref.
  }
  if (!seal(vote ? { vote } : { empty: true })) return "pending";
  return vote ?? "unresolved";
}
