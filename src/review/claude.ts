import { randomBytes } from "node:crypto";
import { sensitivePatch } from "../eligibility";
import type { API } from "../github";
import { fullName } from "../queue";
import { fireRoutine, isTriggerId } from "./routine";

type Env = Record<string, string | undefined>;
const sharedRoutine = (repo: string, env: Env) =>
  env.STITCH_LOOP_OPUS_REPOS?.split(",").some((r) => r.trim() === repo);
const prefixFor = (repo: string, env: Env) => {
  const shared = sharedRoutine(repo, env);
  return (
    repo.toUpperCase().replaceAll("-", "_") + (shared ? "_OPUS_ROUTINE_" : "_LOOP_REVIEW_ROUTINE_")
  );
};

export function usesReviewRoutine(repo: string, env: Env) {
  const prefix = prefixFor(repo, env);
  return (
    !!sharedRoutine(repo, env) ||
    env[prefix + "ID"] !== undefined ||
    env[prefix + "TOKEN"] !== undefined
  );
}

// Keep credentials scoped to the configured repository. A partially configured
// routine must never cause an implicit switch to key-billed inference.
export function routineCredentials(repo: string, env: Env) {
  const prefix = prefixFor(repo, env);
  const id = env[prefix + "ID"];
  const token = env[prefix + "TOKEN"]?.trim();
  if (
    !isTriggerId(id) ||
    !token ||
    Object.keys(env).some(
      (key) => key.endsWith("_ROUTINE_ID") && key !== prefix + "ID" && env[key] === id,
    )
  )
    throw Error("Invalid Loop routine configuration");
  return { id, token };
}

export function selectionReady(repo: string, env: Env) {
  try {
    routineCredentials(repo, env);
    return true;
  } catch {
    return false;
  }
}

export const remote = {
  local: false,
  name: "Claude",
  label: "Claude · rutina",
  reviewer: "Claude · Codex de respaldo",
  ready: selectionReady,
  connect(repo: string, env: Env) {
    try {
      return routineCredentials(repo, env);
    } catch {
      return undefined;
    }
  },
} as const;

export async function readyForReview(api: API, jobId: string) {
  const branch = "heads/claude/review-" + jobId;
  const refs = await api("git/matching-refs/" + branch);
  return Array.isArray(refs) && refs.some((r) => r.ref === "refs/" + branch);
}

export async function sendReview(
  budget: Parameters<typeof fireRoutine>[0],
  repo: string,
  config: ReturnType<typeof routineCredentials>,
  request: typeof fetch,
  payload: Record<string, unknown>,
  branchPrefix?: string,
  meta?: Record<string, unknown>,
  signal?: AbortSignal,
  onSend?: () => void,
) {
  const id = randomBytes(16).toString("hex");
  const body = JSON.stringify({
    ...payload,
    id,
    repository: fullName(repo),
    base: "develop",
    branch: (branchPrefix ?? "claude/review-") + id,
  });
  if (sensitivePatch(body)) throw Error("Sensitive routine metadata");
  onSend?.();
  const started = Date.now();
  const session = await fireRoutine(budget, config.id, config.token, body, request, signal);
  if (!session) throw Error("Unconfirmed routine trigger");
  return JSON.stringify({ id, session, started, ...meta });
}

// Read the result only from a review branch and the commit it names.
export function routineRead(path: string) {
  return (
    /^git\/matching-refs\/heads\/claude\/review-[a-f0-9]{32}$/.test(path) ||
    /^commits\/[a-f0-9]{40}$/.test(path)
  );
}

export const integrationPrefix = "claude/stitch-";
