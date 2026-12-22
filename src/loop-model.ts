import { createAnthropicMessage } from "./anthropic-messages";
import { createOpenAIResponse, InvalidModelResponse, ModelHTTPError } from "./openai-responses";
import { astraKey } from "./review-selector";

type Environment = Record<string, string | undefined>;

export function hasAstra(repo: string, env: Environment) {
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
  });
}
