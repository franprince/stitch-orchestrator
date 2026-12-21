import { createOpenAIResponse } from "./openai-responses";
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
) {
  const key = env.ANTHROPIC_API_KEY?.trim();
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
  if (!response.ok) throw Error("Loop review unavailable");
  const result = await response.json();
  if (
    result.error ||
    result.model !== model ||
    result.role !== "assistant" ||
    result.stop_reason !== "end_turn" ||
    !Array.isArray(result.content) ||
    result.content.length !== 1 ||
    result.content[0]?.type !== "text" ||
    typeof result.content[0].text !== "string"
  )
    throw Error("Invalid Loop review");
  return { model, text: result.content[0].text as string };
}
