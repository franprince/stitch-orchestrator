import { apiQuotas } from "./api-quotas";
// Callers can distinguish an explicit refusal from a request that may
// already have been billed. Never include provider bodies in an error.
export class ModelHTTPError extends Error {
  constructor(
    public readonly status: number,
    provider: string,
  ) {
    super(provider + " HTTP " + status);
  }
}
export class InvalidModelResponse extends Error {}

type OpenAIResponseParams = {
  request: typeof fetch;
  apiKey: string;
  model: string;
  instructions: string;
  input: string;
  maxOutputTokens: number;
  reasoning?: { effort: "high" };
  schemaName: string;
  schema: Record<string, unknown>;
  signal?: AbortSignal;
};

type OpenAIResponseResult = {
  model: string;
  text: string;
};

function matchesModel(actual: unknown, expected: string): actual is string {
  return (
    typeof actual === "string" &&
    (actual === expected ||
      (actual.startsWith(expected + "-") &&
        /^\d{4}-\d{2}-\d{2}$/.test(actual.slice(expected.length + 1))))
  );
}

export async function createOpenAIResponse({
  request,
  apiKey,
  model,
  instructions,
  input,
  maxOutputTokens,
  reasoning,
  schemaName,
  schema,
  signal,
}: OpenAIResponseParams): Promise<OpenAIResponseResult> {
  // Cooperative preemption aborts the client wait; if the request already reached
  // OpenAI, remote token billing may still occur and remains bounded by LoopBudget.
  const timeout = AbortSignal.timeout(180_000);
  const res = await request("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiKey,
    },
    redirect: "error",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    body: JSON.stringify({
      model,
      store: false,
      reasoning,
      tools: [],
      max_output_tokens: maxOutputTokens,
      instructions,
      input,
      text: {
        format: {
          type: "json_schema",
          name: schemaName,
          strict: true,
          schema,
        },
      },
    }),
  });
  apiQuotas.observe("OpenAI", res);
  if (!res.ok) throw new ModelHTTPError(res.status, "OpenAI Responses");
  const data = await res.json();
  const messages = Array.isArray(data?.output)
    ? data.output.filter((o: any) => o?.type === "message")
    : undefined;
  const message = messages?.[0];
  const content = Array.isArray(message?.content) ? message.content : undefined;
  const part = content?.[0];
  if (
    data?.status !== "completed" ||
    data?.error ||
    !matchesModel(data?.model, model) ||
    messages?.length !== 1 ||
    message?.role !== "assistant" ||
    message?.status !== "completed" ||
    content?.length !== 1 ||
    part?.type !== "output_text" ||
    typeof part?.text !== "string"
  )
    throw new InvalidModelResponse("Incomplete or invalid OpenAI response");
  return {
    model: data.model,
    text: part.text,
  };
}
