import { expect, test } from "bun:test";
import { blobHash } from "./equivalence";
import {
  decision,
  decisionSchema,
  type ReviewCall,
  reviewMode,
  reviewPR,
} from "./review/primary-review";
import { claudeResult, reviewer } from "./review/review-cli";
import { fromGitHub, route, type Source } from "./review-patch";

const base = "a".repeat(40);
const head = "b".repeat(40);
function change(filename: string, a: string, b: string): Source {
  return {
    repo: "nihongo-renshuu",
    base_sha: base,
    item: { pr: 229, head_sha: head, paths: [filename], lines: 2 },
    files: [
      {
        filename,
        status: "modified",
        patch: "@@ -1 +1 @@\n-" + a + "\n+" + b,
        additions: 1,
        deletions: 1,
      },
    ],
    concurrent: [],
  };
}
const code = change("src/example.ts", "return 1", "return 2");
const style = change("app/globals.css", "a {color:red}", "a {color:blue}");

test("only an explicitly configured repo opts in", () => {
  const env = { NIHONGO_RENSHUU_REVIEW_MODE: "codex" };
  expect(reviewMode("nihongo-renshuu", env)).toBe("codex");
  expect(reviewMode("spoty-stats", env)).toBe("routine");
  expect(() => reviewMode("x", { X_REVIEW_MODE: "typo" })).toThrow();
  const { args } = reviewer("haiku");
  expect(args[args.indexOf("--model") + 1]).toBe("haiku");
  expect(() =>
    claudeResult(
      "haiku",
      JSON.stringify({ result: "ok", modelUsage: { "claude-sonnet-5-5": {} } }),
    ),
  ).toThrow();
});
test("Haiku handles literal styles, copy and demonstrably mechanical edits", () => {
  for (const [s, reason] of [
    [style, "style"],
    [change("src/a.tsx", '<p className="my-2">Go</p>', '<p className="my-3">Go</p>'), "style"],
    [change("src/a.tsx", "<p>Seguir</p>", "<p>Continuar</p>"), "wording"],
    [change("src/a.tsx", '<img alt="inicio" />', '<img alt="portada" />'), "wording"],
    [change("src/locales/es.json", '"back": "Atrás {name}"', '"back": "Volver {name}"'), "wording"],
    [change("docs/usage.md", "Texto", "Más texto"), "wording"],
    [change("src/a.ts", "  return true", "    return true"), "mechanical"],
    [change("src/a.ts", 'import { b, a } from "./a"', 'import { a, b } from "./a"'), "mechanical"],
  ] as const)
    expect(route(s)).toEqual({ model: "haiku", reasons: [reason] });
});
test("adding string translations is wording, changing a locale structure is not", () => {
  const s = change("src/locales/ja.json", '"home": "ホーム"', '"home": "ホーム",');
  s.files[0].patch = '@@ -1 +1,2 @@\n-"home": "ホーム"\n+"home": "ホーム",\n+"back": "戻る"';
  s.files[0].additions = 2;
  s.item.lines = 3;
  expect(route(s).model).toBe("haiku");
  s.files[0].patch = s.files[0].patch.replace('"戻る"', "42");
  expect(route(s).model).toBe("codex");
});
test("multiline JSX copy is cheap unless an expression is introduced", () => {
  const s = change("app/page.tsx", "日本語", "日本語 練習");
  s.files[0].patch = "@@ -1,3 +1,3 @@\n <h1>\n-日本語\n+日本語 練習\n </h1>";
  expect(route(s).model).toBe("haiku");
  s.files[0].patch = s.files[0].patch.replace("日本語 練習", "{getTitle()}");
  expect(route(s).model).toBe("codex");
});
test("mixed, sensitive-to-context or ambiguous changes never get the cheap route", () => {
  const move = change("src/game.ts", "reset()", "reset()");
  move.files[0].patch = "@@ -1,2 +1,2 @@\n-reset()\n save()\n+reset()";
  for (const source of [
    move,
    code,
    change("src/locales/es.json", '"one": "Uno"', '"two": "Dos"'),
    change("src/locales/es.json", '"one": "Hola {name}"', '"one": "Hola"'),
    change("src/a.tsx", "<p onClick={a}>A</p>", "<p onClick={b}>B</p>"),
    change("src/a.tsx", "<p className={old} />", "<p className={next} />"),
    change("src/a.ts", "const value = 'a  b'", "const value = 'a b'"),
    change("app/theme.css", "p{}", "@import url(theme.css)"),
    change("src/server/a.ts", "  f()", "    f()"),
    change("src/a.test.ts", " f()", "  f()"),
    { ...style, concurrent: style.files },
    { ...style, item: { ...style.item, incomplete: true } },
    { ...style, item: { ...style.item, conflict: true } },
    {
      ...style,
      item: {
        ...style.item,
        lines: 4,
        paths: [...style.item.paths, ...code.item.paths],
      },
      files: [...style.files, ...code.files],
    },
  ])
    expect(route(source).model).toBe("codex");
  expect(route(style, 2).model).toBe("codex");
});
test("truncated patches, path drift, renames and protected files stop before the CLI", async () => {
  let calls = 0;
  for (const source of [
    change("src/credentials.json", "a", "b"),
    { ...style, item: { ...style.item, lines: 1 } },
    {
      ...style,
      files: [{ ...style.files[0], patch: "@@ -1,2 +1,2 @@\n-a\n+b" }],
    },
    {
      ...style,
      files: [{ ...style.files[0], previous_filename: "src/auth.ts" }],
    },
    { ...style, files: code.files },
    { ...style, files: [] },
  ])
    await expect(
      reviewPR(source, async () => {
        calls++;
        throw Error();
      }),
    ).rejects.toThrow();
  expect(calls).toBe(0);
});

test("pinned comparisons limit evidence to reviewed files and exclude API metadata", async () => {
  const fork = "c".repeat(40);
  const seen: string[] = [];
  const source = await fromGitHub(
    async (path) => {
      seen.push(path);
      const first = seen.length === 1;
      return {
        base_commit: { sha: first ? base : fork },
        merge_base_commit: { sha: fork },
        files: first
          ? [{ ...code.files[0], extra: "privateMetadata" }]
          : [code.files[0], style.files[0]],
      };
    },
    code.repo,
    base,
    code.item,
  );
  const result = await reviewPR(source, async (model, input) => {
    expect(input).not.toContain("privateMetadata");
    expect(input).not.toContain(style.files[0].filename);
    expect(input).toContain('"concurrent":[{"filename":"src/example.ts"');
    return {
      model,
      durationMs: 1,
      review: JSON.stringify({ verdict: "ok", reason: "checked", path: "" }),
    };
  });
  expect(seen).toEqual([
    "compare/" + base + "..." + head + "?per_page=1",
    "compare/" + fork + "..." + base + "?per_page=1",
  ]);
  expect(result.verdict).toBe("ok");
  expect(result.validation).toBeUndefined();
});
test("both primaries require independent explicit Opus confirmation with the same evidence", async () => {
  for (const s of [style, code]) {
    for (const [decision, outcome] of [
      ["confirm", "blocked"],
      ["dismiss", "ok"],
      ["uncertain", "manual"],
    ] as const) {
      const calls: string[] = [];
      let evidence = "";
      const call: ReviewCall = async (model, input) => {
        calls.push(model);
        if (model === "opus") {
          expect(input).toContain(evidence);
          expect(input).toContain("riesgo verificable");
        } else evidence = input.split("\n").at(-1)!;
        return {
          model,
          durationMs: 1,
          review: JSON.stringify({
            verdict: model === "opus" ? decision : "block",
            path: s.item.paths[0],
            reason: "riesgo verificable",
          }),
        };
      };
      const result = await reviewPR(s, call);
      expect(calls).toEqual([s === style ? "haiku" : "codex", "opus"]);
      expect(result.validation?.verdict).toBe(decision);
      expect(result.verdict).toBe(outcome);
    }
  }
});
test("unstructured, mismatched and malformed decisions fail closed", async () => {
  for (const review of [
    "OK",
    "BLOQUEAR",
    "{}",
    '{"verdict":"ok","reason":"","path":""}',
    '{"verdict":"block","reason":"bad","path":"other"}',
    '{"verdict":"confirm","path":"src/example.ts","reason":"ok"}',
  ]) {
    await expect(
      reviewPR(code, async (model) => ({ model, durationMs: 1, review })),
    ).rejects.toThrow();
  }
});

test("decisionSchema builds a strict verdict schema compatible with decision", () => {
  const verdicts = ["ok", "block", "uncertain"];
  const schema = decisionSchema(verdicts);
  expect(schema).toEqual({
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["ok", "block", "uncertain"] },
      path: { type: "string" },
      reason: { type: "string" },
    },
    required: ["verdict", "path", "reason"],
    additionalProperties: false,
  });
  expect(Object.keys(schema.properties)).toEqual(["verdict", "path", "reason"]);
  expect(schema.required).toEqual(["verdict", "path", "reason"]);
  expect(schema.additionalProperties).toBe(false);

  verdicts.push("mutated");
  expect(schema.properties.verdict.enum).toEqual(["ok", "block", "uncertain"]);

  const allowed = ["ok", "block", "uncertain"] as const;
  const payload = {
    verdict: "block",
    path: "src/example.ts",
    reason: "concrete regression",
  } as const;
  expect(Object.keys(payload)).toEqual(schema.required);
  expect(decision(JSON.stringify(payload), allowed, ["src/example.ts"])).toEqual(payload);
  expect(() =>
    decision(JSON.stringify({ ...payload, extra: true }), allowed, ["src/example.ts"]),
  ).toThrow("Veredicto inválido");
  expect(() =>
    decision(JSON.stringify({ ...payload, verdict: "mutated" }), allowed, ["src/example.ts"]),
  ).toThrow("Veredicto inválido");
});

test("pinned trees cover capped target comparisons or one omitted concurrent text patch", async () => {
  const fork = "c".repeat(40);
  const file = code.files[0];
  for (const mode of [
    "same",
    "changed",
    "truncated",
    "duplicate",
    "mode",
    "missing",
    "corrupt",
    "totals",
    "screened",
    "source",
    "wrongTree",
    "binary",
    "oversize",
    "renamed",
  ]) {
    const capped = [
      "same",
      "changed",
      "truncated",
      "duplicate",
      "mode",
      "source",
      "wrongTree",
    ].includes(mode);
    const before = Buffer.from("return 1\n");
    const after =
      mode === "binary"
        ? Buffer.from([0, 3])
        : Buffer.from(
            mode === "screened" ? 'token = "ghp_' + "z".repeat(40) + '"\n' : "return 3\n",
          );
    const a = blobHash(before),
      z = blobHash(after);
    const cap = Array.from({ length: 300 }, (_, n) => ({
      ...file,
      filename: "src/other" + n + ".ts",
    }));
    const api = async (path: string) => {
      const onBase = path.includes(base);
      if (path.startsWith("compare/")) {
        const first = path.includes(head);
        return {
          base_commit: { sha: first ? base : fork },
          merge_base_commit: { sha: fork },
          files: first
            ? mode === "source"
              ? cap
              : [file]
            : capped
              ? cap
              : [
                  {
                    ...file,
                    patch: undefined,
                    sha: z,
                    additions: mode === "totals" ? 2 : 1,
                    previous_filename: mode === "renamed" ? "other.ts" : undefined,
                  },
                ],
        };
      }
      if (path.startsWith("git/commits/"))
        return {
          sha: onBase ? base : fork,
          tree: { sha: onBase ? "d".repeat(40) : "e".repeat(40) },
        };
      if (path.startsWith("git/trees/")) {
        const target = path.includes("d".repeat(40));
        const changed = target && (!capped || mode === "changed");
        const entry = {
          path: file.filename,
          type: "blob",
          mode: mode === "mode" && target ? "120000" : "100644",
          sha: changed ? z : a,
          size: mode === "oversize" ? 300001 : changed ? after.length : before.length,
        };
        return {
          truncated: mode === "truncated",
          sha: mode === "wrongTree" ? head : path.split("/")[2].split("?")[0],
          tree: mode === "duplicate" ? [entry, entry] : [entry],
        };
      }
      if (path.startsWith("git/blobs/")) {
        const raw = path.endsWith(a) ? before : after;
        return {
          encoding: "base64",
          size: raw.length,
          sha: path.split("/")[2],
          content: (mode === "corrupt" ? Buffer.from("bad data\n") : raw).toString("base64"),
        };
      }
      throw Error(path);
    };
    const check = async () => {
      const source = await fromGitHub(api, code.repo, base, code.item);
      route(source);
      return source.concurrent;
    };
    if (mode === "same") expect(await check()).toEqual([]);
    else if (mode === "missing") expect((await check())[0].patch).toContain("-return 1\n+return 3");
    else await expect(check()).rejects.toThrow();
  }
});
