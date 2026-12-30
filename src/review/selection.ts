import { sensitivePatch } from "../eligibility";
import { type API, selectionAPI } from "../github";
import { oid } from "../review-patch";
import { routineCommit } from "./cloud-review";
import { sessionLabel } from "./providers";
import { isAbortError, type LoopEffects, nextRetryAt, pcOfferCutoff } from "./receipts";
import { confirmRoutine, triggerRoutine } from "./sessions";

export type Decision = { action: "start" | "discard" | "defer"; choice: number; reason: string };
export function parseDecision(value: unknown, count: number): Decision {
  if (
    !value ||
    typeof value !== "object" ||
    !("action" in value) ||
    !("choice" in value) ||
    !("reason" in value)
  )
    throw Error("Invalid Loop decision");
  // Old workers stored a single, final "manual" vote for this version.
  const action = value.action === "manual" ? "defer" : value.action;
  if (
    Object.keys(value).length !== 3 ||
    (action !== "start" && action !== "discard" && action !== "defer") ||
    typeof value.choice !== "number" ||
    !Number.isSafeInteger(value.choice) ||
    (value.action === "start" ? value.choice < 1 || value.choice > count : value.choice !== 0) ||
    typeof value.reason !== "string" ||
    !value.reason.trim() ||
    value.reason.length > 500
  )
    throw Error("Invalid Loop decision");
  return { action, choice: value.choice, reason: value.reason.trim() };
}

export function selectionAnswer(body: string, count: number) {
  const value = JSON.parse(body);
  const decision = parseDecision(value, count);
  if (
    value.action !== decision.action ||
    sensitivePatch(decision.reason) ||
    /[<>\x60\p{Cc}]|https?:/iu.test(value.reason)
  )
    throw Error("Invalid selection reply");
  return decision;
}

export function safeSelection(input: string) {
  return (
    input.length <= 32000 &&
    !sensitivePatch(input.replaceAll('\\"', '"')) &&
    !/<\/?routine-fire-payload/i.test(input)
  );
}
const kind = "routine-selection";
export type Selection = { revision: string; poll: boolean; lastAsked?: number };
type Session = {
  provider?: string;
  failed?: boolean;
  id: string;
  session: string;
  started: number;
  parent: string;
  decision?: Decision;
};

export function selectionPlan(
  effects: LoopEffects,
  repo: string,
  key: string,
  revision: string,
  input: string,
  now: number,
  env: Record<string, string | undefined>,
):
  | { reason: string; selection: Selection }
  | { decision: Decision; label: string }
  | { reason: string } {
  const prior = effects.receipt(repo, kind, key, revision);
  if (prior?.state === "sent" && prior.result) {
    const session: Session = JSON.parse(prior.result);
    const codex = session.provider === "codex";
    if (session.decision) return { decision: session.decision, label: sessionLabel(codex) };
    if (codex)
      return {
        reason: session.failed
          ? "Selección de Codex sin confirmar. No se repetirá."
          : "Esperando la selección de Codex en la PC.",
      };
    return {
      selection: { revision, poll: true },
      reason:
        now - session.started >= 3600000
          ? "Resultado de Claude sin verificar. Se consulta la misma sesión."
          : "Esperando la decisión de la rutina de Claude.",
    };
  }
  if (prior?.state === "unknown")
    return { reason: "Envío a Claude sin confirmar. No se repetirá." };
  const codex = effects.provider(repo, "selection").local;
  if (prior?.state === "retry" && now < nextRetryAt(prior))
    return {
      reason:
        prior.result && prior.created > pcOfferCutoff(now)
          ? "En cola para Codex en la PC."
          : "Se reintentará la selección automáticamente.",
    };
  if (!safeSelection(input))
    return { reason: "Contexto sensible o demasiado extenso para seleccionar." };
  const config = effects.provider(repo, "selection").connect(repo, env);
  if (!codex && !config) return { reason: "Configuración de la rutina de Claude incompleta." };
  const wait = !codex && effects.routineDelay(repo, key, now, true, config?.id);
  if (wait) return { reason: wait.note };
  const lastAsked = effects.latest(repo, kind, key)?.created;
  return {
    selection: { revision, poll: false, lastAsked },
    reason: codex ? "Pendiente de envío a Codex en la PC." : "En cola para la rutina de Claude.",
  };
}

export async function selectWithRoutine(
  effects: LoopEffects,
  repo: string,
  query: { key: string; routine: Selection; input: string; count: number },
  transport: {
    env: Record<string, string | undefined>;
    request: typeof fetch;
    client?: (repo: string) => API;
  },
  current: () => boolean,
  signal?: AbortSignal,
) {
  const {
    key,
    routine: { revision, poll },
    input,
    count,
  } = query;
  const { env, request, client = selectionAPI } = transport;
  const receiptKey = { repo, kind, subject: key, revision };
  try {
    if (!poll) {
      const config = effects.provider(repo, "selection").connect(repo, env);
      if (!safeSelection(input) || !current() || signal?.aborted) return;
      const codex = effects.provider(repo, "selection").local;
      const parent = codex ? undefined : (await client(repo)("branches/develop")).commit?.sha;
      if (
        (!codex && (typeof parent !== "string" || !oid.test(parent))) ||
        !current() ||
        signal?.aborted
      )
        return;
      if (codex !== effects.provider(repo, "selection").local) return;
      // develop anchors only the empty response commit. The choice depends
      // on the Stitch alternatives and related work, never on a code diff.
      await triggerRoutine(effects, {
        key: receiptKey,
        config,
        request,
        branchPrefix: "claude/select-",
        payload: { mode: "loop-select", base_sha: parent, context: JSON.parse(input) },
        meta: { parent },
        offer: JSON.stringify({
          provider: "codex",
          purpose: "selection",
          count,
          input: JSON.parse(input),
        }),
        beforeFire: () => {
          if (!parent) throw Error("Selection provider changed");
        },
        signal,
      });
      return;
    }
    const prior = effects.receipt(repo, kind, key, revision);
    if (prior?.state !== "sent" || !prior.result) return;
    const task: Session = JSON.parse(prior.result);
    if (task.decision || task.provider === "codex") return;
    const reply = await routineCommit(
      client(repo),
      task.parent,
      task,
      "select",
      "Stitch-Selection: " + task.id,
    );
    if (!reply?.body || !current()) return;
    const decision = selectionAnswer(reply.body, count);
    if (confirmRoutine(effects, receiptKey, prior.result, { decision }))
      console.log("Loop selection", repo, "Claude", decision.action);
  } catch (error) {
    if (isAbortError(error, signal)) return;
    // A failed read is not a refusal. Only poll the already claimed session.
    console.warn("Loop selection unavailable", repo);
  }
}
