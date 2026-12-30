import { createAnthropicMessage } from "./anthropic-messages";
import type { LoopBudget } from "./loop-budget";
import { createOpenAIResponse, InvalidModelResponse, ModelHTTPError } from "./openai-responses";
import { astraKey } from "./review-selector";

type Environment = Record<string, string | undefined>;

function hasAstra(repo: string, env: Environment) {
  try {
    astraKey(repo, env);
    return true;
  } catch {
    return false;
  }
}

export function loopModelAvailable(repo: string, env: Environment) {
  return !!env.ANTHROPIC_API_KEY?.trim() || hasAstra(repo, env);
}

// A rate-limited primary is unavailable for every project sharing its key.
// Only an independent configured provider may be used during that window.
export function preferFable(repo: string, env: Environment, budget: LoopBudget, now = Date.now()) {
  if (!hasAstra(repo, env)) return true;
  const key = env.ANTHROPIC_API_KEY?.trim();
  return (
    !!key &&
    budget.cooling("OpenAI", astraKey(repo, env), now) &&
    !budget.cooling("Anthropic", key, now)
  );
}

export function escalationModel(env: Environment) {
  return env.ANTHROPIC_API_KEY?.trim() ? "Fable" : "Astra (razonamiento alto)";
}

export function modelFailure(error: unknown) {
  if (error instanceof ModelHTTPError) return "http_" + error.status;
  if (error instanceof InvalidModelResponse || error instanceof SyntaxError)
    return "invalid_response";
  return "unconfirmed";
}

// Keep the stronger pass independent of the first model's free-form response.
export async function loopOpinion(
  repo: string,
  env: Environment,
  request: typeof fetch,
  strong: boolean,
  params: {
    instructions: string;
    input: string;
    schemaName: string;
    schema: Record<string, unknown>;
    maxOutputTokens: number;
    signal?: AbortSignal;
  },
  useAstra = false,
) {
  const key = useAstra ? undefined : env.ANTHROPIC_API_KEY?.trim();
  if (!strong || !key)
    return createOpenAIResponse({
      ...params,
      request,
      apiKey: astraKey(repo, env),
      model: "gpt-6.3-astra",
      ...(strong && { reasoning: { effort: "high" } }),
    });
  return createAnthropicMessage({
    request,
    apiKey: key,
    model: "claude-fable-5-2",
    instructions: params.instructions,
    input: params.input,
    maxOutputTokens: params.maxOutputTokens,
    schema: params.schema,
    signal: params.signal,
  });
}

export { hasAstra as primaryAvailable, preferFable as preferEscalation };
export function fallbackAvailable(env: Environment, budget: LoopBudget, now: number) {
  const key = env.ANTHROPIC_API_KEY?.trim();
  return !!key && !budget.cooling("Anthropic", key, now);
}
export function decisionLabel(
  q: { retry?: boolean; strong?: boolean; learned?: boolean; doubt?: boolean },
  env: Environment,
) {
  if (q.retry) return "Astra (razonamiento alto) · Reintento";
  if (!q.strong) return "Astra";
  return (
    escalationModel(env) +
    (q.learned ? " · Según el historial" : q.doubt ? " · Segunda opinión" : "")
  );
}
