import { expect, test } from "bun:test";
import { createAnthropicMessage } from "./review/anthropic-messages";
import { InvalidModelResponse, ModelHTTPError } from "./review/openai-responses";

const schema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

const validEnvelope = {
  model: "claude-fable-5-2",
  role: "assistant",
  stop_reason: "end_turn",
  content: [{ type: "text", text: '{"ok":true}' }],
};

test("createAnthropicMessage sends json_schema output_config and headers and strips thinking blocks", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const request = (async (url: string, init?: RequestInit) => {
    seenUrl = url;
    seenInit = init;
    return Response.json({
      ...validEnvelope,
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "text", text: '{"ok":true}' },
      ],
    });
  }) as unknown as typeof fetch;

  const result = await createAnthropicMessage({
    request,
    apiKey: "sk-ant-test",
    model: "claude-fable-5-2",
    instructions: "Be strict",
    input: "payload",
    maxOutputTokens: 8192,
    schema,
  });
  expect(result).toEqual({ model: "claude-fable-5-2", text: '{"ok":true}' });
  expect(seenUrl).toBe("https://api.anthropic.com/v1/messages");
  expect(seenInit?.method).toBe("POST");
  expect(seenInit?.redirect).toBe("error");
  expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(seenInit?.headers);
  expect(headers.get("x-api-key")).toBe("sk-ant-test");
  expect(headers.get("anthropic-version")).toBe("2026-10-21");
  expect(headers.get("Content-Type")).toBe("application/json");
  expect(JSON.parse(String(seenInit?.body))).toEqual({
    model: "claude-fable-5-2",
    system: "Be strict",
    max_tokens: 8192,
    messages: [{ role: "user", content: "payload" }],
    output_config: {
      format: {
        type: "json_schema",
        schema,
      },
    },
  });
});

test("createAnthropicMessage rejects non-OK HTTP status and malformed envelopes", async () => {
  const failing = (async () =>
    new Response("secret upstream diagnostic", { status: 502 })) as unknown as typeof fetch;
  try {
    await createAnthropicMessage({
      request: failing,
      apiKey: "sk-ant-test",
      model: "claude-fable-5-2",
      instructions: "Be strict",
      input: "payload",
      maxOutputTokens: 8192,
      schema,
    });
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(ModelHTTPError);
    expect((error as ModelHTTPError).status).toBe(502);
    expect((error as Error).message).toBe("Anthropic Messages HTTP 502");
    expect((error as Error).message).not.toContain("secret upstream diagnostic");
  }

  const malformedCases: unknown[] = [
    null,
    "not-an-object",
    { ...validEnvelope, error: { message: "bad" } },
    { ...validEnvelope, model: 123 },
    { ...validEnvelope, model: "claude-sonnet-5-5" },
    { ...validEnvelope, model: "claude-fable-5-2-2026-11-12" },
    { ...validEnvelope, role: "user" },
    { ...validEnvelope, stop_reason: "max_tokens" },
    { ...validEnvelope, content: null },
    { ...validEnvelope, content: "not-an-array" },
    { ...validEnvelope, content: [] },
    { ...validEnvelope, content: [{ type: "thinking", thinking: "only thinking" }] },
    { ...validEnvelope, content: [{ type: "redacted_thinking", data: "opaque" }] },
    {
      ...validEnvelope,
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    },
    {
      ...validEnvelope,
      content: [
        { type: "tool_use", id: "tool_1" },
        { type: "text", text: '{"ok":true}' },
      ],
    },
    { ...validEnvelope, content: [{ type: "refusal", text: "no" }] },
    {
      ...validEnvelope,
      content: [
        { type: "refusal", text: "no" },
        { type: "text", text: '{"ok":true}' },
      ],
    },
    { ...validEnvelope, content: [null, { type: "text", text: '{"ok":true}' }] },
    { ...validEnvelope, content: [{ type: "text", text: 42 }] },
    { ...validEnvelope, content: [{ type: "text" }] },
  ];

  for (const payload of malformedCases) {
    const request = (async () => Response.json(payload)) as unknown as typeof fetch;
    try {
      await createAnthropicMessage({
        request,
        apiKey: "sk-ant-test",
        model: "claude-fable-5-2",
        instructions: "Be strict",
        input: "payload",
        maxOutputTokens: 8192,
        schema,
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidModelResponse);
      expect((error as Error).message).toBe("Incomplete or invalid Anthropic response");
    }
  }
});

test("createAnthropicMessage aborts promptly when caller AbortSignal aborts", async () => {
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

  const pending = createAnthropicMessage({
    request,
    apiKey: "fixture",
    model: "claude-fable-5-2",
    instructions: "Be strict",
    input: "payload",
    maxOutputTokens: 8192,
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
    createAnthropicMessage({
      request: rejectAborted,
      apiKey: "fixture",
      model: "claude-fable-5-2",
      instructions: "Be strict",
      input: "payload",
      maxOutputTokens: 8192,
      schema,
      signal: preAborted.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(seenPreAborted?.aborted).toBeTrue();
});
