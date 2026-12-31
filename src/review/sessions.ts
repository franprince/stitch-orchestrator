import type { Item } from "../candidate";
import { sensitivePatch } from "../eligibility";
import type { API } from "../github";
import type { RegressionContext } from "../loop-regression";
import { sendReview } from "./claude";
import { routineResult } from "./cloud-review";
import { reviewOffer } from "./codex";
import { decision } from "./primary-review";
import { fingerprint, type LoopEffects, pcOfferCutoff } from "./receipts";

type Env = Record<string, string | undefined>;
export type Review = {
  createdAt?: string;
  identity?: string;
  collectOnly?: boolean;
  pcOnly?: boolean;
  purpose: "review" | "scope" | "opinion";
  repo: string;
  item: Pick<Item, "pr" | "head_sha" | "paths">;
  base: string;
  evidence: string;
  claimRefresh?: () => boolean;
  legacyEvidence?: string;
  proof?: { patch: string; opinion?: string; hold: string };
  context?: {
    title: string;
    goals: string[];
    inactive: boolean;
    blocked: boolean;
    repairOnly?: string;
    regression?: RegressionContext;
  };
  signal?: AbortSignal;
};

export function routineVote(body: string, paths: string[], allowObsolete: boolean) {
  const vote = decision(body, ["approve", "repair", "wait", "obsolete"] as const, paths);
  if (
    (vote.verdict === "obsolete" && !allowObsolete) ||
    vote.reason.length > 500 ||
    sensitivePatch(vote.reason) ||
    /[<>\x60]|https?:|[\r\n]/i.test(vote.reason) ||
    (vote.verdict !== "repair" && vote.path) ||
    (vote.verdict === "repair" && !vote.path)
  )
    throw Error("Unsafe routine verdict");
  return vote;
}

type RoutineKey = {
  repo: string;
  kind: string;
  subject: string;
  revision: string;
};

type RoutineTrigger = {
  pcOnly?: boolean;
  key: RoutineKey;
  config?: { id: string; token: string };
  request: typeof fetch;
  payload: Record<string, unknown>;
  meta?: Record<string, unknown>;
  branchPrefix?: string;
  offer?: string;
  beforeFire?: () => void;
  signal?: AbortSignal;
};

export async function triggerRoutine(
  effects: LoopEffects,
  {
    key: { repo, kind, subject, revision },
    config,
    request,
    payload,
    meta,
    branchPrefix,
    pcOnly,
    offer,
    beforeFire,
    signal,
  }: RoutineTrigger,
) {
  let fired = false;
  const receipt = await effects.once(
    repo,
    kind,
    subject,
    revision,
    async () => {
      if (!config) throw Error("Review provider changed");
      return sendReview(
        effects.budget,
        repo,
        config,
        request,
        payload,
        branchPrefix,
        meta,
        signal,
        () => {
          beforeFire?.();
          fired = true;
        },
      );
    },
    { trigger: config?.id ?? "", codexOffer: offer, pcOnly },
    signal,
  );
  return { receipt, fired };
}

export function confirmRoutine(
  effects: LoopEffects,
  { repo, kind, subject, revision }: RoutineKey,
  prior: string,
  update: Record<string, unknown>,
) {
  return effects.confirm(
    repo,
    kind,
    subject,
    revision,
    prior,
    JSON.stringify({ ...JSON.parse(prior), ...update }),
  );
}

export async function routineReview(
  effects: LoopEffects,
  api: API,
  env: Env,
  request: typeof fetch,
  {
    repo,
    item,
    base,
    purpose,
    evidence,
    legacyEvidence,
    createdAt,
    identity,
    pcOnly,
    collectOnly,
    context,
    proof,
    claimRefresh,
    signal,
  }: Review,
) {
  const connector = effects.provider(repo, purpose === "opinion" ? "opinion" : "reviewer");
  const config = connector.connect(repo, env);
  const subject = repo + "/" + item.pr;
  let revision = fingerprint(purpose, base, item.head_sha, evidence);
  const kind = "routine-" + purpose;
  let refreshBase: string | undefined;
  if (purpose === "review" && proof?.hold) {
    // Honor old reservations, even unconfirmed ones, on a rolling upgrade.
    if (legacyEvidence && !effects.receipt(repo, kind, subject, revision)) {
      const previous = fingerprint(purpose, base, item.head_sha, legacyEvidence);
      if (effects.receipt(repo, kind, subject, previous)) revision = previous;
    }
    // Revisit only a verified hold from the old prompt. Do not replay
    // approvals, repairs, in-flight work or an ambiguous trigger.
    const original = effects.receipt(repo, kind, subject, revision);
    if (original?.state === "sent" && original.result) {
      const prior = JSON.parse(original.result);
      if (prior.vote?.verdict === "wait" && !prior.autonomous)
        revision = fingerprint("autonomous", revision);
    }
    const last = effects.latest(repo, kind, subject);
    if (last?.state === "sent" && last.result) {
      const prior = JSON.parse(last.result);
      // This path can only return a hold. Approvals and proposed repairs
      // always go through the exact head and base receipt below.
      if (prior.autonomous && prior.vote?.verdict === "wait" && prior.proof?.hold === proof.hold) {
        const vote = routineVote(JSON.stringify(prior.vote), item.paths, false);
        // Report a completed assessment, never a reusable verdict or proof.
        const verifiedWait =
          prior.autonomous === true &&
          prior.pr === item.pr &&
          prior.sha === item.head_sha &&
          !prior.failed &&
          !prior.empty &&
          (prior.provider === "codex"
            ? prior.purpose === "review" && !!prior.claim
            : !prior.provider && !!prior.session && !!prior.id);
        return { note: vote.reason, verifiedWait };
      }
      // Only the base changed. The old approval may defer a new session,
      // but it can never satisfy the exact revision check below.
      if (
        !original &&
        prior.vote?.verdict === "approve" &&
        prior.proof?.hold === proof.hold &&
        prior.proof.patch !== proof.patch
      ) {
        if (claimRefresh ? !claimRefresh() : effects.pendingRefresh(repo, base))
          return { queued: true, note: "Esperando turno para revisar la nueva base de develop." };
        refreshBase = base;
      }
    }
  }
  // A full review covers scope, and can answer an already outstanding
  // second opinion only when it saw exactly that GitHub feedback.
  const reusable = (role: string, digest: string) => fingerprint(role, base, item.head_sha, digest);
  if (purpose !== "review") {
    const prior = effects.receipt(repo, "routine-proof", subject, reusable(purpose, evidence));
    if (prior?.state === "sent" && prior.result) {
      const saved = JSON.parse(prior.result);
      const codex = saved.provider === "codex";
      const vote = decision(
        codex ? JSON.stringify(saved.vote) : prior.result,
        ["approve"] as const,
        item.paths,
      );
      return { vote, note: vote.reason, codex };
    }
  }
  const job = { pr: item.pr, head_sha: item.head_sha };
  const target = { base_sha: base };
  // Never send prompts, patches or credentials as part of the trigger text.
  // The routine reads the two immutable commits directly from its own repo.
  // A Codex review may also establish scope, never a second opinion
  // on GitHub Codex feedback. Store a digest, not the patch.
  const offer = reviewOffer({
    createdAt,
    identity,
    item,
    base,
    purpose,
    evidence,
    proof,
    context,
    refreshBase,
  });
  const receiptKey: RoutineKey = { repo, kind, subject, revision };
  // A reply from an older worker may arrive outside the current selection.
  // Consume only its exact receipt. Do not send or transfer another request.
  const existing = collectOnly ? effects.receipt(repo, kind, subject, revision) : undefined;
  if (collectOnly && existing?.state !== "sent")
    return { note: "Esperando la revisión seleccionada." };
  const transfer =
    existing ??
    (purpose === "review" ? effects.timeoutReview(repo, subject, revision, offer) : undefined);
  const { receipt, fired } = transfer
    ? { receipt: transfer, fired: false }
    : await triggerRoutine(effects, {
        pcOnly,
        key: receiptKey,
        config,
        request,
        payload: { mode: "loop-review", purpose, ...job, ...target, context },
        meta: { pr: item.pr, sha: item.head_sha, base, refreshBase, proof, autonomous: true },
        offer,
        signal,
      });
  if (receipt.state === "aborted") return { note: "Revisión interrumpida. Se volverá a intentar." };
  if (receipt.state === "deferred") return { note: receipt.note, queued: true };
  if (receipt.state === "retry" && receipt.result)
    return receipt.created > pcOfferCutoff()
      ? { note: "En cola para Codex en la PC.", queued: true }
      : { note: "Venció el plazo de la PC. Se volverá a verificar el PR." };
  if (receipt.state === "retry")
    return { note: "Claude rechazó el envío. Se reintentará automáticamente." };
  if (receipt.state !== "sent" || !receipt.result)
    return { note: "Envío a Claude sin confirmar. No se repetirá." };
  const task: {
    provider?: string;
    pr?: number;
    sha?: string;
    base?: string;
    failed?: boolean;
    id: string;
    session: string;
    started: number;
    vote?: unknown;
    empty?: boolean;
    proof?: Review["proof"];
  } = JSON.parse(receipt.result);
  const codex = task.provider === "codex";
  if (codex && !task.vote)
    return {
      queued: true,
      note: task.failed
        ? "Revisión de Codex sin confirmar. No se repetirá."
        : "Esperando la revisión de Codex en la PC.",
    };
  const reply = task.vote
    ? { body: JSON.stringify(task.vote) }
    : fired
      ? undefined
      : await routineResult(api, target, job, task);
  if (
    !reply &&
    !collectOnly &&
    purpose === "review" &&
    !fired &&
    !task.provider &&
    task.pr === item.pr &&
    task.sha === item.head_sha &&
    !task.empty &&
    task.session &&
    task.id &&
    Date.now() - task.started >= 3600000 &&
    offer &&
    effects.timeoutReview(repo, subject, revision, offer, receipt.result)
  )
    return { queued: true, note: "En cola para Codex en la PC." };
  if (!reply)
    return {
      pending: Date.now() - task.started < 3600000,
      note:
        Date.now() - task.started < 3600000
          ? "Esperando el resultado de la rutina de Claude."
          : "Resultado aún sin verificar. Se seguirá consultando sin duplicar la sesión.",
    };
  if (purpose === "review" && !reply.body?.trim()) {
    // A signed empty response has finished. Keep the original claim and
    // poll it on normal rotation in case the session corrects its output.
    if (!task.empty) confirmRoutine(effects, receiptKey, receipt.result, { empty: true });
    return {
      note: "Claude publicó una respuesta sin veredicto. Se comprobará la misma sesión sin duplicarla.",
    };
  }
  const vote = routineVote(reply.body, item.paths, purpose === "review" && !!proof && !!context);
  // The receipt key includes the base, head and review evidence. Only an
  // exact replay can fill a legacy Claude receipt, never a lookup by PR.
  const restoreBase =
    purpose === "review" &&
    !task.provider &&
    task.base === undefined &&
    task.pr === item.pr &&
    task.sha === item.head_sha &&
    !!task.session &&
    !!task.id;
  if (
    (!task.vote || restoreBase) &&
    !confirmRoutine(effects, receiptKey, receipt.result, restoreBase ? { vote, base } : { vote })
  )
    return { note: "Revalidando la respuesta de Claude." };
  return { vote, note: vote.reason, proof: task.proof, codex };
}
