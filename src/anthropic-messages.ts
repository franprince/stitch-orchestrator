import { apiQuotas } from "./api-quotas";
import { InvalidModelResponse, ModelHTTPError } from "./openai-responses";

type AnthropicMessageParams = {
  request: typeof fetch;
  apiKey: string;
  model: string;
  instructions: string;
  input: string;
  maxOutputTokens: number;
  schema: Record<string, unknown>;
};

type AnthropicMessageResult = {
  model: string;
  text: string;
};

export async function createAnthropicMessage({
  request,
  apiKey,
  model,
  instructions,
  input,
  maxOutputTokens,
  schema,
}: AnthropicMessageParams): Promise<AnthropicMessageResult> {
  const res = await request("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2026-10-21",
      "Content-Type": "application/json",
    },
    redirect: "error",
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({
      model,
      system: instructions,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: input }],
      output_config: { format: { type: "json_schema", schema } },
    }),
  });
  apiQuotas.observe("Anthropic", res);
  if (!res.ok) throw new ModelHTTPError(res.status, "Anthropic Messages");
  const data = await res.json();
  // Reasoning blocks are not the answer. Accept exactly one final text
  // block and fail closed on tools, refusals, or unexpected content.
  const output = Array.isArray(data?.content)
    ? data.content.filter(
        (block: { type?: string } | null | undefined) =>
          block?.type !== "thinking" && block?.type !== "redacted_thinking",
      )
    : undefined;
  const part = output?.[0];
  if (
    !data ||
    typeof data !== "object" ||
    data.error ||
    data.model !== model ||
    data.role !== "assistant" ||
    data.stop_reason !== "end_turn" ||
    output?.length !== 1 ||
    part?.type !== "text" ||
    typeof part?.text !== "string"
  )
    throw new InvalidModelResponse("Incomplete or invalid Anthropic response");
  return {
    model,
    text: part.text,
  };
}
