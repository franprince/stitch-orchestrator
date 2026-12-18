import { decision, primaryInstructions } from "./primary-review";

const model = "gpt-6.3-astra";
const resolutionInstructions = [
  primaryInstructions,
  "Reevaluá este PR de forma independiente sobre el develop indicado. No presupongas que el intento anterior detectó un defecto.",
  "En reason proponé una corrección concreta y mínima dentro de los archivos del PR, con el símbolo y los cambios necesarios. Si no requiere ajustes, justificá por qué.",
  "La rutina de integración verificará la propuesta antes de aplicarla. No des por corregida una regresión bloqueante.",
].join("\n");
const schema = {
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
) {
  const start = Date.now();
  const res = await request("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
    },
    redirect: "error",
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({
      model,
      store: false,
      tools: [],
      max_output_tokens: 8192,
      instructions: resolve ? resolutionInstructions : primaryInstructions,
      input: evidence,
      text: {
        format: {
          type: "json_schema",
          name: "pr_review",
          strict: true,
          schema,
        },
      },
    }),
  });
  if (!res.ok) throw Error("No se confirmó la revisión de Astra");
  const data = await res.json();
  const messages = data.output?.filter((o: any) => o.type === "message");
  const message = messages?.[0],
    part = message?.content?.[0];
  if (
    data.status !== "completed" ||
    data.error ||
    typeof data.model !== "string" ||
    !/^gpt-6\.3-astra(?:-\d{4}-\d\d-\d\d)?$/.test(data.model) ||
    messages?.length !== 1 ||
    message.role !== "assistant" ||
    message.status !== "completed" ||
    message.content?.length !== 1 ||
    part?.type !== "output_text" ||
    typeof part.text !== "string"
  )
    throw Error("Respuesta incompleta o modelo incorrecto de Astra");
  return {
    model: data.model,
    durationMs: Date.now() - start,
    ...decision(part.text, ["ok", "block", "uncertain"] as const, paths),
  };
}
