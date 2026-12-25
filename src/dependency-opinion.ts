import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { routineResult } from "./cloud-review";
import type { diagnosis } from "./dependency-diagnosis";
import { type Dependency, type Failure, offer, subject } from "./dependency-review";
import { sensitivePatch } from "./eligibility";
import type { API } from "./github";
import { fingerprint, type LoopEffects } from "./loop-effects";
import { routineCredentials, routineVote, selectionReady } from "./loop-routine";
import { fullName } from "./queue";
import { fireRoutine } from "./routine";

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
  const prior = effects.receipt(repo, kind, key, digest);
  let receipt = prior;
  if (!prior || prior.state === "retry") {
    if (!selectionReady(repo, env)) return "unresolved";
    const config = routineCredentials(repo, env);
    if (prior && prior.attempts >= 3) return "unresolved";
    const context = await ci?.context();
    if (!(await fresh())) return "unresolved";
    const sent = await effects.once(
      repo,
      kind,
      key,
      digest,
      async () => {
        const id = randomBytes(16).toString("hex");
        const payload = JSON.stringify({
          mode,
          id,
          repository: fullName(repo),
          pr,
          head_sha: head,
          base: "develop",
          base_sha: base,
          branch: "claude/review-" + id,
          context,
        });
        if (sensitivePatch(payload)) throw Error("Sensitive routine metadata");
        const started = Date.now();
        const session = await fireRoutine(
          effects.budget,
          config.id,
          config.token,
          payload,
          request,
        );
        if (!session) throw Error("Unknown session");
        return JSON.stringify({
          id,
          started,
          session,
          pr,
          sha: head,
          base,
          paths: context ? (context.fix ? [context.fix.path] : []) : paths,
          canClose: context ? context.canClose : true,
        });
      },
      { trigger: config.id },
    );
    if (sent.state === "deferred" || sent.state === "retry" || sent.state === "aborted")
      return "pending";
    receipt = sent;
  }
  if (receipt?.state !== "sent" || !receipt.result) return "unresolved";
  const task = JSON.parse(receipt.result);
  if (task.vote) return task.vote;
  if (task.empty) return "unresolved";
  if (Date.now() - task.started >= timeout) {
    effects.confirm(
      repo,
      kind,
      key,
      digest,
      receipt.result,
      JSON.stringify({ ...task, empty: true }),
    );
    return "unresolved";
  }
  const reply = await routineResult(api, { base_sha: task.base }, { pr, head_sha: task.sha }, task);
  if (!reply) return "pending";
  let vote: Vote | undefined;
  try {
    const answer = routineVote(reply.body, task.paths, task.canClose);
    if (!ci || answer.verdict !== "approve") vote = answer;
  } catch {
    // An invalid correlated answer is terminal. Do not accept a rewritten ref.
  }
  if (
    !effects.confirm(
      repo,
      kind,
      key,
      digest,
      receipt.result,
      JSON.stringify({ ...task, ...(vote ? { vote } : { empty: true }) }),
    )
  )
    return "pending";
  return vote ?? "unresolved";
}
