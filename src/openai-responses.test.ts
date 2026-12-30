import { expect, test } from "bun:test";
import { createOpenAIResponse } from "./review/openai-responses";

const schema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

const validMessage = {
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: '{"ok":true}' }],
};

test("createOpenAIResponse sends strict json_schema payload and headers and accepts exact or dated snapshot models", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  let responseModel = "gpt-6.3-astra";
  const request = (async (url: string, init?: RequestInit) => {
    seenUrl = url;
    seenInit = init;
    return Response.json({
      status: "completed",
      model: responseModel,
      output: [{ type: "reasoning", id: "rs_1" }, validMessage],
    });
  }) as unknown as typeof fetch;

  const exact = await createOpenAIResponse({
    request,
    apiKey: "sk-test",
    model: "gpt-6.3-astra",
    instructions: "Be strict",
    input: "payload",
    maxOutputTokens: 8192,
    schemaName: "pr_review",
    schema,
  });
  expect(exact).toEqual({ model: "gpt-6.3-astra", text: '{"ok":true}' });
  expect(seenUrl).toBe("https://api.openai.com/v1/responses");
  expect(seenInit?.method).toBe("POST");
  expect(seenInit?.redirect).toBe("error");
  expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(seenInit?.headers);
  expect(headers.get("Authorization")).toBe("Bearer sk-test");
  expect(headers.get("Content-Type")).toBe("application/json");
  expect(JSON.parse(String(seenInit?.body))).toEqual({
    model: "gpt-6.3-astra",
    store: false,
    tools: [],
    max_output_tokens: 8192,
    instructions: "Be strict",
    input: "payload",
    text: {
      format: {
        type: "json_schema",
        name: "pr_review",
        strict: true,
        schema,
      },
    },
  });

  responseModel = "gpt-6.3-astra-2026-11-12";
  const dated = await createOpenAIResponse({
    request,
    apiKey: "sk-test",
    model: "gpt-6.3-astra",
    instructions: "Be strict",
    input: "payload",
    maxOutputTokens: 16384,
    schemaName: "resolve_conflicts",
    schema,
  });
  expect(dated).toEqual({
    model: "gpt-6.3-astra-2026-11-12",
    text: '{"ok":true}',
  });
});

test("createOpenAIResponse rejects non-OK HTTP status and malformed envelopes", async () => {
  const failing = (async () =>
    new Response("upstream error", { status: 502 })) as unknown as typeof fetch;
  await expect(
    createOpenAIResponse({
      request: failing,
      apiKey: "sk-test",
      model: "gpt-6.3-astra",
      instructions: "Be strict",
      input: "payload",
      maxOutputTokens: 8192,
      schemaName: "pr_review",
      schema,
    }),
  ).rejects.toThrow("OpenAI Responses HTTP 502");

  const validEnvelope = {
    status: "completed",
    model: "gpt-6.3-astra",
    output: [validMessage],
  };

  const malformedCases: unknown[] = [
    null,
    "not-an-object",
    { ...validEnvelope, status: "incomplete" },
    { ...validEnvelope, error: { message: "bad" } },
    { ...validEnvelope, model: 123 },
    { ...validEnvelope, model: "gpt-6-luna" },
    { ...validEnvelope, model: "gpt-6x3-astra" },
    { ...validEnvelope, model: "gpt-6.3-astra-preview" },
    { ...validEnvelope, model: "gpt-6.3-astra-2026-11-12-preview" },
    { ...validEnvelope, output: null },
    { ...validEnvelope, output: [] },
    { ...validEnvelope, output: [validMessage, validMessage] },
    { ...validEnvelope, output: [{ ...validMessage, role: "user" }] },
    { ...validEnvelope, output: [{ ...validMessage, status: "incomplete" }] },
    { ...validEnvelope, output: [{ ...validMessage, content: null }] },
    { ...validEnvelope, output: [{ ...validMessage, content: [] }] },
    {
      ...validEnvelope,
      output: [
        {
          ...validMessage,
          content: [
            { type: "output_text", text: "a" },
            { type: "output_text", text: "b" },
          ],
        },
      ],
    },
    {
      ...validEnvelope,
      output: [{ ...validMessage, content: [{ type: "refusal", text: "no" }] }],
    },
    {
      ...validEnvelope,
      output: [{ ...validMessage, content: [{ type: "output_text", text: 42 }] }],
    },
    {
      ...validEnvelope,
      output: [{ ...validMessage, content: [{ type: "output_text" }] }],
    },
  ];

  for (const payload of malformedCases) {
    const request = (async () => Response.json(payload)) as unknown as typeof fetch;
    await expect(
      createOpenAIResponse({
        request,
        apiKey: "sk-test",
        model: "gpt-6.3-astra",
        instructions: "Be strict",
        input: "payload",
        maxOutputTokens: 8192,
        schemaName: "pr_review",
        schema,
      }),
    ).rejects.toThrow("Incomplete or invalid OpenAI response");
  }
});

test("createOpenAIResponse aborts promptly when caller AbortSignal aborts", async () => {
  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const request = ((_url: string, init?: RequestInit) => {
    seenSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const pending = createOpenAIResponse({
    request,
    apiKey: "fixture",
    model: "gpt-6.3-astra",
    instructions: "Be strict",
    input: "payload",
    maxOutputTokens: 8192,
    schemaName: "pr_review",
    schema,
    signal: controller.signal,
  });
  await Bun.sleep(0);
  expect(seenSignal).toBeInstanceOf(AbortSignal);
  expect(seenSignal?.aborted).toBeFalse();
  controller.abort();
  expect(seenSignal?.aborted).toBeTrue();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });

  const preAborted = new AbortController();
  preAborted.abort();
  let seenPreAborted: AbortSignal | undefined;
  const rejectAborted = ((_url: string, init?: RequestInit) => {
    seenPreAborted = init?.signal ?? undefined;
    return Promise.reject(init?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  }) as unknown as typeof fetch;
  await expect(
    createOpenAIResponse({
      request: rejectAborted,
      apiKey: "fixture",
      model: "gpt-6.3-astra",
      instructions: "Be strict",
      input: "payload",
      maxOutputTokens: 8192,
      schemaName: "pr_review",
      schema,
      signal: preAborted.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(seenPreAborted?.aborted).toBeTrue();
});
