import { randomBytes } from "node:crypto";
import { routineCommit } from "./cloud-review";
import { sensitivePatch } from "./eligibility";
import { type API, selectionAPI } from "./github";
import { isAbortError, type LoopEffects, nextRetryAt } from "./loop-effects";
import { routineCredentials } from "./loop-routine";
import { fullName } from "./queue";
import { oid } from "./review-patch";
import { fireRoutine } from "./routine";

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
  trigger: string,
):
  | { reason: string; selection: Selection }
  | { decision: Decision; codex: boolean }
  | { reason: string } {
  const prior = effects.receipt(repo, kind, key, revision);
  if (prior?.state === "sent" && prior.result) {
    const session: Session = JSON.parse(prior.result);
    const codex = session.provider === "codex";
    if (session.decision) return { decision: session.decision, codex };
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
  const codex = effects.prefersCodex(repo, "selection");
  if (prior?.state === "retry" && now < nextRetryAt(prior))
    return {
      reason: prior.result
        ? "En cola para Codex en la PC."
        : "Se reintentará la selección automáticamente.",
    };
  if (!safeSelection(input))
    return { reason: "Contexto sensible o demasiado extenso para seleccionar." };
  const wait = !codex && effects.routineDelay(repo, key, now, true, trigger);
  if (wait) return { reason: wait.note };
  const lastAsked = effects.latest(repo, kind, key)?.created;
  return {
    selection: { revision, poll: false, lastAsked },
    reason: codex ? "En cola para Codex en la PC." : "En cola para la rutina de Claude.",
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
  try {
    if (!poll) {
      const config = routineCredentials(repo, env);
      if (!safeSelection(input) || !current() || signal?.aborted) return;
      const codex = effects.prefersCodex(repo, "selection");
      const parent = codex ? undefined : (await client(repo)("branches/develop")).commit?.sha;
      if (
        (!codex && (typeof parent !== "string" || !oid.test(parent))) ||
        !current() ||
        signal?.aborted
      )
        return;
      if (codex !== effects.prefersCodex(repo, "selection")) return;
      // develop anchors only the empty response commit. The choice depends
      // on the Stitch alternatives and related work, never on a code diff.
      await effects.once(
        repo,
        kind,
        key,
        revision,
        async () => {
          if (!parent) throw Error("Selection provider changed");
          const id = randomBytes(16).toString("hex");
          const payload = JSON.stringify({
            mode: "loop-select",
            repository: fullName(repo),
            id,
            base: "develop",
            base_sha: parent,
            branch: "claude/select-" + id,
            context: JSON.parse(input),
          });
          const started = Date.now();
          const session = await fireRoutine(
            effects.budget,
            config.id,
            config.token,
            payload,
            request,
            signal,
          );
          if (!session) throw Error("Unconfirmed selection trigger");
          return JSON.stringify({ id, session, started, parent });
        },
        {
          trigger: config.id,
          codexOffer: JSON.stringify({
            provider: "codex",
            purpose: "selection",
            count,
            input: JSON.parse(input),
          }),
        },
        signal,
      );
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
    if (
      effects.confirm(
        repo,
        kind,
        key,
        revision,
        prior.result,
        JSON.stringify({ ...task, decision }),
      )
    )
      console.log("Loop selection", repo, "Claude", decision.action);
  } catch (error) {
    if (isAbortError(error, signal)) return;
    // A failed read is not a refusal. Only poll the already claimed session.
    console.warn("Loop selection unavailable", repo);
  }
}
