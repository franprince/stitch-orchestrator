import { readFileSync } from "node:fs";
import { maxBatchSize } from "./batch-limits";
import { checks, workflows } from "./ci";
import type { API } from "./github";
import { fullName, slug, type Repo } from "./queue";

const template = readFileSync(import.meta.dir + "/release-template.md", "utf8");
const shaPattern = /^[a-f0-9]{40}$/;
const deployment: Record<string, string> = {
  "nihongo-renshuu":
    "los workflows `CI` y `Release` en `main` y el despliegue de producción de Vercel para el commit publicado",
  "asaichi-coffee":
    "los workflows `Store checks` y `Post-deploy smoke` en `main`",
  "spoty-stats":
    "los trabajos `verify` y `Production health`, que comprueban el estado y la huella de la versión publicada",
  "brave-video-downloader":
    "los trabajos `Koma tests` y `Publish Koma`, que validan el componente nativo y publican el ZIP con su suma de verificación",
};

type Candidate = {
  repo: Repo;
  version: string;
  main: string;
  dev: string;
  sha: string;
};
type Entry = { sha: string; title: string };
type Change = Entry & {
  section: string;
  pr?: number;
  batch?: number;
  detail?: string;
};
type FileChange = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
};
export type Notes = {
  commits: Entry[];
  changes: Change[];
  files: FileChange[];
  capped: boolean;
  stats: string;
  highlights: string[];
};

function plain(value: string) {
  return value
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
// Treat titles and prose as data. Do not activate mentions, links, issue
// closing keywords or markup from a PR when publishing another PR.
function markdown(value: string) {
  return plain(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_{}\[\]()!|~])/g, "\\$1")
    .replace(/#/g, "&#35;")
    .replace(/@/g, "&#64;")
    .replace(/(https?):\/\//gi, "$1&#58;//");
}
const section = (title: string) => {
  if (/^(feat|feature|add)\b/i.test(title)) return "Funcionalidades";
  if (/^(fix|bugfix|revert)\b/i.test(title)) return "Correcciones";
  if (/^(perf|optimi[zs]e)\b/i.test(title)) return "Rendimiento";
  if (/^(style|a11y|ui)\b/i.test(title)) return "Interfaz y accesibilidad";
  if (/^(ci|build|deploy)\b/i.test(title)) return "CI y despliegue";
  if (/^(test|tests|docs)\b/i.test(title)) return "Pruebas y documentación";
  if (/^(refactor|chore|merge)\b/i.test(title)) return "Mantenimiento";
  return "Otros cambios";
};

function description(body?: string | null) {
  if (!body) return;
  const text = body.replace(/<!--[^]*?-->/g, "").replace(/\r/g, "");
  const paragraph = text
    .split(
      /^#{1,4}[ \t]+(?:release notes|notas de (?:la )?(?:release|versión))[ \t]*$/im,
    )[1]
    ?.split(/^#{1,4}\s/m)[0];
  if (paragraph?.trim()) return plain(paragraph);
  // Label proposal summaries as context. Review may have changed the design.
  const context = text
    .split(/^#{1,4}[ \t]+(?:summary|resumen)[ \t]*$/im)[1]
    ?.trim()
    .split(/\n\n|\n#|\n\`\`\`/)[0];
  if (!context || /^\s*[#<\[\x60]/.test(context)) return;
  const excerpt = plain(
    context
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[\x60*]/g, "")
      .replace(/^- /, ""),
  );
  if (!excerpt) return;
  return (
    "Contexto del PR original · " +
    (excerpt.length > 480
      ? excerpt.slice(0, 475).replace(/\s+\S*$/, "") + "…"
      : excerpt)
  );
}

function change(
  sha: string,
  title: string,
  pr?: number,
  body?: string,
  batch?: number,
): Change {
  return {
    sha,
    title: plain(title),
    section: section(title),
    pr,
    batch,
    detail: description(body),
  };
}

const maxConcurrency = 8;

function createLimiter(concurrency: number) {
  let active = 0;
  let aborted = false;
  let abortError: unknown;
  const queue: Array<{
    fn: () => Promise<any>;
    resolve: (value: any) => void;
    reject: (reason: any) => void;
  }> = [];

  const drain = () => {
    while (active < concurrency && queue.length > 0) {
      const task = queue.shift()!;
      if (aborted) {
        task.reject(abortError);
        continue;
      }
      active++;
      Promise.resolve()
        .then(task.fn)
        .then(
          (value) => {
            active--;
            task.resolve(value);
            drain();
          },
          (err) => {
            active--;
            if (!aborted) {
              aborted = true;
              abortError = err;
            }
            task.reject(err);
            while (queue.length > 0) queue.shift()!.reject(abortError);
          },
        );
    }
  };

  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      if (aborted) return Promise.reject(abortError);
      return new Promise<T>((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        drain();
      });
    },
    isAborted: () => aborted,
  };
}

async function getPull(api: API, n: number) {
  try {
    return await api("pulls/" + n);
  } catch (e) {
    if (e instanceof Error && e.message.endsWith("HTTP 404")) return;
    throw e;
  }
}

async function explain(
  repo: Repo,
  entry: Entry,
  fetchPull: (n: number) => Promise<any>,
): Promise<Change[]> {
  const { sha, title } = entry;
  const ref =
    title.match(/^Merge pull request #(\d+)\b/i) ?? title.match(/\(#(\d+)\)$/);
  const number = Number(ref?.[1]);
  const direct = [change(sha, title)];
  if (!Number.isSafeInteger(number) || number <= 0) return direct;
  const pr = await fetchPull(number);
  if (
    !pr?.merged ||
    pr.number !== number ||
    pr.merge_commit_sha !== sha ||
    pr.base?.ref !== "develop" ||
    pr.base.repo?.full_name !== fullName(repo)
  )
    return direct;
  const id = pr.head?.ref?.match(/^claude\/stitch-([a-f0-9]{32})$/)?.[1];
  if (
    !id ||
    pr.head.repo?.full_name !== fullName(repo) ||
    !pr.body?.replaceAll("\r\n", "\n").startsWith("Stitch batch " + id + "\n")
  )
    return [change(sha, pr.title, number, pr.body)];
  const sources = [...pr.body.matchAll(/^#(\d+) ([a-f0-9]{40})\r?$/gm)];
  if (!sources.length || sources.length > maxBatchSize)
    return [change(sha, pr.title, number)];
  const refs: { n: number; head: string }[] = [];
  const seenSources = new Set<number>();
  for (const [, num, head] of sources) {
    const n = Number(num);
    if (
      !Number.isSafeInteger(n) ||
      n <= 0 ||
      n === number ||
      seenSources.has(n)
    )
      return [change(sha, pr.title, number)];
    seenSources.add(n);
    refs.push({ n, head });
  }
  const fetched = await Promise.all(refs.map(({ n }) => fetchPull(n)));
  const children: Change[] = [];
  for (let i = 0; i < refs.length; i++) {
    const { n, head } = refs[i];
    const source = fetched[i];
    if (
      source?.number !== n ||
      source.head?.sha !== head ||
      source.head.repo?.full_name !== fullName(repo) ||
      !source.head.ref.startsWith("stitch/")
    )
      return [change(sha, pr.title, number)];
    children.push(change(sha, source.title, n, source.body, number));
  }
  return children;
}

export function comparison(main: string, head: string, page = 1) {
  return "compare/" + main + "..." + head + "?per_page=100&page=" + page;
}

export async function buildNotes(
  x: Candidate,
  api: API,
  first?: any,
): Promise<Notes> {
  const { repo, main, dev, sha } = x;
  if (![main, dev, sha].every((s) => shaPattern.test(s)))
    throw Error("Invalid release range");
  const limiter = createLimiter(maxConcurrency);
  const diff = first ?? (await api(comparison(main, sha)));
  const total = diff.ahead_by;
  if (
    !Number.isSafeInteger(total) ||
    total < 1 ||
    diff.behind_by !== 0 ||
    !Array.isArray(diff.files)
  )
    throw Error("Incomplete release comparison");
  const seen = new Map<string, { entry: Entry; parent?: string }>();
  const addPage = (part: any) => {
    if (part.ahead_by !== total || !part.commits?.length)
      throw Error("Missing release commits");
    for (const c of part.commits) {
      if (
        !shaPattern.test(c.sha) ||
        seen.has(c.sha) ||
        typeof c.commit?.message !== "string" ||
        !Array.isArray(c.parents)
      )
        throw Error("Invalid release commit");
      seen.set(c.sha, {
        entry: {
          sha: c.sha,
          title: plain(c.commit.message.split("\n")[0]) || "Sin título",
        },
        parent: c.parents[0]?.sha,
      });
    }
  };
  addPage(diff);
  const expectedPages = Math.ceil(total / 100);
  if (seen.size < total && expectedPages > 1) {
    const pages = await Promise.all(
      Array.from({ length: expectedPages - 1 }, (_, i) =>
        limiter.run(() => api(comparison(main, sha, i + 2))),
      ),
    );
    for (const part of pages) addPage(part);
  }
  for (let page = Math.max(2, expectedPages + 1); seen.size < total; page++)
    addPage(await limiter.run(() => api(comparison(main, sha, page))));
  if (seen.size !== total || !seen.has(sha) || !seen.has(dev))
    throw Error("Release range mismatch");
  const commits = [...seen.values()].map((c) => c.entry);
  // The first-parent history of develop describes each integration once.
  // The separate audit trail includes every side-branch and sync commit.
  const spine: Entry[] = [];
  let cursor: string | undefined = dev;
  while (cursor && seen.has(cursor)) {
    if (spine.length >= seen.size) throw Error("Invalid commit graph");
    const c: { entry: Entry; parent?: string } = seen.get(cursor)!;
    spine.push(c.entry);
    cursor = c.parent;
  }
  const pulls = new Map<number, Promise<any>>();
  const fetchPull = (n: number) => {
    let pending = pulls.get(n);
    if (!pending) {
      pending = limiter.run(() => getPull(api, n));
      pulls.set(n, pending);
    }
    return pending;
  };
  const entries = spine.reverse();
  const results: Change[][] = new Array(entries.length);
  let next = 0;
  let failure: unknown;
  let failed = false;
  const workers = Array.from(
    { length: Math.min(maxConcurrency, entries.length) },
    async () => {
      while (!failed && !limiter.isAborted()) {
        const i = next++;
        if (i >= entries.length) return;
        try {
          results[i] = await explain(repo, entries[i], fetchPull);
        } catch (err) {
          if (!failed) {
            failed = true;
            failure = err;
          }
          return;
        }
      }
    },
  );
  await Promise.all(workers);
  if (failed) throw failure;
  const changes = results.flat();
  const files: FileChange[] = diff.files.map(
    ({
      filename,
      previous_filename,
      status,
      additions,
      deletions,
    }: FileChange) => {
      if (
        !filename ||
        ![additions, deletions].every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        throw Error("Incomplete file comparison");
      return { filename, previous_filename, status, additions, deletions };
    },
  );
  const capped = files.length >= 300;
  const plus = files.reduce((n, f) => n + f.additions, 0);
  const minus = files.reduce((n, f) => n + f.deletions, 0);
  const stats = [
    total + (total === 1 ? " commit" : " commits"),
    capped
      ? "300 o más archivos"
      : files.length + (files.length === 1 ? " archivo" : " archivos"),
    ...(capped ? [] : ["+" + plus + " / −" + minus + " líneas"]),
  ].join(" · ");
  const areas = new Map<string, number>();
  for (const f of files) {
    const area = f.filename.includes("/")
      ? f.filename.split("/")[0] + "/"
      : "Raíz";
    areas.set(area, (areas.get(area) ?? 0) + 1);
  }
  const highlights = [...areas.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([dir, count]) => dir + " (" + count + ")");
  return { commits, changes, files, capped, stats, highlights };
}

const groups = [
  "Funcionalidades",
  "Correcciones",
  "Rendimiento",
  "Interfaz y accesibilidad",
  "CI y despliegue",
  "Mantenimiento",
  "Pruebas y documentación",
  "Otros cambios",
];
const actions: Record<string, string> = {
  added: "Alta",
  modified: "Cambio",
  renamed: "Renombre",
  removed: "Baja",
  copied: "Copia",
};
function fold(label: string, lines: string[]) {
  return (
    "<details>\n<summary>" +
    label +
    "</summary>\n\n" +
    lines.join("\n") +
    "\n\n</details>"
  );
}
export function renderNotes(x: Candidate, n: Notes, overview = "") {
  const url = "https://github.com/" + fullName(x.repo);
  const commit = (s: string) =>
    "[" + s.slice(0, 8) + "](" + url + "/commit/" + s + ")";
  const pull = (p: number) => "[#" + p + "](" + url + "/pull/" + p + ")";
  const comparison = url + "/compare/" + x.main + "..." + x.sha;
  const history = fold(
    "Historial completo de commits (" + n.commits.length + ")",
    n.commits.map((c) => "- " + commit(c.sha) + " " + markdown(c.title)),
  );
  const files = fold(
    n.capped
      ? "Primeros 300 archivos · ver la comparación completa"
      : "Archivos modificados (" + n.files.length + ")",
    n.files.map(
      (f) =>
        "- " +
        (actions[f.status] ?? "Cambio") +
        " · " +
        (f.previous_filename ? markdown(f.previous_filename) + " → " : "") +
        markdown(f.filename) +
        " (+" +
        f.additions +
        " / −" +
        f.deletions +
        ")",
    ),
  );
  const checksUrl = url + "/actions/workflows/" + workflows[x.repo];
  const validation =
    "- Antes del merge, el [workflow de CI](" +
    checksUrl +
    ") exige " +
    checks[x.repo].map((c) => "`" + c + "`").join(", ") +
    ".\n- Después del merge, el orquestador verifica " +
    deployment[x.repo] +
    ".";
  const changes = (detailed: boolean) =>
    groups
      .map((section) => {
        const entries = n.changes.filter((c) => c.section === section);
        if (!entries.length) return "";
        return (
          "### " +
          section +
          "\n\n" +
          entries
            .map((c) => {
              const link = c.pr ? pull(c.pr) : commit(c.sha);
              return (
                "- " +
                link +
                (c.batch ? " mediante " + pull(c.batch) : "") +
                " · " +
                markdown(c.title) +
                (detailed && c.detail ? "\n  - " + markdown(c.detail) : "")
              );
            })
            .join("\n")
        );
      })
      .filter(Boolean)
      .join("\n\n");
  const count = n.changes.length;
  const lots = new Set(n.changes.flatMap((c) => (c.batch ? [c.batch] : [])))
    .size;
  const topics = groups
    .filter((g) => n.changes.some((c) => c.section === g))
    .map(
      (g) => g + " (" + n.changes.filter((c) => c.section === g).length + ")",
    );
  const auto =
    (count === 1 ? "Un cambio" : count + " cambios") +
    (lots
      ? " · " + lots + (lots === 1 ? " lote de Stitch" : " lotes de Stitch")
      : "") +
    "\n\n" +
    topics.join(" · ");
  const summary = (overview || auto) + "\n\n**" + n.stats + "**";
  const compact =
    "El detalle completo supera el espacio de esta descripción. [Ver los commits y archivos en GitHub](" +
    comparison +
    ").";
  const impact =
    (n.capped ? "En los primeros 300 archivos, las áreas afectadas son " : "") +
    n.highlights.map(markdown).join(" · ");
  // Keep each Markdown block and URL intact when GitHub's field is too small.
  const all = changes(true);
  const areas = impact || "Sin cambios netos de archivos.";
  for (const [items, detail, scope] of [
    [all, history, areas + "\n\n" + files],
    [all, history, areas + "\n\n" + compact],
    [all, compact, areas],
    [all, compact, ""],
    [changes(false), compact, ""],
    ["Ver el detalle por commit en la comparación de GitHub.", compact, ""],
  ]) {
    const values: Record<string, string> = {
      project: slug(x.repo),
      version: x.version,
      summary,
      comparison,
      base: commit(x.main),
      head: commit(x.sha),
      develop: url + "/commit/" + x.dev,
      changes: items,
      impact: scope,
      history: detail,
      validation,
    };
    const body = template.replace(/\{\{(\w+)\}\}/g, (_, k) => values[k]).trim();
    if (Buffer.byteLength(body) <= 60000) return body;
  }
  throw Error("Release notes exceed the GitHub body limit");
}
