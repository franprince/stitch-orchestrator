import { createOpenAIResponse } from "./openai-responses";
import { decision, primaryInstructions } from "./primary-review";

const model = "gpt-6.3-astra";
const resolutionInstructions = [
  primaryInstructions,
  "Reevaluá este PR de forma independiente sobre el develop indicado. No presupongas que el intento anterior detectó un defecto.",
  "En reason proponé una corrección concreta y mínima dentro de los archivos del PR, con el símbolo y los cambios necesarios. Si no requiere ajustes, justificá por qué.",
  "La rutina de integración verificará la propuesta antes de aplicarla. No des por corregida una regresión bloqueante.",
].join("\n");
export const reviewSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["ok", "block", "uncertain"] },
    path: { type: "string" },
    reason: { type: "string" },
  },
  required: ["verdict", "path", "reason"],
  additionalProperties: false,
};

export async function reviewAstra(
  request: typeof fetch,
  key: string,
  evidence: string,
  paths: string[],
  resolve = false,
  highEffort = false,
) {
  const start = Date.now();
  const { model: resolvedModel, text } = await createOpenAIResponse({
    request,
    apiKey: key,
    model,
    instructions: resolve ? resolutionInstructions : primaryInstructions,
    input: evidence,
    maxOutputTokens: 8192,
    ...(highEffort && { reasoning: { effort: "high" } }),
    schemaName: "pr_review",
    schema: reviewSchema,
  });
  return {
    model: resolvedModel,
    durationMs: Date.now() - start,
    ...decision(text, ["ok", "block", "uncertain"] as const, paths),
  };
}
