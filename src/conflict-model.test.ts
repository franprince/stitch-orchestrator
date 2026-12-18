import { expect, test } from "bun:test";
import {
  ConflictModels,
  families,
  latestModel,
  type Conflict,
} from "./conflict-model";

const env = {
  OPENAI_API_KEY: "openai-key",
  ANTHROPIC_API_KEY: "anthropic-key",
};
const blocks: Conflict[] = [
  {
    id: 1,
    path: "src/test.ts",
    before: "",
    ancestor: "a\n",
    pr: "x\n",
    develop: "y\n",
    after: "",
  },
];
const ids = {
  haiku: "claude-haiku-5-5",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  astra: "gpt-6.3-astra",
  luna: "gpt-6-luna",
  terra: "gpt-6.1-terra",
  fable: "claude-fable-5-2",
};
const catalog = Object.entries(ids).map(([line, id]) => ({
  id,
  line,
  lifecycle: "active",
}));

test("selects the latest stable version numerically and rejects previews, other families and retired models", () => {
  expect(
    latestModel("terra", [
      { id: "gpt-6.9-terra" },
      { id: "gpt-6.10-terra" },
      { id: "gpt-6.11-terra-2026-12-01" },
      { id: "gpt-8-terra-preview" },
      { id: "gpt-9-astra" },
      { id: "gpt-7-terra", shutdown_date: "2020-01-01" },
    ]),
  ).toBe("gpt-6.10-terra");
  expect(
    latestModel("fable", [
      ...catalog,
      { line: "fable", lifecycle: "active", id: "claude-fable-5-10" },
      { line: "fable", lifecycle: "active", id: "claude-fable-5-9" },
      { line: "fable", lifecycle: "deprecated", id: "claude-fable-6" },
      { line: "opus", lifecycle: "active", id: "claude-fable-7" },
    ]),
  ).toBe("claude-fable-5-10");
  expect(
    latestModel("haiku", [{ id: "claude-haiku-5-5", line: null }]),
  ).toBeUndefined();
});

test("all seven families query their own provider on every request and parse completed structured results", async () => {
  let lists = 0;
  const request = (async (url: string, init: RequestInit) => {
    const claude = url.startsWith("https://api.anthropic.com/v1/");
    const headers = new Headers(init.headers);
    expect(headers.get("x-api-key")).toBe(
      claude ? env.ANTHROPIC_API_KEY : null,
    );
    expect(headers.get("Authorization")).toBe(
      claude ? null : "Bearer " + env.OPENAI_API_KEY,
    );
    expect(init.redirect).toBe("error");
    if (!init.body) {
      expect(url).toContain("/models");
      lists++;
      return Response.json({ data: catalog });
    }
    const data = JSON.parse(String(init.body));
    expect(JSON.parse(claude ? data.messages[0].content : data.input)).toEqual(
      blocks,
    );
    const text = JSON.stringify({ replacements: [{ id: 1, text: "xy\n" }] });
    if (claude) {
      expect(url).toEndWith("/messages");
      expect(data.output_config.format.type).toBe("json_schema");
      return Response.json({
        model: data.model,
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "thinking" }, { type: "text", text }],
      });
    }
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(data).toMatchObject({
      store: false,
      tools: [],
      text: { format: { strict: true } },
    });
    return Response.json({
      model: data.model + "-2026-11-12",
      status: "completed",
      output: [
        {
          role: "assistant",
          type: "message",
          status: "completed",
          content: [{ type: "output_text", text }],
        },
      ],
    });
  }) as unknown as typeof fetch;
  const models = new ConflictModels(env, request);
  expect(families).toEqual(Object.keys(ids) as typeof families);
  expect(JSON.stringify(models.options("repo"))).not.toContain("-key");
  for (const family of [...families, "astra"] as const) {
    const expected = ids[family];
    const answer = await models.resolve("repo", family, blocks, () => true);
    expect(answer.model).toBe(
      expected.startsWith("gpt") ? expected + "-2026-11-12" : expected,
    );
    expect(answer.texts).toEqual(["xy\n"]);
  }
  expect(lists).toBe(8);
});

test("no cross-provider fallback, silent substitution, partial output or dispatch after a pause", async () => {
  let writes = 0;
  let response = {};
  const request = (async (_: string, init: RequestInit) => {
    if (!init.body) return Response.json({ data: catalog });
    writes++;
    return Response.json(response);
  }) as unknown as typeof fetch;
  const models = new ConflictModels({ OPENAI_API_KEY: "key" }, request);
  await expect(
    models.resolve("repo", "haiku", blocks, () => true),
  ).rejects.toThrow();
  let live = true;
  const pending = models.resolve("repo", "astra", blocks, () => live);
  live = false;
  await expect(pending).rejects.toThrow();
  expect(writes).toBe(0);
  const message = {
    role: "assistant",
    type: "message",
    status: "completed",
    content: [
      { type: "output_text", text: '{"replacements":[{"id":1,"text":"ok"}]}' },
    ],
  };
  const ok = { model: ids.astra, status: "completed", output: [message] };
  for (const change of [
    { model: ids.luna },
    { model: ids.astra + "-preview" },
    { status: "incomplete" },
    { output: [message, message] },
    ...[
      "{}",
      '{"replacements":[]}',
      '{"replacements":[{"id":2,"text":"x"}]}',
    ].map((text) => ({
      output: [{ ...message, content: [{ type: "output_text", text }] }],
    })),
  ]) {
    response = { ...ok, ...change };
    await expect(
      models.resolve("repo", "astra", blocks, () => true),
    ).rejects.toThrow();
  }
});
