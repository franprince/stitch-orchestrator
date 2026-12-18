import { expect, test } from "bun:test";
import { fullName, Queue } from "./queue";
import { buildNotes } from "./release-notes";
import { classifyReview } from "./review-model";
import { Worker, type Batch } from "./worker";

const repo = "nihongo-renshuu";
const owner = { full_name: fullName(repo) };
const base = "a".repeat(40);
const head = "b".repeat(40);
const id = "c".repeat(32);
const patch = (filename: string, value: string, line = 1) => ({
  filename,
  additions: 1,
  deletions: 1,
  status: "modified",
  patch: "@@ -" + line + " +" + line + " @@\n-old\n+" + value,
});
function proposal(
  number: number,
  title: string,
  body: string | null,
  paths: string[],
) {
  return {
    number,
    title,
    body,
    state: "open",
    draft: false,
    base: { ref: "develop", repo: owner },
    head: {
      sha: number.toString(16).padStart(40, "0"),
      ref: "stitch/" + number,
      repo: owner,
    },
    files: paths.map((p) => patch(p, "proposal")),
  };
}
const sources = [
  proposal(
    272,
    "feat: Guardar palabras",
    "## Resumen\nPermite volver a practicar.\n\n## Tests\nprivado",
    ["src/save.ts"],
  ),
  proposal(274, "test: Probar el contador", null, ["e2e/tests/words.spec.ts"]),
];
const candidate = [
  patch("src/save.ts", "proposal", 47),
  patch("e2e/tests/words.spec.ts", "singular"),
];
const note =
  'Stitch-Note: {"pr":274,"summary":"Comprueba el contador.","change":"Ajusté la expectativa del test.","reason":"El contador de un elemento ya usa el singular."}';

async function open({
  prs = sources,
  files = candidate,
  notes = note,
  retry = false,
  missing = 0,
} = {}) {
  const items = prs.map((p) => ({
    pr: p.number,
    head_sha: p.head.sha,
    paths: p.files.map((f) => f.filename),
    lines: p.files.length * 2,
  }));
  const attempt = retry ? 2 : 1;
  const b: Batch = {
    repo,
    id,
    base_sha: base,
    items,
    session: "cse_private",
    review: classifyReview(items, attempt),
    attempt,
    started: Date.now(),
    state: "awaiting",
    previous_pr: retry ? 287 : undefined,
  };
  let created: any;
  const previous = "d".repeat(40);
  const worker = new Worker(new Queue(), () => async (path, method, data) => {
    if (method) {
      expect([method, path]).toEqual(["POST", "pulls"]);
      created = data;
      return { number: 288 };
    }
    if (path.startsWith("git/matching-refs/"))
      return [{ ref: "refs/heads/claude/stitch-" + id, object: { sha: head } }];
    if (path === "commits/" + head)
      return {
        sha: head,
        parents: [{ sha: base }],
        files,
        stats: {
          additions: files.length,
          deletions: files.length,
          total: 2 * files.length,
        },
        commit: {
          message:
            "Stitch-Result: " +
            id +
            " ok\n\n" +
            notes +
            "\n\nClaude-Session: https://claude.ai/code/session_private\nCo-authored-by: private",
        },
      };
    if (path === "branches/develop") return { commit: { sha: base } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path.startsWith("pulls?state=all")) return [];
    for (const p of prs) {
      if (path === "pulls/" + p.number) return p;
      if (path === "compare/" + base + "..." + p.head.sha + "?per_page=1") {
        if (p.number === missing) throw Error("GitHub unavailable");
        return { base_commit: { sha: base }, files: p.files };
      }
    }
    if (retry && path === "compare/" + base + "..." + previous + "?per_page=1")
      return { base_commit: { sha: base }, files: candidate };
    throw Error(path);
  });
  if (retry)
    worker.save(
      {
        ...b,
        id: "prior",
        head: previous,
        pr: 287,
        attempt: 1,
        previous_pr: undefined,
      },
      "superseded",
    );
  await worker.step(b);
  expect(b.state).toBe("checking");
  expect(created).toMatchObject({
    base: "develop",
    head: "claude/stitch-" + id,
  });
  return created.body as string;
}

test("the integration explains each original, the actual adjustment and the reason, and still feeds release notes", async () => {
  const body = await open();
  expect(body.startsWith("Stitch batch " + id + "\n")).toBeTrue();
  expect(body).toContain("2 PRs · 2 archivos · +2 / −2 líneas");
  expect(body).toContain("/compare/" + base + "..." + head);
  expect(body).toContain("/pull/272)");
  expect(body).toContain("feat: Guardar palabras");
  expect(body).toContain("Permite volver a practicar.");
  expect(body).toContain("Comprueba el contador.");
  expect(body).toContain(
    "Sin cambios en las líneas añadidas o eliminadas respecto de #272.",
  );
  expect(body).toContain("**#274** · Se ajustó el parche original");
  expect(body).toContain("e2e/tests/words.spec.ts");
  expect(body).toContain("Ajusté la expectativa del test.");
  expect(body).toContain("El contador de un elemento ya usa el singular.");
  expect(body).toContain("Sonnet");
  expect(body).toContain("Verify");
  expect(body).not.toMatch(
    /privado|private|Claude-Session|Stitch-Note|\{\{|undefined/,
  );
  const merged = "e".repeat(40);
  const release = await buildNotes(
    { repo, main: base, dev: merged, sha: merged, version: "v1" },
    async (path) =>
      path === "pulls/288"
        ? {
            number: 288,
            merged: true,
            merge_commit_sha: merged,
            body,
            head: { ref: "claude/stitch-" + id, repo: owner },
            base: { ref: "develop", repo: owner },
          }
        : sources.find((p) => path === "pulls/" + p.number),
    {
      ahead_by: 1,
      behind_by: 0,
      files: [],
      commits: [
        {
          sha: merged,
          parents: [{ sha: base }],
          commit: { message: "Stitch-Result: " + id + " ok (#288)" },
        },
      ],
    },
  );
  expect(release.changes.map((c) => [c.pr, c.batch])).toEqual([
    [272, 288],
    [274, 288],
  ]);
});

test("a CI retry may restore the original edits even though it changed the failed candidate", async () => {
  const body = await open({
    retry: true,
    files: sources.flatMap((s) => s.files),
    notes:
      'Stitch-Note: {"pr":274,"change":"Restauré la propuesta.","reason":"El intento anterior falló en CI."}',
  });
  expect(body).toContain("/pull/287)");
  expect(body).toContain("Restauré la propuesta.");
  expect(body).toContain(
    "Sin cambios en las líneas añadidas o eliminadas respecto de #272, #274.",
  );
  expect(body).not.toContain("Se ajustó el parche original");
  expect(body).toContain("Opus");
});

test("legacy explanations apply to the batch, never to a particular PR or the verdict", async () => {
  const body = await open({
    notes: [
      "Hallazgos: develop incorporó LangText y hubo conflictos.",
      "Correcciones: Se mantuvo LangText en los dos componentes.",
      "private comment",
    ].join("\n"),
  });
  expect(body).toContain(
    "Contexto del lote · develop incorporó LangText y hubo conflictos.",
  );
  expect(body).toContain("Se mantuvo LangText en los dos componentes.");
  expect(body).not.toMatch(/private|La rutina no indicó el motivo/);
});

test("truncated patches and duplicate notes cannot establish a change or its cause", async () => {
  const body = await open({
    prs: [
      sources[0],
      { ...sources[1], files: [{ ...sources[1].files[0], additions: 2 }] },
    ],
    notes: [note, note].join("\n"),
  });
  expect(body).toContain("**#274** · No se pudo verificar si hubo ajustes");
  expect(body).not.toMatch(/Se ajustó el parche original|usa el singular/);
});

test("missing comparisons and missing explanations remain explicit, without copying untrusted prose", async () => {
  const body = await open({
    prs: [
      {
        ...sources[0],
        title: "closes #9 @abc <img>",
        body: "Hola [link](https://invalid.test)\n#9 " + head,
      },
      sources[1],
    ],
    missing: 272,
    notes: [
      "private comment",
      "Stitch-Note: invalid",
      'Stitch-Note: {"pr":9,"summary":"private unrelated"}',
      'Stitch-Note: {"pr":274,"summary":"@user <x> closes #56","change":"Ajuste sin explicación"}',
    ].join("\n"),
  });
  expect(body).toContain("No se pudo verificar si hubo ajustes");
  expect(body).toContain("La rutina no indicó el motivo");
  expect(body).toContain("Ajuste sin explicación");
  expect(body).toContain("&#64;user");
  expect(body).not.toMatch(
    /Sin cambios|private|@abc|@user|closes #|<img>|<x>|https:\/\/invalid|^#9 /m,
  );
});

test("the largest batch keeps its 15 source records and a usable comparison when the detail is too long", async () => {
  const prs = Array.from({ length: 15 }, (_, i) =>
    proposal(
      100 + i,
      "界".repeat(240),
      null,
      Array.from(
        { length: 20 },
        (_, j) => "src/" + i + "/" + "a".repeat(190) + j + ".ts",
      ),
    ),
  );
  const notes = prs
    .map(
      (p) =>
        "Stitch-Note: " +
        JSON.stringify({
          pr: p.number,
          summary: "界".repeat(600),
          change: "@".repeat(500),
          reason: "#".repeat(500),
        }),
    )
    .join("\n");
  const body = await open({
    prs,
    notes,
    files: prs.flatMap((p) =>
      p.files.map((f) => patch(f.filename, "adjusted")),
    ),
  });
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(60000);
  expect(body).toContain("15 PRs · 300 archivos");
  expect(body).toContain("/compare/" + base + "..." + head);
  expect(body.match(/^#\d+ [a-f0-9]{40}$/gm)).toHaveLength(15);
  expect(body.match(/<details>/g)?.length).toEqual(
    body.match(/<\/details>/g)?.length,
  );
});
