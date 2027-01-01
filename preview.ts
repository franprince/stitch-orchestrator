import { feedbackField, feedbackRoute } from "./src/review/contract";
import {
  configurePreview,
  previewCredentials,
  previewModels,
  previewReviewer,
  previewRoutines,
} from "./src/review/preview";
// Loopback-only UI fixture. No worker loop, OAuth, GitHub or persistent storage.

import { sourceScope } from "./src/candidate";
import { ciPage } from "./src/ci-log";
import { Dashboard } from "./src/dashboard";
import { statusResponse } from "./src/health";
import { type Board, ownRepo } from "./src/loop-api";
import { Loops } from "./src/loops";
import { GitHubLogin } from "./src/oauth";
import { dashboardPage, errorPage, loginPage } from "./src/page";
import { pcWait } from "./src/pc-ci";
import { pcQueueKey } from "./src/pc-status";
import { ensureBatchState } from "./src/project-evidence";
import { fullName, Queue, type Repo, targets } from "./src/queue";
import { Releases } from "./src/releases";
import { classifyReview } from "./src/review/review-model";
import { blockedReview, classifyPR } from "./src/review/review-report";
import { assetPolicy } from "./src/ui/frame";
import { type Batch, Worker } from "./src/worker";

const repos = Object.keys(targets) as Repo[];
const loopRepos = [...repos, ownRepo, "bookmark-save"];
const queue = new Queue();
const previewEnv: Record<string, string> = {
  NIHONGO_RENSHUU_REVIEW_MODE: "github",
  ...previewCredentials,
};
for (const repo of repos) {
  for (const routine of previewRoutines) {
    const key = repo.toUpperCase().replaceAll("-", "_") + "_" + routine + "ROUTINE_";
    previewEnv[key + "ID"] = "trig_preview_" + routine;
    previewEnv[key + "TOKEN"] = "fixture";
  }
}
for (const repo of loopRepos) {
  const key = repo.toUpperCase().replaceAll("-", "_") + "_LOOP_REVIEW_ROUTINE_";
  previewEnv[key + "ID"] = "trig_preview_" + repo;
  previewEnv[key + "TOKEN"] = "fixture";
}
const panel = new Dashboard(
  new Worker(queue, undefined, undefined, previewEnv),
  new Releases(queue.db),
  repos,
  repos,
  new GitHubLogin({ client: "", key: "", owner: "" }),
);
const now = Date.now(),
  minute = 60000,
  day = 1440 * minute;
queue.db.run(`CREATE TABLE IF NOT EXISTS dependency_prs(
  repo TEXT,pr INTEGER,branch TEXT,base TEXT,head TEXT,status TEXT,started INTEGER,updated INTEGER,pc TEXT,PRIMARY KEY(repo,pr))`);
queue.db.run(`CREATE TABLE IF NOT EXISTS dependency_pr_reasons(
  repo TEXT,pr INTEGER,reason TEXT,PRIMARY KEY(repo,pr))`);
queue.db.run("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
  "spoty-stats",
  142,
  "dependabot/npm_and_yarn/vite-6.3.5",
  "1".repeat(40),
  "2".repeat(40),
  "review",
  now - 2 * minute,
  now - minute,
  null,
]);
queue.db.run("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
  "nihongo-renshuu",
  281,
  "dependabot/docker/alpine-3.21",
  "3".repeat(40),
  "4".repeat(40),
  "blocked",
  now - 45 * minute,
  now - 35 * minute,
  null,
]);
queue.db.run("INSERT OR REPLACE INTO dependency_pr_reasons VALUES(?,?,?)", [
  "nihongo-renshuu",
  281,
  "merge_conflict",
]);
queue.db.run("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
  "asaichi-coffee",
  193,
  "dependabot/github_actions/actions/checkout-4",
  "5".repeat(40),
  "6".repeat(40),
  "unresolved",
  now - 25 * minute,
  now - 12 * minute,
  null,
]);
queue.db.run("INSERT OR REPLACE INTO dependency_pr_reasons VALUES(?,?,?)", [
  "asaichi-coffee",
  193,
  "retry_exhausted",
]);
ensureBatchState(queue.db);
queue.db.run("INSERT OR REPLACE INTO project_batch_state VALUES(?,?,?)", [
  "bookmark-save",
  "bookmark-save",
  JSON.stringify({
    waiting: {
      member: { pr: 318, sha: "a".repeat(40) },
      since: now - 2 * minute,
      base: "b".repeat(40),
    },
  }),
]);
queue.db.run(
  "CREATE TABLE IF NOT EXISTS loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
);
queue.db.run("INSERT OR REPLACE INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
  "bookmark-save",
  315,
  "stitch/pc-queue-1",
  "c".repeat(40),
  "b".repeat(40),
  JSON.stringify({ run: 501, attempt: 1, checkIds: [901], direct: true }),
  now - minute,
]);
queue.db.run("INSERT OR REPLACE INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
  "bookmark-save",
  316,
  "stitch/pc-queue-2",
  "d".repeat(40),
  "b".repeat(40),
  JSON.stringify({ run: 502, attempt: 1, checkIds: [902], direct: true }),
  now - minute,
]);
panel.pcQueueSeen.set(
  pcQueueKey("bookmark-save", 315, "c".repeat(40), "b".repeat(40), 501, 1),
  now - 8 * minute,
);
panel.pcQueueSeen.set(
  pcQueueKey("bookmark-save", 316, "d".repeat(40), "b".repeat(40), 502, 1),
  now - 4 * minute,
);
panel.billingRoute.set({ repo: "bookmark-save", runId: 501, until: now + 45 * minute });
panel.deploymentSource = () =>
  JSON.stringify({
    observedAt: Date.now(),
    apps: [ownRepo, "bookmark-save"].map((repo, i) => ({
      repo,
      automatic: repo === "bookmark-save",
      branch: "develop",
      status: "done",
      createdAt: new Date(now - (i + 1) * 30 * minute).toISOString(),
    })),
  });
panel.worker.controls.change(new URLSearchParams("action=save&revision=0&limit=10"), repos);
const sha = (id: string) => new Bun.CryptoHasher("sha1").update(id).digest("hex");
panel.postMerge.snapshot = () =>
  Object.fromEntries(
    loopRepos.map((repo, i) => {
      const pc = repo === "asaichi-coffee" || repo === "bookmark-save";
      const state = (["success", "success", "running", "skipped", "success", "failure"] as const)[
        i
      ];
      const run = {
        id: 10000 + i,
        attempt: 1,
        name: pc ? "Verificación en PC" : "CI",
        state,
        jobs: [
          {
            id: 20000 + i,
            name: "Verify",
            state,
            runner: state === "skipped" ? null : pc ? ("PC" as const) : ("GitHub" as const),
          },
        ],
      };
      return [
        repo,
        {
          branch: repos.includes(repo) ? ("main" as const) : ("develop" as const),
          sha: sha(repo),
          at: now,
          runs: [run],
          original: pc
            ? [
                {
                  id: 9000 + i,
                  attempt: 1,
                  name: "CI",
                  state: "failure" as const,
                  jobs: [
                    { id: 19000 + i, name: "Verify", state: "failure" as const, runner: null },
                  ],
                },
              ]
            : [],
        },
      ];
    }),
  );
panel.worker.client = (repo) => async (path, method) => {
  if (path.includes("/reviews?")) return [];
  const number = Number(path.split("/")[1]);
  return {
    number,
    state: method === "PATCH" ? "closed" : "open",
    merged: false,
    base: { ref: "develop" },
    head: { ref: "stitch/demo", sha: sha(repo + number), repo: { full_name: fullName(repo) } },
  };
};
const titles = [
  [
    "Mejorar repaso de kanji",
    "Ajustar tarjetas de vocabulario",
    "Añadir filtro por nivel",
    "Pulir navegación de lecciones",
    "Ajustar el audio de los ejercicios",
  ],
  [
    "Rediseñar menú de temporada",
    "Optimizar carrito móvil",
    "Ajustar vista de productos",
    "Actualizar guía de molienda",
  ],
  [
    "Gráfico de géneros favoritos",
    "Mejorar lista de artistas",
    "Filtros de actividad",
    "Nueva vista de álbumes",
  ],
  [
    "Indicador de descarga",
    "Ordenar formatos de video",
    "Ajustes de calidad",
    "Validar nombres de archivo",
  ],
  [
    "Ajustar el contraste del panel",
    "Reducir consultas de historial",
    "Verificar la rama de integración",
  ],
  ["Ordenar marcadores", "Ver copias guardadas", "Filtrar por colección"],
];
function addPR(
  index: number,
  num: number,
  stamp: number,
  state: string,
  reviewed: boolean,
  modified = false,
  rejected = false,
  base = "develop",
  eligibility?: unknown,
) {
  const repo = loopRepos[index],
    revision = sha(repo + num),
    conflict = num === 216 || num === 264 || num === 270 || num === 207;
  const filename =
    num === 270
      ? "src/components/game/session-summary-card.tsx"
      : num === 271
        ? "scripts/check.ts"
        : num === 287
          ? "src/server/database.ts"
          : "src/ui.ts";
  const lines = num === 273 ? 1350 : num % 3 ? 81 : 408;
  queue.db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    num,
    JSON.stringify({
      repo,
      num,
      sha: revision,
      title: titles[index][num % titles[index].length],
      createdAt: new Date(stamp - day).toISOString(),
      updated: new Date(stamp).toISOString(),
      state,
      base,
      reviewed,
      [feedbackField]: repo === ownRepo && num === 206 ? "CLEAN" : undefined,
      conflict,
      scope: sourceScope(1, lines, [{ filename }]),
      preliminary: classifyPR({
        paths: [filename],
        lines,
        conflict,
      }),
      eligibility,
      reviewDecision: rejected ? "CHANGES_REQUESTED" : reviewed && num % 2 ? "APPROVED" : null,
      rejected,
      modified,
      draft: false,
    }),
  ]);
  return {
    pr: num,
    head_sha: revision,
    conflict,
    paths: [num === 260 ? "src/server/chart.ts" : "src/demo-" + num + ".ts"],
    lines: index === 1 ? 231 : num === 216 || num === 286 ? 429 : 85,
  };
}
function batch(index: number, first: number, age: number, state: string, count = 2) {
  const repo = repos[index],
    started = now - age * minute;
  const items = Array.from({ length: count }, (_, i) =>
    addPR(
      index,
      first + i,
      started - i * minute,
      state === "done" ? (count === 1 ? "MERGED" : "CLOSED") : "OPEN",
      false,
      i === 1 || (count === 1 && state === "done"),
    ),
  );
  const b: Batch = {
    id: sha(repo + first + "batch").slice(0, 32),
    repo,
    items,
    base_sha: sha(repo),
    attempt: 1,
    started,
    state,
    pr: first + count,
    head: sha(repo + first + "head"),
    review: age < 1440 ? classifyReview(items, 1) : undefined,
    message: state === "hold" ? "Review required" : "",
    reason: state === "hold" ? { code: "review_required" } : undefined,
  };
  if (count === 1 && state === "done") {
    b.pr = first;
    b.direct = { branch: "stitch/demo-" + first, tree: sha(repo + "tree"), result: b.head! };
    b.head = items[0].head_sha;
    items[0].head_sha = sha(repo + first + "original");
  }
  if (state === "awaiting") {
    delete b.pr;
    delete b.head;
  }
  if (state === "waiting") {
    b.pr = first;
    b.head = items[0].head_sha;
    b.reviewVerdict = "ok";
    b.session = "fixture";
    b.pc = { run: 1, attempt: 1, checkIds: [1] };
    b.direct = {
      branch: "stitch/demo",
      tree: sha(repo + "tree"),
      result: b.head,
      ci: { start: started, after: 0 },
    };
    b.message = pcWait;
  }
  if (first === 216 || state === "recovering") {
    delete b.pr;
    b.reviewVerdict = "blocked";
    b.message = blockedReview;
    b.reason = { code: "review_blocked" };
  }
  if (first === 260) {
    b.attempt = 2;
    b.ciUrl = "https://github.com/franprince/" + repo + "/actions/runs/987654321";
    b.message = "CI failed twice · Falló el workflow deployment-persistence.yml en el job verify.";
  }
  if (first === 272) {
    delete b.pr;
    delete b.head;
    b.message = "Revisión pendiente de comprobación manual.";
    b.primaryReviews = [
      {
        pr: first,
        head_sha: items[0].head_sha,
        reviewer: previewReviewer,
        reasons: ["style"],
        sha256: "demo",
        verdict: "manual",
        primary: {
          model: previewReviewer,
          durationMs: 100,
          verdict: "uncertain",
          path: "",
          reason: "Demo",
        },
        validation: undefined,
      },
    ];
  }
  if (state === "recovering")
    b.recovery = items.map((item) => ({
      pr: item.pr,
      sha: item.head_sha,
      status: "queued",
      reason: "Revisión individual sobre develop actualizado.",
    }));
  queue.db.run("INSERT INTO batches VALUES(?,?)", [b.id, JSON.stringify(b)]);
  if (state === "checking" && b.pr) {
    const integration = {
      repo,
      num: b.pr,
      sha: b.head,
      title: "Integrar mejoras de vocabulario y repaso",
      state: "OPEN",
      updated: new Date(started).toISOString(),
      base: "develop",
      draft: false,
      reviewed: true,
      modified: false,
      rejected: false,
      githubReviewed: false,
      conflict: false,
      integrated: false,
      batchId: b.id,
      originBatchId: b.id,
      integration: true,
      canMerge: false,
      processing: {
        status: "active",
        reason: "El worker comprueba el CI y la integración del lote.",
      },
    };
    queue.db.run("INSERT INTO open_integrations VALUES(?,?)", [
      repo,
      JSON.stringify([integration]),
    ]);
  }
}
for (const repo of loopRepos) {
  queue.db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date(now - 2 * minute).toISOString()]);
}
for (let i = 0; i < repos.length; i++) {
  const version = "nightly-" + new Date(now - 3 * 3600000 - day).toISOString().slice(0, 10);
  const releaseState = i === 1 ? "blocked" : i === 2 ? "skipped" : i === 3 ? "failed" : "done";
  const failedDetail = "Falló post-deploy-smoke.yml en Smoke check (failure).";
  const releaseReason =
    i === 1
      ? { code: "timeout", params: { state: "checking" } }
      : i === 2
        ? { code: "no_changes" }
        : i === 3
          ? {
              code: "production_deployment",
              params: { state: "failed", detail: failedDetail },
            }
          : { code: "production_deployment", params: { state: "done" } };
  queue.db.run("INSERT INTO releases VALUES(?,?,?)", [
    repos[i],
    version,
    JSON.stringify({
      repo: repos[i],
      version,
      state: releaseState,
      start: Date.parse(version.slice(8) + "T23:00:00-03:00"),
      pr: i === 2 ? undefined : 210 + i,
      main: sha("base" + i),
      dev: sha("head" + i),
      sha: sha("head" + i),
      reason: releaseReason,
      ...(i === 3
        ? {
            message: failedDetail,
            ciUrl: "https://github.com/franprince/" + repos[i] + "/actions/runs/123456789",
          }
        : {}),
    }),
  ]);
  if (i !== 2) {
    const entry = { sha: sha("head" + i), title: titles[i][0] };
    queue.db.run("INSERT INTO release_notes VALUES(?,?,?,?,?)", [
      repos[i],
      version,
      sha("base" + i),
      entry.sha,
      JSON.stringify({
        stats: "1 commit · 1 archivo · +12 / −3 líneas",
        commits: [entry],
        changes: [{ ...entry, section: "Funcionalidades", pr: 165 + i, batch: 203 + i }],
        files: [
          {
            filename: "src/example.ts",
            status: "modified",
            additions: 12,
            deletions: 3,
          },
        ],
        highlights: ["src/ (1)"],
        capped: false,
      }),
    ]);
  }
}
const samples = [
  [1, 3, 2, 6, 3, 2, 4, 1, 3, 1, 5, 2, 3, 4],
  [3, 6, 4, 8, 5, 6, 3, 5, 8, 5, 4, 6, 4, 2],
  [2, 2, 4, 1, 3, 1, 2, 4, 2, 1, 3, 1, 2, 0],
  [0, 1, 0, 2, 1, 0, 0, 1, 0, 1, 0, 1, 0, 0],
];
let n = 1;
for (let d = 0; d < 14; d++) {
  const [open, reviewed, modified, rejected] = samples.map((s) => s[d]);
  for (let i = 0; i < open + reviewed; i++, n++)
    addPR(
      n % 4,
      n,
      now - (13 - d) * day - 1200 * minute,
      i < open ? "OPEN" : "CLOSED",
      i >= open,
      modified > i,
      i >= open && i < open + rejected,
      n % 5 ? "develop" : "main",
      i < open && n % 5 ? { status: "eligible", source: "preliminary" } : undefined,
    );
}
addPR(0, 401, now - 18 * minute, "OPEN", true, false, false, "develop", {
  status: "excluded",
  reasons: ["restricted-paths"],
  files: 3,
  lines: 42,
  restricted: 1,
  source: "preliminary",
});
addPR(1, 402, now - 42 * minute, "OPEN", true, false, false, "develop", {
  status: "excluded",
  reasons: ["too-many-files"],
  files: 310,
  lines: 920,
  source: "worker",
});
addPR(2, 403, now - 65 * minute, "OPEN", true, false, false, "develop", {
  status: "excluded",
  reasons: ["renamed-files"],
  files: 12,
  lines: 1480,
  renamed: 2,
  source: "worker",
});
addPR(3, 404, now - 36 * minute, "OPEN", true, false, false, "develop", {
  status: "waiting",
  reason: "solo-wait",
  until: now + 24 * minute,
  source: "worker",
});
batch(2, 240, 5640, "done");
batch(0, 244, 4130, "done");
batch(1, 308, 2400, "done");
batch(3, 216, 1140, "hold");
batch(2, 260, 325, "hold", 1);
batch(1, 316, 96, "done");
batch(3, 223, 45, "done", 1);
batch(3, 230, 23, "awaiting", 1);
batch(0, 252, 12, "checking", 5);
batch(1, 332, 12, "waiting", 1);
batch(2, 286, 7, "recovering", 1);
batch(0, 272, 61, "hold", 1);
addPR(2, 287, now - 3 * minute, "OPEN", false);
addPR(2, 264, now - 5 * minute, "OPEN", false);
addPR(0, 270, now - 3 * minute, "OPEN", false);
addPR(0, 271, now - 4 * minute, "OPEN", false);
addPR(0, 273, now - 6 * minute, "OPEN", false);
// GitHub merges include work outside the managed Stitch queues.
for (const repo of loopRepos) panel.metrics.merges.recordCursor(repo, null);
for (const [i, num, age, login, branch, base, title] of [
  [
    5,
    209,
    32,
    "franprince",
    "fix/inbox-retry",
    "develop",
    "Evitar reintentos duplicados al guardar un enlace",
  ],
  [
    4,
    398,
    44,
    "stitch",
    "stitch/dashboard-query",
    "develop",
    "Extraer filtros y paginación del panel",
  ],
  [3, 223, 45, "stitch", "stitch/demo-223", "develop", "Validar nombres de archivo"],
  [
    2,
    141,
    65,
    "dependabot[bot]",
    "dependabot/npm_and_yarn/vite",
    "main",
    "Actualizar Vite a la última versión estable",
  ],
  [
    1,
    318,
    93,
    "franprince",
    "integration/316-317",
    "develop",
    "Mejorar el carrito móvil y la vista de productos",
  ],
  [
    0,
    249,
    123,
    "contributor",
    "fix/audio",
    "develop",
    "Corregir la reproducción de los ejercicios de audio",
  ],
  [1, 315, 318, "franprince", "develop", "main", "Publicar la nueva carta de temporada"],
  [5, 198, 444, "stitch", "stitch/bookmarks", "develop", "Filtrar marcadores por colección"],
  [4, 205, 1440, "franprince", "stitch/demo-205", "develop", "Verificar la rama de integración"],
  [1, 310, 2395, "stitch", "integration/308-309", "develop", "Ajustar las tarjetas del menú"],
  [0, 246, 4127, "stitch", "integration/244-245", "develop", "Mejorar la navegación de lecciones"],
  [2, 242, 5634, "stitch", "integration/240-241", "develop", "Añadir filtros de actividad"],
] as const) {
  const mergedAt = new Date(now - age * minute).toISOString();
  panel.metrics.merges.save(loopRepos[i], [
    {
      number: num,
      title,
      author: { login },
      state: "MERGED",
      baseRefName: base,
      headRefName: branch,
      mergedAt,
      updatedAt: mergedAt,
      mergeCommit: { oid: sha(loopRepos[i] + num) },
    },
  ]);
}
panel.onboarding["sample-project"] = {
  status: "ok",
  routinesReady: true,
  redirectedPRs: 2,
  policyDelivery: "retry",
};
panel.onboarding["pending-project"] = {
  status: "error",
  errorCode: "invalid_workspace_id",
};

addPR(loopRepos.indexOf(ownRepo), 204, now - 8 * minute, "OPEN", false);
addPR(loopRepos.indexOf(ownRepo), 205, now - day, "MERGED", true);
addPR(loopRepos.indexOf(ownRepo), 206, now - 2 * minute, "OPEN", false, true);
addPR(loopRepos.indexOf(ownRepo), 207, now - minute, "OPEN", false);
panel.conflicts.client = () => async () => {
  throw Error("Preview only");
};
panel.conflicts.prepare = async (_, target, family) => ({
  branch: "stitch/demo-" + target.num,
  base: sha("preview-develop"),
  baseTree: sha("preview-tree"),
  model: previewModels[family],
  changes: [],
  blocks: [
    {
      id: 1,
      path: "src/ui.ts",
      before: "export function render() {\n",
      pr: "  return panel({ contrast: 'high' });\n",
      ancestor: "  return panel({});\n",
      develop: "  return panel({ size: 'compact' });\n",
      text: "  return panel({ contrast: 'high', size: 'compact' });\n",
      after: "}",
    },
  ],
});
panel.conflicts.apply = async (_, target) => {
  const commit = sha(target.sha + "resolved");
  queue.db.run(
    `UPDATE metrics SET data=json_set(data,'$.sha',?,'$.modified',json('true'),'$.conflict',json('false'))
      WHERE repo=? AND num=?`,
    [commit, target.repo, target.num],
  );
  return commit;
};
configurePreview(panel, sha, ownRepo);
const fixtures = new Map<string, Board>();
const examples = [
  [
    "Orden del foco al cambiar de ejercicio",
    "Mantener el foco dentro de la tarjeta activa",
    "Respetar la navegación con teclado entre preguntas.",
  ],
  [
    "Lectura del menú en pantallas pequeñas",
    "Aumentar el contraste del menú de temporada",
    "Ajustar los colores de texto y de fondo en la vista móvil.",
  ],
  [
    "Tiempos de carga de la biblioteca",
    "Reutilizar la lista de artistas recientes",
    "Evitar una consulta al volver al inicio.",
  ],
  [
    "Estado de la descarga",
    "Anunciar el progreso con una región activa",
    "Informar al lector de pantalla al finalizar la descarga.",
  ],
  [
    "La versión de Bun difiere de Docker",
    "Fijar Bun 1.4.5 en el proyecto",
    "Alinear las herramientas locales con la imagen del worker.",
  ],
  ["Buscar marcadores", "Filtrar por etiquetas", "Recordar los filtros de la biblioteca."],
];
for (const [i, repo] of loopRepos.entries()) {
  const [problem, title, summary] = examples[i];
  const goals = ["Accesibilidad", "Rendimiento", "Calidad del código"].map((title, n) => {
    const blocked = (i === 0 && n === 1) || (i === 1 && n === 1);
    const health = n === 2 || (n === 1 && i >= 3) ? 3 : i === 2 && n === 1 ? -1 : 1;
    return {
      id: String(n),
      title: i === 0 && n === 1 ? "Práctica de lectura" : title,
      health,
      ...(blocked && { blocked: true }),
      progress: blocked
        ? "Stitch solicita información."
        : health === 3
          ? "Óptimo"
          : i === 2 && n === 1
            ? "Stitch está analizando el objetivo."
            : "Evaluando sugerencias.",
      progressTone: blocked
        ? ("blocked" as const)
        : health === 3
          ? ("healthy" as const)
          : ("info" as const),
    };
  });
  const first = {
    problem,
    title,
    summary,
    insights: ["example"],
    goals: [String([0, 0, 1, 0, 2, 0][i])],
    key: sha(repo),
    id: "first",
    rank: 1,
    risk: i === 2 ? "MEDIUM" : "LOW",
    size: i === 2 || i === 4 ? "MEDIUM" : "SMALL",
    updated: now - i * minute,
  };
  fixtures.set(repo, {
    workspace: repo,
    goals,
    waiting:
      repo === ownRepo
        ? [
            {
              id: "pending",
              title: "El panel recorre todos los lotes en cada actualización",
              goals: ["1"],
              updated: now - minute,
            },
          ]
        : [],
    solutions: i
      ? [first]
      : [
          first,
          {
            ...first,
            key: sha(repo + "alt"),
            id: "alt",
            rank: 2,
            risk: "HIGH",
            size: "LARGE",
            title: "Devolver el foco al título de la pregunta",
            summary: "Enfocar el título al avanzar de ronda.",
          },
        ],
    tasks: Array.from({ length: 3 }, (_, n) => ({
      id: "task-" + n,
      goals: [String(n)],
      insights: [],
      updated: now - (i + n + 1) * day,
      state:
        i === 2 && n === 0 ? "FAILED" : (i === 3 || i === 5) && n === 0 ? "ACTIVE" : "COMPLETED",
      // Include a delivered solution and another goal with a conflicting PR.
      pr: i === 1 && n === 0 ? 316 : i === 2 && n === 1 ? 264 : 200 + i + n,
      title: i === 1 && n === 0 ? title : titles[i][n],
    })),
  });
}
const loops = new Loops(
  queue.db,
  loopRepos,
  {
    async read(repo) {
      return fixtures.get(repo)!;
    },
    async check() {
      return true;
    },
    async dismiss() {},
    async start(repo, board, item) {
      board.solutions = board.solutions.filter(
        (s) => !s.insights.some((i) => item.insights.includes(i)),
      );
      return {
        id: sha(repo + item.id),
        state: "ACTIVE",
        title: item.title,
        goals: item.goals,
        insights: item.insights,
        assessment: item.id,
        updated: Date.now(),
      };
    },
  },
  (repo) => panel.worker.controls.stopped(repo),
  panel.metrics,
  undefined,
  (repos) => panel.worker.listForRepos(repos),
  { repos: loopRepos },
);
panel.loops = loops;
loops.wake = () => void loops.tick();
await loops.tick();
const csrf = crypto.randomUUID();
function previewCiReport() {
  const now = Date.now();
  const primaryRepo = fullName(repos[0] ?? "nihongo-renshuu");
  const secondaryRepo = fullName(repos[1] ?? ownRepo);
  const tertiaryRepo = fullName(repos[2] ?? "bookmark-save");
  const yesterday = now - 16 * 60 * minute;
  return {
    updated: now - 18_000,
    jobs: [
      {
        repo: primaryRepo,
        target: "stitch-pc-4812",
        runner: "pc-escritorio-01",
        started: new Date(now - 4 * minute).toISOString(),
        host: "returned",
        job: "test-and-build",
        job_id: 984210,
        conclusion: "failure",
        queue_s: 4.2,
        jit_s: 2.1,
        vm_to_job_s: 6.8,
        job_s: 134,
        vm_s: 151,
        cleanup_s: 3.5,
        vm_overlap_s: { throttled: 12.4, paused: 0 },
        steps: [
          {
            name: "Checkout",
            result: "success",
            duration_s: 3.1,
            overlap_s: { throttled: 0, paused: 0 },
          },
          {
            name: "Setup Node",
            result: "success",
            duration_s: 8.4,
            overlap_s: { throttled: 0, paused: 0 },
          },
          {
            name: "Instalar dependencias",
            result: "success",
            duration_s: 41.2,
            overlap_s: { throttled: 4.8, paused: 0 },
          },
          {
            name: "Ejecutar tests",
            result: "failure",
            duration_s: 81,
            overlap_s: { throttled: 7.6, paused: 0 },
          },
          { name: "Compilar proyecto", result: "skipped" },
        ],
      },
      {
        repo: fullName(ownRepo),
        target: "stitch-pc-4813",
        runner: "pc-escritorio-01",
        started: new Date(now - 37 * minute).toISOString(),
        host: "running",
        job: "lint-and-typecheck",
        job_id: 984215,
        queue_s: 2.4,
        jit_s: 1.9,
        vm_to_job_s: 5.1,
        vm_s: 78,
        vm_overlap_s: { throttled: 0, paused: 0 },
        steps: [
          {
            name: "Checkout",
            result: "success",
            duration_s: 2.8,
            overlap_s: { throttled: 0, paused: 0 },
          },
          {
            name: "Verificar formato y tipos",
            result: "in_progress",
            duration_s: 42.3,
            overlap_s: { throttled: 0, paused: 0 },
          },
        ],
      },
      {
        repo: secondaryRepo,
        target: "stitch-pc-4809",
        runner: "pc-escritorio-01",
        started: new Date(now - 134 * minute).toISOString(),
        host: "returned",
        job: "deploy-preview",
        job_id: 984190,
        conclusion: "success",
        queue_s: 3.0,
        jit_s: 2.0,
        vm_to_job_s: 5.4,
        job_s: 95,
        vm_s: 109,
        cleanup_s: 3.1,
        vm_overlap_s: { throttled: 0, paused: 0 },
        steps: [
          {
            name: "Checkout",
            result: "success",
            duration_s: 2.5,
            overlap_s: { throttled: 0, paused: 0 },
          },
          {
            name: "Compilar vista previa",
            result: "success",
            duration_s: 92.5,
            overlap_s: { throttled: 0, paused: 0 },
          },
        ],
      },
      {
        repo: tertiaryRepo,
        target: "stitch-pc-4798",
        runner: "pc-escritorio-01",
        started: new Date(yesterday).toISOString(),
        host: "returned",
        job: "integration-suite",
        queue_s: 5.1,
        jit_s: 2.4,
        vm_to_job_s: 7.2,
        vm_s: 185,
        cleanup_s: 4.0,
        vm_overlap_s: { throttled: 3.2, paused: 1.5 },
      },
    ],
    events: [
      [
        now - 2 * minute,
        "[pc-escritorio-01] Limpieza de workspace completada para stitch-pc-4812 (3.5s)",
      ],
      [
        now - 4 * minute,
        `[pc-escritorio-01] Job asignado: ${primaryRepo.split("/").at(-1)} · test-and-build (Run #4812)`,
      ],
      [yesterday + 2 * minute, "[pc-escritorio-01] VM stitch-pc-4798 finalizada por inactividad"],
    ] as [number, string][],
    error: false,
  };
}
const server = Bun.serve({
  port: Number(process.env.PREVIEW_PORT || 3181),
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname, origin } = new URL(req.url);
    panel.lastTick = Date.now() - minute;
    if (!pathname.startsWith("/dashboard"))
      return statusResponse(req, panel.lastTick, {
        configured: true,
        paused: panel.worker.controls.stopped("*"),
      });
    if (req.method === "POST") {
      const wantsJson = req.headers.get("accept")?.includes("application/json") ?? false;
      const htmlError = (title: string, heading: string, message: string, status: number) =>
        new Response(errorPage(title, heading, message), {
          status,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      if (req.headers.get("origin") !== origin)
        return wantsJson
          ? Response.json({ error: "Solicitud no autorizada." }, { status: 403 })
          : htmlError(
              "Solicitud rechazada",
              "No se pudo validar la solicitud",
              "El pedido no provino del panel. Volvé al panel e intentá de nuevo.",
              403,
            );
      const form = new URLSearchParams(await req.text());
      if (form.get("csrf") !== csrf)
        return wantsJson
          ? Response.json(
              { error: "La sesión cambió. Recargá el panel e intentá de nuevo." },
              { status: 403 },
            )
          : htmlError(
              "Solicitud rechazada",
              "No se pudo validar la solicitud",
              "La sesión cambió o el formulario quedó desactualizado. Volvé al panel e intentá de nuevo.",
              403,
            );
      if (pathname === "/dashboard/release-settings") {
        const repo = form.get("repo") ?? "";
        const result =
          repos.includes(repo) && form.get("confirm") === repo
            ? panel.releases.policies.change(repo, form)
            : "invalid";
        return Response.json(
          { result, snapshot: panel.snapshot(csrf) },
          { status: result === "saved" ? 200 : result === "stale" ? 409 : 400 },
        );
      }
      if (pathname === "/dashboard/logout")
        return Response.redirect(origin + "/dashboard/signed-out", 303);
      if (pathname === "/dashboard/selector") {
        const change = panel.worker.selectors.change(form, repos, panel.worker.all());
        return Response.json(
          { ...change, csrf },
          {
            status: change.result === "invalid" ? 400 : change.result === "stale" ? 409 : 200,
          },
        );
      }
      if (pathname === "/dashboard/conflicts") {
        const result = panel.fixConflict(form, () => true);
        return Response.json(
          { ...result, csrf },
          {
            status: result.result === "invalid" ? 400 : result.result === "stale" ? 409 : 200,
          },
        );
      }
      if (pathname === feedbackRoute || pathname === "/dashboard/orchestrator-merge") {
        const result = await panel.orchestratorAction(
          pathname === "/dashboard/orchestrator-merge" ? "merge" : "review",
          form,
          () => true,
        );
        return Response.json(
          { ...result, csrf },
          { status: ["sent", "merged"].includes(result.result) ? 200 : 409 },
        );
      }
      if (pathname === "/dashboard/review" || pathname === "/dashboard/resolve") {
        const result =
          pathname === "/dashboard/review"
            ? panel.requestReview(form)
            : await panel.resolveBlock(form, () => true);
        return Response.json(
          { result, csrf },
          { status: result === "invalid" ? 400 : result === "stale" ? 409 : 200 },
        );
      }
      if (pathname === "/dashboard/loops") {
        if (form.get("action") === "sync") {
          const status = loops.requestSync();
          return Response.json({ result: status, status, csrf, board: loops.view() });
        }
        const result = loops.change(form);
        if (result === "invalid" || result === "stale") return new Response(null, { status: 409 });
        await loops.tick();
        return Response.json({ result, csrf, board: loops.view() });
      }
      if (pathname === "/dashboard/worker") {
        const result = panel.changeWorker(form);
        if (result === "invalid")
          return wantsJson
            ? Response.json(
                {
                  result,
                  error: "Límites inválidos",
                  snapshot: panel.snapshot(csrf),
                },
                { status: 400 },
              )
            : htmlError(
                "Límites inválidos",
                "Límites inválidos",
                "Revisá los valores ingresados y volvé a intentar desde el panel.",
                400,
              );
        if (result === "stale")
          return wantsJson
            ? Response.json({ result, snapshot: panel.snapshot(csrf) }, { status: 409 })
            : Response.redirect(origin + "/dashboard?worker=stale", 303);
        if (result === "start" || result === "save" || result === "resume") await loops.tick();
        return wantsJson
          ? Response.json({ result, snapshot: panel.snapshot(csrf) })
          : Response.redirect(origin + "/dashboard?worker=" + result, 303);
      }
      if (pathname === "/dashboard/batch-recover") {
        const id = String(form.get("id") || "");
        const b = panel.worker.all().find((x) => x.id === id);
        if (!b) return new Response("Lote no encontrado", { status: 404 });
        const code = panel.worker.controls.stopped(b.repo)
          ? "paused"
          : b.pr
            ? "has-pr"
            : "requeued";
        if (code === "requeued")
          panel.worker.save(b, "requeued", "Lote reencolado en vista previa.");
        return Response.redirect(origin + "/dashboard?recover=" + code, 303);
      }
      const repo = form.get("repo") as Repo;
      if (
        pathname !== "/dashboard/release" ||
        !repos.includes(repo) ||
        form.get("confirm") !== repo
      )
        return wantsJson
          ? Response.json(
              {
                result: "invalid",
                error: "Proyecto no habilitado",
                snapshot: panel.snapshot(csrf),
              },
              { status: 400 },
            )
          : htmlError(
              "Proyecto no habilitado",
              "Proyecto no habilitado",
              "Este proyecto no está habilitado para releases manuales o la confirmación no coincide.",
              400,
            );
      if (panel.worker.controls.stopped(repo))
        return wantsJson
          ? Response.json(
              {
                result: "blocked",
                error: "El proyecto está en pausa. Reanudalo para crear una release.",
                snapshot: panel.snapshot(csrf),
              },
              { status: 409 },
            )
          : Response.redirect(origin + "/dashboard?worker=blocked", 303);
      const ok = form.has("retry")
        ? panel.releases.retry(repo, form.get("retry")!)
        : panel.releases.enqueue(repo, "demo-" + Date.now());
      const result = ok ? "queued" : "busy";
      return wantsJson
        ? Response.json({ result, snapshot: panel.snapshot(csrf) })
        : Response.redirect(origin + "/dashboard?release=" + result, 303);
    }
    if (pathname === "/dashboard/activity") return Response.json(panel.activitySnapshot());
    if (pathname === "/dashboard/loops") return Response.json(loops.view());
    if (pathname === "/dashboard/release-notes") {
      const q = new URL(req.url).searchParams;
      const notes = panel.releases.notes(q.get("repo") ?? "", q.get("version") ?? "");
      return Response.json(notes, { status: notes ? 200 : 404 });
    }
    if (pathname === "/dashboard/merges") {
      return Response.json(panel.metrics.merges.list(panel.scopes, new URL(req.url).searchParams));
    }
    if (pathname === "/dashboard/batches") {
      return Response.json(panel.listBatches(new URL(req.url).searchParams));
    }
    if (pathname === "/dashboard/prs") {
      return Response.json(panel.listPRs(new URL(req.url).searchParams));
    }
    if (pathname === "/dashboard/batch") {
      const id = new URL(req.url).searchParams.get("id") ?? "";
      const detail = id ? panel.batchDetail(id) : null;
      return Response.json(detail, { status: detail ? 200 : 404 });
    }
    if (pathname === "/dashboard/pr") {
      const q = new URL(req.url).searchParams;
      const repo = q.get("repo") ?? "";
      const rawNum = q.get("num") ?? "";
      const detail =
        loopRepos.includes(repo) && /^[1-9]\d*$/.test(rawNum)
          ? panel.prDetail(repo, Number(rawNum))
          : null;
      return Response.json(detail, { status: detail ? 200 : 404 });
    }
    if (pathname === "/dashboard/ci/data") return Response.json(previewCiReport());
    if (pathname === "/dashboard/ci") {
      const nonce = crypto.randomUUID();
      return new Response(ciPage(previewCiReport(), nonce), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "same-origin",
          "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
        },
      });
    }
    const data = panel.snapshot(csrf);
    if (pathname === "/dashboard/data") return Response.json(data);
    const nonce = crypto.randomUUID();
    const html =
      pathname === "/dashboard/signed-out" ? loginPage(false) : dashboardPage(data, nonce, true);
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy": `default-src 'none'; ${assetPolicy} connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      },
    });
  },
});
console.log("Vista previa con datos de ejemplo en " + server.url + "dashboard");
