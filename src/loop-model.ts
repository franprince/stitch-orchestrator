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
  const model = "claude-fable-5-2";
  const response = await request("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2026-10-21",
      "Content-Type": "application/json",
    },
    redirect: "error",
    signal: AbortSignal.timeout(180000),
    body: JSON.stringify({
      model,
      system: params.instructions,
      max_tokens: params.maxOutputTokens,
      messages: [{ role: "user", content: params.input }],
      output_config: { format: { type: "json_schema", schema: params.schema } },
    }),
  });
  if (!response.ok) throw new ModelHTTPError(response.status, "Fable");
  const result = await response.json();
  // Reasoning blocks are not the decision. Accept exactly one final text
  // block and fail closed on tools, refusals, or unexpected content.
  const output = Array.isArray(result?.content)
    ? result.content.filter(
        (block: { type?: string }) =>
          block?.type !== "thinking" && block?.type !== "redacted_thinking",
      )
    : [];
  if (
    !result ||
    result.error ||
    result.model !== model ||
    result.role !== "assistant" ||
    result.stop_reason !== "end_turn" ||
    output.length !== 1 ||
    output[0]?.type !== "text" ||
    typeof output[0].text !== "string"
  )
    throw new InvalidModelResponse("Invalid Loop review");
  return { model, text: output[0].text as string };
}
