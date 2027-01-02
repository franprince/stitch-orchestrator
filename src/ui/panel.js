// The server supplies the first snapshot. All GitHub content stays in text nodes.
const $ = (id) => document.getElementById(id);
const depActiveBtn = $("dependabot-active");
const depActiveLabel = $("dependabot-active-label");
const failedMapButton = $("map-failed");
const listSort = $("list-sort");
const listPaging = $("list-paging");
const mergeCount = $("merge-count");
const mergeNotice = $("merge-notice");
const workspaceHeading = $("heading");
const reviewFilters = $("review-filters");
const mapFilters = ["search", "stage", "level", "model", "verdict"].map($);
function el(name, className = "", ...children) {
  const node = document.createElement(name);
  node.className = className;
  node.append(...children);
  return node;
}
const div = (c, ...children) => el("div", c, ...children);
const span = (c, ...children) => el("span", c, ...children);
function svg(name, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}
function icon(name) {
  const node = svg("svg", { class: "icon", "aria-hidden": true });
  node.append(svg("use", { href: "#i-" + ($("i-" + name) ? name : "pull") }));
  return node;
}
function button(c, label, click, ...content) {
  const b = el("button", c, ...content);
  if (label) b.setAttribute("aria-label", label);
  b.onclick = click;
  return b;
}
const githubRepo = (r) => {
  if (!data.repoSlugs) return r;
  return Object.hasOwn(data.repoSlugs, r) ? data.repoSlugs[r] : r;
};
const githubPath = (r) => (data.githubOwner ?? "franprince") + "/" + githubRepo(r);
const githubBase = (r) => "https://github.com/" + githubPath(r);
function externalLink(href, ...content) {
  const a = el("a", "flex", ...content);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}
function githubLink(repo, path, className, ...content) {
  const a = externalLink(githubBase(repo) + path, ...content);
  a.className = className;
  return a;
}
function safeGitHubUrl(repo, url) {
  const prefix = githubBase(repo) + "/";
  return typeof url === "string" && url.startsWith(prefix) ? url : "";
}
function branchLink(repo, branchName, label = branchName) {
  const encoded = branchName.split("/").map(encodeURIComponent).join("/");
  return externalLink(githubBase(repo) + "/tree/" + encoded, label, icon("external"));
}
function link(repo, pr, ...content) {
  return githubLink(repo, "/pull/" + pr, "flex", ...content);
}
function plural(count, singular, pluralForm = singular) {
  return count === 1 ? singular : pluralForm;
}
function bindRowClick(row, target) {
  row.onclick = (event) => {
    if (!event.target.closest("a,button")) {
      target.focus({ preventScroll: true });
      target.click();
    }
  };
  return row;
}
const timeZone = "America/Argentina/Buenos_Aires";
const localDate = new Intl.DateTimeFormat("es-AR", {
  timeZone,
  dateStyle: "medium",
  timeStyle: "short",
});
const localTime = new Intl.DateTimeFormat("es-AR", {
  timeZone,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
function date(stamp) {
  const value = new Date(stamp);
  return stamp && Number.isFinite(value.getTime()) ? localDate.format(value) : "Sin registro";
}
const timeOfDay = (stamp) => (stamp ? localTime.format(new Date(stamp)) : "");
function githubRestRetryAt() {
  return data.githubRetryAt > Date.now() ? data.githubRetryAt : 0;
}
function syncGithubRetryAt(retryAt) {
  if (typeof retryAt === "number" && retryAt > (data.githubRetryAt || 0)) {
    data.githubRetryAt = retryAt;
    showStatus();
  }
}
function githubRateLimitMessage(retryAt, detail) {
  const effective = retryAt > 0 ? retryAt : githubRestRetryAt();
  const until = effective > 0 ? "hasta las " + timeOfDay(effective) : "temporalmente";
  return (
    "GitHub limitó las consultas REST " +
    until +
    ". " +
    (detail ? detail + " " : "") +
    "Intentá de nuevo tras el reinicio."
  );
}
function githubRestCallout(
  retryAt,
  bodyText = "Las acciones manuales de PR en GitHub están en pausa hasta el reinicio de la cuota.",
) {
  const box = div(
    "github-limit-callout",
    el(
      "p",
      "github-limit-title",
      "Límite de consultas REST de GitHub activo hasta las " + timeOfDay(retryAt),
    ),
    el("p", "github-limit-body", bodyText || reviewDisplay.quotaWait),
  );
  box.setAttribute("role", "status");
  box.title = date(retryAt) + " · Buenos Aires";
  return box;
}
function githubRestQueuedNote(retryAt) {
  return el(
    "p",
    "orange",
    "Podés encolar la acción ahora, pero la ejecución con GitHub REST esperará el reinicio de cuota a las " +
      timeOfDay(retryAt) +
      ".",
  );
}
function ago(stamp) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(stamp).getTime()) / 60000));
  if (minutes < 1) return "ahora";
  if (minutes < 60) return "hace " + minutes + " min";
  if (minutes < 1440) return "hace " + Math.floor(minutes / 60) + " h";
  return "hace " + Math.floor(minutes / 1440) + (minutes < 2880 ? " día" : " días");
}
function time(stamp) {
  if (!stamp || !Number.isFinite(new Date(stamp).getTime())) return span("muted", "Sin registro");
  const t = el("time", "", ago(stamp));
  t.title = date(stamp) + " · Buenos Aires";
  return t;
}
const categories = [
  ["open", "Abiertos", "pull", "purple"],
  ["reviewed", "Revisados", "check", "green"],
  ["modified", "Modificados", "edit", "orange"],
  ["rejected", "Rechazados", "reject", "pink"],
];
const stages = {
  awaiting: [
    "En revisión",
    "purple",
    "Esperando el resultado de la revisión o el commit de integración.",
  ],
  checking: [
    "Validando CI",
    "blue",
    "Esperando los checks y las condiciones de merge del PR de integración.",
  ],
  merging: ["Integrando", "blue", "Solicitando el squash en develop."],
  closing: [
    "Cerrando PRs",
    "blue",
    "Merge confirmado. Se comprueban y cierran los PRs originales sin cambios.",
  ],
  done: [
    "Integrado",
    "green",
    "El lote se integró en develop. La publicación en main se verifica por separado.",
  ],
  hold: ["En pausa", "orange", "Consultá el motivo de la pausa en cada PR."],
  recovering: [
    "Recuperación en cola",
    "blue",
    "Loop puede renovar la aprobación de cada PR en cola por separado. El worker revisará los PRs aptos sobre el develop actual. Si avanzó la base, puede agrupar revisiones compatibles.",
  ],
  observing: ["En observación", "orange", "La recuperación está pausada hasta que retomes el PR."],
  discarded: ["Descartado", "muted", "El PR se cerró en GitHub sin integrarlo."],
  waiting: [
    "En espera automática",
    "muted",
    "El worker volverá a comprobar las condiciones sin duplicar la revisión.",
  ],
  retryQueued: [
    "Corrección en cola",
    "blue",
    "El reintento tiene prioridad hasta que el worker confirme el fallo y compruebe que solo falta la aprobación de Loop o de alcance. Entonces pueden avanzar otros PRs del proyecto.",
  ],
  requeued: ["En cola", "blue", "La revisión se retomará cuando haya capacidad disponible."],
  superseded: [
    "Reemplazado",
    "muted",
    "Otro lote continúa la integración. Se conserva este intento para diagnóstico.",
  ],
};
const itemFor = (b, r) =>
  b ? b.items.find((i) => i.pr === r.num && matchesRevision(i, r.sha)) : r;
const policyDeliveryStates = {
  sent: "Stitch informado",
  pending: "Falta configurar el workspace o token de Stitch",
  sending: "Envío a Stitch en curso o sin confirmar",
  retry: "Reintento pendiente con Stitch (revisá permisos o cuota)",
  unknown: "No se pudo confirmar el aviso a Stitch",
};
const onboardingErrors = {
  invalid_workspace_id: "El ID de workspace de Stitch no es válido. Revisá la variable de entorno.",
  github_auth_error: "Sin permisos en GitHub para completar el alta. Revisá el token configurado.",
  github_not_found:
    "No se encontró el repositorio o una rama esperada en GitHub. Verificá el nombre y el acceso.",
  github_rate_limited:
    "GitHub limitó temporalmente las consultas. El orquestador reintentará en el próximo ciclo.",
  github_api_error:
    "GitHub devolvió un error al preparar el repositorio. Revisá los logs del servicio.",
  invalid_repo: "Nombre de proyecto no válido para el alta automática.",
  invalid_ci_config: "Configuración de CI inválida. Revisá el workflow y los jobs configurados.",
  repo_not_ready: "El repositorio no cumple los requisitos de propietario, estado o rama inicial.",
  invalid_sha: "No se pudo validar el commit inicial de la rama.",
  ci_validation_failed:
    "El workflow de CI no cumple las reglas requeridas para develop y ramas stitch/. Revisá el YAML.",
  ci_workflow_inactive:
    "El workflow de CI está inactivo en GitHub. Activá el workflow para completar el alta.",
  develop_changed:
    "La rama develop cambió durante el alta. El servicio reintentará automáticamente.",
  default_branch_change_required:
    "Falta cambiar la rama predeterminada a develop. Completalo con el comando de alta.",
  retarget_failed:
    "No se pudieron redirigir los PRs abiertos hacia develop. Revisá los PRs en GitHub.",
  onboarding_failed:
    "No se pudo completar el alta del proyecto. Revisá los logs del servicio para más detalle.",
};
function formatOnboarding(entry) {
  if (entry && typeof entry === "object") {
    if (entry.status === "ok") {
      const count = entry.redirectedPRs ?? 0;
      return [
        entry.routinesReady ? "Integración automática activa" : reviewDisplay.missingRoutines,
        count === 1 ? "1 PR redirigido" : count + " PRs redirigidos",
        policyDeliveryStates[entry.policyDelivery] || policyDeliveryStates.unknown,
      ].join(" · ");
    }
    return span("orange", onboardingErrors[entry.errorCode] || onboardingErrors.onboarding_failed);
  }
  if (typeof entry === "string") {
    if (entry === "Invalid workspace ID")
      return span("orange", onboardingErrors.invalid_workspace_id);
    if (/\bHTTP \d{3}$/.test(entry)) return span("orange", onboardingErrors.github_api_error);
    return entry
      .replace(/^Lotes activos · /, "Integración automática activa · ")
      .replace(
        /Revisar conexión de Stitch · (pending|sending|retry|unknown)\b/,
        (_, token) => policyDeliveryStates[token] || policyDeliveryStates.unknown,
      );
  }
  return onboardingErrors.onboarding_failed;
}
const active = ["awaiting", "checking", "merging", "closing"];
const selectedRepo = (r) => !$("repo").value || r.repo === $("repo").value;
const outsideWorker = (repo) => !!repo && !data.repos.includes(repo);
const integratedHash = "#prs-integrados";
const section = (hash = location.hash) => (hash === integratedHash ? "#prs" : hash);
const diagnostics = () => ["#procesamiento", "#lotes"].includes(section());
const tasksView = () => section() === "#tareas";
const titleFor = () =>
  diagnostics()
    ? "Diagnóstico de integraciones"
    : {
        "#prs": "Pull requests",
        "#configuracion": "Configuración",
        "#releases": "Releases",
        "#loops": "Loops",
        "#tareas": "Tareas",
      }[section()] || "Resumen";
const overview = () =>
  !diagnostics() &&
  !tasksView() &&
  !["#prs", "#releases", "#loops", "#configuracion"].includes(section());
const emptySummary = { open: 0, unassigned: 0, integrated: 0, onHold: 0, integratedBatches: 0 };
let page = 0;
let listPages = 1;
let category = "";
let loose = false;
let failedMap = false;
let pendingRepo = "";
let byBatch = new Map();
let listAbort = null;
let listSeq = 0;
let committedListSeq = 0;
let committedListState = null;
let searchTimer = null;
let detailAbort = null;
let detailSeq = 0;
function clearSearchTimer() {
  clearTimeout(searchTimer);
  searchTimer = null;
}
function abortPendingList() {
  clearSearchTimer();
  if (listAbort) {
    listAbort.abort();
    listAbort = null;
  }
  return ++listSeq;
}

function badge([label, color]) {
  return span("badge " + color, span("dot"), label);
}
function project(repo, subtitle) {
  const logo = span("project-icon " + repo, icon(repo));
  return div("project flex", logo, div("project-info", el("strong", "", repo), subtitle));
}

// Last update dates, not a reconstruction of past states. Share date buckets
// across categories so an overlapping PR is counted once in each matching set.
function sparkline(counts, name) {
  const chart = svg("svg", { viewBox: "0 0 138 48", class: "spark", "aria-hidden": true });
  const gradient = svg("linearGradient", { id: name, x1: 0, y1: 0, x2: 0, y2: 1 });
  gradient.append(
    svg("stop", { "stop-color": "currentColor", "stop-opacity": 0.28 }),
    svg("stop", { offset: 1, "stop-color": "currentColor", "stop-opacity": 0 }),
  );
  const scale = 32 / Math.max(1, ...counts);
  if (counts.length === 1) {
    chart.append(
      svg("circle", { cx: 134, cy: 39 - counts[0] * scale, r: 3, fill: "currentColor" }),
    );
    return chart;
  }
  const step = 130 / (counts.length - 1);
  const points = counts.map((n, i) => [4 + i * step, 39 - n * scale]);
  const line = points.reduce(
    (d, [x, y], i) =>
      i ? d + ` C${x - step / 2} ${points[i - 1][1]} ${x - step / 2} ${y} ${x} ${y}` : `M${x} ${y}`,
    "",
  );
  chart.append(
    gradient,
    svg("path", { d: line + " V48 H4 Z", fill: "url(#" + name + ")" }),
    svg("path", {
      d: line,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2.1,
      "stroke-linecap": "round",
    }),
    svg("circle", { cx: 134, cy: points.at(-1)[1], r: 3, fill: "currentColor" }),
  );
  return chart;
}
function metrics() {
  const repoCharts = data.charts?.[$("repo").value];
  const period = repoCharts?.period;
  const since = period?.since?.split("-").reverse().join("/");
  const interval = period?.daysPerPoint > 1 ? "cada " + period.daysPerPoint + " días" : "por día";
  $("metric-period").textContent = !period
    ? "Historial completo · Curvas de 14 días"
    : since
      ? "Historial completo · " + since + " – hoy"
      : "Historial completo";
  $("metrics").replaceChildren(
    ...categories.map(([id, label, symbol, color]) => {
      const entry = repoCharts?.[id];
      const total = entry?.total ?? 0;
      const counts = entry?.history ?? entry?.counts ?? [];
      const card = button(
        "card metric " + color,
        label + " · " + total,
        () => {
          const next = category === id ? "" : id;
          resetFilters();
          category = next;
          if (next === "open" && location.hash !== "#prs") location.hash = "prs";
          else {
            void displayList();
            updatePressed();
          }
        },
        span("metric-label flex", span("tile", icon(symbol)), label),
        el("strong", "", total),
        ...(counts.length ? [sparkline(counts, "chart-" + id)] : []),
      );
      card.dataset.filter = id;
      card.title = counts.length
        ? label + " por última actualización · " + interval + "\n" + counts.join(" · ")
        : label + " · Sin fechas registradas";
      return card;
    }),
  );
  updatePressed();
}
function updatePressed() {
  for (const btn of $("metrics").children)
    btn.setAttribute("aria-pressed", String(btn.dataset.filter === category));
}

function batchRule() {
  const batchSize = data.quota?.batchSize ?? 5;
  const singleMinutes = data.quota?.singleMinutes ?? 0;
  const size =
    batchSize === 1
      ? "Cada PR se revisa por separado."
      : "Se agrupan hasta " + batchSize + " PRs sin archivos en común.";
  return (
    size +
    (singleMinutes
      ? " Un PR solo espera " + singleMinutes + " min desde su creación."
      : " Un PR puede ir solo desde su creación.")
  );
}
function otherPRs(batch, pr) {
  return batch.items
    .filter((i) => i.pr !== pr)
    .map((i) => "#" + i.pr)
    .join(", ");
}

// Both maps align one path with the center of each recorded source row.
function join(count) {
  const edge = svg("svg", {
    viewBox: "0 0 100 100",
    preserveAspectRatio: "none",
    class: "join",
    "aria-hidden": true,
  });
  for (let i = 0; i < count; i++) {
    const y = ((i + 0.5) * 100) / count;
    edge.append(svg("path", { d: `M0 ${y}H16C53 ${y} 47 50 84 50H100` }));
  }
  return edge;
}
function sourceLabel(item) {
  const changed = Boolean(item?.currentSha && !matchesRevision(item, item.currentSha));
  const fallback = item?.sha ? item.sha.slice(0, 7) : item?.pr != null ? "#" + item.pr : "";
  return { changed, label: changed ? "Versión anterior" : item?.title || fallback };
}
function source(batch, item) {
  const { changed, label } = sourceLabel(item);
  const conflict = !changed && Boolean(item.conflict);
  const a = link(
    batch.repo,
    item.pr,
    icon(conflict ? "warning" : "pull"),
    el("strong", "", "#" + item.pr),
    span("truncate", label),
    classification(item),
  );
  a.classList.add("source");
  if (changed) a.classList.add("stale");
  if (conflict) a.classList.add("conflict");
  const sha = item.sha ? " · " + item.sha.slice(0, 7) : "";
  a.title = (conflict ? "Con conflictos · " : "") + label + sha + " ↗";
  return a;
}
function nodeStatus(status) {
  if (status === "complete") return icon("check");
  if (status === "current") return span("spinner");
  if (status === "stopped") return icon("pause");
  if (status === "replaced") return icon("reject");
  return span("idle-dot");
}
function progress(batch) {
  const { state, pr } = batch;
  if (batch.loop && state === "awaiting") return { ci: "waiting", merge: "waiting" };
  const validated = ["merging", "closing", "done"].includes(state);
  const merged = ["closing", "done"].includes(state);
  const ci = !pr
    ? "waiting"
    : validated
      ? "complete"
      : state === "superseded"
        ? "replaced"
        : !batch.waitingOnPC && ["hold", "waiting", "retryQueued", "recovering"].includes(state)
          ? "stopped"
          : "current";
  const merge = merged ? "complete" : state === "merging" ? "current" : "waiting";
  return { ci, merge };
}
function scopeRepairTrack(batch) {
  const paused =
    (active.includes(batch.state) || Boolean(batch.waitingOnPC)) && stopped(batch.repo);
  const phase = paused
    ? "stopped"
    : batch.state === "superseded" && batch.scopeRepair.published
      ? "complete"
      : batch.state === "superseded"
        ? "replaced"
        : batch.state === "awaiting" && batch.scopeRepair.publishing
          ? "current"
          : batch.state === "waiting" || batch.state === "hold"
            ? "stopped"
            : "waiting";
  const caption =
    paused || batch.state === "hold"
      ? "En pausa"
      : batch.state === "recovering"
        ? "En cola"
        : phase === "complete"
          ? "Publicada"
          : phase === "replaced"
            ? "Reemplazada"
            : phase === "current"
              ? "Publicando"
              : phase === "stopped"
                ? "Detenida"
                : "Pendiente";
  const branch = batch.scopeRepair.branch || batch.originalBranch || "Rama del PR";
  return { phase, caption, branch };
}
function pipeline(batch) {
  if (batch.scopeRepair) {
    const { phase, caption, branch } = scopeRepairTrack(batch);
    const destination = div(
      "node branch " + phase,
      icon("branch"),
      span("truncate", branch),
      nodeStatus(phase),
    );
    destination.title = branch + " · " + caption;
    return div(
      "pipeline repair",
      div("sources", ...batch.items.map((item) => source(batch, item))),
      join(batch.items.length),
      span("mobile-join"),
      reviewNode(batch),
      span("edge " + phase),
      destination,
    );
  }
  const { ci, merge } = progress(batch);
  const { pr } = batch;
  const integration = pr ? link(batch.repo, pr, icon("merge"), "#" + pr) : span("", "PR + CI");
  if (pr)
    integration.title =
      (batch.originalBranch || batch.loop?.kind === "individual"
        ? "Abrir PR original #"
        : "Abrir PR de integración #") + pr;
  const check = div("node ci " + ci, integration, nodeStatus(ci));
  const destination = div("node branch " + merge, icon("branch"), "develop");
  return div(
    "pipeline",
    div("sources", ...batch.items.map((item) => source(batch, item))),
    join(batch.items.length),
    span("mobile-join"),
    reviewNode(batch),
    span("edge " + ci),
    check,
    span("edge " + merge),
    destination,
  );
}
function projectWorkRow(work) {
  const publication = work.stage === "Publicación";
  const detail = work.pr
    ? link(work.repo, work.pr, "PR #" + work.pr, icon("external"))
    : el("a", "", publication ? "Ver releases" : "Ver tareas de Loop");
  if (!work.pr)
    detail.href = "?repo=" + encodeURIComponent(work.repo) + (publication ? "#releases" : "#loops");
  return div(
    "batch-row project-work",
    project(
      work.repo,
      span(
        "batch-id",
        work.stage + (work.reviewPR ? reviewDisplay.reviewProgress + work.reviewPR : ""),
      ),
    ),
    div("work-link", detail),
    badge(work.stale ? ["Última lectura", "orange"] : ["En curso", "blue"]),
  );
}
function overviewRows(result) {
  const running = [...result.running.map(batchRow), ...(result.work || []).map(projectWorkRow)];
  const heading = (title, symbol, count) =>
    el("h3", "batch-section flex", icon(symbol), title, span("section-count", count));
  const activeHeading = heading("En proceso", "pulse", running.length);
  if (result.waitingCount) {
    const waiting = button(
      "text-link",
      "Ver lotes en espera y en cola",
      () => {
        $("stage").value = "pending";
        page = 0;
        displayList();
        workspaceHeading.focus({ preventScroll: true });
      },
      result.waitingCount + " en espera",
      icon("next"),
    );
    waiting.dataset.focusKey = "batch:pending";
    activeHeading.append(waiting);
  }
  return [
    activeHeading,
    ...(running.length ? running : [el("p", "batch-empty", "No hay trabajo en proceso.")]),
    heading("Exitosos", "check", result.total),
    ...result.items.map(successRow),
  ];
}

function mergeDetail(entry) {
  const { repo, num, title, base, branch, author, merged, sha } = entry;
  showDetail(
    repo + " #" + num,
    link(repo, num, title, icon("external")),
    fields(
      ["Autor", author ? "@" + author : "Sin datos"],
      ["Origen", branch],
      ["Destino", base],
      ["Merge", date(merged) + " ART"],
      ...(sha
        ? [
            [
              "Commit",
              githubLink(
                repo,
                "/commit/" + encodeURIComponent(sha),
                "flex",
                sha.slice(0, 7),
                icon("external"),
              ),
            ],
          ]
        : []),
    ),
  );
}
function mergeRow(entry) {
  const { repo, num, title, base, branch, author, merged } = entry;
  const more = button(
    "quiet more",
    "Ver merge de " + repo + " #" + num,
    () => mergeDetail(entry),
    icon("next"),
  );
  more.setAttribute("aria-haspopup", "dialog");
  more.dataset.focusKey = "merge:" + repo + "#" + num;
  const source = link(repo, num, el("b", "", "#" + num), span("truncate", title));
  source.title = title;
  const target = span("merge-target flex", icon("branch"), span("truncate", base));
  target.title = branch + " → " + base;
  const owner = span("merge-author truncate", author ? "@" + author : "—");
  owner.title = owner.textContent;
  const projectName = el("strong", "truncate", repo);
  projectName.title = repo;
  return bindRowClick(
    div(
      "merge-row",
      div("project flex", span("project-icon " + repo, icon(repo)), projectName),
      div("integrated-sources", source),
      owner,
      target,
      time(merged),
      more,
    ),
    more,
  );
}
function renderMerges(result, filtered) {
  const { items, total, pending, unavailable } = result;
  const note = mergeNotice;
  note.textContent = unavailable
    ? "Actualizá el worker para consultar los merges de GitHub."
    : pending?.length
      ? "Historial incompleto · Falta sincronizar " + pending.join(", ") + "."
      : "";
  note.hidden = !note.textContent;
  mergeCount.textContent = unavailable ? "—" : total;
  const list = $("list");
  if (items.length) list.replaceChildren(...items.map(mergeRow));
  else if (filtered)
    list.replaceChildren(emptyList(false, $("base").value, !!$("search").value.trim()));
  else
    list.replaceChildren(
      div(
        "empty",
        icon("merge"),
        el(
          "h3",
          "",
          unavailable || pending?.length
            ? "Sin merges sincronizados todavía."
            : "Todavía no hay merges en GitHub.",
        ),
      ),
    );
}

function successRow(b) {
  const sources = div("integrated-sources");
  for (const item of b.items) {
    const { label } = sourceLabel(item);
    const source = link(b.repo, item.pr, el("b", "", "#" + item.pr), span("truncate", label));
    source.title = label;
    sources.append(source);
  }
  const destination = div("integrated-destination flex");
  if (b.pr && !b.items.some((item) => item.pr === b.pr))
    destination.append(link(b.repo, b.pr, icon("merge"), "#" + b.pr), icon("arrow"));
  destination.append(icon("branch"), "develop");
  const more = batchDetailButton(b);
  const row = div(
    "integrated-row",
    project(b.repo, batchSubtitle(b)),
    sources,
    destination,
    time(b.started),
    more,
  );
  return bindRowClick(row, more);
}

function batchSubtitle(b) {
  const number = "Lote " + b.id.slice(0, 7);
  const totalItems = b.totalItems ?? b.items.length;
  const suffix =
    totalItems !== b.items.length
      ? " · " + b.items.length + " de " + totalItems + " PRs"
      : b.scopeRepair
        ? " · Corrección de alcance"
        : b.attempt > 1
          ? " · Reintento"
          : b.manual
            ? " · Manual"
            : b.isolatedFrom || b.items.some((i) => i.parentBatch)
              ? " · Recuperación"
              : "";
  return span("batch-id", number, suffix);
}
function batchDetailButton(b) {
  const more = button(
    "quiet more",
    "Ampliar mapa · Lote " + b.id.slice(0, 7) + " de " + b.repo,
    () => batchDetail(b),
    icon("next"),
  );
  more.title = "Ampliar mapa y ver detalle";
  more.setAttribute("aria-haspopup", "dialog");
  more.dataset.focusKey = "batch:" + b.id;
  return more;
}
function batchRow(b) {
  const more = batchDetailButton(b);
  const outcome = div("outcome", badge(batchStage(b)));
  const key = verdictKey(b);
  const diagnosis =
    !b.scopeRepair &&
    (key === "blocked" || key === "failed") &&
    !["done", "discarded", "superseded"].includes(b.state)
      ? verdictReason(b, key)
      : "";
  const holdSummary =
    diagnosis ||
    (b.loop && ["waiting", "hold"].includes(b.state)
      ? b.loop.detail
      : b.state === "hold" || (b.scopeRepair && b.state === "waiting")
        ? formatBatchReason(b)
        : "");
  if (holdSummary) {
    const holdReason = span(
      "hold-reason truncate",
      (key === "failed" && b.reason?.params?.detail) || holdSummary,
    );
    holdReason.title = holdSummary;
    outcome.append(holdReason);
  }
  outcome.append(time(b.started));
  const row = div("batch-row", project(b.repo, batchSubtitle(b)), pipeline(b), outcome, more);
  return bindRowClick(row, more);
}
const prStates = {
  merged: ["Integrado", "green", "merged"],
  closed: ["Cerrado", "muted", "closed"],
  conflict: ["Con conflictos", "orange", "conflict"],
  draft: ["Borrador", "muted", "draft"],
  open: ["Abierto", "purple", "open"],
};
function prState(r) {
  return prStates[prStateCode(r)];
}
function eligibilityKind(r) {
  if (
    r.batchId ||
    outsideWorker(r.repo) ||
    r.state !== "OPEN" ||
    r.draft ||
    r.base !== "develop" ||
    !data.batchRepos.includes(r.repo) ||
    !r.eligibility
  )
    return "";
  if (r.eligibility.status === "excluded") return "excluded";
  if (r.eligibility.status === "waiting" || r.eligibility.status === "eligible") return "waiting";
  return "";
}
function reason(r) {
  if (r.integration) return span("muted", "Integración del worker");
  if (r.integrated) return span("muted", "En " + r.base);
  if (outsideWorker(r.repo))
    return span("muted", r.loopPR && !r.loopManual ? "Merge automático" : "Merge manual");
  if (r.base !== "develop") return span("muted", "Destino " + r.base);
  if (r.draft) return span("muted", "Borrador");
  if (!data.batchRepos.includes(r.repo)) return span("muted", "Integración automática desactivada");
  if (r.state !== "OPEN") return span("muted", "Sin asociación");
  if (r.eligibility?.status === "excluded") {
    const providerError =
      r.eligibility.reasons.length === 1 && r.eligibility.reasons[0] === reviewDisplay.scopeError;
    const cell = div(
      "eligibility-cell",
      badge(providerError ? [reviewDisplay.errorBadge, "pink"] : ["Revisión manual", "orange"]),
      span("eligibility-note", exclusionSummary(r.eligibility)),
    );
    cell.title = r.eligibility.reasons.map((c) => exclusionDetail(c, r.eligibility)).join(" ");
    return cell;
  }
  if (r.eligibility?.status === "waiting" || r.eligibility?.status === "eligible") {
    const wait = waitInfo(r.eligibility, r.preliminary);
    const cell = div(
      "eligibility-cell",
      badge(["En espera", "blue"]),
      span("eligibility-note", wait.summary),
    );
    cell.title = wait.detail;
    return cell;
  }
  return span("muted", "Sin asignar");
}
function canShowReviewAction(r) {
  return (
    !!r?.reviewAction &&
    (!r.resolution || (r.resolution.reassess === "inspection" && r.reviewAction.status === "ready"))
  );
}
function prRow(r) {
  const b = byBatch.get(r.batchId || r.originBatchId);
  const title = link(r.repo, r.num, r.title);
  title.title = r.title;
  const info = div("pr-info", title, span("", r.repo + " · #" + r.num + " → " + r.base));
  const state = div("pr-state", badge(prState(r)));
  if (r.conflict && r.draft) state.append(span("flag muted", "Borrador"));
  if (r.modified) state.append(span("flag orange", "Modificado"));
  if (r.rejected) state.append(span("flag pink", "Rechazado"));
  const item = itemFor(b, r);
  const review = div("pr-review", classification(item), modelLabel(b, item), verdictLabel(b, item));
  if (r.githubReviewed || r.rejected || r.reviewDecision || r[reviewDisplay.feedbackField]) {
    const signal = span(
      "github-review",
      "GitHub · " +
        githubReview(r) +
        (r[reviewDisplay.feedbackField] && !outsideWorker(r.repo)
          ? reviewDisplay.attribution + feedbackStates[r[reviewDisplay.feedbackField]]
          : ""),
    );
    info.append(signal);
  }
  if (r.integration) {
    info.append(span("integration-label flex", icon("merge"), "Integración · Solo lectura"));
  } else if (r.processing) {
    review.className = "pr-review-inline flex";
    info.append(review);
  }
  let association = r.canMerge ? mergeAction(r) : reason(r);
  if (b) {
    const others = otherPRs(b, r.num);
    association = button(
      "association",
      "Ver integración de #" + r.num,
      () => batchDetail(b),
      span("flex", icon("merge"), "Ver integración"),
      span(
        "",
        r.integration
          ? "Integración del worker"
          : b.originalBranch || b.loop?.kind === "individual"
            ? "Individual · PR original"
            : (others ? "Con " + others : "Individual") + (b.pr ? " → #" + b.pr : ""),
      ),
    );
    association.setAttribute("aria-haspopup", "dialog");
    association.dataset.focusKey = "pr-batch:" + r.repo + "#" + r.num + ":" + b.id;
    association.dataset.focusFallback = "pr:" + r.repo + "#" + r.num;
  }
  const group = div("pr-assignment");
  if (b || r.canMerge || !r.reviewAction) group.append(association);
  if (r.conflictFix) group.append(conflictAction(r));
  if (r.resolution) group.append(resolutionAction(r));
  if (canShowReviewAction(r)) group.append(reviewAction(r));
  if (r.reviewAction?.previous) group.append(previousRequest(r));
  const more = button(
    "quiet more",
    "Ver PR #" + r.num + " de " + r.repo,
    () => prDetail(r),
    icon("next"),
  );
  more.setAttribute("aria-haspopup", "dialog");
  more.dataset.focusKey = "pr:" + r.repo + "#" + r.num;
  const row = div(
    "pr-row",
    div("flex", span("project-icon " + r.repo, icon(r.repo)), info),
    state,
    r.processing ? processingInfo(r) : review,
    group,
    time(r.updated),
    more,
  );
  return bindRowClick(row, more);
}
function emptyList(groups, hasFilters, hasQuery, unassigned, otherCount, repo = "") {
  const box = div("empty");
  const integrated = location.hash === integratedHash;
  if ((hasFilters || hasQuery) && otherCount) {
    const jump = el(
      "a",
      "text-link",
      integrated ? "Ver PRs sin integrar" : "Ver PRs integrados",
      icon("arrow"),
    );
    jump.href = integrated ? "#prs" : integratedHash;
    const count = otherCount === 1 ? "un resultado" : otherCount + " resultados";
    box.append(icon("search"), el("h3", "", "Hay " + count + " en la otra lista."), jump);
  } else if (hasFilters || hasQuery) {
    const actions = [];
    if (hasFilters)
      actions.push(
        button("text-link", "Limpiar filtros", () => $("clear").click(), "Limpiar filtros"),
      );
    if (hasQuery)
      actions.push(
        button(
          "text-link",
          "Limpiar búsqueda",
          () => $("search-clear").click(),
          "Limpiar búsqueda",
        ),
      );
    box.append(
      icon("search"),
      el(
        "h3",
        "",
        hasFilters
          ? "No hay resultados con estos filtros."
          : "No hay resultados para esta búsqueda.",
      ),
      div("empty-actions flex", ...actions),
    );
  } else if (groups) {
    if (failedMap) {
      box.append(icon("check"), el("h3", "", "No hay lotes fallidos."));
      return box;
    }
    const viewUnassigned = unassigned
      ? button(
          "text-link",
          "Ver PRs sin asignar",
          () => $("loose").click(),
          "Ver PRs sin asignar",
          icon("arrow"),
        )
      : null;
    const viewPRs = () => {
      const linkToPRs = el("a", "text-link", "Ver pull requests", icon("arrow"));
      linkToPRs.href = "#prs";
      return linkToPRs;
    };
    if (repo && data.loopCapacity?.automation?.[repo]?.enabled && !data.batchRepos.includes(repo)) {
      box.append(
        el("h3", "", "Revisión automática de Loops"),
        el(
          "p",
          "",
          "Cuando Loop tome un PR vinculado a Stitch, lo vas a ver en el mapa, solo o junto a otros PRs.",
        ),
        viewUnassigned || viewPRs(),
      );
    } else if (repo && outsideWorker(repo)) {
      box.append(
        el("h3", "", "Merge manual"),
        el("p", "", reviewDisplay.protectedNotice),
        viewUnassigned || viewPRs(),
      );
    } else if (repo && !data.batchRepos.includes(repo)) {
      box.append(
        el("h3", "", "Integración automática desactivada"),
        el("p", "", "El procesamiento automático de lotes está desactivado para este proyecto."),
        viewUnassigned || viewPRs(),
      );
    } else {
      const help = button(
        "text-link",
        "Cómo funciona",
        () => openHelp("lotes"),
        "Cómo funciona",
        icon("help"),
      );
      help.setAttribute("aria-haspopup", "dialog");
      help.setAttribute("data-help-topic", "lotes");
      box.append(
        el("h3", "", "Todavía no hay lotes"),
        div(
          "empty-route flex",
          "PRs",
          icon("arrow"),
          "Revisión",
          icon("arrow"),
          "CI",
          icon("arrow"),
          "develop",
        ),
        viewUnassigned || help,
      );
    }
  } else {
    const message = loose
      ? "No hay PRs abiertos sin asignar."
      : integrated
        ? "Todavía no hay PRs integrados."
        : "No hay PRs sin integrar.";
    box.append(icon("pull"), el("h3", "", message));
  }
  return box;
}
function listErrorState(onRetry) {
  const retry = button("text-link", "Reintentar", onRetry, "Reintentar");
  retry.type = "button";
  return div(
    "empty",
    icon("warning"),
    el("h3", "", "No se pudo cargar la lista."),
    div("empty-actions flex", retry),
  );
}
const filterKeys = ["stage", "state", "eligibility", "base", "review", "level", "model", "verdict"];
const filterNames = {
  eligibility: "Elegibilidad",
  stage: "Estado",
  state: "Estado",
  base: "Rama base",
  review: "Revisión",
  level: "Clasificación",
  model: "Modelo",
  verdict: "Veredicto",
};
function visibleFilterControl(id, groups, integrated) {
  if (overview()) return id === "base";
  if (id === "stage") return groups;
  if (id === "state" || id === "eligibility") return !groups && !integrated;
  if (id === "review" || id === "base") return !groups;
  if (id === "model" || id === "verdict") return !loose;
  return true;
}
function isMobileFilterSheet() {
  return !!window.matchMedia?.("(max-width: 760px)")?.matches;
}
function sheetFocusables() {
  const sheet = $("filters-sheet");
  if (!sheet?.querySelectorAll) return [];
  return Array.from(
    sheet.querySelectorAll('button, select, input, a[href], [tabindex]:not([tabindex="-1"])'),
  ).filter((node) => {
    if (node.disabled || node.hidden || node.closest?.("[hidden]")) return false;
    if (typeof getComputedStyle === "function" && node.nodeType === 1) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  });
}
function updateFiltersLayout() {
  const filters = $("filters");
  const sheet = $("filters-sheet");
  const open = !!filters.open;
  const mobile = isMobileFilterSheet();
  document.body?.classList?.toggle("sheet-open", open && mobile);
  if (!sheet) return;
  if (open && mobile) {
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-labelledby", "filters-title");
    if (sheet.style) sheet.style.maxHeight = "";
    return;
  }
  sheet.removeAttribute("role");
  sheet.removeAttribute("aria-modal");
  sheet.removeAttribute("aria-labelledby");
  if (!sheet.style) return;
  if (open && !mobile && typeof window.innerHeight === "number") {
    const summary = filters.querySelector?.("summary");
    const bottom = summary?.getBoundingClientRect?.().bottom;
    if (typeof bottom === "number") {
      const available = Math.max(180, Math.floor(window.innerHeight - bottom - 24));
      sheet.style.maxHeight = Math.min(630, available) + "px";
      return;
    }
  }
  sheet.style.maxHeight = "";
}
function closeFilters(returnFocus = true) {
  const filters = $("filters");
  if (!filters.open) return;
  filters.open = false;
  updateFiltersLayout();
  if (returnFocus) filters.querySelector?.("summary")?.focus?.();
}
function buildViewUrl(activeFilters) {
  const next = new URLSearchParams();
  const set = (k, v) => {
    if (v) next.set(k, v);
  };
  set("repo", pendingRepo || (activeFilters ? activeFilters.repo : $("repo").value));
  const hash = location.hash || "";
  const inLoops = hash === "#loops";
  const inWorkspace = hash !== "#releases" && hash !== "#configuracion" && !inLoops && !tasksView();
  if (inWorkspace) {
    const groups = diagnostics() && !loose;
    const integrated = hash === integratedHash;
    if (diagnostics() && loose) next.set("loose", "1");
    if (groups && failedMap) next.set("map", "failed");
    if (section() === "#prs") set("category", category);
    if (!integrated && (section() === "#prs" || loose)) set("processing", processingFilter);
    set("q", activeFilters ? activeFilters.q : $("search").value.trim());
    set("order", activeFilters ? activeFilters.order : $("order").value);
    if (page > 0) next.set("page", String(page));
    if (activeFilters) {
      for (const [id, val] of activeFilters.filters) set(id, val);
    } else {
      for (const id of filterKeys) {
        if (!visibleFilterControl(id, groups, integrated)) continue;
        set(id, $(id).value);
      }
    }
  } else if (inLoops) {
    loopPanel.serializeUrl(next);
  }
  const qs = next.toString();
  return "/dashboard" + (qs ? "?" + qs : "") + hash;
}
function syncUrl(activeFilters) {
  if (typeof history === "undefined") return;
  const target = buildViewUrl(activeFilters);
  const current = "/dashboard" + (location.search || "") + (location.hash || "");
  // Hash links create unmarked entries. A marked entry revisited with Back or
  // Forward already carries its own project, filters and page.
  if (target !== current || history.state?.dashboard !== target)
    history.replaceState({ dashboard: target }, "", target);
}
function setSelectValue(id, value) {
  if (!value) return;
  const select = $(id);
  const options = select.options ? Array.from(select.options) : [];
  if (!options.length || options.some((opt) => opt.value === value)) select.value = value;
}
function hydrateFromUrl(urlParams) {
  const repoParam = urlParams.get("repo");
  if (repoParam && data.prRepos.includes(repoParam)) pendingRepo = repoParam;
  const hash = location.hash || "";
  if (hash === "#releases" || hash === "#configuracion" || tasksView()) return;
  if (hash === "#loops") {
    loopPanel.hydrateUrl(urlParams);
    return;
  }
  const integrated = hash === integratedHash;
  // Old links with map-specific filters still open the matching technical view.
  if (
    overview() &&
    (urlParams.has("map") || urlParams.has("stage") || urlParams.get("loose") === "1")
  )
    history.replaceState(null, "", "/dashboard" + location.search + "#procesamiento");
  loose = diagnostics() && urlParams.get("loose") === "1";
  const groups = diagnostics() && !loose;
  const q = urlParams.get("q");
  if (q) $("search").value = q;
  setSelectValue("order", urlParams.get("order"));
  const pageParam = Number.parseInt(urlParams.get("page") || "", 10);
  if (Number.isFinite(pageParam) && pageParam > 0) page = pageParam;
  failedMap = groups && Boolean(data.batchResults) && urlParams.get("map") === "failed";
  if (groups && urlParams.get("map") === "current") $("stage").value = "active";
  if (section() === "#prs") {
    const cat = urlParams.get("category");
    if (cat && categories.some(([k]) => k === cat) && !(integrated && cat === "open"))
      category = cat;
  }
  if (!integrated && (section() === "#prs" || loose)) {
    const proc = urlParams.get("processing");
    if (proc && Object.hasOwn(processingStates, proc)) processingFilter = proc;
  }
  for (const id of filterKeys) {
    if (!visibleFilterControl(id, groups, integrated)) continue;
    setSelectValue(id, urlParams.get(id));
  }
  reconcileCategory();
}
function resetFilters() {
  clearSearchTimer();
  category = "";
  processingFilter = "";
  page = 0;
  for (const id of filterKeys) $(id).value = "";
  updatePressed();
}
function reconcileCategory() {
  const state = $("state").value;
  const review = $("review").value;
  if (
    (category === "open" &&
      (state === "closed" || state === "merged" || state === "integration")) ||
    ((category === "reviewed" || category === "rejected") && review === "pending")
  ) {
    category = "";
    updatePressed();
  }
}
function filterChip(label, clear) {
  const remove = button("chip-remove", "Quitar filtro " + label, clear, icon("close"));
  remove.type = "button";
  return span("filter-chip", span("", label), remove);
}
// Project cards use the full snapshot, independently of the filtered history.
const openQueues = ["active", "eligible", "blocked", "manual"];
// Live polls update only the activity text. The row controls belong to the slower
// project snapshot and stay in place while the operator is using them.
const activityBoard = {
  rows: new Map(),
  expanded: null,
  refresh: null,
  poll: null,
  last: null,
  offline: false,
  at: 0,
  listeners: new Set(),
};
let requestedState = "";
function openQueue(repo, processing = "", state = "") {
  $("repo").value = repo;
  category = processing || state ? "" : "open";
  requestedProcessing = processing;
  requestedState = state;
  location.hash = "prs";
}

function boardButton(repo, key, label, action, ...content) {
  const control = button("board-" + key, repo ? repo + " · " + label : label, action, ...content);
  control.dataset.focusKey = "board:" + key + ":" + repo;
  return control;
}

const processingDescriptions = {
  active: "En revisión, CI o integración",
  eligible: "A la espera de revisión",
  blocked: "Necesitan un cambio o reintento",
  manual: "Requieren intervención",
};
function queueCounts(repo, heading = false) {
  const counts = data.processingCounts?.[repo];
  return div(
    "queue-counts",
    ...openQueues.map((status) => {
      const [, label, color] = processingStates[status];
      const caption = span("queue-label", span("dot"), label);
      const n = counts?.[status];
      const control = boardButton(
        repo,
        status,
        label + " · " + (n ?? "Sin datos"),
        () => openQueue(repo, status),
        caption,
        el("strong", "", n ?? "—"),
      );
      control.className = "queue-count " + color;
      if (heading) control.dataset.focusKey = "totals:" + status;
      control.disabled = !n;
      control.dataset.status = status;
      control.title =
        (heading ? "Ver PRs · " : repo + " · ") + label + " · " + processingDescriptions[status];
      return control;
    }),
  );
}

function projectWarning(repo, sync, stamp) {
  if (stopped(repo) || sync?.state === "paused") return "En pausa";
  if (sync?.state === "error") return "Error de GitHub";
  if (!stamp) return "Sin sincronizar";
  return Date.now() - Date.parse(stamp) > 15 * 60_000 ? "GitHub desactualizado" : "";
}

function boardActions(repo) {
  const control = boardButton(
    repo,
    "project",
    "Ver PRs abiertos",
    () => openQueue(repo),
    icon("pull"),
    "Ver PRs abiertos",
  );
  control.title = "Ver PRs abiertos · " + syncDetail(repo);
  const actions = div("board-actions flex", control);
  if (!$("repo").value)
    actions.append(
      boardButton(
        repo,
        "merges",
        "Ver merges",
        () => {
          $("repo").value = repo;
          $("repo").onchange();
          workspaceHeading.focus({ preventScroll: true });
          scrollToWorkspace(true);
        },
        icon("merge"),
        "Ver merges",
      ),
    );
  if (data.projectSettings?.some((p) => p.repo === repo)) {
    const settings = boardButton(
      repo,
      "settings",
      "Configurar proyecto",
      () => healthDetail({ tab: "projects", repo }),
      icon("filters"),
      "Configurar",
    );
    settings.setAttribute("aria-haspopup", "dialog");
    actions.append(settings);
  }
  return actions;
}

function goalRing(optimal, goals) {
  const ring = svg("svg", { viewBox: "0 0 36 36", class: "goal-ring", "aria-hidden": true });
  const circle = { cx: 18, cy: 18, r: 15, pathLength: 100 };
  ring.append(svg("circle", circle));
  if (optimal && goals)
    ring.append(svg("circle", { ...circle, "stroke-dasharray": (100 * optimal) / goals + " 100" }));
  return ring;
}

function boardEmpty(area, text, extra = "") {
  return span(
    "board-copy board-na" + (extra ? " " + extra : ""),
    span("board-area", area),
    span("", text),
  );
}

function openProjectView(repo, view) {
  $("repo").value = repo;
  location.hash = view;
}

function boardLoops(repo) {
  const progress = data.loopCapacity?.projects?.[repo];
  const go = () => openProjectView(repo, "loops");
  if (!data.loopRepos?.includes(repo)) return boardEmpty("Loops", "Sin Loops", "board-loops");
  const stale = Boolean(progress?.at && Date.now() - progress.at > 6 * 60_000);
  const [warning, symbol] = stopped(repo)
    ? ["En pausa", "pause"]
    : progress?.failed
      ? ["Error de Stitch", "warning"]
      : !progress?.at
        ? ["Sin sincronizar", "clock"]
        : stale
          ? ["Sin actualizar", "clock"]
          : ["", ""];
  if (!progress?.at)
    return boardButton(
      repo,
      "loops",
      "Loops · " + warning,
      go,
      icon(symbol),
      span(
        "board-copy",
        span("board-area", "Loops"),
        el("strong", "board-warning", warning),
        span("", "Ver Loops"),
      ),
    );
  const { optimal, goals, blocked, errors, active, pending, readOnly } = progress;
  const label = goals ? "Óptimos " + optimal + "/" + goals : "Sin objetivos";
  const prefix = warning ? [warning, stale && ago(progress.at)] : [];
  const detail =
    [
      ...prefix,
      blocked && blocked + plural(blocked, " bloqueado", " bloqueados"),
      errors && errors + " con error",
      active && active + plural(active, " tarea en curso", " tareas en curso"),
      pending && pending + " en cola",
      readOnly && "Solo lectura",
    ]
      .filter(Boolean)
      .join(" · ") || "Sin tareas activas";
  return boardButton(
    repo,
    "loops",
    "Loops · " + label + " · " + detail,
    go,
    goalRing(optimal, goals),
    span(
      "board-copy",
      span("board-area", "Loops"),
      el("strong", "", label),
      span(warning || blocked || errors ? "board-warning" : "", detail),
    ),
  );
}

function boardStep(repo, key, state, symbol, detail, action, dialog = false) {
  const [label, color] = state;
  const area = { work: "Revisión y CI", "post-merge": "Post-merge", release: "Última publicación" }[
    key
  ];
  const control = boardButton(
    repo,
    key,
    area + " · " + label + (detail ? " · " + detail : ""),
    action,
    span(
      "board-copy",
      span("board-area", area),
      el("strong", "flex " + color, icon(symbol), label),
      span("", detail),
    ),
  );
  if (dialog) control.setAttribute("aria-haspopup", "dialog");
  return control;
}

function boardWork(repo, turn, batch, warning) {
  const counts = data.processingCounts?.[repo];
  const status = turn?.status;
  if (batch) {
    const paused = stopped(repo);
    const state = batchStage(batch);
    const n = batch.totalItems ?? batch.items.length;
    const sources = n + plural(n, " PR", " PRs");
    const batchSummary = batch.pr
      ? (batch.originalBranch ? "PR original " : sources + " → ") + "#" + batch.pr
      : [modelName(batch), sources].filter(Boolean).join(" · ");
    const detail = paused
      ? batchSummary
      : status === "pc" && turn.pcUntil && batch.pr
        ? "PR #" + batch.pr + " · hasta " + timeOfDay(turn.pcUntil) + " ART"
        : turn.reason || batchSummary;
    const step = !paused && status === "pc" ? ["CI en PC · no ocupa turno", "blue"] : state;
    const control = boardStep(
      repo,
      "work",
      step,
      paused ? "pause" : status === "pc" ? "clock" : "pulse",
      detail,
      () => batchDetail(batch),
      true,
    );
    control.title = state[2] || detail;
    return control;
  }
  if (stopped(repo))
    return boardStep(
      repo,
      "work",
      ["En pausa", "orange"],
      "pause",
      "Ver pausas",
      () => healthDetail({ tab: "pause" }),
      true,
    );
  const waits = {
    blocked: ["En espera", "orange"],
    waiting: ["En espera", "blue"],
    full: ["Sin turno libre", "orange"],
    planning: ["Evaluando PRs", "purple"],
    pending: ["Por asignar", "muted"],
    active: ["En curso", "blue"],
    pc: ["CI en la PC", "blue"],
  };
  if (status === "active" && turn.reason) {
    const work = data.projectMap?.work?.find((item) => item.repo === repo);
    const go = () => {
      if (!work) return openQueue(repo, "active");
      if (work.pr) return prDetail({ repo, num: work.pr });
      openProjectView(repo, work.stage === "Publicación" ? "releases" : "loops");
    };
    return boardStep(repo, "work", ["En curso", "blue"], "pulse", turn.reason, go, !!work?.pr);
  }
  if (turn && status !== "idle") {
    const detail = turn.reason || (status === "pending" ? "Ver PRs elegibles" : "Ver cola");
    return boardStep(repo, "work", waits[status] || ["Sin datos", "muted"], "clock", detail, () =>
      openQueue(repo, turn.eligible ? "eligible" : ""),
    );
  }
  const queue = ["active", "eligible", "manual", "blocked"].find((key) => counts?.[key]);
  if (!queue)
    return boardEmpty(
      "Revisión y CI",
      counts && !warning ? "Sin actividad" : "Sin datos de revisión",
    );
  const [, label, tone, symbol] = processingStates[queue];
  return boardStep(repo, "work", [label, tone], symbol, "Ver PRs", () => openQueue(repo, queue));
}

const postMergeStates = {
  pending: ["En cola", "blue"],
  running: ["En curso", "blue"],
  success: ["Pasó", "green"],
  failure: ["Falló", "pink"],
  cancelled: ["Cancelado", "orange"],
  skipped: ["Omitido", "muted"],
  unknown: ["Sin confirmar", "muted"],
};

function postMergeState(runs) {
  if (!runs.length) return ["Sin checks", "muted"];
  const states = runs.flatMap((run) => [
    run.state === "success" && !run.jobs.length ? "unknown" : run.state,
    ...run.jobs.map((job) => job.state),
  ]);
  for (const key of ["failure", "running", "pending", "cancelled", "unknown", "skipped"]) {
    if (states.includes(key)) {
      if (key === "skipped" && states.includes("success")) return ["Parcial", "orange"];
      return postMergeStates[key];
    }
  }
  return states.every((s) => s === "success") ? postMergeStates.success : postMergeStates.unknown;
}

function jobOrigin(runner) {
  if (!runner) return "Sin ejecutar";
  return runner === "unknown" ? "Origen sin confirmar" : runner;
}

const postMergeErrorMessages = {
  rate_limited: "GitHub limitó las consultas REST.",
  unauthorized: "Sin permisos de lectura en GitHub para consultar post-merge.",
  branch_missing: "No se encontró la rama configurada en GitHub.",
  incomplete_evidence: "La evidencia post-merge devuelta por GitHub está incompleta.",
  upstream_error: "No se pudo consultar GitHub para actualizar el estado post-merge.",
};

function postMergeErrorMessage(error) {
  return (
    postMergeErrorMessages[error?.code] ||
    "No se pudo consultar GitHub para actualizar el estado post-merge."
  );
}

function postMergeDetail(repo, entry) {
  const hasReading = Boolean(entry.sha);
  const content = [
    fields(
      hasReading
        ? [
            "Commit",
            githubLink(
              repo,
              "/commit/" + entry.sha,
              "flex",
              entry.branch + " · " + entry.sha.slice(0, 7),
              icon("external"),
            ),
          ]
        : ["Rama", entry.branch || "Sin registro"],
      ["Última lectura", hasReading ? date(entry.at) : "Sin lectura previa"],
    ),
  ];
  if (entry.stale || entry.error) {
    const notes = [
      hasReading
        ? "Sin actualizar. Se muestra la última lectura disponible."
        : "No se pudo leer el estado post-merge.",
    ];
    if (entry.error) {
      notes.push(postMergeErrorMessage(entry.error));
      if (entry.error.at) notes.push("Último intento: " + date(entry.error.at));
    }
    const retryAt = githubRestRetryAt();
    if (retryAt > 0)
      notes.push(
        "Límite de consultas REST de GitHub activo hasta las " +
          timeOfDay(retryAt) +
          " (" +
          date(retryAt) +
          ").",
      );
    content.unshift(
      div("callout orange", icon("warning"), div("", ...notes.map((line) => el("p", "", line)))),
    );
  }
  const runs = entry.runs || [];
  const original = entry.original || [];
  if (hasReading && !runs.length)
    content.push(el("p", "muted", "No se encontraron ejecuciones post-merge para este commit."));
  function addRun(run) {
    const link = githubLink(
      repo,
      "/actions/runs/" + run.id + "/attempts/" + run.attempt,
      "flex",
      run.name + " · intento " + run.attempt,
      icon("external"),
    );
    content.push(div("detail-links flex", link, badge(postMergeState([run]))));
    if (run.jobs.length)
      content.push(
        fields(
          ...run.jobs.map((job) => [
            Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(job.id) && job.id > 0
              ? githubLink(
                  repo,
                  "/actions/runs/" + run.id + "/job/" + job.id,
                  "flex",
                  job.name,
                  icon("external"),
                )
              : job.name,
            span("flex", badge(postMergeStates[job.state]), jobOrigin(job.runner)),
          ]),
        ),
      );
  }
  for (const run of runs) addRun(run);
  if (original.length) {
    content.push(el("h3", "", "Intento original en GitHub"));
    for (const run of original) addRun(run);
  }
  showDetail("Post-merge · " + repo, ...content);
}

function boardPostMerge(repo) {
  const entry = data.postMerge?.[repo];
  if (!entry) return boardEmpty("Post-merge", "Sin datos");
  if (!entry.sha && entry.error) {
    const detail = [
      entry.error.code === "rate_limited" ? "Límite REST" : "Sin lectura previa",
      entry.branch,
    ]
      .filter(Boolean)
      .join(" · ");
    return boardStep(
      repo,
      "post-merge",
      ["Error al leer", "orange"],
      "warning",
      detail,
      () => postMergeDetail(repo, entry),
      true,
    );
  }
  const runs = entry.runs || [];
  const measured = postMergeState(runs);
  const failing = measured[0] === "Falló";
  const state = entry.stale && !failing ? ["Sin actualizar", "orange"] : measured;
  const runners = new Set(runs.flatMap((run) => run.jobs.map((job) => job.runner)).filter(Boolean));
  const origin = [...runners].map(jobOrigin).join(" + ");
  const detail = [
    entry.stale && failing ? "Sin actualizar" : "",
    origin || (runs.length ? "Sin ejecutar" : ""),
    entry.branch,
  ]
    .filter(Boolean)
    .join(" · ");
  return boardStep(
    repo,
    "post-merge",
    state,
    state[1] === "green"
      ? "check"
      : state[1] === "blue"
        ? "clock"
        : state[1] === "pink"
          ? "warning"
          : "pulse",
    detail,
    () => postMergeDetail(repo, entry),
    true,
  );
}

function boardRelease(repo, latest) {
  const enabled = data.publish.includes(repo);
  const direct = !enabled && Object.hasOwn(data.deployments ?? {}, repo);
  const deployment = data.deployments?.[repo];
  const settings = data.releaseSettings?.[repo];
  const go = () => openProjectView(repo, "releases");
  if (direct) {
    const state = deployment?.staleSince
      ? ["Sin actualizar", "orange"]
      : deploymentState(deployment);
    const mode = deployment
      ? (deployment.automatic ? "Automático" : "Manual") + " · " + deployment.branch
      : "Dokploy";
    return boardStep(repo, "release", state, "rocket", mode, go);
  }
  if (latest) {
    const state = releaseState(latest.state, latest.reason);
    const detail =
      latest.retryAt && !stopped(repo)
        ? "Reintento · " + date(latest.retryAt)
        : (latest.pr ? "PR #" + latest.pr + " · " : "") + ago(latest.start);
    const control = boardStep(
      repo,
      "release",
      state,
      latest.state === "failed" || latest.state === "blocked" ? "warning" : "rocket",
      detail,
      () => releaseDetail(latest),
      true,
    );
    control.title = formatReleaseReason(latest) || latest.version;
    return control;
  }
  if (!enabled) return boardEmpty("Última publicación", "Sin releases");
  const next = !stopped(repo) && settings?.nextAt;
  return boardStep(
    repo,
    "release",
    ["Sin publicaciones", "muted"],
    "clock",
    next
      ? "Próxima · " + date(next)
      : stopped(repo)
        ? "En pausa"
        : settings?.scheduled === false
          ? "Solo manual"
          : "Ver horario",
    go,
  );
}

function renderCapacity(usage) {
  const { quota, loopCapacity } = data;
  const meter = (label, n, max, color) => {
    const bar = el("meter", color);
    bar.min = 0;
    bar.max = Math.max(1, max, n);
    bar.value = n;
    bar.setAttribute("aria-hidden", "true");
    return span("limit flex", bar, span("", label), el("strong", "", n + "/" + max));
  };
  const used = usage?.used ?? quota?.usedTurns ?? quota?.activeRepos?.length;
  const limit = usage?.limit ?? quota?.parallelBatches;
  const reserved = usage?.reserved ?? quota?.reservedRepos?.length ?? 0;
  const free = Math.max(0, limit - used - reserved);
  const items = [span("capacity-heading flex", "Capacidad global", icon("next"))];
  if (limit != null && used != null) {
    items.push(meter("Turnos de proyecto", used, limit, "blue"));
    items.push(
      span(
        "sr-only",
        (free ? free + plural(free, " libre", " libres") : "Sin turnos libres") +
          (reserved ? " · " + reserved + plural(reserved, " reservado", " reservados") : "") +
          " · 1 integración por proyecto",
      ),
    );
  }
  if (loopCapacity)
    items.push(meter("Tareas de Loop", loopCapacity.active, loopCapacity.limit, "purple"));
  if (quota)
    items.push(
      quota.limit === 0 || quota.remaining === null
        ? span(
            "limit flex",
            span("", "Revisiones · 24 h"),
            el("strong", "", quota.used + " · Sin límite"),
          )
        : meter(
            "Revisiones · 24 h",
            quota.used,
            quota.limit,
            quota.remaining === 0 ? "orange" : "purple",
          ),
    );
  const limits = $("global-limits");
  limits.replaceChildren(...items);
  limits.title = items.map((item) => item.textContent).join(" · ");
}

function showProjectDetail(repo) {
  activityBoard.expanded = repo;
  for (const [key, { head, panel }] of activityBoard.rows) {
    head.setAttribute("aria-expanded", String(key === repo));
    panel.hidden = key !== repo;
  }
}

function renderProjectBoard(repos) {
  const scope = $("repo").value;
  $("pr-overview").replaceChildren(queueCounts(scope, true));
  renderCapacity();
  const previousRows = activityBoard.rows;
  activityBoard.rows = new Map();
  const turns = new Map(data.turns?.map((t) => [t.repo, t]));
  const batches = new Map(
    [
      ...(data.projectMap?.items ?? []),
      ...(data.batchResults?.items ?? []),
      ...(data.batches ?? []),
    ].map((b) => [b.id, b]),
  );
  const releases = new Map();
  for (const release of data.releases)
    if (!releases.has(release.repo)) releases.set(release.repo, release);
  const sync = new Map(data.sync?.map((s) => [s.repo, s]));
  const stamps = new Map(data.stamps.map((s) => [s.repo, s.stamp]));
  const cards = repos.map((repo, index) => {
    const turn = turns.get(repo);
    const batch = turn?.batchId && (data.turnBatches?.[turn.batchId] || batches.get(turn.batchId));
    const entry = sync.get(repo);
    const warning = projectWarning(repo, entry, entry?.stamp || stamps.get(repo));
    const n = data.summary?.[repo]?.open;
    const sub = span(
      "board-sub",
      n == null ? "Sin datos" : n + plural(n, " PR abierto", " PRs abiertos"),
    );
    const { manual, blocked } = data.processingCounts?.[repo] ?? {};
    if (blocked)
      sub.append(
        span("board-blocked", " · " + blocked + plural(blocked, " bloqueado", " bloqueados")),
      );
    if (warning) sub.append(span("board-warning", " · " + warning));
    else if (manual)
      sub.append(span("board-warning", " · " + manual + plural(manual, " manual", " manuales")));
    const primary = span("live-primary", turn?.reason || "Consultando actividad…");
    const more = div("live-more", primary.textContent);
    more.dataset.focusKey = "board:activity:" + repo;
    more.tabIndex = 0;
    more.setAttribute("role", "region");
    more.setAttribute("aria-label", "Actividad de " + repo);
    const head = el("button", "project-head", project(repo, sub), primary, icon("down"));
    sub.title = sub.textContent;
    head.dataset.focusKey = "board:expand:" + repo;
    const close = () => {
      showProjectDetail(null);
      head.focus();
    };
    const dismiss = button("quiet", "Cerrar detalle de " + repo, close, icon("close"));
    dismiss.dataset.focusKey = "board:close:" + repo;
    const oldest = data.oldestPR?.[repo];
    const panel = el(
      "section",
      "board-details",
      div(
        "board-detail-head flex",
        span("project-icon " + repo, icon(repo)),
        el("h3", "truncate", repo),
        dismiss,
      ),
      more,
      ...(oldest
        ? [
            button(
              "text-link board-oldest",
              "",
              () => prDetail({ repo, num: oldest.num }),
              "Más antiguo · #" +
                oldest.num +
                (oldest.createdAt ? " · abierto " + ago(oldest.createdAt) : "") +
                (oldest.reason ? " · " + oldest.reason : ""),
            ),
          ]
        : []),
      div(
        "board-grid",
        boardLoops(repo),
        boardWork(repo, turn, batch, warning),
        boardPostMerge(repo),
        boardRelease(repo, releases.get(repo)),
      ),
      ...(!scope ? [queueCounts(repo)] : []),
      boardActions(repo),
    );
    panel.id = "project-detail-" + index;
    panel.setAttribute("aria-label", "Detalle de " + repo);
    head.setAttribute("aria-controls", panel.id);
    head.onclick = (event) => {
      if (!panel.hidden) return close();
      showProjectDetail(repo);
      if (event.detail === 0) more.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "nearest" });
    };
    head.onkeydown = panel.onkeydown = (event) => {
      if (event.key === "Escape" && !panel.hidden) close();
    };
    activityBoard.rows.set(repo, { head, panel, primary, more });
    return head;
  });
  const board = $("project-board");
  const strip = div(
    "project-cards",
    ...(cards.length ? cards : [div("empty", "No hay proyectos habilitados.")]),
  );
  const expanded = scope && scope !== activityBoard.scope ? scope : activityBoard.expanded;
  showProjectDetail(activityBoard.rows.has(expanded) ? expanded : null);
  board.replaceChildren(strip, ...Array.from(activityBoard.rows.values(), (entry) => entry.panel));
  activityBoard.scope = scope;
  activityBoard.workspace?.projectTable(repos);
  activityBoard.refresh?.();
  const offset = previousRows.get(expanded)?.more.scrollTop;
  if (activityBoard.expanded && offset) activityBoard.rows.get(expanded).more.scrollTop = offset;
}

function currentSummary() {
  return data.summary?.[$("repo").value] || emptySummary;
}
function renderSummary() {
  const s = currentSummary();
  const count = (id, n, singular, pluralForm) => {
    const control = $(id);
    control.replaceChildren(el("strong", "", n), " " + plural(n, singular, pluralForm));
    return control;
  };
  const actionable = count(
    "actionable-pr",
    s.actionable ?? 0,
    "PR con acciones",
    "PRs con acciones",
  );
  actionable.disabled = !s.actionable;
  actionable.hidden = !s.actionable;
  count(
    "integration-pr",
    s.integrations ?? 0,
    "integración abierta",
    "integraciones abiertas",
  ).hidden = !s.integrations;
  count("open-pr", s.open, "PR abierto de Stitch", "PRs abiertos de Stitch");
}
function batchView() {
  if (failedMap) return "failed";
  if (data.projectMap && $("stage").value === "active") return "current";
  if (!data.batchResults) return "";
  return mapFilters.some((control) => control.value.trim()) ? "results" : "overview";
}
function canUseSnapshotList(groups) {
  return (
    !$("repo").value &&
    !loose &&
    !failedMap &&
    !processingFilter &&
    !$("order").value &&
    (groups || location.hash !== integratedHash) &&
    page === 0 &&
    !category &&
    !$("search").value.trim() &&
    filterKeys.every((id) => !$(id).value) &&
    (groups
      ? batchView() === "overview"
        ? Array.isArray(data.batchResults?.items) && Array.isArray(data.projectMap?.items)
        : !data.batchResults && Array.isArray(data.batches)
      : Array.isArray(data.rows)) &&
    (overview() ||
      groups ||
      !data.rows.some(
        (r) => r.state === "CLOSED" && discardedSource(data.prBatches?.[r.batchId], r.num),
      ))
  );
}
function snapshotListPage(groups) {
  if (overview()) return data.merges ?? { items: [], total: 0, unavailable: true };
  if (groups && batchView() === "overview" && data.batchResults && data.projectMap) {
    const current = data.projectMap;
    return {
      ...data.batchResults,
      running: current.items,
      work: current.work,
      unblockTargets: current.unblockTargets ?? [],
      unblockCount: current.unblockCount ?? 0,
    };
  }
  const pageSize = groups ? 6 : 10;
  const items = groups ? (data.batches ?? []) : data.rows;
  const total = groups ? (data.batchesTotal ?? items.length) : (data.rowsTotal ?? items.length);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return {
    items,
    batches: groups ? {} : data.prBatches || {},
    total,
    unmergedTotal: data.unmergedTotal ?? total,
    integratedTotal: data.integratedTotal ?? 0,
    processingCounts: data.processingCounts?.[""],
    unblockTargets: data.unblockTargets || [],
    unblockCount: data.unblockCount,
    page: 0,
    pageSize,
    pages,
  };
}
function buildListUrl(groups) {
  const params = new URLSearchParams();
  const set = (k, v) => {
    if (v) params.set(k, v);
  };
  set("repo", $("repo").value);
  set("q", $("search").value.trim());
  set("order", $("order").value);
  params.set("page", String(page));
  if (overview()) {
    set("base", $("base").value);
    return "/dashboard/merges?" + params;
  }
  set("level", $("level").value);
  if (groups) {
    params.set("latest", "1");
    set("map", batchView());
    params.set("pageSize", "6");
    set("stage", $("stage").value);
    set("model", $("model").value);
    set("verdict", $("verdict").value);
    return "/dashboard/batches?" + params;
  }
  set("category", category);
  set("processing", processingFilter);
  if (loose) params.set("loose", "1");
  else if (!overview()) {
    const isIntegrated = location.hash === integratedHash;
    params.set("integrated", isIntegrated ? "1" : "0");
    params.set("hideDiscarded", "1");
  }
  set("state", $("state").value);
  set("review", $("review").value);
  set("eligibility", $("eligibility").value);
  set("base", $("base").value);
  set("model", $("model").value);
  set("verdict", $("verdict").value);
  params.set("pageSize", "10");
  return "/dashboard/prs?" + params;
}
function listHeader(groups, integrated, repo, result) {
  const headers = groups
    ? ["Proyecto", "Pull requests", "Revisión", "PR + CI", "Destino", "Estado"]
    : [
        "Pull request",
        "GitHub",
        integrated ? "Revisión" : "Procesamiento",
        outsideWorker(repo) ? "Acciones" : "Integración y acciones",
        "Actualizado",
      ];
  const labelsRow = headers.map((h) => span("", h));
  if (groups) labelsRow.splice(1, 4, div("rail-labels", ...labelsRow.slice(1, 5)));
  else if (integrated)
    labelsRow[2] = div(
      "pr-review",
      span("", "Clasificación"),
      span("", "Modelo"),
      span("", "Veredicto"),
    );
  else labelsRow[2].className = "processing-heading";
  return groups && result.work?.length && !result.items.length
    ? div(
        "batch-row project-work columns",
        span("", "Proyecto y actividad"),
        span("", "Tarea o PR"),
        span("", "Estado"),
      )
    : div((groups ? "batch-row" : "pr-row") + " columns", ...labelsRow);
}
function renderListPage(groups, result, filtered, unassigned) {
  const integrated = location.hash === integratedHash;
  byBatch = new Map();
  if (groups) {
    for (const b of result.items) byBatch.set(b.id, b);
    for (const b of result.running || []) byBatch.set(b.id, b);
    const failures = result.failedCount;
    $("failed-count").textContent = failures ?? "";
    $("failed-count").hidden = failures == null;
  } else if (result.batches) {
    for (const [id, b] of Object.entries(result.batches)) byBatch.set(id, b);
  }
  if (section() === "#prs") {
    $("unmerged-count").textContent = result.unmergedTotal ?? 0;
    $("integrated-count").textContent = result.integratedTotal ?? 0;
    $("unmerged").setAttribute("aria-pressed", String(!integrated));
    $("integrated").setAttribute("aria-pressed", String(integrated));
  }
  $("processing").hidden = integrated || groups || overview();
  if ($("processing").hidden) $("processing").open = false;
  renderWaitSummary(groups || overview());
  $("map-waits").hidden = $("wait-summary").hidden;
  const size = result.pageSize || (groups ? 6 : 10);
  const total = result.total;
  const pages = Math.max(1, result.pages || Math.ceil(total / size));
  listPages = pages;
  const nextPage = Math.max(0, Math.min(result.page ?? page, pages - 1));
  if (nextPage !== page) {
    page = nextPage;
    syncUrl();
  }
  const unblockBtn = $("unblock");
  if (!integrated && !overview()) {
    if (!groups) processingOptions(result.processingCounts, false);
    const targets = result.unblockTargets || [];
    const count = result.unblockCount ?? targets.length;
    unblockBtn.hidden = !count;
    unblockBtn.disabled = false;
    unblockBtn.lastElementChild.textContent = count;
    const seq = listSeq;
    const url = buildListUrl(groups);
    unblockBtn.onclick = async () => {
      if (listAbort || seq !== committedListSeq || buildListUrl(groups) !== url) return;
      if (targets.length) return unblockDialog(targets);
      const returnFocus =
        captureFocusTarget(document.activeElement) || captureFocusTarget(unblockBtn);
      unblockBtn.disabled = true;
      let opened = false;
      try {
        const full = await fetchListPage(url + "&targets=1", AbortSignal.timeout(15000));
        if (
          !full ||
          seq !== committedListSeq ||
          buildListUrl(groups) !== url ||
          document.querySelector("dialog[open]")
        )
          return;
        if (full.unblockTargets?.length) {
          pendingDetailReturnFocus = returnFocus;
          unblockDialog(full.unblockTargets);
          opened = $("detail").open;
        } else {
          void displayList();
        }
      } catch {
        if (seq === committedListSeq)
          notice("No se pudieron cargar los PRs. Intentá de nuevo.", true);
      } finally {
        pendingDetailReturnFocus = null;
        if (seq === committedListSeq) unblockBtn.disabled = false;
        if (!opened) {
          restoreFocusIfUnfocused(returnFocus, { activeElement: unblockBtn, force: true });
        }
      }
    };
  } else {
    unblockBtn.hidden = true;
    unblockBtn.disabled = false;
    unblockBtn.onclick = null;
  }
  const start = page * size;
  const repo = $("repo").value;
  const combined = groups && Boolean(result.running);
  const current = groups && batchView() === "current";
  const otherCount =
    overview() || processingFilter
      ? 0
      : integrated
        ? (result.unmergedTotal ?? 0)
        : (result.integratedTotal ?? 0);

  if (overview()) {
    renderMerges(result, filtered || !!$("search").value.trim());
    activityBoard.workspace?.renderMergesPanel(result, filtered || !!$("search").value.trim());
  } else if (combined) {
    $("list").replaceChildren(...overviewRows(result));
  } else if (total) {
    const rows = result.items.map(groups ? batchRow : prRow);
    if (groups && result.work) rows.push(...result.work.map(projectWorkRow));
    $("list").replaceChildren(listHeader(groups, integrated, repo, result), ...rows);
  } else {
    $("list").replaceChildren(
      emptyList(groups, filtered, !!$("search").value.trim(), unassigned, otherCount, repo),
    );
  }
  listPaging.hidden = current || ((overview() || groups) && pages <= 1);
  $("count").textContent = current
    ? total + " " + plural(total, "proyecto en proceso", "proyectos en proceso")
    : total
      ? start +
        1 +
        "–" +
        Math.min(start + size, total) +
        " de " +
        total +
        " " +
        (overview()
          ? plural(total, "merge", "merges")
          : combined
            ? plural(total, "lote exitoso", "lotes exitosos")
            : groups
              ? plural(total, "lote", "lotes")
              : plural(total, "PR", "PRs"))
      : combined
        ? "Sin integraciones exitosas"
        : "0 resultados";
  $("page").textContent = page + 1 + " / " + pages;
  $("prev").disabled = page === 0;
  $("next").disabled = page + 1 >= pages;
  committedListSeq = listSeq;
  if (pendingListState) {
    committedListState = {
      ...pendingListState,
      page,
      pages,
      unblockHidden: unblockBtn.hidden,
    };
  }
}
const NOT_MODIFIED = Symbol("not-modified");
let dataEtag = null;
// A discarded refresh must not advance the validator of the currently displayed list.
const listEtags = new WeakMap();
let lastListUrl = null;
let lastListData = null;

async function fetchListPage(url, signal, options) {
  const etag =
    options?.conditional && url === lastListUrl && lastListData
      ? listEtags.get(lastListData)
      : null;
  const fetchOpts = etag ? { signal, headers: { "If-None-Match": etag } } : { signal };
  const res = await fetchDashboard(url, fetchOpts);
  if (!res) return null;
  if (res.status === 304) return NOT_MODIFIED;
  if (!res.ok) throw Error();
  const nextEtag = res.headers?.get?.("etag");
  const result = await res.json();
  if (nextEtag && result && typeof result === "object") listEtags.set(result, nextEtag);
  return result;
}
let pendingListState = null;
function syncListToolbar(groups, integrated, unassigned) {
  const search = $("search");
  const order = $("order");
  const stateEl = $("state");
  const modelEl = $("model");
  const verdictEl = $("verdict");
  search.placeholder = overview()
    ? "Buscar PR o autor"
    : groups
      ? "Buscar PR o intento"
      : "Buscar PR o motivo";
  search.setAttribute(
    "aria-label",
    overview() ? "Buscar por PR, proyecto, autor o rama" : "Buscar PR, proyecto o motivo",
  );
  workspaceHeading.textContent = overview()
    ? "Merges en GitHub"
    : loose
      ? "PRs sin asignar"
      : "Historial técnico";
  mergeCount.hidden = !overview();
  if (!overview()) mergeNotice.hidden = true;
  reviewFilters.hidden = overview();
  $("review").parentElement.hidden = overview();
  $("loose-count").textContent = unassigned;
  if (overview()) renderSummary();
  $("modes").hidden = !diagnostics();
  $("pr-lists").hidden = section() !== "#prs";
  listSort.hidden = groups && batchView() === "current";
  failedMapButton.hidden = !data.batchResults;
  $("waiting-stage").hidden = !data.batchResults;
  failedMapButton.setAttribute("aria-pressed", String(groups && failedMap));
  $("groups").setAttribute("aria-pressed", String(groups && !failedMap));
  $("loose").setAttribute("aria-pressed", String(loose));

  $("batch-filter").hidden = !groups;
  $("pr-filter").hidden = groups;
  const repo = $("repo").value;
  if (depActiveBtn) {
    const dep = data.dependabot || { active: [], recent: [], deferredRepos: [] };
    const deferred = (dep.deferredRepos || []).filter((r) => !repo || r === repo);
    const activeItems = (dep.active || []).filter((r) => !repo || r.repo === repo);
    const attentionItems = (dep.recent || []).filter(
      (r) => (r.status === "blocked" || r.status === "unresolved") && (!repo || r.repo === repo),
    );
    const hasAttention = attentionItems.length > 0;
    const showDep = deferred.length > 0 || hasAttention;
    depActiveBtn.hidden = !showDep;
    depActiveBtn.classList.toggle("attention", hasAttention);
    if (showDep) {
      if (hasAttention) {
        if (depActiveLabel) {
          depActiveLabel.textContent =
            "Dependabot · " +
            attentionItems.length +
            " " +
            plural(attentionItems.length, "alerta", "alertas");
        }
        const parts = [
          attentionItems.length +
            " " +
            plural(attentionItems.length, "PR requiere", "PRs requieren") +
            " atención manual",
        ];
        if (activeItems.length > 0) {
          parts.push(activeItems.length + " " + plural(activeItems.length, "activo", "activos"));
        }
        if (deferred.length > 0) {
          parts.push("difiere lotes en " + deferred.join(", "));
        }
        depActiveBtn.title =
          "Dependabot: " + parts.join(" · ") + ". Abrí Estado del servicio para ver el detalle.";
      } else {
        if (depActiveLabel) depActiveLabel.textContent = "Dependabot activo";
        depActiveBtn.title =
          "Dependabot activo en " +
          deferred.join(", ") +
          ". Abrí Estado del servicio para ver el detalle.";
      }
    }
  }
  modelEl.parentElement.hidden = verdictEl.parentElement.hidden = loose;
  stateEl.parentElement.hidden = $("eligibility").parentElement.hidden = integrated || overview();
  stateEl.querySelector('[value="closed"]').hidden = loose;
  $("order-label").textContent = order.selectedOptions[0].text;
  $("search-clear").hidden = !search.value;
  const chips = [];
  const activeUrlFilters = [];
  let popoverFilterCount = 0;
  if (category) {
    const label = "Categoría: " + categories.find(([k]) => k === category)[1];
    chips.push(
      filterChip(label, () => {
        category = "";
        page = 0;
        updatePressed();
        displayList();
      }),
    );
  }
  const known = { state: stateEl, model: modelEl, verdict: verdictEl };
  const filters = {};
  for (const id of filterKeys) {
    const control = known[id] || $(id);
    filters[id] = control.value;
    if (!control.value) continue;
    if (visibleFilterControl(id, groups, integrated)) {
      popoverFilterCount++;
      activeUrlFilters.push([id, control.value]);
    }
    const label = filterNames[id] + ": " + control.selectedOptions[0].text;
    chips.push(
      filterChip(label, () => {
        control.value = "";
        page = 0;
        displayList();
      }),
    );
  }
  if (processingFilter) {
    const label = "Procesamiento: " + processingStates[processingFilter][1];
    chips.push(
      filterChip(label, () => {
        processingFilter = "";
        page = 0;
        displayList();
      }),
    );
  }
  $("filter-chips").replaceChildren(...chips);
  $("filter-bar").hidden = !chips.length;
  $("filters").classList.toggle("filtered", popoverFilterCount > 0);
  $("filters-label").textContent = popoverFilterCount
    ? "Filtros (" + popoverFilterCount + ")"
    : "Filtros";
  syncUrl({ repo, q: search.value.trim(), order: order.value, filters: activeUrlFilters });
  return {
    filtered: chips.length > 0,
    state: {
      hash: location.hash,
      page,
      pages: listPages,
      loose,
      failedMap,
      category,
      processingFilter,
      repo,
      search: search.value,
      order: order.value,
      filters,
    },
  };
}
async function fetchDashboard(url, init) {
  const res = await fetch(url, { ...init, cache: "no-store" });
  if (res.status === 401) {
    location.replace("/dashboard");
    return null;
  }
  return res;
}
function applyListState(state) {
  page = state.page;
  loose = state.loose;
  failedMap = state.failedMap;
  category = state.category;
  processingFilter = state.processingFilter;
  $("repo").value = state.repo;
  $("search").value = state.search;
  $("order").value = state.order;
  for (const id of filterKeys) $(id).value = state.filters[id] || "";
}
async function displayList(prefetched) {
  const groups = diagnostics() && !loose;
  const integrated = location.hash === integratedHash;
  const unassigned = currentSummary().unassigned;
  const { filtered, state: attemptedState } = syncListToolbar(groups, integrated, unassigned);
  pendingListState = attemptedState;

  const listUrl = buildListUrl(groups);
  const validPrefetched =
    prefetched &&
    prefetched.seq === listSeq &&
    prefetched.groups === groups &&
    prefetched.url === listUrl
      ? prefetched.data
      : undefined;

  const seq = abortPendingList();
  const listEl = $("list");
  if (validPrefetched) {
    listEl.removeAttribute("aria-busy");
    renderListPage(groups, validPrefetched, filtered, unassigned);
    return;
  }
  if (canUseSnapshotList(groups)) {
    lastListUrl = null;
    lastListData = null;
    listEl.removeAttribute("aria-busy");
    renderListPage(groups, snapshotListPage(groups), filtered, unassigned);
    return;
  }
  const controller = new AbortController();
  listAbort = controller;
  const prevBtn = $("prev");
  const nextBtn = $("next");
  const unblockBtn = $("unblock");
  prevBtn.disabled = true;
  nextBtn.disabled = true;
  unblockBtn.disabled = true;
  listEl.setAttribute("aria-busy", "true");
  try {
    const result = await fetchListPage(listUrl, controller.signal);
    if (
      !result ||
      result === NOT_MODIFIED ||
      seq !== listSeq ||
      attemptedState.hash !== location.hash
    )
      return;
    lastListUrl = listUrl;
    lastListData = result;
    lastListPayload = JSON.stringify(result);
    pendingListState = attemptedState;
    renderListPage(groups, result, filtered, unassigned);
    if ($("notice").dataset.sync) clearNotice();
  } catch (err) {
    if (err?.name === "AbortError" || seq !== listSeq) return;
    if (attemptedState.hash !== location.hash) return;
    const keepRows = committedListState?.hash === attemptedState.hash;
    const repoChanged = keepRows && attemptedState.repo !== committedListState.repo;
    const retry = () => {
      if (seq !== listSeq || location.hash !== attemptedState.hash) return;
      applyListState(attemptedState);
      updatePressed();
      if (repoChanged) display();
      else void displayList();
    };
    if (keepRows) {
      applyListState(committedListState);
      listPages = committedListState.pages;
      unblockBtn.hidden = committedListState.unblockHidden;
      prevBtn.disabled = page === 0;
      nextBtn.disabled = page + 1 >= listPages;
      pendingListState = committedListState;
      if (repoChanged) {
        display(undefined, true);
        if (overview()) activityBoard.workspace?.restoreMerges();
      }
      updatePressed();
      syncListToolbar(
        diagnostics() && !loose,
        location.hash === integratedHash,
        currentSummary().unassigned,
      );
    } else {
      listEl.replaceChildren(listErrorState(retry));
      mergeNotice.hidden = true;
      activityBoard.workspace?.renderMergesPanel(null);
      mergeCount.textContent = "—";
      $("count").textContent = "Sin datos";
      $("page").textContent = "–";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      unblockBtn.hidden = true;
    }
    unblockBtn.disabled = false;
    notice(
      keepRows
        ? "No se pudo actualizar la lista. Se muestran los últimos datos disponibles."
        : "No se pudo cargar la lista.",
      true,
      { label: "Reintentar", onClick: retry },
    );
    $("notice").dataset.sync = "error";
  } finally {
    if (listAbort === controller) listAbort = null;
    if (!listAbort) listEl.removeAttribute("aria-busy");
  }
}

let releaseNotesController = null;
let detailDialog = 0;
let detailReturnFocus = null;
let pendingDetailReturnFocus = null;
let detailBeforeClose = null;
function abortReleaseNotes() {
  releaseNotesController?.abort();
  releaseNotesController = null;
}
function isFocusableCandidate(element) {
  if (!element?.isConnected || element.disabled || element.hidden) return false;
  let node = element;
  while (node) {
    if (node.hidden) return false;
    node = node._parent || node.parentElement || null;
  }
  return true;
}
function captureFocusTarget(element) {
  if (!element || element === document.body || element === document.documentElement) return null;
  return {
    element,
    focusKey: element.dataset?.focusKey || "",
    fallbackKey: element.dataset?.focusFallback || "",
    id: element.id || "",
    href: element.getAttribute?.("href") || "",
    ariaLabel: element.getAttribute?.("aria-label") || "",
  };
}
function restoreFocusTarget(target, { root = document, force = false } = {}) {
  if (!target) return false;
  const queryRoot = root?.querySelector ? root : document;
  const resolve = (selector) => queryRoot.querySelector(selector);
  const inRoot = (element) =>
    !element ||
    root === document ||
    (typeof root?.contains === "function" ? root.contains(element) : true);
  if (isFocusableCandidate(target.element)) {
    if (force || document.activeElement !== target.element) {
      target.element.focus({ preventScroll: true });
    }
    return true;
  }
  const candidates = [];
  if (target.focusKey) {
    candidates.push(resolve(`[data-focus-key="${CSS.escape(target.focusKey)}"]`));
  }
  if (target.fallbackKey) {
    for (const rawKey of target.fallbackKey.split(",")) {
      const key = rawKey.trim();
      if (!key) continue;
      candidates.push(resolve(`[data-focus-key="${CSS.escape(key)}"]`), $(key));
    }
  }
  if (target.id) {
    const byId = $(target.id);
    if (inRoot(byId)) candidates.push(byId);
  }
  if (target.href) {
    candidates.push(resolve(`[href="${CSS.escape(target.href)}"]`));
  }
  if (target.ariaLabel) {
    candidates.push(resolve(`[aria-label="${CSS.escape(target.ariaLabel)}"]`));
  }
  for (const candidate of candidates) {
    if (isFocusableCandidate(candidate)) {
      candidate.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}
function restoreFocusIfUnfocused(target, { activeElement = null, force = false } = {}) {
  if (!target || document.querySelector("dialog[open]")) return false;
  const active = document.activeElement;
  const canRestore =
    !active ||
    active === document.body ||
    active === document.documentElement ||
    (activeElement ? active === activeElement : !active.isConnected);
  if (!canRestore) return false;
  return restoreFocusTarget(target, force ? { force: true } : undefined);
}
function restoreDetailFocus() {
  const target = detailReturnFocus;
  detailReturnFocus = null;
  if (document.querySelector("dialog[open]")) return;
  restoreFocusTarget(target, { force: true });
}
const helpTopics = ["resumen", "loops", "lotes", "metricas"];
let activeHelpTopic = "resumen";
function normalizeHelpText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}
function inferHelpTopic() {
  const current = typeof section === "function" ? section() : "";
  if (current === "#loops") return "loops";
  if (current === "#prs") return "metricas";
  if (current === "#releases" || current === "#tareas") return "lotes";
  return "resumen";
}
function resolveHelpTopic(topic) {
  return helpTopics.includes(topic) ? topic : inferHelpTopic();
}
function helpNodes(root, selector) {
  return root?.querySelectorAll ? [...root.querySelectorAll(selector)] : [];
}
function collapseSearchOpenedDetails(help) {
  for (const details of helpNodes(help, "details[data-search-opened]")) {
    details.open = false;
    if (details.dataset) delete details.dataset.searchOpened;
    details.removeAttribute?.("data-search-opened");
  }
}
function resetHelpScroll(help) {
  if (!help) return;
  help.scrollTop = 0;
  const body = help.querySelector?.(".dialog-body");
  if (body) body.scrollTop = 0;
}
function syncHelpTabs(help, selectedTopic, focusTopic = selectedTopic || activeHelpTopic) {
  const panelRole = selectedTopic ? "tabpanel" : "region";
  for (const tab of helpNodes(help, "[data-topic]")) {
    const tabTopic = tab.dataset?.topic || tab.getAttribute?.("data-topic");
    const selected = Boolean(selectedTopic) && tabTopic === selectedTopic;
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = tabTopic === focusTopic ? 0 : -1;
  }
  for (const panel of helpNodes(help, "[data-help-panel]")) {
    panel.setAttribute?.("role", panelRole);
  }
}
function selectHelpTopic(topic, { resetScroll = true, clearSearch = true } = {}) {
  const help = $("help");
  activeHelpTopic = resolveHelpTopic(topic);
  if (!help) return activeHelpTopic;
  if (clearSearch) {
    const input = $("help-search");
    if (input) input.value = "";
  }
  help.classList?.remove("help-searching");
  collapseSearchOpenedDetails(help);
  syncHelpTabs(help, activeHelpTopic, activeHelpTopic);
  for (const panel of helpNodes(help, "[data-help-panel]")) {
    const panelTopic = panel.dataset?.helpPanel || panel.getAttribute?.("data-help-panel");
    panel.hidden = panelTopic !== activeHelpTopic;
    for (const item of helpNodes(panel, "[data-help-item]")) item.hidden = false;
  }
  const clearBtn = $("help-clear");
  if (clearBtn) clearBtn.hidden = true;
  const status = $("help-status");
  if (status) {
    status.textContent = "";
    status.hidden = true;
  }
  const empty = $("help-empty");
  if (empty) empty.hidden = true;
  if (resetScroll) resetHelpScroll(help);
  return activeHelpTopic;
}
function filterHelp(rawQuery) {
  const help = $("help");
  if (!help) return 0;
  const trimmed = String(rawQuery || "").trim();
  const clearBtn = $("help-clear");
  if (clearBtn) clearBtn.hidden = !trimmed;
  if (!trimmed) {
    selectHelpTopic(activeHelpTopic, { resetScroll: true, clearSearch: false });
    return -1;
  }
  const terms = normalizeHelpText(trimmed).split(/\s+/).filter(Boolean);
  help.classList?.add("help-searching");
  let matches = 0;
  const matchingTopics = [];
  for (const panel of helpNodes(help, "[data-help-panel]")) {
    const panelTopic = panel.dataset?.helpPanel || panel.getAttribute?.("data-help-panel") || "";
    const label = normalizeHelpText(
      panel.dataset?.helpLabel || panel.getAttribute?.("data-help-label") || "",
    );
    let panelMatches = 0;
    for (const item of helpNodes(panel, "[data-help-item]")) {
      const haystack = label + " " + normalizeHelpText(item.textContent || "");
      const hit = terms.every((term) => haystack.includes(term));
      item.hidden = !hit;
      if (item.tagName === "DETAILS") {
        if (hit) {
          if (!item.open) {
            item.open = true;
            if (item.dataset) item.dataset.searchOpened = "1";
            item.setAttribute?.("data-search-opened", "1");
          }
        } else if (
          item.dataset?.searchOpened === "1" ||
          item.getAttribute?.("data-search-opened") === "1"
        ) {
          item.open = false;
          if (item.dataset) delete item.dataset.searchOpened;
          item.removeAttribute?.("data-search-opened");
        }
      }
      if (hit) {
        panelMatches++;
        matches++;
      }
    }
    panel.hidden = panelMatches === 0;
    if (panelMatches > 0 && panelTopic) matchingTopics.push(panelTopic);
  }
  const selectedTopic = matchingTopics.length === 1 ? matchingTopics[0] : "";
  syncHelpTabs(help, selectedTopic, selectedTopic || activeHelpTopic);
  const status = $("help-status");
  if (status) {
    status.textContent =
      matches > 0
        ? matches + (matches === 1 ? " resultado en la ayuda" : " resultados en la ayuda")
        : 'Sin resultados para "' + trimmed + '"';
    status.hidden = false;
  }
  const empty = $("help-empty");
  if (empty) empty.hidden = matches > 0;
  resetHelpScroll(help);
  return matches;
}
function openHelp(topic) {
  const help = $("help");
  selectHelpTopic(topic, { resetScroll: false, clearSearch: true });
  if (!help.open) help.showModal();
  resetHelpScroll(help);
  const guide = $("guide");
  guide.tabIndex = -1;
  guide.focus({ preventScroll: true });
}
function setDetailBeforeClose(fn) {
  detailBeforeClose = typeof fn === "function" ? fn : null;
}
function isDialogFooter(node) {
  if (!node || typeof node !== "object") return false;
  const cls = typeof node.className === "string" ? node.className.split(/\s+/) : [];
  return (
    cls.includes("modal-footer") ||
    cls.includes("dialog-actions") ||
    cls.includes("selector-actions") ||
    cls.includes("loop-modal-footer")
  );
}
function isDialogShell(node) {
  if (!node || typeof node !== "object") return false;
  const cls = typeof node.className === "string" ? node.className.split(/\s+/) : [];
  return (
    cls.includes("dialog-form") ||
    cls.includes("selector-panel") ||
    cls.includes("loop-form") ||
    cls.includes("service-status")
  );
}
function showDetail(title, ...content) {
  detailDialog++;
  setDetailBeforeClose(null);
  abortReleaseNotes();
  if (typeof clearPcStatusTimer === "function") clearPcStatusTimer();
  const detail = $("detail");
  const detailContent = $("detail-content");
  if (!detail.open) {
    detailReturnFocus = pendingDetailReturnFocus || captureFocusTarget(document.activeElement);
    pendingDetailReturnFocus = null;
  }
  detailContent.removeAttribute("aria-busy");
  const existingTitle = $("detail-title");
  const hasHeaderTitle =
    existingTitle?.parentNode &&
    existingTitle.parentNode !== detailContent &&
    !detailContent.contains?.(existingTitle);
  const heading = hasHeaderTitle ? existingTitle : el("h2", "", title);
  heading.id = "detail-title";
  heading.tabIndex = -1;
  if (hasHeaderTitle) heading.textContent = title;
  if (content.length === 1 && isDialogShell(content[0])) {
    detailContent.classList?.toggle("dialog-shell", true);
    detailContent.replaceChildren(...(hasHeaderTitle ? [] : [heading]), content[0]);
  } else {
    const bodyItems = [];
    const footerItems = [];
    for (const item of content) {
      if (isDialogFooter(item)) footerItems.push(item);
      else bodyItems.push(item);
    }
    const body = el("div", "dialog-body", ...(hasHeaderTitle ? [] : [heading]), ...bodyItems);
    detailContent.classList?.toggle("dialog-shell", false);
    detailContent.replaceChildren(body, ...footerItems);
  }
  if (typeof clearDetachedBillingTimer === "function") clearDetachedBillingTimer(detailContent);
  if (!detail.open) detail.showModal();
  detail.scrollTop = 0;
  const scroller = detailContent.querySelector?.(".dialog-body");
  if (scroller) scroller.scrollTop = 0;
  else detailContent.scrollTop = 0;
  heading.focus({ preventScroll: true });
}
function fields(...entries) {
  const list = el("dl", "fields");
  for (const [label, val] of entries) list.append(el("dt", "", label), el("dd", "", val));
  return list;
}
function detailWarningCallout(message, onRetry) {
  const retry = button("text-link detail-retry", "Reintentar", onRetry, "Reintentar");
  retry.type = "button";
  const box = div(
    "callout orange detail-warning",
    icon("warning"),
    div("detail-warning-body", el("p", "", message), retry),
  );
  box.setAttribute("role", "alert");
  return box;
}
function renderBatchDetail(detail, options = {}) {
  const b = detail.batch;
  const content = [
    ...(options.warning ? [options.warning] : []),
    batchMap(b),
    el("p", "", batchStage(b)[2] || ""),
  ];
  const originals = div("originals", el("h3", "", "PRs de origen"));
  if (b.loop) {
    const links = div("detail-links flex");
    if (b.loop.merge)
      links.append(
        externalLink(
          githubBase(b.repo) + "/commit/" + b.loop.merge,
          "Commit en develop · " + b.loop.merge.slice(0, 7),
          icon("external"),
        ),
      );
    const ci =
      safeGitHubUrl(b.repo, b.ciUrl) ||
      (b.pr ? githubBase(b.repo) + "/pull/" + b.pr + "/checks" : "");
    if (ci) links.append(externalLink(ci, "Ver checks", icon("external")));
    for (const item of b.items) originals.append(source(b, item));
    showDetail(
      "Lote " + b.id.slice(0, 7),
      ...content,
      links,
      fields(
        ["Proyecto", b.repo],
        ["Estado", badge(batchStage(b))],
        [b.loop.merge ? "Integrado" : "Actividad", date(b.started)],
        ["Destino", "develop"],
      ),
      originals,
    );
    return;
  }
  const repairBranch = b.scopeRepair ? b.scopeRepair.branch || b.originalBranch || "" : "";
  const branchName = b.scopeRepair
    ? repairBranch
    : b.originalBranch || reviewDisplay.branchPrefix + b.id;
  const targets = batchSources([b]).filter(canUnblock);
  if (targets.length > 1)
    originals.append(
      button(
        "text-link",
        "Desbloquear PRs",
        () => unblockDialog(targets),
        icon("layers"),
        "Desbloquear PRs",
        targets.length,
      ),
    );
  const cause = (!b.scopeRepair && verdictReason(b, verdictKey(b))) || formatBatchReason(b);
  if (cause && !(b.scopeRepair && b.state === "superseded" && b.scopeRepair.published)) {
    content.push(
      (b.state === "hold" && !b.recovery) || (b.scopeRepair && b.state === "waiting")
        ? div("callout orange", icon("info"), el("p", "", cause))
        : el("p", b.recovery ? "muted" : "orange", cause),
    );
  }
  if (active.includes(b.state) && !data.batchRepos.includes(b.repo)) {
    content.push(
      el("p", "orange", "El procesamiento de lotes está desactivado para este proyecto."),
    );
  }
  const links = div("detail-links flex");
  if (b.inspected) {
    links.append(
      externalLink(
        githubBase(b.repo) + "/commit/" + b.inspected,
        "Ver commit revisado",
        icon("external"),
      ),
    );
  }
  if (branchName) {
    const branchLabel =
      repairBranch || b.originalBranch
        ? "Rama " + branchName
        : reviewDisplay.branchLabel + b.id.slice(0, 7);
    const branchAnchor = branchLink(b.repo, branchName, branchLabel);
    branchAnchor.title = branchName;
    links.append(branchAnchor);
  }
  const ciHref =
    safeGitHubUrl(b.repo, b.ciUrl) ||
    (b.pr ? githubBase(b.repo) + "/pull/" + b.pr + "/checks" : "");
  if (ciHref) {
    links.append(externalLink(ciHref, "Ver checks en Actions", icon("external")));
  }
  if (links.children.length) content.push(links);
  for (const item of b.items) {
    const current = Boolean(item.currentSha && matchesRevision(item, item.currentSha));
    const sourceName = "#" + item.pr + (current && item.title ? " · " + item.title : "");
    const sha = item.sha ? item.sha.slice(0, 7) : "";
    const info = div(
      "input-pr",
      link(b.repo, item.pr, sourceName, icon("external")),
      classification(item),
      span(
        "muted",
        (sha ? sha + " · " : "") + item.files + " " + plural(item.files, "archivo", "archivos"),
      ),
    );
    if (item.primary) info.append(span("input-reasons", cliDescription(item.primary)));
    if (item.finalSha) {
      const fix = link(
        b.repo,
        item.pr,
        "Corrección para CI · " + item.finalSha.slice(0, 7),
        icon("external"),
      );
      fix.href = githubBase(b.repo) + "/commit/" + item.finalSha;
      info.append(fix);
    }
    if (item.failedRun) {
      const run = link(b.repo, item.pr, "Ver fallo de CI del PR de origen", icon("external"));
      run.href = githubBase(b.repo) + "/actions/runs/" + item.failedRun;
      info.append(run);
    }
    if (item.classification)
      info.append(
        span(
          "input-reasons",
          item.classification.lines + " líneas · " + selection(item.classification),
        ),
      );
    if (!current)
      info.append(
        el(
          "p",
          "orange",
          item.currentSha
            ? "El SHA actual es " +
                item.currentSha.slice(0, 7) +
                ". Este lote usa una versión anterior."
            : "PR aún sin sincronizar.",
        ),
      );
    else if (item.latestBatchId && item.latestBatchId !== b.id)
      info.append(el("p", "muted", "Este PR tiene otro intento más reciente."));
    const origin = item.parentBatch && detail.itemParents?.[item.parentBatch];
    if (origin) info.append(batchLink(origin, "Lote de origen de #" + item.pr));
    const recovery = b.recovery?.find((x) => x.pr === item.pr);
    if (recovery) {
      const labels = {
        queued: "En cola",
        sensitive: "Inspección manual",
        waiting: "En espera",
        sent: "Reasignado",
        skipped: "Sin pendientes",
        observing: "En observación",
        discarded: "Descartado",
      };
      const version =
        recovery.sha && recovery.sha !== item.sha ? " · " + recovery.sha.slice(0, 7) : "";
      info.append(
        el(
          "p",
          recovery.status === "sensitive" ? "orange" : "muted",
          labels[recovery.status] + version + " · " + recovery.reason,
        ),
      );
      const next = recovery.next && detail.recoveryNext?.[recovery.next];
      if (next) info.append(batchLink(next, "Ver intento de #" + item.pr));
    }
    const r = item.prRow;
    if (current && r && r.batchId === b.id) {
      if (r.processing) info.append(processingInfo(r));
      if (r.conflict) info.append(el("p", "orange", "Con conflictos · base " + r.base));
      if (r.conflictFix) info.append(conflictAction(r));
    }
    if (r?.resolution?.batch === b.id) info.append(resolutionAction(r));
    if (current && r && r.batchId === b.id && canShowReviewAction(r)) info.append(reviewAction(r));
    originals.append(info);
  }
  const sourceItem = b.items[0];
  const repairCommit =
    b.state === "superseded"
      ? b.scopeRepair?.published
      : b.state === "awaiting"
        ? b.scopeRepair?.publishing
        : "";
  const integration = b.scopeRepair
    ? div(
        "integration scope-repair",
        el("h3", "", "Corrección de alcance"),
        fields(
          [
            "PR de origen",
            sourceItem
              ? link(b.repo, sourceItem.pr, "#" + sourceItem.pr, icon("external"))
              : "Sin registro",
          ],
          ["Rama de origen", repairBranch ? branchLink(b.repo, repairBranch) : "Sin registro"],
          ["Hallazgo de alcance", b.scopeRepair.reason || "Sin detalle"],
          [
            "Intento alternativo",
            b.scopeRepair.alternative ? "Sí (alternativa independiente)" : "No (primer intento)",
          ],
          ...(repairCommit
            ? [
                [
                  b.state === "superseded" ? "Commit publicado" : "Commit por publicar",
                  externalLink(
                    githubBase(b.repo) + "/commit/" + repairCommit,
                    repairCommit.slice(0, 7),
                    icon("external"),
                  ),
                ],
              ]
            : []),
          ["Inicio", date(b.started)],
        ),
      )
    : div(
        "integration",
        el("h3", "", "Integración"),
        fields(
          [
            b.originalBranch ? "PR original" : "PR de integración",
            b.pr ? link(b.repo, b.pr, "#" + b.pr, icon("external")) : "Sin crear",
          ],
          ["Destino", "develop · squash"],
          ["Inicio", date(b.started)],
          ["Intento", b.attempt + " de 2"],
          ["Rama", branchLink(b.repo, branchName)],
          ...(b.review
            ? [
                [
                  "Cambios",
                  b.review.files +
                    " " +
                    plural(b.review.files, "archivo", "archivos") +
                    " · " +
                    b.review.lines +
                    " " +
                    plural(b.review.lines, "línea", "líneas"),
                ],
                ["Criterio de integración", selection(b.review)],
              ]
            : []),
        ),
      );
  if (b.retryHead) integration.append(ciRetryButton(b));
  content.push(div("map-details", originals, integration));
  if (detail.parent) content.push(batchLink(detail.parent, "Lote de origen"));
  if (detail.previous) content.push(batchLink(detail.previous, "Intento anterior"));
  else if (b.previous_pr)
    content.push(link(b.repo, b.previous_pr, "PR anterior #" + b.previous_pr, icon("external")));
  if (detail.next) content.push(batchLink(detail.next, "Siguiente intento"));
  if (
    (b.state === "hold" || (b.state === "waiting" && b.recoveryEligibility)) &&
    data.batchRepos.includes(b.repo)
  ) {
    const paused = stopped(b.repo);
    const eligibility = b.recoveryEligibility;
    const eligible = !paused && eligibility?.eligible === true;
    if (eligible) {
      content.push(
        modalRetryForm({
          kind: "recover",
          fields: [["id", b.id], ...(eligibility.timeout ? [["retry", "timeout"]] : [])],
          confirmMessage: eligibility.timeout ? reviewDisplay.retryWarning : undefined,
          label: "Reintentar lote",
          hint: eligibility.timeout
            ? reviewDisplay.lateResponse
            : "Verifica que los PRs de origen y develop sigan vigentes antes de encolar.",
        }),
      );
    } else {
      const closeBtn = Object.assign(el("button", "btn", "Cerrar"), { type: "button" });
      closeBtn.onclick = () => $("detail").close();
      const hintText = paused
        ? "El proyecto está en pausa. Reanudalo para reintentar el lote."
        : eligibility?.reason ||
          "Este motivo de pausa no admite recuperación automática; inspeccioná el lote en GitHub.";
      content.push(
        div(
          "modal-footer",
          div("dialog-actions flex", closeBtn),
          el("p", "footer-hint orange", hintText),
        ),
      );
    }
  }
  showDetail(
    "Lote " +
      b.id.slice(0, 7) +
      (b.scopeRepair ? " · Corrección de alcance" : " · " + ago(b.started)),
    ...content,
  );
}
function modalRetryForm({ kind, fields, label, disabled, title, hint, confirmMessage }) {
  const form = el("form", "modal-footer");
  form.method = "post";
  form.action = kind === "recover" ? "/dashboard/batch-recover" : "/dashboard/release";
  for (const [name, value] of [["csrf", data.csrf], ...fields]) {
    form.append(Object.assign(el("input"), { type: "hidden", name, value }));
  }
  const closeBtn = Object.assign(el("button", "btn", "Cerrar"), { type: "button" });
  closeBtn.onclick = () => $("detail").close();
  const retryBtn = Object.assign(el("button", "btn primary", label), {
    type: "submit",
    disabled: !!disabled,
  });
  if (title) retryBtn.title = title;
  const actions = div("dialog-actions flex", closeBtn, retryBtn);
  const mutation = createModalMutation({
    actions,
    closeButton: closeBtn,
    submitButton: retryBtn,
  });
  form._modalMutation = mutation;
  const confirmation =
    confirmMessage &&
    createInlineConfirm({
      message: confirmMessage,
      proceedLabel: "Confirmar reintento",
      onProceed: () => void submitMutation(form, retryBtn, kind),
    });
  if (confirmation) form.append(confirmation.node);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (confirmation) return confirmation.show({ origin: retryBtn });
    void submitMutation(form, event.submitter || retryBtn, kind);
  };
  form.append(
    mutation.feedback,
    actions,
    el("p", "footer-hint" + (disabled ? " orange" : ""), hint),
  );
  return form;
}
async function fetchDetail(url, onSuccess, onError) {
  if (detailAbort) detailAbort.abort();
  const controller = new AbortController();
  detailAbort = controller;
  const seq = ++detailSeq;
  let detail = null;
  try {
    const res = await fetchDashboard(url, { signal: controller.signal });
    if (!res) return;
    if (!res.ok) throw Error();
    detail = await res.json();
  } catch (err) {
    if (err?.name === "AbortError" || seq !== detailSeq) return;
    onError(err);
    return;
  } finally {
    if (detailAbort === controller) detailAbort = null;
    if (!detailAbort) $("detail-content").removeAttribute("aria-busy");
  }
  if (seq === detailSeq) onSuccess(detail);
}
async function batchDetail(batchOrId) {
  const id = typeof batchOrId === "string" ? batchOrId : batchOrId.id;
  const title =
    typeof batchOrId === "object" && batchOrId?.scopeRepair
      ? "Lote " + id.slice(0, 7) + " · Corrección de alcance"
      : typeof batchOrId === "object" && batchOrId?.started
        ? "Lote " + id.slice(0, 7) + " · " + ago(batchOrId.started)
        : "Lote " + id.slice(0, 7);
  showDetail(
    title,
    div("detail-loading flex", span("spinner"), span("", "Cargando detalle del lote…")),
  );
  $("detail-content").setAttribute("aria-busy", "true");
  const render = (detail, options) => {
    try {
      renderBatchDetail(detail, options);
    } catch {
      showDetail("Lote " + id.slice(0, 7), el("p", "", "No se pudo mostrar el detalle del lote."));
    }
  };
  await fetchDetail(
    "/dashboard/batch?" + new URLSearchParams({ id }),
    (detail) => render(detail),
    () => {
      if (typeof batchOrId === "object" && batchOrId?.items)
        render(
          { batch: batchOrId, recoveryNext: {} },
          {
            warning: detailWarningCallout(
              "No se pudieron cargar los datos actualizados del lote ni los enlaces de recuperación. Se muestra el resumen guardado.",
              () => void batchDetail(batchOrId),
            ),
          },
        );
      else
        showDetail(
          "Lote " + id.slice(0, 7),
          detailWarningCallout(
            "No se pudo cargar el detalle del lote.",
            () => void batchDetail(batchOrId),
          ),
        );
    },
  );
}
function ciRetryButton(b) {
  const label = "Reintentar CI";
  const labelNode = span("", label);
  const feedback = el("p", "muted");
  feedback.setAttribute("role", "status");
  const send = button(
    "text-link",
    label,
    async () => {
      const guard = guardControls([send]);
      let restore = true;
      feedback.className = "muted";
      feedback.textContent = "Comprobando el lote…";
      try {
        const res = await postForm(
          "/dashboard/retry-ci",
          { batch: b.id, head: b.retryHead },
          { timeoutMs: 45000, staleStatuses: [409] },
        );
        if (res.reloaded) {
          restore = false;
          return;
        }
        if (res.stale) {
          feedback.className = "orange";
          feedback.textContent = "El lote cambió o el CI no está disponible. Actualizá el panel.";
          return;
        }
        const { result } = res.data;
        if (result === "refused") {
          feedback.className = "orange";
          feedback.textContent =
            "GitHub rechazó el pedido. Revisá los permisos y el cupo antes de reintentar.";
          return;
        }
        restore = false;
        delete b.retryHead;
        if (send.isConnected) $("detail").close();
        if (result === "sent") notice("Reintento solicitado en GitHub para el PR #" + b.pr + ".");
        else notice("Envío sin confirmar. Revisá Actions antes de volver a intentar.", true);
        void refresh();
      } catch {
        feedback.className = "orange";
        feedback.textContent = "Sin confirmación. Revisá Actions y actualizá el panel.";
      } finally {
        if (restore) {
          labelNode.textContent = label;
          guard.release();
        }
      }
    },
    icon("play"),
    labelNode,
  );
  return div(
    "input-pr",
    send,
    feedback,
    el(
      "p",
      "muted",
      "Ejecuta los checks en GitHub sobre el mismo commit revisado. Se mantienen las reglas de integración y respaldo en la PC.",
    ),
  );
}
function batchLink(b, title) {
  const label = title + " · " + b.id.slice(0, 7) + (b.pr ? " → #" + b.pr : "");
  return button("text-link related", label, () => void batchDetail(b.id), label, icon("next"));
}
function requestLink(r, request, label) {
  const receipt = link(r.repo, r.num, label, icon("external"));
  receipt.hash = "issuecomment-" + request.commentId;
  receipt.classList.add("review-action", "text-link");
  receipt.title = reviewDisplay.receipt + date(request.requested);
  return receipt;
}
function previousRequest(r) {
  const previous = r.reviewAction.previous;
  return requestLink(r, previous, "Anterior · " + previous.sha.slice(0, 7));
}
function updateCsrf(csrf) {
  data.csrf = csrf;
  for (const input of document.querySelectorAll('input[name="csrf"]')) input.value = csrf;
}
async function postForm(url, fields, options = {}) {
  const {
    timeoutMs = 15000,
    reloadOn403 = true,
    reloadOn401 = reloadOn403,
    staleStatuses = [],
    autoRotateCsrf = true,
    returnOnSessionExpired = false,
  } = options;
  const result = await sendMutation(url, fields, { timeoutMs, staleStatuses });
  if (result.outcome === "session_expired") {
    if (returnOnSessionExpired) {
      return { sessionExpired: true, status: result.status, data: result.data };
    }
    if (reloadOn401) {
      if (typeof location.replace === "function") location.replace("/dashboard");
      else location.reload();
      return { reloaded: true };
    }
    throw Error("session_expired");
  }
  if (result.outcome === "csrf_mismatch" || result.status === 403) {
    if (reloadOn403) {
      location.reload();
      return { reloaded: true };
    }
    throw Error(result.outcome);
  }
  if (result.outcome === "stale") return { status: result.status, stale: true };
  if (result.outcome !== "ok") throw Error();
  if (autoRotateCsrf && result.data?.csrf) updateCsrf(result.data.csrf);
  return { ok: true, data: result.data };
}
async function sendMutation(url, fields, options = {}) {
  const { timeoutMs = 15000, staleStatuses = [], includeCsrf = true } = options;
  const body = new URLSearchParams(fields);
  if (includeCsrf) body.set("csrf", data.csrf);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const isJson = res.headers?.get?.("content-type")?.includes("application/json");
    let payload = null;
    if (isJson || res.ok) {
      try {
        payload = await res.json();
      } catch {
        if (res.ok) return { outcome: "network_error", status: res.status, data: null };
      }
    }
    if (res.status === 401 || payload?.code === "session_expired") {
      return { outcome: "session_expired", status: res.status, data: payload };
    }
    if (res.status === 403 && payload?.code === "csrf_mismatch") {
      return { outcome: "csrf_mismatch", status: res.status, data: payload };
    }
    if (staleStatuses.includes(res.status)) {
      return { outcome: "stale", status: res.status, data: payload };
    }
    if (res.status === 400) {
      return { outcome: "validation_error", status: res.status, data: payload };
    }
    if (res.ok) {
      return { outcome: "ok", status: res.status, data: payload };
    }
    return { outcome: "network_error", status: res.status, data: payload };
  } catch {
    return { outcome: "network_error", status: 0, data: null };
  }
}
function guardControls(controls) {
  const list = [...controls];
  const previous = list.map((control) => control.disabled);
  for (const control of list) control.disabled = true;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      list.forEach((control, index) => {
        control.disabled = previous[index];
      });
    },
  };
}
function createModalMutation(options = {}) {
  const {
    initialError = "",
    actions: defaultActions = null,
    closeButton: defaultClose = null,
    submitButton: defaultSubmit = null,
    onLock = null,
    closeDialog = () => {
      if ($("detail")?.open) $("detail").close();
    },
    onRefresh = () => {
      closeDialog();
      void refresh();
    },
  } = options;
  const initialCloseText = defaultClose?.textContent ?? "";
  const initialCloseLabel = defaultClose?.getAttribute?.("aria-label") ?? null;
  let state = "idle";
  let locked = false;
  let refreshBtn = null;
  const status = div("modal-status flex");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const alert = div("modal-alert orange", initialError);
  alert.setAttribute("role", "alert");
  const feedback = div("modal-feedback", status, alert);

  function clearRefresh() {
    if (refreshBtn) {
      if (typeof refreshBtn.remove === "function") refreshBtn.remove();
      refreshBtn = null;
    }
  }

  function ensureRefresh(targetActions, primary) {
    if (!targetActions) return;
    clearRefresh();
    refreshBtn = button(
      primary ? "btn primary" : "btn",
      "Actualizar panel",
      () => onRefresh(),
      "Actualizar panel",
    );
    refreshBtn.type = "button";
    targetActions.append(refreshBtn);
  }

  function setCloseLabel(closeBtn) {
    if (!closeBtn) return;
    closeBtn.disabled = false;
    closeBtn.textContent = "Cerrar";
    closeBtn.setAttribute("aria-label", "Cerrar");
  }

  function restoreCloseLabel() {
    if (!defaultClose || !initialCloseText) return;
    defaultClose.textContent = initialCloseText;
    if (initialCloseLabel !== null) defaultClose.setAttribute("aria-label", initialCloseLabel);
    else defaultClose.removeAttribute?.("aria-label");
  }

  function setIdle(error = "") {
    state = "idle";
    locked = false;
    clearRefresh();
    status.replaceChildren();
    alert.textContent = error;
    restoreCloseLabel();
    if (defaultSubmit) {
      defaultSubmit.hidden = false;
      defaultSubmit.disabled = false;
    }
  }

  function setStatus(message = "") {
    state = "idle";
    locked = false;
    clearRefresh();
    alert.textContent = "";
    if (message) status.replaceChildren(message);
    else status.replaceChildren();
    restoreCloseLabel();
    if (defaultSubmit) defaultSubmit.hidden = false;
  }

  function setSubmitting(message) {
    state = "submitting";
    locked = false;
    clearRefresh();
    alert.textContent = "";
    status.replaceChildren(span("spinner"), span("", message));
  }

  function applyOutcome(
    nextState,
    message,
    opts,
    { isLocked, showRefresh, relabelClose, enableSubmit, clearWhenHidden },
  ) {
    const actions = opts.actions || defaultActions;
    const closeBtn = opts.closeButton || defaultClose;
    const submitBtn = opts.submitButton || defaultSubmit;
    state = nextState;
    locked = isLocked;
    status.replaceChildren();
    alert.textContent = message;
    if (relabelClose) setCloseLabel(closeBtn);
    else if (closeBtn) closeBtn.disabled = false;
    if (submitBtn) {
      if (locked) {
        submitBtn.disabled = true;
        submitBtn.hidden = true;
      } else {
        submitBtn.hidden = false;
        if (enableSubmit) submitBtn.disabled = false;
      }
    }
    if (locked) onLock?.();
    if (showRefresh) ensureRefresh(actions, locked);
    else if (clearWhenHidden) clearRefresh();
  }

  function setStale(message, opts = {}) {
    const keepSubmit = Boolean(opts.keepSubmit);
    applyOutcome("stale", message, opts, {
      isLocked: !keepSubmit,
      showRefresh: opts.showRefresh !== false,
      relabelClose: true,
      enableSubmit: false,
      clearWhenHidden: false,
    });
  }

  function setError(message, opts = {}) {
    const recoverable = Boolean(opts.recoverable);
    applyOutcome("error", message, opts, {
      isLocked: !recoverable,
      showRefresh: opts.showRefresh ?? !recoverable,
      relabelClose: !recoverable,
      enableSubmit: true,
      clearWhenHidden: true,
    });
  }

  return {
    feedback,
    status,
    alert,
    controls: [defaultClose, defaultSubmit].filter(Boolean),
    getState: () => state,
    isLocked: () => locked,
    setIdle,
    setStatus,
    setSubmitting,
    setStale,
    setError,
  };
}
function wirePrDialogTrigger(control, prefix, r) {
  control.setAttribute("aria-haspopup", "dialog");
  control.dataset.focusKey = prefix + ":" + r.repo + "#" + r.num;
  control.dataset.focusFallback = "pr:" + r.repo + "#" + r.num;
  return control;
}
function createDetachedNotifier(node, prefix) {
  return (message) => {
    if (!node.isConnected || !$("detail").open) notice(prefix + " · " + message, true);
  };
}
function createInlineConfirm(options = {}) {
  const {
    className = "",
    message = "",
    cancelLabel = "Cancelar",
    proceedLabel = "Confirmar",
    onCancel = null,
    onProceed = null,
  } = options;
  const messageEl = el("p", "", message);
  const cancel = Object.assign(el("button", "btn", cancelLabel), {
    type: "button",
  });
  const proceed = Object.assign(el("button", "btn warn", proceedLabel), {
    type: "button",
  });
  const node = div(
    className ? "pause-confirm " + className : "pause-confirm",
    messageEl,
    div("pause-confirm-actions flex", cancel, proceed),
  );
  node.setAttribute("role", "alert");
  node.hidden = true;
  let pending = null;

  function clear() {
    pending = null;
    node.hidden = true;
  }

  function closeDetail() {
    if (typeof setDetailBeforeClose === "function") setDetailBeforeClose(null);
    $("detail")?.close?.();
  }

  function show(next = {}) {
    const incomingOrigin = next.origin;
    const origin =
      !node.hidden &&
      pending?.origin &&
      (!incomingOrigin ||
        incomingOrigin === cancel ||
        incomingOrigin === proceed ||
        node.contains?.(incomingOrigin))
        ? pending.origin
        : incomingOrigin || null;
    pending = { ...next, origin };
    if (next.message !== undefined) messageEl.textContent = next.message;
    if (next.cancelLabel !== undefined) cancel.textContent = next.cancelLabel;
    if (next.proceedLabel !== undefined) proceed.textContent = next.proceedLabel;
    node.hidden = false;
    cancel.focus?.();
  }

  function guardClose(shouldGuard, onTrigger) {
    if (typeof setDetailBeforeClose !== "function") return;
    setDetailBeforeClose(({ origin } = {}) => {
      if (!shouldGuard()) return true;
      if (typeof onTrigger === "function") {
        onTrigger(origin);
      } else {
        show({ origin, closeOnProceed: true });
      }
      return false;
    });
  }

  cancel.onclick = () => {
    const current = pending;
    onCancel?.(current);
    clear();
    current?.origin?.focus?.();
  };

  proceed.onclick = () => {
    const current = pending;
    clear();
    if (!current) return;
    onProceed?.(current);
    if (current.closeOnProceed) closeDetail();
  };

  return {
    node,
    message: messageEl,
    cancel,
    proceed,
    show,
    clear,
    guardClose,
    closeDetail,
  };
}
globalThis.createInlineConfirm = createInlineConfirm;
function mergeAction(r) {
  return wirePrDialogTrigger(
    button(
      "btn merge-action",
      "Mergear " + r.repo + " #" + r.num,
      () => confirmMerge(r),
      icon("merge"),
      "Mergear",
    ),
    "merge",
    r,
  );
}
function findCachedRowIndex(r) {
  return data.rows
    ? data.rows.findIndex((x) => x.repo === r.repo && x.num === r.num && x.sha === r.sha)
    : -1;
}
async function submitPrModalAction({
  pr,
  submitButton,
  cancelButton,
  mutation,
  submittingMessage,
  path,
  params,
  requestOptions = {},
  staleMessage,
  rateLimitDetail,
  unknownErrorMessage,
  onResponse,
}) {
  submitButton.disabled = cancelButton.disabled = true;
  mutation.setSubmitting(submittingMessage);
  const notifyDetached = createDetachedNotifier(submitButton, pr);
  try {
    const res = await postForm(path, params, {
      staleStatuses: [400, 409],
      ...requestOptions,
    });
    if (res.reloaded) return;
    if (res.stale) {
      mutation.setStale(staleMessage);
      notifyDetached(staleMessage);
      return;
    }
    if (res.data?.result === "rate_limited") {
      syncGithubRetryAt(res.data.retryAt);
      const message = githubRateLimitMessage(res.data.retryAt, rateLimitDetail);
      mutation.setError(message, { recoverable: true });
      notifyDetached(message);
      return;
    }
    onResponse(res.data, notifyDetached);
  } catch {
    mutation.setError(unknownErrorMessage, { recoverable: false, showRefresh: true });
    notifyDetached(unknownErrorMessage);
  }
}
function confirmMerge(r) {
  const pr = r.repo + " #" + r.num;
  const cancel = button("btn", "Cancelar", () => $("detail").close(), "Cancelar");
  const submit = button(
    "btn primary",
    "Confirmar merge",
    async () => {
      const errors = {
        stale:
          "El PR, el veredicto o los permisos cambiaron. Actualizá el panel antes de continuar.",
        blocked:
          "GitHub bloqueó el merge. Revisá si hay conflictos, checks pendientes o aprobaciones requeridas.",
        unavailable: "No se pudo verificar el PR en GitHub. No se envió el merge.",
        refused: "GitHub rechazó el merge. Revisá las reglas de la rama y los permisos del worker.",
        unknown:
          "GitHub no confirmó el resultado. Revisá Integrados tras la próxima sincronización antes de volver a intentarlo.",
      };
      await submitPrModalAction({
        pr,
        submitButton: submit,
        cancelButton: cancel,
        mutation,
        submittingMessage: "Verificando el PR en GitHub…",
        path: "/dashboard/orchestrator-merge",
        params: { repo: r.repo, pr: r.num, sha: r.sha, confirm: r.base },
        requestOptions: { timeoutMs: 60000 },
        staleMessage: errors.stale,
        rateLimitDetail: "No se envió el merge.",
        unknownErrorMessage: errors.unknown,
        onResponse: (responseData, notifyDetached) => {
          const { result, commit } = responseData;
          if (result !== "merged") {
            if (result === "turn_busy") {
              const message =
                responseData.reason +
                " No se envió el merge. Actualizá el panel al terminar el turno.";
              mutation.setStale(message);
              notifyDetached(message);
              return;
            }
            const message = errors[result] || errors.unknown;
            mutation.setError(
              message,
              result === "unavailable"
                ? { recoverable: true }
                : { recoverable: false, showRefresh: true },
            );
            notifyDetached(message);
            return;
          }
          if (submit.isConnected) $("detail").close();
          Object.assign(r, {
            state: "MERGED",
            integrated: true,
            processing: undefined,
            reviewAction: undefined,
            canMerge: false,
            updated: new Date().toISOString(),
          });
          const idx = findCachedRowIndex(r);
          if (idx >= 0) data.rows.splice(idx, 1);
          if (typeof data.unmergedTotal === "number" && data.unmergedTotal > 0)
            data.unmergedTotal--;
          if (typeof data.rowsTotal === "number" && data.rowsTotal > 0) data.rowsTotal--;
          if (typeof data.integratedTotal === "number") data.integratedTotal++;
          display();
          void refresh();
          notice(pr + " integrado en develop · " + commit.slice(0, 7));
        },
      });
    },
    icon("merge"),
    "Confirmar merge",
  );
  const actions = div("dialog-actions flex", cancel, submit);
  const mutation = createModalMutation({
    actions,
    closeButton: cancel,
    submitButton: submit,
  });
  const retryAt = githubRestRetryAt();
  showDetail(
    "Mergear en develop",
    link(r.repo, r.num, pr + " · " + r.title, icon("external")),
    fields(
      ["Commit revisado", r.sha.slice(0, 7)],
      [reviewDisplay.model, feedbackStates[r[reviewDisplay.feedbackField]]],
      ["Destino", r.base],
    ),
    ...(retryAt > 0 ? [githubRestCallout(retryAt)] : []),
    el(
      "p",
      "",
      "Al confirmar, GitHub integrará este PR en develop con un commit de merge. Si cambió el commit revisado o hay controles pendientes, la operación se detendrá.",
    ),
    div("modal-footer", mutation.feedback, actions),
  );
}
function integrationPRFields(r, batch) {
  const batchId = batch?.id || r.batchId || r.originBatchId;
  let batchButton = null;
  if (batchId) {
    batchButton = button(
      "text-link",
      "Ver intento " + batchId.slice(0, 7),
      () => void batchDetail(batch || batchId),
      icon("layers"),
      "Intento " + batchId.slice(0, 7),
      icon("arrow"),
    );
    batchButton.setAttribute("aria-haspopup", "dialog");
  }
  const included = batch?.items?.length
    ? batch.items.length +
      " " +
      plural(batch.items.length, "PR", "PRs") +
      " (" +
      batch.items.map((x) => "#" + x.pr).join(", ") +
      ")"
    : "";
  return fields(
    ["Estado", badge(prState(r))],
    ["Tipo", "Integración del worker · Solo lectura"],
    ...(batchButton ? [["Integración asociada", batchButton]] : []),
    ...(included ? [["PRs incluidos", included]] : []),
    ...(batch?.review ? [["Criterio de integración", selection(batch.review)]] : []),
    ...(batch && !outsideWorker(r.repo) ? [["Veredicto de integración", verdictLabel(batch)]] : []),
    ...(r.modified ? [["Cambios", badge(["Modificado", "orange"])]] : []),
    ["Destino", r.base],
    ["SHA actual", r.sha.slice(0, 7)],
    ...(r.createdAt ? [["Abierto", date(r.createdAt)]] : []),
    ["Actualizado", date(r.updated)],
  );
}
function renderPRDetail(detail, options = {}) {
  const r = detail.pr;
  const batch = detail.batch;
  const item = itemFor(batch, r);
  const kind = eligibilityKind(r);
  const detailInfo = item?.classification ?? r.preliminary;
  const providerErrorOnly =
    r.eligibility?.status === "excluded" &&
    r.eligibility.reasons.length === 1 &&
    r.eligibility.reasons[0] === reviewDisplay.scopeError;
  const content = [
    ...(options.warning ? [options.warning] : []),
    link(r.repo, r.num, r.title, icon("external")),
    ...(r.processing ? [processingInfo(r)] : []),
    r.integration
      ? integrationPRFields(r, batch)
      : fields(
          ["Estado", badge(prState(r))],
          ...(r.conflict && r.draft ? [["Tipo", "Borrador"]] : []),
          ...(kind
            ? [
                [
                  "Elegibilidad",
                  badge(
                    providerErrorOnly
                      ? [reviewDisplay.errorBadge, "pink"]
                      : r.eligibility.status === "excluded"
                        ? ["Revisión manual", "orange"]
                        : ["En espera", "blue"],
                  ),
                ],
              ]
            : []),
          [
            r.preliminary ? "Clasificación preliminar" : "Clasificación del PR",
            classification(item),
          ],
          ...(detailInfo ? [["Criterio del PR", selection(detailInfo)]] : []),
          ["Revisor principal", modelLabel(batch, item)],
          ...(item?.primary
            ? [
                [
                  batch?.cloud ? "Revisión en la nube" : "Revisión por CLI",
                  cliDescription(item.primary),
                ],
              ]
            : []),
          ...(r[reviewDisplay.feedbackField]
            ? [[reviewDisplay.githubLabel, feedbackStates[r[reviewDisplay.feedbackField]]]]
            : []),
          ...(batch?.review ? [["Criterio de integración", selection(batch.review)]] : []),
          ...(!outsideWorker(r.repo) ? [["Veredicto de integración", verdictLabel(batch)]] : []),
          ["Revisión de GitHub", githubReview(r)],
          ...(r.modified ? [["Cambios", "Modificado"]] : []),
          ["Destino", r.base],
          ["SHA actual", r.sha.slice(0, 7)],
          ...(r.createdAt ? [["Abierto", date(r.createdAt)]] : []),
          ["Actualizado", date(r.updated)],
        ),
  ];
  const decision = detail.scopeDecision;
  if (decision && !r.integration) {
    const label =
      decision.verdict === "allow"
        ? "Admite revisión"
        : decision.verdict === "error"
          ? "Error del proveedor"
          : decision.verdict === "backoff" || decision.verdict === "unconfirmed"
            ? "Reintento automático pendiente"
            : decision.verdict === "uncertain"
              ? "Sin conclusión"
              : "Revisión manual";
    content.push(
      el("h3", "", "Última evaluación del alcance"),
      el(
        "p",
        "muted",
        decision.model +
          " · " +
          label +
          " · develop " +
          decision.base.slice(0, 7) +
          " · " +
          date(decision.updated),
      ),
      el("p", "", decision.reason),
    );
  }
  const canRetryScope =
    r.state === "OPEN" &&
    decision?.verdict !== "manual" &&
    decision?.verdict !== "allow" &&
    (decision?.verdict === "error" ||
      (r.eligibility?.status === "excluded" &&
        r.eligibility.reasons.includes(reviewDisplay.scopeError)));
  if (r.canRecheckLoop && !r.integration) content.push(retryScopeAction(r, true));
  if (canRetryScope && !r.integration) content.push(retryScopeAction(r));
  if (!r.integration && r.conflictFix) content.push(conflictAction(r));
  if (!r.integration && r.resolution) content.push(resolutionAction(r));
  if (!r.integration && canShowReviewAction(r)) content.push(reviewAction(r));
  if (!r.integration && outsideWorker(r.repo)) {
    if (r.reviewAction?.previous)
      content.push(
        el("p", "", "La solicitud anterior corresponde a otro commit. ", previousRequest(r)),
      );
    if (r.canMerge) content.push(mergeAction(r));
    if (r.state === "OPEN")
      content.push(
        el(
          "p",
          "",
          r.loopPR && !r.loopManual
            ? "Loops verifica la tarea de Stitch, la revisión del commit y el CI configurado antes de integrar en develop."
            : reviewDisplay.approval,
        ),
      );
  } else if (!r.batchId && !r.integration) {
    if (r.preliminary)
      content.push(
        el(
          "p",
          "",
          "Stitch estima la clasificación a partir de los archivos y cambios que informa GitHub. El worker la confirma al revisar el diff completo.",
        ),
      );
    if (r.base !== "develop") {
      content.push(el("p", "", "Stitch solo agrupa PRs que apuntan a develop."));
    } else if (r.draft) {
      content.push(el("p", "", "Stitch omite los borradores."));
    } else if (!data.batchRepos.includes(r.repo)) {
      content.push(el("p", "", "La integración automática está desactivada para este proyecto."));
    } else if (r.state !== "OPEN") {
      content.push(el("p", "", "Sin integración para este commit."));
    } else if (r.eligibility?.status === "excluded") {
      const blockers = el(
        "ul",
        "eligibility-blockers",
        ...r.eligibility.reasons.map((code) => el("li", "", exclusionDetail(code, r.eligibility))),
      );
      content.push(
        el(
          "p",
          "orange",
          "Este PR está excluido de la agrupación automática y requiere revisión manual en GitHub.",
        ),
        blockers,
        el(
          "p",
          "muted",
          r.eligibility.source === "preliminary"
            ? "Evaluación preliminar con datos de GitHub. Stitch no integrará este PR automáticamente."
            : "Confirmado por el worker para este SHA. Stitch no integrará este PR automáticamente.",
        ),
      );
    } else if (r.eligibility?.status === "waiting" || r.eligibility?.status === "eligible") {
      content.push(
        el(
          "p",
          "",
          "Sin integración para este commit. " + waitInfo(r.eligibility, r.preliminary).detail,
        ),
      );
    } else if (!r.processing || r.processing.status === "eligible") {
      content.push(el("p", "", "Sin integración para este commit. " + batchRule()));
    }
  }
  for (const entry of detail.history || []) {
    content.push(
      batchLink(
        entry,
        entry.id === r.batchId
          ? "Integración"
          : !matchesRevision(entry, r.sha)
            ? "Versión anterior"
            : "Intento anterior",
      ),
    );
  }
  showDetail(r.repo + " #" + r.num, ...content);
}
async function prDetail(r) {
  showDetail(
    r.repo + " #" + r.num,
    div("detail-loading flex", span("spinner"), span("", "Cargando detalle del PR…")),
  );
  $("detail-content").setAttribute("aria-busy", "true");
  await fetchDetail(
    "/dashboard/pr?" + new URLSearchParams({ repo: r.repo, num: String(r.num) }),
    (detail) => renderPRDetail(detail),
    () => {
      if (r.sha)
        renderPRDetail(
          {
            pr: r,
            batch: byBatch.get(r.batchId || r.originBatchId),
            history: [],
          },
          {
            warning: detailWarningCallout(
              "No se pudieron cargar los datos actualizados del PR, las decisiones de alcance ni el historial de integraciones. Se muestra el resumen guardado.",
              () => void prDetail(r),
            ),
          },
        );
      else
        showDetail(
          r.repo + " #" + r.num,
          detailWarningCallout("No se pudo cargar el detalle del PR.", () => void prDetail(r)),
          link(r.repo, r.num, "Ver #" + r.num + " en GitHub", icon("external")),
        );
    },
  );
}
async function releaseNotes(x, target) {
  abortReleaseNotes();
  const controller = new AbortController();
  releaseNotesController = controller;
  const ref = (path, title) => githubLink(x.repo, path, "", title);
  const commit = (sha) => ref("/commit/" + sha, sha.slice(0, 8));
  const pull = (n) => ref("/pull/" + n, "#" + n);
  try {
    const query = new URLSearchParams({ repo: x.repo, version: x.version });
    const response = await fetch("/dashboard/release-notes?" + query, {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    });
    if (controller.signal.aborted) return;
    if (response.status === 401) {
      const login = el("a", "text-link", "Iniciar sesión");
      login.href = "/dashboard/login";
      target.replaceChildren(el("p", "", "Volvé a iniciar sesión para ver las notas."), login);
      return;
    }
    if (response.status === 404) {
      target.replaceChildren(
        el("p", "", "Notas locales no disponibles."),
        ref("/compare/" + x.main + "..." + x.sha, "Ver los cambios en GitHub ↗"),
      );
      return;
    }
    if (!response.ok) throw Error();
    const notes = await response.json();
    if (controller.signal.aborted) return;
    target.replaceChildren(el("h3", "", "Cambios incluidos"), el("p", "", notes.stats));
    target.append(ref("/compare/" + x.main + "..." + x.sha, "Comparar los cambios en GitHub ↗"));
    const categories = new Map();
    for (const c of notes.changes) {
      if (!categories.has(c.section)) categories.set(c.section, el("ul"));
      const row = el("li", "", c.pr ? pull(c.pr) : commit(c.sha));
      if (c.batch) row.append(" mediante ", pull(c.batch));
      row.append(" · ", c.title);
      if (c.detail) row.append(el("p", "", c.detail));
      categories.get(c.section).append(row);
    }
    for (const [name, rows] of categories) target.append(el("h4", "", name), rows);
    const log = el("ul");
    for (const c of notes.commits) log.append(el("li", "", commit(c.sha), " · ", c.title));
    target.append(
      el(
        "details",
        "",
        el("summary", "", "Historial de commits (" + notes.commits.length + ")"),
        log,
      ),
    );
    const files = el("ul");
    for (const f of notes.files) {
      const path = (f.previous_filename ? f.previous_filename + " → " : "") + f.filename;
      files.append(el("li", "", path, span("muted", " · +" + f.additions + " / −" + f.deletions)));
    }
    target.append(
      el(
        "details",
        "",
        el(
          "summary",
          "",
          notes.capped ? "Primeros 300 archivos" : "Archivos (" + notes.files.length + ")",
        ),
        files,
      ),
    );
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") return;
    const retry = button(
      "text-link",
      "Reintentar cargar notas",
      () => {
        target.textContent = "Cargando cambios…";
        void releaseNotes(x, target);
      },
      "Reintentar",
    );
    target.replaceChildren(
      el("p", "", "No se pudieron cargar las notas locales."),
      div(
        "release-notes-actions",
        retry,
        ref("/compare/" + x.main + "..." + x.sha, "Ver los cambios en GitHub ↗"),
      ),
    );
  } finally {
    if (releaseNotesController === controller) releaseNotesController = null;
  }
}
function releaseState(state, reason) {
  if (reason?.code === "prepared") return ["CI verificado", "green"];
  return Object.hasOwn(releaseStates, state)
    ? releaseStates[state]
    : [state || "Desconocido", "muted"];
}
function editReleasePolicy(repo) {
  const current = data.releaseSettings[repo];
  const form = el("form", "dialog-form");
  form.method = "post";
  form.action = "/dashboard/release-settings";
  form.noValidate = true;
  const input = (name, type, value, attrs = {}) =>
    Object.assign(el("input"), { name, type, value, ...attrs });
  form.append(
    input("repo", "hidden", repo),
    input("confirm", "hidden", repo),
    input("revision", "hidden", current.revision),
    input("csrf", "hidden", data.csrf),
  );
  const mode = el("select");
  mode.name = "mode";
  for (const [value, text] of [
    ["scheduled", "Programada y manual"],
    ["manual", "Solo manual"],
  ]) {
    mode.append(Object.assign(el("option", "", text), { value }));
  }
  mode.value = current.scheduled ? "scheduled" : "manual";
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  const intPattern = /^(0|[1-9]\d*)$/;
  let lastValidTime = current.time;
  let lastValidDays = [...current.days];
  const time = input("time", "time", current.time, { required: true });
  const row = (title, node) => el("label", "policy-field", title, node);
  const timeRow = row("Hora de Buenos Aires", time);
  const days = el("fieldset", "policy-days", el("legend", "", "Días de publicación"));
  const picks = [];
  for (const d of [1, 2, 3, 4, 5, 6, 0]) {
    const box = input("", "checkbox", d, { checked: current.days.includes(d) });
    picks.push(box);
    days.append(
      el("label", "", box, span("", ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"][d])),
    );
  }
  const daysError = el("p", "policy-days-error");
  daysError.id = "policy-days-error";
  daysError.setAttribute("role", "alert");
  daysError.hidden = true;
  const daysGroup = div("policy-days-group", days, daysError);
  const selected = input("days", "hidden", current.days.join(","));
  const hint = el("p", "footer-hint");
  const setDaysError = (message) => {
    daysError.textContent = message;
    daysError.hidden = !message;
    if (message) {
      days.setAttribute("aria-invalid", "true");
      days.setAttribute("aria-describedby", daysError.id);
    } else {
      days.removeAttribute?.("aria-invalid");
      days.removeAttribute?.("aria-describedby");
    }
  };
  const selectedDays = () => picks.filter((box) => box.checked).map((box) => box.value);
  const update = () => {
    const manual = mode.value === "manual";
    let values = selectedDays();
    if (values.length) {
      lastValidDays = values.map(Number);
      setDaysError("");
    }
    if (timePattern.test(time.value)) lastValidTime = time.value;
    days.hidden = manual;
    daysGroup.hidden = manual;
    timeRow.hidden = manual;
    if (manual) {
      setDaysError("");
      time.removeAttribute?.("aria-invalid");
      if (!timePattern.test(time.value)) time.value = lastValidTime;
      if (!values.length) {
        for (const box of picks) box.checked = lastValidDays.includes(Number(box.value));
        values = selectedDays();
      }
    }
    selected.value = values.join(",");
    hint.textContent = manual
      ? "Las releases se inician solo de forma manual. La espera entre reintentos se duplica hasta 60 minutos. Los ajustes se aplican a nuevas solicitudes y reintentos manuales."
      : "La ventana dura una hora. La espera entre reintentos se duplica hasta 60 minutos. Los ajustes se aplican a nuevas solicitudes y reintentos manuales.";
  };
  days.onchange = update;
  update();
  const number = (key, min, max) =>
    input(key, "number", current[key], {
      min,
      max,
      step: 1,
      inputMode: "numeric",
      required: true,
    });
  const timeoutInput = number("timeoutMinutes", 15, 1440);
  const retriesInput = number("retries", 0, 10);
  const retryMinutesInput = number("retryMinutes", 1, 60);
  const numericFields = [
    [timeoutInput, 15, 1440, "Tiempo máximo debe ser un número entero entre 15 y 1440 minutos."],
    [retriesInput, 0, 10, "Reintentos debe ser un número entero entre 0 y 10."],
    [retryMinutesInput, 1, 60, "Espera inicial debe ser un número entero entre 1 y 60 minutos."],
  ];
  const cancel = Object.assign(el("button", "btn", "Cancelar"), {
    type: "button",
    onclick: () => $("detail").close(),
  });
  const save = Object.assign(el("button", "btn primary", "Guardar ajustes"), { type: "submit" });
  const actions = div("dialog-actions flex", cancel, save);
  const mutation = createModalMutation({ actions, closeButton: cancel, submitButton: save });
  form._modalMutation = mutation;
  const clearFieldError = (field) => {
    field.removeAttribute?.("aria-invalid");
    if (!mutation.isLocked()) mutation.setIdle("");
  };
  mode.onchange = () => {
    const hadTimeError = time.getAttribute?.("aria-invalid") === "true";
    update();
    if (hadTimeError) clearFieldError(time);
  };
  time.oninput = () => {
    if (timePattern.test(time.value)) lastValidTime = time.value;
    clearFieldError(time);
  };
  for (const [field] of numericFields) {
    field.oninput = () => clearFieldError(field);
  }
  form.append(
    selected,
    div(
      "dialog-body",
      div(
        "release-policy",
        div("policy-grid", row("Publicación", mode), timeRow),
        daysGroup,
        div(
          "policy-grid",
          row("Tiempo máximo (min)", timeoutInput),
          row("Reintentos", retriesInput),
          row("Espera inicial (min)", retryMinutesInput),
        ),
        hint,
      ),
    ),
    div("modal-footer", mutation.feedback, actions),
  );
  form.onsubmit = (event) => {
    event.preventDefault();
    if (mutation.isLocked()) return;
    time.removeAttribute?.("aria-invalid");
    for (const [field] of numericFields) field.removeAttribute?.("aria-invalid");
    if (mode.value !== "manual") {
      if (!selectedDays().length) {
        setDaysError("Elegí al menos un día.");
        mutation.setIdle("");
        picks[0].focus?.();
        return;
      }
      setDaysError("");
      if (!timePattern.test(time.value)) {
        time.setAttribute("aria-invalid", "true");
        mutation.setIdle("Elegí un horario válido en formato HH:MM.");
        time.focus?.();
        return;
      }
    }
    for (const [field, min, max, message] of numericFields) {
      const raw = String(field.value ?? "").trim();
      const value = Number(raw);
      if (!intPattern.test(raw) || value < min || value > max) {
        field.setAttribute("aria-invalid", "true");
        mutation.setIdle(message);
        field.focus?.();
        return;
      }
    }
    void submitMutation(form, save, "release-settings");
  };
  showDetail("Releases · " + repo, form);
}
function releaseDetail(x) {
  const branchName = "release/" + (x.sourceVersion ?? x.version);
  const hasBranch = !!x.sha || !!x.pr;
  const paused = stopped(x.repo);
  const content = [badge(releaseState(x.state, x.reason))];
  const cause = formatReleaseReason(x);
  const technicalDetail = formatReleaseTechnicalDetail(x);
  if (cause) {
    content.push(
      ["blocked", "failed"].includes(x.state)
        ? div(
            "callout " + (x.state === "failed" ? "pink" : "orange"),
            icon("info"),
            el("p", "", cause),
          )
        : el("p", "", cause),
    );
  }
  const links = div("detail-links flex");
  if (hasBranch) {
    links.append(branchLink(x.repo, branchName, "Rama " + branchName));
  }
  const ciHref =
    safeGitHubUrl(x.repo, x.ciUrl) ||
    (x.pr ? githubBase(x.repo) + "/pull/" + x.pr + "/checks" : "");
  if (ciHref) {
    links.append(externalLink(ciHref, "Ver checks en Actions", icon("external")));
  }
  if (links.childElementCount) content.push(links);
  const detailFields = [
    ["Versión", x.version],
    ["Inicio", date(x.start)],
    ["Ruta", "develop → main"],
    ["Rama", hasBranch ? branchLink(x.repo, branchName) : branchName],
    ["PR de release", x.pr ? link(x.repo, x.pr, "#" + x.pr, icon("external")) : "Sin crear"],
  ];
  if (x.blocker)
    detailFields.push([
      "PR que bloquea",
      link(x.repo, x.blocker, "#" + x.blocker, icon("external")),
    ]);
  if (x.refreshed) detailFields.push(["Actualizaciones", String(x.refreshed)]);
  if (x.onlyPR) detailFields.push(["Modo", "Verificar sin publicar"]);
  if (x.retryAt)
    detailFields.push(["Próximo intento", paused ? "En pausa" : date(x.retryAt) + " ART"]);
  if (x.failures) detailFields.push(["Fallos consecutivos", String(x.failures)]);
  if (x.lastError) detailFields.push(["Último error", x.lastError]);
  if (technicalDetail) detailFields.push(["Detalle técnico", technicalDetail]);
  content.push(fields(...detailFields));
  let notes = null;
  if (x.pr && x.main && x.sha) {
    notes = div("release-notes", "Cargando cambios…");
    notes.setAttribute("aria-live", "polite");
    content.push(notes);
  }
  if (["failed", "blocked"].includes(x.state)) {
    const latest = latestReleaseFor(x.repo);
    const isLatest = isLatestRelease(x, latest);
    const closeBtn = Object.assign(el("button", "btn", "Cerrar"), { type: "button" });
    closeBtn.onclick = () => $("detail").close();
    if (!latest || !isLatest) {
      const actions = [closeBtn];
      if (latest) {
        const latestBtn = Object.assign(el("button", "btn primary", "Ver última release"), {
          type: "button",
        });
        latestBtn.onclick = () => releaseDetail(latest);
        actions.push(latestBtn);
      }
      content.push(
        div(
          "modal-footer",
          div("dialog-actions flex", ...actions),
          el("p", "footer-hint", releaseRetryBlockReason(x, latest)),
        ),
      );
    } else {
      const publishEnabled = data.publish.includes(x.repo);
      const busy = isReleaseBusy(latest);
      const disabled = !publishEnabled || paused || busy;
      const interrupted = isUnretryableCreationInterrupted(latest);
      const retryCopy = interrupted ? null : releaseRetryCopy(x, x.repo);
      const title = !publishEnabled
        ? "Releases no habilitadas"
        : paused
          ? "Proyecto en pausa"
          : busy
            ? "Ya hay una release en curso"
            : "";
      const hint = !publishEnabled
        ? "Las releases no están habilitadas para este proyecto."
        : paused
          ? interrupted
            ? "El proyecto está en pausa. Reanudalo para crear una nueva release."
            : "El proyecto está en pausa. Reanudalo para reintentar la release."
          : busy
            ? releaseBusyMessage(x.repo, true)
            : interrupted
              ? "Inspeccioná la rama en GitHub antes de iniciar una nueva release desde develop."
              : retryCopy.help;
      const actionBtn = Object.assign(
        el("button", "btn primary", interrupted ? "Nueva release…" : retryCopy.actionLabel + "…"),
        {
          type: "button",
          disabled,
        },
      );
      if (title) actionBtn.title = title;
      actionBtn.onclick = () => {
        detailReturnFocus = null;
        if ($("detail").open) $("detail").close();
        if (interrupted) openReleaseModal(x.repo);
        else openReleaseModal(x.repo, x);
      };
      content.push(
        div(
          "modal-footer",
          div("dialog-actions flex", closeBtn, actionBtn),
          el("p", "footer-hint" + (disabled ? " orange" : ""), hint),
        ),
      );
    }
  }
  showDetail(x.repo, ...content);
  if (notes) void releaseNotes(x, notes);
}
function deploymentState(entry) {
  const states = {
    done: ["Desplegado", "green"],
    running: ["En curso", "blue"],
    building: ["En curso", "blue"],
    pending: ["Pendiente", "orange"],
    queued: ["En cola", "orange"],
    error: ["Fallido", "pink"],
    failed: ["Fallido", "pink"],
    canceled: ["Cancelado", "muted"],
    cancelled: ["Cancelado", "muted"],
    empty: ["Sin despliegues", "muted"],
  };
  return states[entry?.status] ?? ["Sin datos", "muted"];
}
function deploymentCard(repo, entry) {
  const status = deploymentState(entry);
  const mode = !entry
    ? "Despliegue en Dokploy"
    : entry.automatic
      ? "Despliegue automático"
      : "Despliegue manual";
  const badges = div("release-badges flex", badge(status));
  if (entry?.staleSince) badges.append(span("badge orange stale-tag", "Sin actualizar"));
  const path = div("deployment-path flex", span("deployment-pipeline", "Dokploy"));
  const meta = div("deployment-meta flex", path);
  if (entry) {
    if (entry.branch) {
      const branch = branchLink(repo, entry.branch);
      branch.className = "deployment-branch flex";
      branch.title = "Abrir rama " + entry.branch + " en GitHub";
      path.append(branch);
    }
    if (entry.at) {
      const stamp = el("time", "", date(entry.at) + " ART");
      stamp.dateTime = new Date(entry.at).toISOString();
      stamp.title = "Inicio del último despliegue en Dokploy";
      meta.append(stamp);
    }
  } else {
    path.append(span("deployment-empty", "Sin estado reciente de Dokploy"));
    const repoLink = externalLink(githubBase(repo), "GitHub", icon("external"));
    repoLink.className = "deployment-link flex";
    repoLink.setAttribute("aria-label", "Abrir " + repo + " en GitHub");
    const retry = button(
      "deployment-refresh flex",
      "Actualizar estado de " + repo,
      () => refresh({ manual: true }),
      icon("refresh"),
      "Actualizar",
    );
    retry.type = "button";
    meta.append(div("deployment-actions flex", repoLink, retry));
  }
  const card = div(
    "release-project deployment-card",
    div("release-row flex", project(repo, span("", mode)), badges),
    meta,
  );
  if (entry?.staleSince) {
    const note = el(
      "time",
      "deployment-note",
      "Última consulta · " + date(entry.staleSince) + " ART",
    );
    note.dateTime = new Date(entry.staleSince).toISOString();
    note.title = "Última consulta exitosa a Dokploy";
    card.append(note);
  }
  return card;
}
function releaseRow(repo, x, showPause = false) {
  const enabled = data.publish.includes(repo);
  const status = x
    ? releaseState(x.state, x.reason)
    : enabled
      ? [data.releaseSettings?.[repo]?.scheduled === false ? "Solo manual" : "Programada", "purple"]
      : ["No habilitada", "muted"];
  const subtitle = x
    ? x.version + " · " + ago(x.start)
    : enabled
      ? "Sin publicaciones todavía"
      : "Releases desactivadas";
  const row = x
    ? button("release-row flex", repo + " " + x.version + " · " + status[0], () => releaseDetail(x))
    : div("release-row flex");
  const badges = div("release-badges flex", badge(status));
  if (showPause && stopped(repo)) badges.append(span("badge orange pause-tag", "En pausa"));
  row.append(project(repo, span("", subtitle)), badges);
  if (x) {
    row.setAttribute("aria-haspopup", "dialog");
    row.append(icon("next"));
    row.title = date(x.start) + " · Buenos Aires";
  }
  return row;
}
function nextScheduledRelease(repos) {
  const scheduled = repos
    .filter((repo) => !stopped(repo))
    .map((repo) => ({ repo, nextAt: data.releaseSettings?.[repo]?.nextAt }))
    .filter((item) => item.nextAt)
    .sort((a, b) => a.nextAt - b.nextAt);
  const next = scheduled[0]?.nextAt;
  const nextRepos = next
    ? scheduled.filter((item) => item.nextAt === next).map((item) => item.repo)
    : [];
  return { next, nextRepos };
}
function renderOverviewSchedule(repos) {
  const strip = $("overview-schedule");
  if (!strip) return;
  if (!overview() || !repos.length) {
    strip.hidden = true;
    return;
  }
  const { next, nextRepos } = nextScheduledRelease(repos);
  const publishable = repos.filter((repo) => data.publish.includes(repo));
  let text = "Sin horario";
  if (next) {
    const dayLabel = new Intl.DateTimeFormat("es-AR", {
      timeZone,
      weekday: "short",
      day: "numeric",
      month: "short",
    }).format(new Date(next));
    const repoSummary =
      nextRepos.length > 1
        ? nextRepos[0] + " y " + (nextRepos.length - 1) + " más"
        : (nextRepos[0] ?? "");
    text = [timeOfDay(next) + " ART", dayLabel, repoSummary].filter(Boolean).join(" · ");
  } else if (publishable.length && publishable.every((repo) => stopped(repo))) {
    text = "En pausa";
  }
  $("overview-next-release").textContent = text;
  strip.hidden = false;
}
function showReleases(repos) {
  const history = location.hash === "#releases";
  const recent = data.releases.filter(selectedRepo);
  const { next, nextRepos } = nextScheduledRelease(repos);
  if ($("next-release")) {
    $("next-release").textContent = next ? timeOfDay(next) + " ART" : "Sin horario";
    $("next-release-day").textContent = next
      ? new Intl.DateTimeFormat("es-AR", {
          timeZone,
          weekday: "long",
          day: "numeric",
          month: "short",
        }).format(new Date(next))
      : "Buenos Aires";
    if ($("next-release-repo")) {
      const summary =
        nextRepos.length > 1
          ? nextRepos[0] + " y " + (nextRepos.length - 1) + " más"
          : (nextRepos[0] ?? "");
      $("next-release-repo").textContent = summary;
      $("next-release-repo").hidden = !summary;
    }
  }
  $("publication").classList.toggle(
    "unscheduled",
    !repos.some((repo) => data.publish.includes(repo)),
  );
  const direct = (repo) =>
    !data.publish.includes(repo) && Object.hasOwn(data.deployments ?? {}, repo);
  const onlyDirect = repos.length > 0 && repos.every(direct);
  const hideHistory = !history || (onlyDirect && !recent.length);
  $("all-releases").hidden = history || (onlyDirect && !recent.length);
  $("history").hidden = hideHistory;
  $("release-heading").textContent = onlyDirect
    ? "Último despliegue"
    : history
      ? "Última release por proyecto"
      : "Releases";
  $("projects").replaceChildren(
    ...repos.map((repo) => {
      if (direct(repo)) return deploymentCard(repo, data.deployments[repo]);
      const latest = recent.find((x) => x.repo === repo);
      const row = releaseRow(repo, latest, true);
      const cfg = data.releaseSettings?.[repo];
      if (!cfg) return row;
      const paused = stopped(repo);
      if (latest?.retryAt && !paused) {
        const retry = button(
          "policy-edit policy-retry flex",
          "Ver detalle del reintento de " + repo,
          () => releaseDetail(latest),
          icon("clock"),
          span("", "Reintento · " + date(latest.retryAt)),
        );
        retry.setAttribute("aria-haspopup", "dialog");
        const settings = button(
          "policy-settings flex",
          "Configurar releases de " + repo,
          () => editReleasePolicy(repo),
          icon("filters"),
        );
        settings.setAttribute("aria-haspopup", "dialog");
        return div("release-project", row, div("policy-footer flex", retry, settings));
      }
      const when = paused
        ? "En pausa"
        : cfg.nextAt
          ? "Próxima · " + date(cfg.nextAt)
          : "Solo manual";
      const edit = button(
        "policy-edit flex",
        "Configurar releases de " + repo,
        () => editReleasePolicy(repo),
        icon("clock"),
        span("", when),
        icon("filters"),
      );
      edit.setAttribute("aria-haspopup", "dialog");
      return div("release-project", row, edit);
    }),
  );
  if (!repos.length) $("projects").append(div("empty", "No hay proyectos habilitados."));
  if (!hideHistory) {
    $("deploys").replaceChildren(
      ...(recent.length
        ? recent.map((x) => releaseRow(x.repo, x, false))
        : [div("empty", "No hay releases registradas.")]),
    );
  }
}
function restoreReleaseTarget(requested) {
  // Setting a missing option clears the selection. A new target always needs explicit confirmation.
  $("target").value = requested;
  confirmRepo();
}
const ACTIVE_RELEASE_STATES = ["queued", "checking", "merging", "creating", "monitoring"];
function latestReleaseFor(repo) {
  return data.releases?.find((r) => r.repo === repo) || null;
}
function isReleaseBusy(release) {
  return Boolean(release && ACTIVE_RELEASE_STATES.includes(release.state));
}
function releaseBusyMessage(repo, withPeriod = true) {
  return "Ya hay una release en curso para " + repo + (withPeriod ? "." : "");
}
function hasReleaseTargetOptions(target = $("target")) {
  if (!target) return false;
  if (target.options) return target.options.length > 0;
  return Boolean(target.children?.length);
}
function confirmRepo() {
  const target = $("target");
  const repo = target.value;
  const latest = repo ? latestReleaseFor(repo) : null;
  const busy = isReleaseBusy(latest);
  $("confirmRepo").value = repo;
  if (!repo) {
    $("warning").textContent = hasReleaseTargetOptions(target)
      ? "Elegí un proyecto habilitado para crear una release."
      : "No hay proyectos habilitados para crear una release.";
  } else {
    $("warning").textContent = busy
      ? releaseBusyMessage(repo, false)
      : "Publicar en producción · " + repo;
  }
  $("submit").disabled = busy || !repo;
  if (typeof syncReleaseModal === "function") syncReleaseModal(repo, busy, latest);
}
const stopped = (repo) => data.stopped?.includes("*") || data.stopped?.includes(repo);
function onboardingInfo(entry) {
  if (entry && typeof entry === "object") {
    if (entry.status === "ok") {
      return {
        content: formatOnboarding(entry),
        error: !entry.routinesReady || entry.policyDelivery !== "sent",
      };
    }
    if (entry.status === "error") {
      return { content: formatOnboarding(entry), error: true };
    }
    return { content: String(entry.message ?? ""), error: !!entry.error };
  }
  const message = String(entry ?? "");
  const ok =
    (message.startsWith("Integración automática activa · ") ||
      message.startsWith("Lotes activos · ")) &&
    message.endsWith(" · Stitch informado");
  return { content: formatOnboarding(entry), error: !!message && !ok };
}
function onboardingEntries() {
  return Object.entries(data.onboarding || {}).map(([repo, entry]) => [
    repo,
    onboardingInfo(entry),
  ]);
}
const hasOnboardingAlert = () => onboardingEntries().some(([, info]) => info.error);
function syncFormRevision(form, revision) {
  const value = String(revision ?? 0);
  for (const input of form.querySelectorAll?.('input[name="revision"]') ?? []) input.value = value;
  const named = form.elements?.revision;
  if (named && "value" in named) named.value = value;
  if (form._revisionInput && "value" in form._revisionInput) form._revisionInput.value = value;
}
function workerForm(className, action = "/dashboard/worker") {
  const form = el("form", className);
  form.method = "post";
  form.action = action;
  for (const [name, value] of [
    ["csrf", data.csrf],
    ["revision", data.quota?.revision ?? 0],
  ]) {
    const input = Object.assign(el("input"), { type: "hidden", name, value });
    if (name === "revision") form._revisionInput = input;
    form.append(input);
  }
  return form;
}
function pauseControls() {
  const form = workerForm("pause-controls");
  const action = Object.assign(el("input"), { type: "hidden", name: "action" });
  const limitInput = data.quota
    ? Object.assign(el("input"), {
        type: "hidden",
        name: "limit",
        value: data.quota.limit,
        disabled: true,
      })
    : null;
  const actions = div("pause-feedback-actions flex");
  const actionButtons = [];
  const closeConfirmations = () => {
    for (const box of form.querySelectorAll(".pause-confirm")) box.hidden = true;
    for (const btn of form.querySelectorAll(".pause-trigger")) btn.hidden = false;
  };
  const mutation = createModalMutation({
    actions,
    onLock: () => {
      closeConfirmations();
      for (const btn of actionButtons) btn.disabled = true;
    },
  });
  form._modalMutation = mutation;
  form.append(action);
  if (limitInput) form.append(limitInput);
  form.append(mutation.feedback, actions);
  const appendRow = ({
    title,
    paused,
    disabled,
    global = false,
    summary,
    submitProps,
    resumeTitle,
  }) => {
    const row = div(global ? "pause-item pause-global" : "pause-item");
    const labelWrap = div("pause-scope flex", span("pause-title", title));
    if (paused) labelWrap.append(span("pause-badge", "En pausa"));
    const header = div("pause-row flex", labelWrap);
    if (paused) {
      const resume = Object.assign(el("button", "btn resume", "Reanudar"), {
        type: "submit",
        disabled,
      });
      submitProps(resume, "resume");
      if (disabled && resumeTitle) resume.title = resumeTitle;
      resume.setAttribute("aria-label", "Reanudar " + title);
      actionButtons.push(resume);
      header.append(resume);
      row.append(header);
    } else {
      const trigger = Object.assign(el("button", "btn pause-trigger", "Pausar"), {
        type: "button",
        disabled,
      });
      trigger.setAttribute("aria-label", "Pausar " + title);
      const cancel = Object.assign(el("button", "btn", "Cancelar"), { type: "button" });
      const confirm = Object.assign(el("button", "btn warn", "Confirmar pausa"), {
        type: "submit",
      });
      actionButtons.push(trigger, cancel, confirm);
      submitProps(confirm, "pause");
      confirm.setAttribute("aria-label", "Confirmar pausa de " + title);
      const confirmBox = div(
        "pause-confirm",
        el("p", "", summary),
        div("pause-confirm-actions flex", cancel, confirm),
      );
      confirmBox.hidden = true;
      trigger.onclick = () => {
        closeConfirmations();
        trigger.hidden = true;
        confirmBox.hidden = false;
        cancel.focus();
      };
      cancel.onclick = () => {
        confirmBox.hidden = true;
        trigger.hidden = false;
        trigger.focus();
      };
      header.append(trigger);
      row.append(header, confirmBox);
    }
    form.append(row);
  };
  const appendRepoRow = (repo) => {
    const paused = data.stopped.includes(repo);
    const loopOnly = repo !== "*" && outsideWorker(repo);
    const title = repo === "*" ? "Orquestador completo" : repo + (loopOnly ? " · Loops y PRs" : "");
    const summary =
      repo === "*"
        ? "¿Pausar todo el orquestador? Se detendrán sincronización, revisiones, merges, releases y avisos a Stitch."
        : loopOnly
          ? "¿Pausar " +
            title +
            "? Se detendrán la sincronización, las tareas de Stitch Loop, las revisiones y los merges de este proyecto."
          : "¿Pausar " +
            repo +
            "? Se detendrán sincronización, revisiones, merges y releases de este proyecto.";
    appendRow({
      title,
      paused,
      disabled: repo !== "*" && stopped("*"),
      global: repo === "*",
      summary,
      submitProps: (btn) => {
        btn.name = "scope";
        btn.value = repo;
      },
    });
  };
  appendRepoRow("*");
  if (data.quota) {
    appendRow({
      title: "Revisiones de PRs",
      paused: Boolean(data.quota.paused),
      disabled: stopped("*"),
      summary:
        "¿Pausar las revisiones de PRs? Las integraciones en curso, la sincronización y las releases continúan.",
      resumeTitle: "Primero reanudá el orquestador",
      submitProps: (btn, mode) => {
        btn.dataset.action = mode;
      },
    });
  }
  for (const repo of data.prRepos) appendRepoRow(repo);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (mutation.isLocked()) return;
    const submitter = event.submitter;
    if (!submitter) return;
    if (submitter.dataset.action === "pause" || submitter.dataset.action === "resume") {
      action.value = submitter.dataset.action;
      if (limitInput) limitInput.disabled = action.value !== "resume";
    } else if (submitter.value) {
      action.value = data.stopped.includes(submitter.value) ? "start" : "stop";
      if (limitInput) limitInput.disabled = true;
    } else return;
    void submitMutation(form, submitter, "worker");
  };
  return form;
}
function settingsGroup(label, summary, ...content) {
  return el(
    "details",
    "settings-group",
    el("summary", "flex", span("", label), span("muted", summary), icon("down")),
    ...content,
  );
}
function normalizeNonNegativeInt(value) {
  const text = String(value ?? "");
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, "") : text;
}
function normalizeNumericInput(input) {
  if (input?.type !== "number") return;
  const raw = String(input.value ?? "");
  const normalized = normalizeNonNegativeInt(raw);
  if (normalized !== raw) input.value = normalized;
}
function normalizeNumericInputs(form) {
  const fromQuery = form.querySelectorAll?.('input[type="number"]') ?? [];
  const fromElements =
    form.elements && typeof form.elements[Symbol.iterator] === "function"
      ? [...form.elements]
      : Object.values(form.elements || {});
  for (const control of new Set([...fromQuery, ...fromElements])) {
    normalizeNumericInput(control);
  }
}
function firstInvalidControl(form) {
  const match = form.querySelector?.("input:invalid, select:invalid, textarea:invalid");
  if (match?.validity && !match.validity.valid) return match;
  const controls =
    form.elements && typeof form.elements[Symbol.iterator] === "function"
      ? form.elements
      : Object.values(form.elements || {});
  for (const control of controls) {
    if (control?.validity && !control.validity.valid) return control;
  }
  return null;
}
function expandInvalidSettingsGroups(control) {
  let details =
    typeof control.closest === "function" ? control.closest("details.settings-group") : null;
  if (details) {
    while (details) {
      details.open = true;
      details = details.parentElement?.closest?.("details.settings-group") || null;
    }
    return;
  }
  let cur = control._parent || null;
  while (cur) {
    if (
      cur.tagName === "DETAILS" &&
      (cur.classList?.contains?.("settings-group") ||
        String(cur.className || "")
          .split(/\s+/)
          .includes("settings-group"))
    ) {
      cur.open = true;
    }
    cur = cur._parent || null;
  }
}
function reviewControls(...intro) {
  const { limit, caps, counts, used, ranges, activeRepos } = data.quota;
  const loops = data.loopCapacity;
  const form = workerForm("review-controls", "/dashboard/worker" + location.hash);
  form.noValidate = true;
  const formBody = div("dialog-body", ...intro);
  const setting = (name, title, unit, detail) => {
    const [min, max] = name === "loopCredit" ? [0, 9999] : ranges[name] || [1, 20];
    const value =
      name === "loopCredit"
        ? loops.credit.limit
        : name === "loopLimit"
          ? loops.limit
          : data.quota[name];
    const input =
      name === "batchSize" || name === "parallelBatches"
        ? el("select")
        : Object.assign(el("input"), { type: "number", min, max, step: 1, inputMode: "numeric" });
    if (input.tagName === "SELECT")
      for (let i = min; i <= max; i++) input.add(new Option(String(i), String(i)));
    Object.assign(input, { name, value, required: true });
    if (input.type === "number") input.onblur = () => normalizeNumericInput(input);
    input.setAttribute("aria-label", title);
    const description = el("small", "", detail);
    description.id = "hint-" + name;
    input.setAttribute("aria-describedby", description.id);
    return el(
      "label",
      "setting",
      span("", title),
      div("setting-value flex", input, ...(unit ? [span("", unit)] : [])),
      description,
    );
  };
  const capacity = div("settings-grid");
  if (loops) {
    form.append(
      Object.assign(el("input"), { type: "hidden", name: "loopRevision", value: loops.revision }),
    );
    capacity.append(
      setting(
        "loopLimit",
        "Tareas simultáneas de Stitch",
        "",
        loops.active + " en curso · " + loops.pending + " en cola",
      ),
    );
  }
  capacity.append(
    setting(
      "parallelBatches",
      "Integraciones simultáneas",
      "",
      (data.quota.usedTurns ?? activeRepos.length) + " en curso · 1 integración por proyecto",
    ),
    setting("batchSize", "Máximo de PRs por integración", "", "Solo PRs compatibles"),
  );
  const capacityNote = el("p", "settings-note");
  capacityNote.setAttribute("aria-live", "polite");
  formBody.append(
    el("h3", "settings-heading flex", icon("layers"), "Capacidad"),
    capacity,
    capacityNote,
  );
  const projects = Object.entries(loops?.automation ?? {});
  if (loops?.credit || projects.length) {
    const credit = loops.credit;
    const modes = settingsGroup(
      "Automatización de Loops",
      span("", projects.length + " proyectos"),
      el("p", "settings-note", reviewDisplay.settings),
    );
    if (credit) {
      modes.append(
        setting(
          "loopCredit",
          "Consultas por API en 24 h",
          "",
          credit.used +
            " usadas · " +
            credit.remaining +
            " disponibles" +
            (credit.nextAt ? " · Próxima a partir de " + date(credit.nextAt) : ""),
        ),
      );
      const { selection = 0, review = 0, scope = 0, repair = 0, escalation = 0 } = credit.purposes;
      modes.append(
        el(
          "p",
          "settings-note",
          "Selección " +
            selection +
            " · Revisión " +
            review +
            " · Alcance " +
            scope +
            " · Corrección " +
            repair +
            " · Segunda opinión " +
            escalation +
            " · Errores HTTP " +
            credit.errors +
            " · Sin confirmar " +
            credit.unconfirmed,
        ),
      );
    }
    for (const [repo, mode] of projects) {
      const name = span("", repo);
      if (mode.reviewRoutine)
        name.append(
          el(
            "small",
            "muted",
            providerSummary(data.projectSettings?.find((p) => p.repo === repo)?.routine),
          ),
        );
      else if (!mode[reviewDisplay.assessmentField])
        name.append(el("small", "muted", reviewDisplay.unavailable));
      modes.append(
        div("loop-mode", name, span("muted", (credit?.counts?.[repo] ?? 0) + " consultas")),
      );
    }
    formBody.append(modes);
  }
  formBody.append(
    el("h3", "settings-heading flex", icon("clock"), "Tiempos de espera"),
    div(
      "settings-grid",
      setting("busySeconds", "Con trabajo", "s", "Entre ciclos del worker"),
      setting("idleSeconds", "En reposo", "s", "Entre búsquedas"),
      setting("singleMinutes", "PR individual", "min", "Desde su creación · 0 sin espera"),
    ),
  );
  const quota = settingsGroup(
    "Cupo de revisiones",
    limit ? used + " de " + limit + " en 24 h" : used + " en 24 h · Sin límite diario",
    div("limit-heading", span("", "Proyecto"), span("", "Usadas"), span("", "Límite")),
  );
  const row = (label, name, value, count, required) => {
    const input = Object.assign(el("input"), {
      type: "number",
      name,
      value,
      required,
      min: 0,
      max: 9999,
      step: 1,
      inputMode: "numeric",
      placeholder: "Auto",
    });
    input.onblur = () => normalizeNumericInput(input);
    input.setAttribute("aria-label", label);
    quota.append(el("label", "", span("", label), span("muted", String(count)), input));
    return input;
  };
  const global = row("Límite global", "limit", limit, used, true);
  for (const [repo, count] of Object.entries(counts))
    row(repo, "cap." + repo, caps[repo] ?? "", count, false);
  const hint = el("p", "limit-hint");
  hint.setAttribute("aria-live", "polite");
  const calculate = () => {
    const { busySeconds, idleSeconds, loopLimit } = form.elements;
    const waiting =
      loops && loopLimit.validity.valid ? loops.active - loopLimit.valueAsNumber + 1 : 0;
    const note =
      waiting > 0
        ? "Con este límite, la cola local espera a que " +
          (waiting === 1 ? "termine una tarea" : "terminen " + waiting + " tareas") +
          " de Stitch."
        : loops
          ? "El límite de Stitch regula los inicios automáticos y manuales."
          : "";
    capacityNote.textContent = (note ? note + " " : "") + reviewDisplay.parallel;
    idleSeconds.setCustomValidity(
      idleSeconds.valueAsNumber < busySeconds.valueAsNumber
        ? "La espera en reposo debe ser igual o mayor que la espera con trabajo."
        : "",
    );
    const left = global.valueAsNumber - used;
    hint.classList.toggle("orange", global.valueAsNumber !== 0 && !(left > 0));
    hint.textContent = !global.validity.valid
      ? "Elegí un límite entero entre 0 y 9999."
      : global.valueAsNumber === 0
        ? "Sin límite diario local de integraciones. Se mantienen los turnos y las pausas."
        : left > 0
          ? "Cupo global disponible al guardar · " + left
          : "Cupo agotado. Para revisar ahora, subí el límite a " + (used + 1) + " o más.";
  };
  formBody.append(quota);
  form.append(formBody);
  form.oninput = calculate;
  calculate();
  quota.append(
    hint,
    el(
      "p",
      "settings-note",
      "Global en 0 quita el límite diario de integraciones. En cada proyecto, 0 pausa las revisiones y Auto usa la capacidad global. Las consultas por API conservan su propio límite.",
    ),
  );
  const submit = Object.assign(el("button", "btn primary", "Guardar cambios"), {
    type: "submit",
    name: "action",
    value: "save",
  });
  const actions = div("dialog-actions flex", submit);
  const mutation = createModalMutation({
    actions,
    submitButton: submit,
  });
  form._modalMutation = mutation;
  form.append(div("modal-footer", mutation.feedback, actions));
  form.onsubmit = (event) => {
    event.preventDefault();
    if (mutation.isLocked()) return;
    normalizeNumericInputs(form);
    if (typeof form.checkValidity === "function" && !form.checkValidity()) {
      const invalid = firstInvalidControl(form);
      if (invalid) {
        expandInvalidSettingsGroups(invalid);
        invalid.focus?.();
        invalid.reportValidity?.();
      } else {
        form.reportValidity?.();
      }
      return;
    }
    const submitter = event.submitter || form.querySelector('button[type="submit"]:not(:disabled)');
    if (!submitter) return;
    void submitMutation(form, submitter, "worker");
  };
  return form;
}
function syncDetail(repo) {
  const entry = (data.sync || []).find((s) => s.repo === repo);
  const stamp = entry?.stamp || data.stamps.find((s) => s.repo === repo)?.stamp;
  if (stopped(repo) || entry?.state === "paused") return "En pausa · " + date(stamp);
  if (entry?.state === "error") {
    return (
      "Error: " + (entry.error || "Error de sincronización") + (stamp ? " · " + date(stamp) : "")
    );
  }
  return date(stamp);
}
function syncStatusList() {
  const syncByRepo = new Map((data.sync || []).map((s) => [s.repo, s]));
  return div(
    "sync-list",
    ...(data.prRepos || data.repos).map((repo) => {
      const entry = syncByRepo.get(repo);
      const fetchedStamp = data.stamps.find((s) => s.repo === repo)?.stamp;
      let color = "muted",
        detail = "Sin registro",
        title = "Sin registro";
      if (stopped(repo) || entry?.state === "paused") {
        const stamp = entry?.stamp || fetchedStamp;
        color = "orange";
        detail = stamp ? "En pausa · " + ago(stamp) : "En pausa";
        title = stamp
          ? "En pausa · Última sincronización · " + date(stamp) + " · Buenos Aires"
          : "En pausa";
      } else if (entry?.state === "error") {
        const reason = entry.error || "Error de sincronización";
        color = "pink";
        detail = "Error: " + reason + (entry.stamp ? " · " + ago(entry.stamp) : "");
        title = (entry.stamp ? date(entry.stamp) + " · Buenos Aires · " : "") + reason;
      } else {
        const stamp = entry?.stamp || fetchedStamp;
        if (stamp) {
          color = "green";
          detail = "Sincronizado " + ago(stamp);
          title = date(stamp) + " · Buenos Aires";
        }
      }
      const item = div(
        "sync-item flex " + color,
        span("dot"),
        el("strong", "", repo),
        span("sync-detail", detail),
      );
      item.title = title;
      return item;
    }),
  );
}
const dependabotStates = {
  sync: ["Sincronizando", "blue"],
  review: ["En revisión", "blue"],
  waiting: ["Esperando CI", "purple"],
  diagnosing: ["Diagnosticando", "purple"],
  repair: ["Reparando", "orange"],
  unresolved: ["Sin resolver", "orange"],
  blocked: ["Bloqueado", "pink"],
  closed: ["Cerrado", "muted"],
  merged: ["Integrado", "green"],
};
function dependabotBranchLabel(branch) {
  if (typeof branch !== "string" || !branch) return "";
  const parts = branch
    .replace(/^dependabot\//, "")
    .split("/")
    .filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join("/") : parts[0] || branch;
}
function dependabotSection(expand = false) {
  const dep = data.dependabot || { active: [], recent: [], deferredRepos: [] };
  const activeRows = Array.isArray(dep.active) ? dep.active : [];
  const recentRows = Array.isArray(dep.recent) ? dep.recent : [];
  const deferredRepos = Array.isArray(dep.deferredRepos) ? dep.deferredRepos : [];
  const attentionRows = recentRows.filter(
    (r) => r.status === "blocked" || r.status === "unresolved",
  );
  const otherRecentRows = recentRows.filter(
    (r) => r.status !== "blocked" && r.status !== "unresolved",
  );
  const summaryParts = [];
  if (activeRows.length) {
    summaryParts.push(activeRows.length + " " + plural(activeRows.length, "activo", "activos"));
  }
  if (deferredRepos.length) {
    summaryParts.push(
      deferredRepos.length +
        " " +
        plural(deferredRepos.length, "proyecto diferido", "proyectos diferidos"),
    );
  }
  if (attentionRows.length) {
    summaryParts.push(
      attentionRows.length +
        " " +
        plural(attentionRows.length, "requiere atención", "requieren atención"),
    );
  }
  if (!summaryParts.length) {
    summaryParts.push(
      recentRows.length
        ? recentRows.length + " " + plural(recentRows.length, "reciente", "recientes")
        : "Sin actividad",
    );
  }
  const renderRow = (row) => {
    const [label, tone] = dependabotStates[row.status] || [row.status || "Desconocido", "muted"];
    const badges = [span("dependabot-badge " + tone, label)];
    if (row.busy) badges.push(span("dependabot-badge defer", "Difiere integraciones"));
    const branchLabel = dependabotBranchLabel(row.branch);
    const meta = [branchLabel, row.updated ? "actualizado " + ago(row.updated) : ""]
      .filter(Boolean)
      .join(" · ");
    const reasonText =
      row.status === "blocked" || row.status === "unresolved" ? formatDependabotReason(row) : "";
    const rowEl = div(
      "dependabot-row",
      div(
        "dependabot-row-head flex",
        span("dependabot-row-title", row.repo + " · ", link(row.repo, row.pr, "PR #" + row.pr)),
        ...badges,
      ),
      ...(meta ? [el("p", "dependabot-meta muted", meta)] : []),
      ...(reasonText ? [el("p", "dependabot-reason", reasonText)] : []),
    );
    if (row.status) rowEl.dataset.status = row.status;
    return rowEl;
  };
  const items = [...activeRows, ...attentionRows, ...otherRecentRows].map(renderRow);
  const content = [
    el(
      "p",
      "dependabot-note muted",
      "El mantenimiento incluye los proyectos verificados y activos del registro.",
    ),
    ...(deferredRepos.length
      ? [
          el(
            "p",
            "dependabot-defer-note",
            "Proyectos diferidos temporalmente en: " + deferredRepos.join(", ") + ".",
          ),
        ]
      : []),
    ...(items.length
      ? [div("dependabot-list", ...items)]
      : [el("p", "muted dependabot-empty", "No hay actividad reciente de Dependabot.")]),
  ];
  const group = settingsGroup("Mantenimiento de Dependabot", summaryParts.join(" · "), ...content);
  group.className = "settings-group dependabot-group";
  if (expand || activeRows.length || attentionRows.length) group.open = true;
  return group;
}
const loopRoles = [
  ["selection", "Selección de tareas", "Selección"],
  ["reviewer", "Revisión y alcance", "Revisión"],
  ["opinion", "Segundas opiniones", "Opiniones"],
];
function providerSummary(routine) {
  const providers = data.reviewProviders ?? [];
  if (!providers.length) return "Sin configurar";
  const selected = loopRoles.map(
    ([key]) => providers.find((p) => p.key === routine?.[key]) ?? providers[0],
  );
  if (selected.every((p) => p === selected[0])) return "Todo con " + selected[0].label;
  return loopRoles.map(([, , short], i) => short + " con " + selected[i].name).join(" · ");
}
function projectControls(initialRepo) {
  let projects = [];
  let loops = [];
  let eligible = [];
  let choices = [];
  const form = workerForm("review-controls project-controls");
  form.noValidate = true;
  const intPattern = /^(0|[1-9]\d*)$/;
  const body = div("dialog-body");
  const editor = div("project-editor");
  const jumps = div("project-jumps flex");
  const field = (label, input) => el("label", "project-field", label, input);
  const note = (text) => el("p", "settings-note", text);
  function select(name, value, choices) {
    const input = Object.assign(el("select"), { name, required: true });
    for (const [key, title] of choices)
      input.append(Object.assign(el("option", "", title), { value: key }));
    input.value = value;
    return input;
  }
  function limit(name, value) {
    const input = Object.assign(el("input"), {
      name,
      type: "number",
      min: 0,
      max: 9999,
      step: 1,
      inputMode: "numeric",
      placeholder: "Sin tope propio",
      value: value ?? "",
    });
    input.onblur = () => normalizeNumericInput(input);
    input.oninput = () => {
      clearFieldError(input);
      syncDirty();
    };
    return input;
  }
  const repoSelect = select("repo", "", []);
  const syncFromSnapshot = (preferred) => {
    projects = data.projectSettings ?? [];
    loops = projects.filter((p) => data.loopRepos?.includes(p.repo));
    eligible = loops.filter((p) => p.routine);
    choices = projects.map((p) => [p.repo, p.repo]);
    if (loops.length) choices.unshift(["*", "Todos los proyectos de Loops"]);
    repoSelect.replaceChildren();
    for (const [key, title] of choices)
      repoSelect.append(Object.assign(el("option", "", title), { value: key }));
    const target = choices.some(([key]) => key === preferred) ? preferred : (choices[0]?.[0] ?? "");
    repoSelect.value = target;
    syncFormRevision(form, data.quota?.revision ?? 0);
    return target;
  };
  syncFromSnapshot(initialRepo);
  const providerFields = (routine, update) => {
    const inputs = loopRoles.map(([key]) => {
      const choices = (data.reviewProviders ?? []).map((p) => [
        p.key,
        key === "reviewer" ? p.reviewer : p.label,
      ]);
      if (!routine) choices.unshift(["keep", "Sin cambios"]);
      const picker = select(
        key,
        routine ? (routine[key] ?? data.reviewProviders?.[0]?.key) : "keep",
        choices,
      );
      picker.disabled = !routine && !eligible.length;
      picker.onchange = () => {
        update(inputs);
        syncDirty();
      };
      return picker;
    });
    const shortcut = (value, label) => {
      const control = button(
        "btn",
        label,
        () => {
          for (const input of inputs) input.value = value;
          update(inputs);
          syncDirty();
        },
        label,
      );
      control.disabled = inputs[0].disabled;
      control.type = "button";
      return control;
    };
    update(inputs);
    return [
      div(
        "flex provider-shortcuts",
        ...(data.reviewProviders ?? [])
          .toReversed()
          .map((p) => shortcut(p.key, "Todo con " + p.name)),
      ),
      div("project-fields", ...loopRoles.map(([, label], i) => field(label, inputs[i]))),
      note(reviewDisplay.providerHelp),
      note("Los PRs de Stitch y Dependabot se configuran por separado."),
    ];
  };
  const save = Object.assign(el("button", "btn primary", "Guardar proyecto"), {
    type: "submit",
    name: "action",
    value: "project",
  });
  const actions = div("dialog-actions flex", save);
  const mutation = createModalMutation({ actions, submitButton: save });
  form._modalMutation = mutation;
  const clearFieldError = (input) => {
    if (input.getAttribute?.("aria-invalid") !== "true") return;
    input.removeAttribute?.("aria-invalid");
    if (!mutation.isLocked()) mutation.setIdle("");
  };
  let active;
  let limitFields = [];
  let isDirty = () => false;
  const confirmMessage = () =>
    active === "*"
      ? "Hay cambios sin guardar en los proyectos de Loops."
      : "Hay cambios sin guardar en este proyecto.";
  const confirm = createInlineConfirm({
    message: "Hay cambios sin guardar en este proyecto.",
    cancelLabel: "Seguir editando",
    proceedLabel: "Descartar cambios",
    onProceed: (next) => next.run?.(),
  });
  const syncDirty = () => {
    if (!isDirty()) confirm.clear();
  };
  const bulkChanged = (inputs) => {
    const chosen = inputs.filter((input) => input.value !== "keep");
    return eligible.filter((p) =>
      chosen.some(
        (input) => (p.routine[input.name] ?? data.reviewProviders?.[0]?.key) !== input.value,
      ),
    ).length;
  };
  const trimValue = (value) => String(value ?? "").trim();
  function resetLock(preferred = active) {
    if (!mutation.isLocked()) return;
    syncFromSnapshot(preferred);
    save.disabled = false;
    mutation.setIdle();
  }
  function leave(origin, run) {
    if (form.dataset.busy === "1") return;
    if (isDirty()) {
      confirm.show({
        origin,
        run: () => {
          resetLock();
          run();
        },
        message: confirmMessage(),
      });
      return;
    }
    resetLock();
    run();
  }
  function render(repo) {
    clearBillingTimer();
    if (!choices.some(([key]) => key === repo)) repo = choices[0]?.[0] ?? "";
    repoSelect.value = active = repo;
    limitFields = [];
    isDirty = () => false;
    syncDirty();
    mutation.setIdle();
    editor.replaceChildren();
    jumps.replaceChildren();
    jumps.hidden = repo === "*";
    save.value = repo === "*" ? "reviewers" : "project";
    save.textContent = "Guardar proyecto";
    save.disabled = false;
    if (repo === "*") {
      const targets = eligible
        .map((p) => p.repo)
        .sort()
        .join(",");
      let bulkInputs = [];
      const fields = providerFields(null, (inputs) => {
        bulkInputs = inputs;
        const changed = bulkChanged(inputs);
        save.disabled = !changed;
        save.textContent = !changed
          ? "Sin cambios"
          : "Aplicar a " + changed + plural(changed, " proyecto", " proyectos");
      });
      isDirty = () => bulkChanged(bulkInputs) > 0;
      syncDirty();
      editor.append(
        Object.assign(el("input"), { type: "hidden", name: "targets", value: targets }),
        div(
          "project-section",
          el("h3", "settings-heading flex", icon("loops"), "Proveedores de Loops"),
          ...fields,
          el("h3", "settings-heading", "Proveedores actuales"),
          ...loops.map((p) =>
            div(
              "reviewer-row flex",
              span("", p.repo),
              span(
                p.routine ? "" : "muted",
                !p.routine ? "Sin verificar · se omite" : providerSummary(p.routine),
              ),
            ),
          ),
          note("Para editar los límites o el CI, elegí un proyecto en el menú de arriba."),
        ),
      );
      body.scrollTop = 0;
      return;
    }
    const entry = projects.find((p) => p.repo === repo);
    if (!entry) return;
    const { routine, ci, workflows } = entry;
    const tracked = [];
    const track = (input, initial, normalize = (value) => String(value ?? "")) => {
      const expected = normalize(initial);
      tracked.push(() => normalize(input.value) !== expected);
      return input;
    };
    const section = (symbol, title, ...content) => {
      const heading = el("h3", "settings-heading flex", icon(symbol), title);
      heading.tabIndex = -1;
      const go = button(
        "text-link flex",
        title,
        () => {
          heading.focus();
          heading.scrollIntoView({ block: "start" });
        },
        icon(symbol),
        { loops: "Revisión", workflow: "CI", layers: "Integración" }[symbol],
      );
      go.type = "button";
      jumps.append(go);
      editor.append(div("project-section", heading, ...content));
    };
    if (routine) {
      const { usage } = routine;
      const used = usage?.total ?? 0;
      const totals = projects.reduce(
        (s, p) => ({
          recent: s.recent + (p.routine?.usage?.recent ?? 0),
          total: s.total + (p.routine?.usage?.total ?? 0),
        }),
        { recent: 0, total: 0 },
      );
      let providerInputs = [];
      const fields = providerFields(routine, (inputs) => {
        providerInputs = inputs;
      });
      for (const input of providerInputs)
        track(input, routine[input.name] ?? data.reviewProviders?.[0]?.key);
      const routineLimitInput = track(
        limit(reviewDisplay.limitField, routine.limit),
        routine.limit,
        trimValue,
      );
      limitFields.push([routineLimitInput, reviewDisplay.limitValidation]);
      section(
        "loops",
        "Proveedores de Loops",
        ...fields,
        field(reviewDisplay.limitLabel, routineLimitInput),
        div(
          "routine-usage",
          el(
            "strong",
            "",
            reviewDisplay.recent + (usage?.recent ?? 0) + " en 10 min · " + used + " en 5 h",
          ),
          span(
            "muted",
            (usage?.reviews ?? 0) +
              " revisiones (" +
              (usage?.refreshes ?? 0) +
              " por cambio de base) · " +
              (usage?.selections ?? 0) +
              " selecciones · " +
              (used - (usage?.reviews ?? 0) - (usage?.selections ?? 0)) +
              " otras · " +
              (usage?.unknown ?? 0) +
              " sin confirmar",
          ),
          span(
            "muted",
            "Todos los proyectos · " + totals.recent + " en 10 min · " + totals.total + " en 5 h",
          ),
        ),
        note(reviewDisplay.routineHelp),
      );
    } else
      section(
        "loops",
        "Proveedores de Loops",
        note("La revisión se configura cuando se verifica la importación del proyecto."),
      );
    const policy = track(
      select("ci", ci, [
        ["auto", "Automático · GitHub con respaldo en la PC"],
        ["github", "Solo GitHub"],
        ...(entry.directPC ? [["pc", "Siempre PC"]] : []),
      ]),
      ci,
    );
    const hint = note("");
    const activeBilling = activeBillingRoute(repo);
    const billingCallout = activeBilling ? billingRouteCallout(activeBilling) : null;
    const billingBox = billingCallout ? billingCallout.node : null;
    const describe = () => {
      hint.textContent = {
        auto: entry.directPC
          ? "GitHub primero. Si la facturación bloquea el CI, la PC ejecuta los checks de Stitch durante una hora."
          : "En repositorios privados compatibles, la PC verifica el bloqueo de facturación antes de reintentar.",
        github:
          "Si GitHub no ejecuta los checks, el PR queda pendiente. Los trabajos ya enviados pueden terminar.",
        pc: "Los nuevos PRs de Stitch esperan a la PC desde el primer intento. Se aplica tras la próxima sincronización con GitHub. No cambia Dependabot ni las publicaciones.",
      }[policy.value];
      if (billingBox && billingCallout) {
        const now = Date.now();
        const alive = Boolean(activeBilling && activeBilling.until > now);
        if (alive) billingCallout.update(now);
        billingBox.hidden = policy.value !== "auto" || !alive;
      }
    };
    policy.onchange = () => {
      describe();
      syncDirty();
    };
    describe();
    section(
      "workflow",
      "CI de pull requests",
      field("Ejecución de checks", policy),
      hint,
      ...(billingBox ? [billingBox] : []),
      ...(workflows.length
        ? workflows.map(({ file, jobs }) =>
            div("project-workflow", el("code", "", file), span("muted", jobs.join(" · "))),
          )
        : [
            note(
              "Se verifican los workflows del repositorio, incluido Stitch verify cuando corresponde.",
            ),
          ]),
      externalLink(githubBase(repo) + "/actions", "Ver ejecuciones en GitHub", icon("external")),
    );
    if (billingBox && billingCallout && activeBilling) {
      const scheduleBillingTick = () => {
        clearBillingTimer();
        const now = Date.now();
        const remainingMs = activeBilling.until - now;
        if (remainingMs <= 0) {
          billingBox.remove();
          return;
        }
        billingCallout.update(now);
        const remainingMin = Math.max(1, Math.ceil(remainingMs / 60000));
        const nextBoundaryMs = remainingMs - (remainingMin - 1) * 60000;
        billingTimerOwner = form;
        billingTimer = setTimeout(scheduleBillingTick, boundedTimerDelay(nextBoundaryMs));
      };
      scheduleBillingTick();
    }
    if (Object.hasOwn(data.quota.counts, repo)) {
      const links = [];
      if (data.selectors?.some((s) => s.repo === repo)) {
        const models = button(
          "text-link",
          "Selector de modelos de " + repo,
          () => leave(models, () => selectorDetail(repo)),
          "Selector de modelos",
          icon("next"),
        );
        models.type = "button";
        links.push(models);
      }
      const batchLimitInput = track(
        limit("batchLimit", data.quota.caps[repo]),
        data.quota.caps[repo],
        trimValue,
      );
      limitFields.push([
        batchLimitInput,
        "Máximo de intentos en 24 h debe ser un número entero entre 0 y 9999.",
      ]);
      section(
        "layers",
        "Integración",
        div(
          "project-fields",
          field("Máximo de intentos en 24 h", batchLimitInput),
          div(
            "project-usage",
            el("strong", "", data.quota.counts[repo] + " usados en 24 h"),
            ...links,
          ),
        ),
        note(
          "Dejá vacío para usar el reparto global. Con 0 se pausan las revisiones y la PC deja de tomar trabajos del proyecto.",
        ),
      );
    } else section("layers", "Integración", note("Este proyecto no tiene integración automática."));
    isDirty = () => tracked.some((changed) => changed());
    syncDirty();
    body.scrollTop = 0;
  }
  repoSelect.onchange = () => {
    const next = repoSelect.value;
    repoSelect.value = active;
    leave(repoSelect, () => render(next));
  };
  editor.oninput = syncDirty;
  editor.onchange = syncDirty;
  form.onsubmit = (event) => {
    event.preventDefault();
    if (mutation.isLocked()) return;
    normalizeNumericInputs(form);
    for (const [input] of limitFields) {
      normalizeNumericInput(input);
      input.removeAttribute?.("aria-invalid");
    }
    for (const [input, message] of limitFields) {
      const raw = String(input.value ?? "").trim();
      const badInput = !!input.validity?.badInput;
      if (!badInput && raw === "") continue;
      const value = Number(raw);
      if (badInput || !intPattern.test(raw) || value < 0 || value > 9999) {
        input.setAttribute("aria-invalid", "true");
        mutation.setIdle(message);
        input.focus?.();
        return;
      }
    }
    void submitMutation(form, save, "worker");
  };
  body.append(div("project-nav", field("Proyecto", repoSelect), jumps), editor);
  form.append(body, div("modal-footer", confirm.node, mutation.feedback, actions));
  render(repoSelect.value);
  return {
    form,
    guard: () =>
      confirm.guardClose(
        () => isDirty() && !mutation.isLocked() && !form.closest("[hidden]"),
        (origin) => confirm.show({ origin, closeOnProceed: true, message: confirmMessage() }),
      ),
    beforeTab: (run) =>
      leave(repoSelect, () => {
        render(active);
        run();
      }),
  };
}

const maxTimerDelayMs = 2147483647;
function boundedTimerDelay(delay) {
  return Math.min(maxTimerDelayMs, Math.max(1, delay) + 250);
}
let pcStatusTimer = 0;
function clearPcStatusTimer() {
  if (pcStatusTimer) {
    clearTimeout(pcStatusTimer);
    pcStatusTimer = 0;
  }
}
let billingTimer = 0;
let billingTimerOwner = null;
function clearBillingTimer() {
  if (billingTimer) {
    clearTimeout(billingTimer);
    billingTimer = 0;
  }
  billingTimerOwner = null;
}
function isDescendant(parent, node) {
  for (let cur = node; cur; cur = cur.parentNode) {
    if (cur === parent) return true;
  }
  return false;
}
function clearDetachedBillingTimer(container) {
  if (billingTimerOwner && !isDescendant(container, billingTimerOwner)) {
    clearBillingTimer();
  }
}
function activeBillingRoute(repo, now = Date.now()) {
  const billing = data.pcStatus?.billing;
  if (!billing || billing.until <= now) return null;
  if (repo && billing.repo !== repo) return null;
  return billing;
}
function billingRouteBodyText(billing, now = Date.now()) {
  const remaining = Math.max(1, Math.ceil((billing.until - now) / 60000));
  return (
    "GitHub rechazó la ejecución por facturación. Los PRs de Loop se verifican directo en la PC durante esta ventana (quedan " +
    remaining +
    " min); al vencer se reintenta en GitHub."
  );
}
function billingRouteCallout(billing) {
  const body = el("p", "github-limit-body", billingRouteBodyText(billing));
  const box = div(
    "github-limit-callout",
    el(
      "p",
      "github-limit-title",
      "Ruta directa a la PC por facturación activa hasta las " + timeOfDay(billing.until) + " ART",
    ),
    body,
  );
  box.setAttribute("role", "status");
  box.title = date(billing.until) + " · Buenos Aires";
  return {
    node: box,
    update(now = Date.now()) {
      body.textContent = billingRouteBodyText(billing, now);
    },
  };
}
function nextPcStatusTickMs(now = Date.now()) {
  let next = Number.POSITIVE_INFINITY;
  const consider = (delay) => {
    if (typeof delay === "number" && Number.isFinite(delay) && delay > 0 && delay < next) {
      next = delay;
    }
  };
  const billing = activeBillingRoute(undefined, now);
  if (billing) consider(billing.until - now);
  const queue = data.pcStatus?.queue;
  if (queue && queue.count > 0 && queue.oldestSince) {
    const elapsed = Math.max(0, now - queue.oldestSince);
    const waitMin = Math.floor(elapsed / 60000);
    consider((waitMin + 1) * 60000 - elapsed);
  }
  const group = data.pcStatus?.bookmarkGroup;
  if (!group?.active && group?.waiting && group.waiting.until > now) {
    const remainingMs = group.waiting.until - now;
    const remainingMin = Math.ceil(remainingMs / 60000);
    consider(remainingMs - (remainingMin - 1) * 60000);
  }
  if (group?.separate?.members?.length && !group.active) {
    const reviewUntil = group.separate.reviewUntil;
    if (typeof reviewUntil === "number") {
      if (reviewUntil > now) {
        const remainingMs = reviewUntil - now;
        const remainingMin = Math.ceil(remainingMs / 60000);
        consider(remainingMs - (remainingMin - 1) * 60000);
      }
    } else if (typeof group.separate.until === "number" && group.separate.until > now) {
      const remainingMs = group.separate.until - now;
      const remainingMin = Math.ceil(remainingMs / 60000);
      consider(remainingMs - (remainingMin - 1) * 60000);
    }
  }
  return Number.isFinite(next) ? next : 0;
}
function schedulePcStatusRefresh(container) {
  const scheduleNext = (now) => {
    const delay = nextPcStatusTickMs(now);
    if (delay > 0) pcStatusTimer = setTimeout(tick, boundedTimerDelay(delay));
  };
  const tick = () => {
    clearPcStatusTimer();
    if (!$("detail")?.open || container.isConnected === false) return;
    const now = Date.now();
    container.replaceChildren(...pcStatusSection(now));
    scheduleNext(now);
  };
  clearPcStatusTimer();
  scheduleNext(Date.now());
}
function pcStatusSection(now = Date.now()) {
  const billing = activeBillingRoute(undefined, now);
  let billingValue;
  if (billing) {
    billingValue = span(
      "orange",
      billing.repo + " · Directo en PC hasta " + timeOfDay(billing.until) + " ART",
    );
    billingValue.title = date(billing.until) + " · Buenos Aires";
  } else if (data.pcStatus?.billingUnauthorized) {
    billingValue = span("orange", "No disponible · consulta sin permiso en GitHub");
    billingValue.title =
      "GitHub rechazó la lectura de STITCH_PC_BILLING por permisos del token del worker. No implica ausencia de ventana activa.";
  } else {
    billingValue = span("muted", "Sin ventana activa");
  }
  const queue = data.pcStatus?.queue;
  let queueValue;
  let longWaitMinutes = 0;
  if (queue && queue.count > 0 && queue.oldestSince) {
    const waitMin = Math.max(0, Math.floor((now - queue.oldestSince) / 60000));
    const longWait = waitMin >= 5;
    if (longWait) longWaitMinutes = waitMin;
    const waitText =
      queue.count === 1
        ? waitMin < 1
          ? "Esperando runner de PC (< 1 min)"
          : "Esperando runner de PC hace " + waitMin + " min"
        : queue.count +
          " " +
          plural(queue.count, "PR esperando", "PRs esperando") +
          " " +
          (waitMin < 1 ? "(el más antiguo < 1 min)" : "(el más antiguo hace " + waitMin + " min)");
    queueValue = span(longWait ? "orange" : "", waitText + " · sin telemetría directa de la PC");
  } else {
    queueValue = span("muted", "Sin pedidos pendientes");
  }
  const group = data.pcStatus?.bookmarkGroup;
  let batchValue;
  if (group?.active) {
    const members = group.active.members.map((n) => "#" + n).join(", ");
    batchValue = group.active.pr
      ? "Integrando " + members + " en PR #" + group.active.pr
      : "Preparando integración de " + members;
  } else if (group?.waiting) {
    const remaining = Math.max(0, Math.ceil((group.waiting.until - now) / 60000));
    batchValue =
      remaining > 0
        ? "Reuniendo PR #" + group.waiting.pr + " · faltan " + remaining + " min para integrar"
        : "Reuniendo PR #" + group.waiting.pr + " · esperando turno";
  } else {
    batchValue = span("muted", "Sin lote activo");
  }
  let separateValue;
  if (group?.separate?.members?.length) {
    const [first, ...queued] = group.separate.members;
    const queuedList = queued.map((n) => "#" + n).join(", ");
    if (!group.active) {
      const reviewUntil = group.separate.reviewUntil;
      if (typeof reviewUntil === "number" && Number.isFinite(reviewUntil)) {
        const reviewText =
          now >= reviewUntil
            ? "#" + first + " · revisión pendiente · turno individual vencido"
            : "#" +
              first +
              " · revisión pendiente · quedan " +
              Math.ceil((reviewUntil - now) / 60000) +
              " min";
        separateValue = queuedList ? reviewText + " · en cola: " + queuedList : reviewText;
      } else {
        const until = group.separate.until;
        const activeText =
          typeof until !== "number" || !Number.isFinite(until)
            ? "#" + first + " · en curso"
            : now >= until
              ? "#" + first + " · ventana vencida"
              : "#" + first + " · quedan " + Math.ceil((until - now) / 60000) + " min de ventana";
        separateValue = queuedList ? activeText + " · en cola: " + queuedList : activeText;
      }
    } else {
      const members = group.separate.members.map((n) => "#" + n).join(", ");
      separateValue = members + " en cola";
    }
  } else {
    separateValue = span("muted", "Sin PRs separados");
  }
  return [
    el("h3", "", "Respaldo en PC y lotes"),
    fields(
      ["Ruta por facturación", billingValue],
      ["Cola en PC", queueValue],
      ["Lote de bookmark-save", batchValue],
      ["Respaldo individual", separateValue],
    ),
    ...(longWaitMinutes > 0
      ? [
          el(
            "p",
            "orange",
            "La espera del runner de PC supera los " +
              longWaitMinutes +
              " min. Si persiste, revisá temperatura o memoria en la PC.",
          ),
        ]
      : []),
    el(
      "p",
      "muted",
      "Datos del servidor y GitHub. La temperatura y la memoria de la PC no se reportan desde el equipo.",
    ),
  ];
}
const rolloutPhaseLabels = {
  pending: "Actualización pendiente",
  postponed: "Actualización postergada",
  draining: "Terminando el trabajo activo",
  deploying: "Actualizando el worker",
  offline: "Esperando al controlador",
  reverted: "Se restauró la versión anterior",
};

function rolloutAlert(update = data.rollout) {
  if (update?.phase === "reverted") return { color: "pink", label: "Actualización revertida" };
  if (update?.phase === "offline") return { color: "orange", label: "Controlador sin respuesta" };
  return null;
}
function rolloutStatus(update) {
  const { sha, live, count, phase, projects } = update;
  const severity = rolloutAlert(update);
  const detail = {
    pending: "Si sigue ocupado, dejará de tomar trabajo a partir de " + date(update.drain) + ".",
    postponed: "El worker sigue tomando trabajo hasta " + date(update.postpone) + ".",
    draining:
      "Se actualizará cuando terminen las operaciones en curso. Para reintentar una release, volvé a solicitarlo cuando se reabra la cola. Si pasa una hora, vuelve a tomar trabajo durante 30 minutos.",
    deploying: "La cola se reanudará después de verificar la versión.",
    offline: "Hace más de cinco minutos que la PC no confirma la versión. La cola sigue activa.",
    reverted: "Falló la actualización. Revisá el registro del controlador.",
  };
  const form = workerForm(
    severity ? "rollout-controls rollout-" + severity.color : "rollout-controls",
    "/dashboard/rollout",
  );
  form.append(
    Object.assign(el("input"), { type: "hidden", name: "sha", value: sha }),
    el("h3", "", rolloutPhaseLabels[phase]),
    el(
      "p",
      "",
      count +
        " " +
        plural(count, "merge", "merges") +
        " · " +
        sha.slice(0, 7) +
        " · " +
        date(update.since),
    ),
    el("p", "muted", detail[phase]),
  );
  if (projects.length && phase !== "reverted")
    form.append(el("p", "", "Esperando a " + projects.join(", ")));
  const controls = div("flex rollout-actions");
  if (phase !== "deploying" && phase !== "reverted") {
    for (const [action, text] of [
      ["drain", "Actualizar al finalizar"],
      ["postpone", "Posponer 1 h"],
    ]) {
      if (
        (action === "drain" && phase === "draining") ||
        (action === "postpone" && phase === "postponed")
      )
        continue;
      controls.append(
        Object.assign(el("button", "text-link", text), {
          name: "action",
          value: action,
          type: "submit",
        }),
      );
    }
  }
  controls.append(
    githubLink(
      update.repo,
      "/compare/" + live + "..." + sha,
      "text-link",
      "Ver cambios",
      icon("external"),
    ),
  );
  form.append(controls);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (event.submitter) void submitMutation(form, event.submitter, "worker");
  };
  return form;
}
function healthDetail(options = {}) {
  const {
    feedback = null,
    tab = null,
    expandDependabot = false,
    repo = $("repo").value,
  } = options && typeof options === "object" ? options : {};
  const activeTab = $("detail").open
    ? $("detail-content").querySelector('.service-tab[aria-selected="true"]')?.dataset.tab
    : null;
  const status =
    feedback && typeof feedback.message === "string" && feedback.message.trim()
      ? [Object.assign(el("p", feedback.bad ? "orange" : "", feedback.message), { role: "status" })]
      : [];
  const onboarding = onboardingEntries();
  const hasSyncError = (data.sync || []).some((s) => !stopped(s.repo) && s.state === "error");
  const retryAt = githubRestRetryAt();
  const degradedRollout = rolloutAlert();
  const alert = onboarding.some(([, info]) => info.error) || retryAt > 0 || !!degradedRollout;
  const workerLabel = $("worker-label").textContent;
  const workerValue =
    retryAt > 0 && workerLabel === "Límite de GitHub"
      ? span("orange", workerLabel)
      : degradedRollout && workerLabel === degradedRollout.label
        ? span(degradedRollout.color, workerLabel)
        : workerLabel;
  const pcStatusBox = div("pc-status-section", ...pcStatusSection());
  const statusPanel = [
    fields(["Worker", workerValue], ["Último ciclo", date(data.worker.updated)]),
    ...(data.rollout ? [rolloutStatus(data.rollout)] : []),
    ...(data.selectors?.length
      ? [
          div(
            "settings-status flex",
            button(
              "text-link",
              "Selector de modelos",
              selectorDetail,
              "Selector de modelos",
              icon("next"),
            ),
          ),
        ]
      : []),
    ...(onboarding.length
      ? [
          el("h3", "", "Alta de proyectos"),
          fields(
            ...onboarding.map(([repo, info]) => [
              repo,
              info.error && typeof info.content === "string"
                ? span("orange", info.content)
                : info.content,
            ]),
          ),
        ]
      : []),
    pcStatusBox,
    dependabotSection(expandDependabot),
    el("h3", "", "Sincronización con GitHub"),
    ...(retryAt > 0 ? [githubRestCallout(retryAt, reviewDisplay.quotaWait)] : []),
    syncStatusList(),
    el(
      "p",
      "",
      "Con Loops, el worker consulta los PRs cada minuto. Espera dos minutos si todos los proyectos habilitados se sincronizaron sin errores, no tienen PRs abiertos y terminaron de cargar el historial. Sin Loops, consulta cada cinco minutos.",
    ),
  ];
  const quotas = data.apiQuotas ?? [];
  const limitsPanel = data.quota
    ? [
        reviewControls(
          ...(data.quota.nextAt
            ? [el("p", "orange", "Próximo cupo · " + date(data.quota.nextAt))]
            : []),
          ...(quotas.length
            ? [
                settingsGroup(
                  "Cuotas de las API",
                  quotas.filter((q) => q.limits.length).length + " con datos",
                  el(
                    "p",
                    "muted",
                    "Última respuesta con datos por proveedor. Los límites pueden variar por modelo o clave. No indican saldo de dinero ni créditos de la cuenta.",
                  ),
                  ...quotas.map((q) =>
                    div(
                      "api-reading",
                      el("strong", "", q.provider),
                      ...(q.status
                        ? [span(q.status >= 400 ? "orange" : "muted", "HTTP " + q.status)]
                        : []),
                      ...(q.limited ? [span("orange", "Último pedido limitado")] : []),
                      ...q.limits.map((x) =>
                        el(
                          "p",
                          x.remaining ? "" : "orange",
                          x.remaining +
                            " de " +
                            x.limit +
                            " " +
                            x.unit +
                            " disponibles al consultar" +
                            (x.reset ? " · Reinicio " + date(x.reset) : ""),
                        ),
                      ),
                      ...(!q.limits.length ? [span("muted", "Cupo no disponible")] : []),
                      ...(q.at ? [span("muted", "Lectura " + date(q.at))] : []),
                    ),
                  ),
                ),
                el(
                  "p",
                  "",
                  data.quota.limit === 0
                    ? "Integraciones sin límite diario local"
                    : "Cupo local de integraciones · " +
                        data.quota.remaining +
                        " de " +
                        data.quota.limit +
                        " disponibles en 24 h",
                ),
              ]
            : []),
        ),
      ]
    : [el("p", "", "No hay datos de cupo disponibles.")];
  const pausePanel = data.stopped
    ? [
        el(
          "p",
          "",
          "Frena sincronización, revisiones, merges, releases y avisos a Stitch. Las operaciones ya enviadas pueden terminar.",
        ),
        ...(stopped("*")
          ? [
              el(
                "p",
                "orange",
                "Pausa global activa. Al reanudar se conservan las pausas individuales.",
              ),
            ]
          : []),
        pauseControls(),
      ]
    : [el("p", "", "No hay controles de pausa disponibles.")];
  const projectPanel = data.projectSettings?.length && data.quota ? projectControls(repo) : null;
  const tabs = [
    ...(projectPanel
      ? [{ id: "projects", label: "Proyectos", alert: false, content: [projectPanel.form] }]
      : []),
    { id: "status", label: "Estado", alert, content: statusPanel },
    {
      id: "limits",
      label: projectPanel ? "Límites globales" : "Límites",
      alert: false,
      content: limitsPanel,
    },
    { id: "pause", label: "Pausa", alert: false, content: pausePanel },
  ];
  const initial =
    typeof tab === "string" && tabs.some((entry) => entry.id === tab)
      ? tab
      : activeTab && tabs.some((entry) => entry.id === activeTab)
        ? activeTab
        : !data.worker.healthy || hasSyncError || retryAt > 0 || degradedRollout
          ? "status"
          : data.stopped?.length || data.quota?.paused
            ? "pause"
            : data.quota?.remaining === 0
              ? "limits"
              : "status";
  const tablist = div("service-tabs");
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "Secciones del estado del servicio");
  const buttons = [];
  const panels = new Map();
  let currentTab;
  const titleForTab = (id) => (id === "status" ? "Estado del servicio" : "Configuración");
  const selectTab = (id, moveFocus = false, confirmed = false) => {
    if (currentTab === "projects" && id !== currentTab && !confirmed)
      return projectPanel.beforeTab(() => selectTab(id, true, true));
    currentTab = id;
    const title = $("detail-title");
    if (title) title.textContent = titleForTab(id);
    for (const btn of buttons) {
      const activeTab = btn.dataset.tab === id;
      btn.setAttribute("aria-selected", String(activeTab));
      btn.tabIndex = activeTab ? 0 : -1;
      if (activeTab && moveFocus) btn.focus();
    }
    for (const [panelId, panel] of panels) panel.hidden = panelId !== id;
    if (id !== "pause") {
      const pauseRoot = panels.get("pause");
      for (const box of pauseRoot.querySelectorAll(".pause-confirm")) box.hidden = true;
      for (const btn of pauseRoot.querySelectorAll(".pause-trigger")) btn.hidden = false;
    }
  };
  for (const entry of tabs) {
    const btn = el("button", "service-tab", span("", entry.label));
    btn.type = "button";
    btn.id = "service-tab-" + entry.id;
    btn.dataset.tab = entry.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", "service-panel-" + entry.id);
    if (entry.alert) {
      const dot = span("tab-dot");
      dot.setAttribute(
        "aria-label",
        retryAt > 0 || degradedRollout ? "Alerta activa" : "Revisar importación",
      );
      btn.append(dot);
    }
    btn.onclick = () => selectTab(entry.id);
    buttons.push(btn);
    tablist.append(btn);
    const panel = div("service-panel", ...entry.content);
    panel.id = "service-panel-" + entry.id;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", btn.id);
    panels.set(entry.id, panel);
  }
  tablist.onkeydown = (event) => {
    const index = buttons.indexOf(event.target.closest('[role="tab"]'));
    if (index < 0) return;
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % buttons.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + buttons.length) % buttons.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectTab(buttons[index].dataset.tab);
      return;
    }
    if (next >= 0) {
      event.preventDefault();
      selectTab(buttons[next].dataset.tab, true);
    }
  };
  selectTab(initial);
  showDetail(titleForTab(initial), div("service-status", ...status, tablist, ...panels.values()));
  schedulePcStatusRefresh(pcStatusBox);
  projectPanel?.guard();
}
const visibleRepos = () => ($("repo").value ? [$("repo").value] : data.prRepos || data.repos);
function showStatus(repos = visibleRepos()) {
  // Full pauses freeze the saved snapshot. Review limits do not stop imports.
  const activeRepos = repos.filter((repo) => !stopped(repo));
  const paused = repos.length - activeRepos.length;
  const syncByRepo = new Map((data.sync || []).map((s) => [s.repo, s]));
  const errors = activeRepos
    .map((repo) => syncByRepo.get(repo))
    .filter((s) => s?.state === "error");
  const activeStamps = data.stamps.filter((s) => activeRepos.includes(s.repo));
  const last = activeStamps.map((s) => s.stamp).sort()[0];
  const partial = activeStamps.length < activeRepos.length;
  let label,
    stale = false,
    hasError = false;
  if (!repos.length) {
    label = "Sin proyectos habilitados";
  } else if (!activeRepos.length) {
    label = "Sincronización en pausa";
  } else if (errors.length) {
    hasError = true;
    label =
      activeRepos.length === 1
        ? "Error de sincronización"
        : "Error de sincronización · " + errors.length + (errors.length === 1 ? " repo" : " repos");
  } else {
    label = partial
      ? "Sincronización parcial · " + activeStamps.length + "/" + activeRepos.length
      : "Sincronizado " + ago(last);
    if (paused) label += " · " + paused + " en pausa";
    stale = !last || partial || Date.now() - Date.parse(last) > 900000;
  }
  $("stamp").textContent = label;
  $("refresh").classList.toggle("stale-sync", stale);
  $("refresh").classList.toggle("sync-error", hasError);
  $("refresh").title = [
    "Actualizar panel",
    ...repos.map((repo) => repo + " · " + syncDetail(repo)),
  ].join("\n");
  const { healthy, state, updated } = data.worker;
  const onboardingAlert = hasOnboardingAlert();
  const retryAt = githubRestRetryAt();
  const githubLimited = retryAt > 0;
  const degradedRollout = rolloutAlert();
  const rolloutSummary = degradedRollout
    ? degradedRollout.label
    : data.rollout
      ? (rolloutPhaseLabels[data.rollout.phase] ?? "Actualización del worker")
      : "";
  const workerLabel =
    state === "unconfigured"
      ? "Sin configuración"
      : state === "paused" || stopped("*")
        ? "Pausa global"
        : !healthy
          ? updated
            ? "Sin actividad reciente"
            : "Sin ciclos"
          : data.stopped?.length
            ? "Pausa parcial"
            : data.quota?.paused
              ? "Revisiones en pausa"
              : githubLimited
                ? "Límite de GitHub"
                : data.quota?.remaining === 0
                  ? "Sin cupo · " + data.quota.used + "/" + data.quota.limit
                  : onboardingAlert
                    ? "Revisar importación"
                    : degradedRollout
                      ? degradedRollout.label
                      : data.rollout
                        ? "Actualización del worker"
                        : data.workerRole === "maintainer"
                          ? "Maintainer activo"
                          : "Worker activo";
  $("worker-label").textContent = workerLabel;
  const rolloutColor =
    degradedRollout && workerLabel === degradedRollout.label ? degradedRollout.color : "";
  $("worker").classList.toggle("offline", !healthy);
  $("worker").classList.toggle(
    "limited",
    state === "paused" ||
      !!data.stopped?.length ||
      !!data.quota?.paused ||
      githubLimited ||
      data.quota?.remaining === 0 ||
      onboardingAlert,
  );
  $("worker").classList.toggle("rollout-pink", rolloutColor === "pink");
  $("worker").classList.toggle("rollout-orange", rolloutColor === "orange");
  $("worker").title =
    "Límites y estado del servicio · Último ciclo · " +
    date(updated) +
    (githubLimited ? " · Límite REST de GitHub hasta las " + timeOfDay(retryAt) : "") +
    (rolloutSummary ? " · " + rolloutSummary : "");
  activityBoard.workspace?.renderWorkerStatus();
}
function display(prefetchedList, keepList = false) {
  $("batch-rule").textContent = batchRule();
  const releases = location.hash === "#releases";
  const loops = location.hash === "#loops";
  const settings = location.hash === "#configuracion";
  // The project filter follows the full GitHub sync scope across tabs.
  const choices = data.prRepos;
  const previous = pendingRepo || $("repo").value;
  pendingRepo = "";
  $("repo").replaceChildren(
    new Option("Todos los proyectos", ""),
    ...choices.map((r) => new Option(r, r)),
  );
  if (choices.includes(previous)) $("repo").value = previous;
  for (const nav of document.querySelectorAll("nav a")) {
    if (nav.hash === (overview() ? "#resumen" : section()))
      nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $("title").textContent = titleFor();
  $("hero").classList.toggle("overview", overview());
  $("overview").hidden = !overview();
  $("summary").hidden = !overview() || !choices.length;
  $("live-compact").hidden = overview() || tasksView() || settings;
  $("metric-period").hidden = section() !== "#prs";
  $("workspace").hidden = releases || loops || tasksView() || settings;
  $("tasks-view").hidden = !tasksView();
  $("loop-panel").hidden = !loops;
  $("loop-settings").hidden = !loops && !data.projectSettings?.length;
  $("new").hidden = !releases;
  $("metrics").hidden = section() !== "#prs";
  const repo = $("repo").value;
  const visible = repo ? [repo] : choices;
  $("publication").hidden = !releases;
  $("repo-label").textContent = repo || "Todos los proyectos";
  const canPublish = data.publish.filter((r) => !stopped(r));
  const publishEnabled = repo ? data.publish.includes(repo) : data.publish.length > 0;
  const target = $("target").value;
  $("target").replaceChildren(...canPublish.map((r) => new Option(r, r)));
  if ($("modal").open) restoreReleaseTarget(target);
  else if (canPublish.includes(target)) $("target").value = target;
  $("new").disabled = repo ? !canPublish.includes(repo) : !canPublish.length;
  $("new").title = $("new").disabled
    ? publishEnabled
      ? "Releases en pausa"
      : "Releases no habilitadas"
    : "Crear release manual";
  showStatus(visible);
  if (overview()) renderProjectBoard(visible);
  renderOverviewSchedule(visible);
  activityBoard.workspace?.display(visible);
  if (settings) {
    syncUrl();
  } else if (loops) {
    syncUrl();
    loopPanel.display();
  } else if (tasksView()) {
    syncUrl();
    tasksPanel.display();
  } else if (!releases) {
    if (section() === "#prs") metrics();
    if (overview() || diagnostics()) {
      if (data.turns?.length) renderTurns();
      $("batch-capacity").hidden = true;
      $("turns").hidden = true;
    }
    if (!keepList) void displayList(prefetchedList);
  } else {
    syncUrl();
  }
  if (!$("publication").hidden) showReleases(visible);
}
function clearNotice() {
  const box = $("notice");
  box.hidden = true;
  box.classList.toggle("bad", false);
  box.classList.toggle("info", false);
  if (box.firstElementChild) box.firstElementChild.textContent = "";
  box.querySelector(".notice-action")?.remove?.();
  if (box.dataset) {
    delete box.dataset.sync;
    delete box.dataset.scope;
  }
  const statusRegion = $("notice-status");
  const alertRegion = $("notice-alert");
  if (statusRegion) statusRegion.textContent = "";
  if (alertRegion) alertRegion.textContent = "";
}
function notice(message, bad = false, action = null) {
  const box = $("notice");
  const isInfo = bad === "info";
  const isBad = !isInfo && Boolean(bad);
  box.hidden = false;
  box.classList.toggle("bad", isBad);
  box.classList.toggle("info", isInfo);
  if (box.dataset) {
    delete box.dataset.sync;
    delete box.dataset.scope;
  }
  box.firstElementChild.textContent = message;
  box.querySelector(".notice-action")?.remove();
  if (action) {
    const retry = button("text-link notice-action", action.label, action.onClick, action.label);
    box.insertBefore(retry, box.querySelector(".dismiss"));
  }
  const statusRegion = $("notice-status");
  const alertRegion = $("notice-alert");
  const activeRegion = isBad ? alertRegion : statusRegion;
  const otherRegion = isBad ? statusRegion : alertRegion;
  if (otherRegion) otherRegion.textContent = "";
  if (activeRegion) {
    if (activeRegion.textContent === message) {
      activeRegion.textContent = "";
      setTimeout(() => {
        if (!box.hidden && box.firstElementChild.textContent === message)
          activeRegion.textContent = message;
      }, 0);
    } else {
      activeRegion.textContent = message;
    }
  }
}
function workerFeedback(result, fallback = "") {
  const messages = {
    drain: "El worker se actualizará al terminar el trabajo en curso.",
    postpone: "Actualización postergada una hora.",
    reviewers: "Proveedores de Loops guardados en todos los proyectos compatibles.",
    project: "Configuración del proyecto guardada. Se aplica a los próximos pedidos.",
    save:
      "Configuración guardada. " +
      (data.quota?.paused
        ? "Las revisiones siguen en pausa."
        : "Se aplican desde el próximo ciclo."),
    resume:
      "Revisiones reanudadas. " +
      (data.quota?.remaining !== 0
        ? "El worker ya está comprobando la cola."
        : "La cola espera el próximo cupo."),
    pause: "Nuevas revisiones en pausa. Las integraciones en curso y las releases continúan.",
    start: "Se reanudó el procesamiento. Se respetan las demás pausas y límites.",
    stop: "Pausa completa aplicada. Las operaciones ya enviadas pueden terminar.",
    blocked: "El proyecto está en pausa. Reanudalo para crear una release.",
    stale: "La configuración cambió en otra pestaña. Revisá los valores actuales.",
  };
  if (Object.hasOwn(messages, result)) {
    return { message: messages[result], bad: result === "stale" || result === "blocked" };
  }
  return fallback ? { message: fallback, bad: true } : null;
}
function releaseFeedback(result) {
  return {
    message:
      result === "queued"
        ? "Release en cola. El worker la procesará en el próximo ciclo."
        : "Ya hay una release pendiente para ese proyecto.",
    bad: result !== "queued",
  };
}
function recoverFeedback(result, fallback = "") {
  const messages = {
    "late-result": "Llegó un resultado. Se verificará la sesión original.",
    "timeout-queued": "Reintento en cola. Se comprobará la sesión original antes de iniciar otra.",
    requeued:
      "Lote reencolado. El worker lo revisará sobre develop actualizado en el próximo ciclo.",
    paused: "El proyecto está en pausa. Reanudalo antes de reintentar el lote.",
    "not-hold": "El lote ya no está en pausa.",
    "has-pr": "El lote ya tiene un PR de integración abierto. Inspeccionalo en GitHub.",
    "no-session": reviewDisplay.missingSession,
    "attempt-limit": "El lote ya agotó el máximo de intentos automáticos.",
    "ineligible-reason":
      "Este motivo de pausa no admite recuperación automática; inspeccioná el lote en GitHub.",
    "invalid-path": "El archivo de test indicado no está permitido para recuperación.",
    "file-present": "El archivo de test ya figura en el commit original.",
    "invalid-result": "El commit original del lote no supera las validaciones de recuperación.",
    "proof-mismatch": "No se pudo demostrar la equivalencia del test omitido con develop.",
    "missing-proof": "Se requiere un único archivo de test omitido para recuperar el lote.",
    "stale-pr": "Uno de los PRs de origen cambió o ya no está abierto hacia develop.",
    superseded: "Ya existe un intento posterior para alguno de los PRs del lote.",
    error: "No se pudo verificar el lote en GitHub. Volvé a intentarlo más tarde.",
  };
  if (Object.hasOwn(messages, result)) {
    return {
      message: messages[result],
      bad: !["requeued", "timeout-queued", "late-result"].includes(result),
    };
  }
  return fallback ? { message: fallback, bad: true } : null;
}
let mutationRevision = 0;
let releaseDialog = 0;
function syncFormCsrf(form, csrf) {
  for (const input of form.querySelectorAll?.('input[name="csrf"]') ?? []) input.value = csrf;
  const named = form.elements?.csrf;
  if (named && "value" in named) named.value = csrf;
}
async function submitMutation(form, submitter, kind) {
  if (form.dataset.busy === "1") return;
  const inModal = Boolean($("modal")?.contains?.(form));
  if (kind === "release" && inModal && !validateReleaseRetryBeforeSubmit()) return;
  if (kind === "worker" && typeof normalizeNumericInputs === "function")
    normalizeNumericInputs(form);
  const body = new URLSearchParams();
  for (const [name, value] of new FormData(form, submitter || undefined))
    body.append(name, String(value));
  const sentCsrf = body.get("csrf") ?? data.csrf;
  const inDetail = Boolean($("detail")?.contains?.(form));
  const modalMutation = form._modalMutation || null;
  const controls = [
    ...new Set([
      ...form.querySelectorAll('button[type="submit"], button:not([type])'),
      ...((inDetail || inModal) && modalMutation ? modalMutation.controls : []),
      ...(inModal && $("target") ? [$("target")] : []),
    ]),
  ];
  const revision = ++mutationRevision;
  const dialog = releaseDialog;
  const detailRev = detailDialog;
  const currentRelease = () => $("modal").open && releaseDialog === dialog;
  const currentDetail = () => inDetail && $("detail").open && detailDialog === detailRev;
  const currentModal = () => currentDetail() || (inModal && currentRelease());
  const applySnapshot = (snapshot, etag) => {
    if (kind === "worker") loopPanel.invalidate();
    data = snapshot;
    lastPayload = JSON.stringify(data);
    dataEtag = etag;
    updateCsrf(data.csrf);
    syncFormCsrf(form, data.csrf);
    display();
  };
  const dispatchModalError = (outcome, message) => {
    if (outcome === "stale") {
      modalMutation.setStale(message);
    } else {
      modalMutation.setError(message, { recoverable: true });
    }
  };
  let refreshedModal = false;
  form.dataset.busy = "1";
  const guard = guardControls(controls);
  if (currentModal() && modalMutation) {
    modalMutation.setSubmitting(
      kind === "recover"
        ? "Verificando el lote en GitHub…"
        : kind === "release-settings"
          ? "Guardando ajustes…"
          : kind === "worker"
            ? body.get("action") === "save"
              ? "Guardando cambios…"
              : "Aplicando cambios…"
            : "Encolando la release…",
    );
  }
  try {
    const result = await sendMutation(form.getAttribute("action"), body, {
      timeoutMs: kind === "recover" ? 45000 : 15000,
      staleStatuses: kind === "worker" ? [409] : [400, 409],
      includeCsrf: false,
    });
    if (result.outcome === "session_expired") {
      location.replace("/dashboard");
      return;
    }
    if (revision !== mutationRevision || data.csrf !== sentCsrf) {
      pendingRefresh = true;
      return;
    }
    if (result.outcome === "csrf_mismatch") {
      const snapRes = await fetch("/dashboard/data", {
        cache: "no-store",
        headers: { "X-Stitch-Snapshot": "2" },
        signal: AbortSignal.timeout(15000),
      });
      if (snapRes.status === 401) {
        location.replace("/dashboard");
        return;
      }
      if (!snapRes.ok) throw Error();
      const fresh = await snapRes.json();
      if (revision !== mutationRevision) {
        pendingRefresh = true;
        return;
      }
      applySnapshot(fresh, snapRes.headers?.get?.("etag") || null);
      const message = "La sesión se actualizó. Revisá los valores y volvé a enviar.";
      if (currentModal() && modalMutation) {
        modalMutation.setError(message, { recoverable: true });
      } else {
        notice(message, true);
        if (kind === "worker" && form.isConnected && $("detail").open) {
          healthDetail({ feedback: { message, bad: true } });
        }
      }
      if (kind === "release" && currentRelease()) {
        guard.release();
        restoreReleaseTarget(body.get("repo"));
        refreshedModal = true;
        if (!modalMutation) $("warning").textContent = message;
      }
      return;
    }
    if (result.outcome === "network_error" && result.status === 0) throw Error();
    const payload = result.data;
    if (payload?.snapshot) applySnapshot(payload.snapshot, null);
    if (kind === "release-settings") {
      if (result.outcome === "ok" && payload?.result === "saved") {
        if (currentDetail()) $("detail").close();
        notice("Ajustes de release guardados.");
      } else if (currentDetail())
        dispatchModalError(result.outcome, payload?.error || "No se pudieron guardar los ajustes.");
      return;
    }
    if (kind === "worker") {
      const feedback = workerFeedback(
        payload?.result,
        payload?.error ||
          (result.outcome === "ok" ? "" : "No se pudieron guardar los cambios. Intentá de nuevo."),
      );
      const ok = result.outcome === "ok" && !feedback?.bad;
      if (ok) {
        if (feedback) notice(feedback.message, feedback.bad);
        if (payload?.snapshot && form.isConnected && $("detail").open) {
          healthDetail({ feedback, repo: body.get("repo") || $("repo").value });
        }
        return;
      }
      const message = feedback?.message || "No se pudieron guardar los cambios. Intentá de nuevo.";
      if (currentDetail() && modalMutation) {
        dispatchModalError(result.outcome, message);
      } else {
        notice(message, true);
        if (form.isConnected && $("detail").open)
          healthDetail({ feedback: { message, bad: true } });
      }
      return;
    }
    if (kind === "recover") {
      const ok = Boolean(payload?.ok ?? payload?.result === "requeued");
      if (ok && currentDetail()) $("detail").close();
      const fallback =
        payload?.reason ||
        payload?.error ||
        "No se pudo verificar el lote en GitHub. Volvé a intentarlo más tarde.";
      const feedback = ok
        ? recoverFeedback(payload?.result || "requeued", fallback)
        : payload?.reason || payload?.error
          ? { message: payload.reason || payload.error, bad: true }
          : recoverFeedback(payload?.result, fallback);
      if (feedback) {
        if (!ok && currentDetail() && modalMutation) {
          dispatchModalError(result.outcome, feedback.message);
        } else {
          notice(feedback.message, feedback.bad);
        }
      }
      return;
    }
    if (payload?.result === "queued" || payload?.result === "busy") {
      if (currentRelease()) $("modal").close();
      if (currentDetail()) $("detail").close();
      const feedback = releaseFeedback(payload.result);
      notice(feedback.message, feedback.bad);
      return;
    }
    const message =
      payload?.error ||
      workerFeedback(payload?.result)?.message ||
      "No se pudo crear la release. Intentá de nuevo.";
    if (currentModal() && modalMutation) {
      dispatchModalError(result.outcome, message);
    } else {
      notice(message, true);
    }
    if (currentRelease() && payload?.snapshot && !modalMutation?.isLocked?.()) {
      guard.release();
      restoreReleaseTarget(body.get("repo"));
      refreshedModal = true;
    } else if (
      currentRelease() &&
      payload?.snapshot &&
      modalMutation?.isLocked?.() &&
      hasReleaseTargetOptions()
    ) {
      $("target").disabled = false;
    }
    if (currentRelease() && !modalMutation) $("warning").textContent = message;
  } catch {
    const message = "No se pudo enviar la solicitud. Intentá de nuevo.";
    if (currentModal() && modalMutation) {
      modalMutation.setError(message, { recoverable: true, showRefresh: true });
    } else {
      notice(message, true);
      if (kind === "worker" && form.isConnected && $("detail").open)
        healthDetail({ feedback: { message, bad: true } });
      if (kind === "release" && currentRelease()) $("warning").textContent = message;
    }
  } finally {
    delete form.dataset.busy;
    if (modalMutation?.getState() === "submitting") {
      modalMutation.setIdle();
    }
    if (
      form.isConnected &&
      !refreshedModal &&
      !modalMutation?.isLocked?.() &&
      (kind === "worker" || currentRelease() || currentDetail())
    ) {
      guard.release();
    }
  }
}
let lastPayload = JSON.stringify(data);
let lastListPayload = null;
let refreshing = false;
let pendingRefresh = false;
let refreshBusyTimer = null;
let refreshSeq = 0;
// A refresh can move a running batch to the results list, or insert rows
// above the one being read. Preserve a visible row that survived the update.
function captureMapPosition() {
  const list = $("list");
  if ((!overview() && !diagnostics()) || loose || list.getBoundingClientRect().top >= 0) return;
  const visible = [];
  for (const control of list.querySelectorAll(".more[data-focus-key]")) {
    const row = control.parentElement;
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom <= 0 || top >= window.innerHeight) continue;
    const anchor = { key: control.dataset.focusKey, top };
    if (row.contains(document.activeElement)) visible.unshift(anchor);
    else visible.push(anchor);
  }
  return () => {
    for (const { key, top } of visible) {
      const row = list.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)?.parentElement;
      if (!row) continue;
      const delta = row.getBoundingClientRect().top - top;
      if (Math.abs(delta) >= 1) window.scrollBy({ top: delta, behavior: "instant" });
      break;
    }
  };
}

async function refresh({ manual = false, auto = false } = {}) {
  if (document.hidden) return;
  if (document.querySelector("dialog[open]")) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  // A slow or failed dashboard snapshot must not swallow a Loops refresh.
  if (manual && location.hash === "#loops") {
    await loopPanel.sync();
    loopPanel.display();
    return;
  }
  if (refreshing) return;
  const seq = ++refreshSeq;
  if (refreshBusyTimer !== null) {
    clearTimeout(refreshBusyTimer);
    refreshBusyTimer = null;
  }
  const revision = mutationRevision;
  const csrf = data.csrf;
  refreshing = true;
  const shouldLoadLoops = location.hash === "#loops" && !(auto && loopPanel.polling());
  const loopRead = shouldLoadLoops
    ? loopPanel.load().then((changed) => {
        if (changed !== false) loopPanel.display();
      })
    : null;
  const shouldReloadTasks = !auto && (tasksView() || (overview() && activityBoard.workspace));
  const tasksRead = shouldReloadTasks ? tasksPanel.reload() : null;
  $("refresh").setAttribute("aria-busy", "true");
  try {
    const releases = location.hash === "#releases";
    const loops = location.hash === "#loops";
    const groups = diagnostics() && !loose;
    const needList =
      !releases &&
      !loops &&
      location.hash !== "#configuracion" &&
      !tasksView() &&
      !canUseSnapshotList(groups);
    const listUrl = needList ? buildListUrl(groups) : null;
    const canCondList = Boolean(needList && listUrl === lastListUrl && lastListData);
    const listSeqAtStart = listSeq;
    const signal = AbortSignal.timeout(15000);
    const dataHeaders = { "X-Stitch-Snapshot": "2" };
    if (dataEtag) dataHeaders["If-None-Match"] = dataEtag;
    const dataFetchOpts = { signal, headers: dataHeaders };
    const [res, prefetchedData] = await Promise.all([
      fetchDashboard("/dashboard/data", dataFetchOpts),
      needList
        ? fetchListPage(listUrl, signal, { conditional: canCondList })
        : Promise.resolve(undefined),
    ]);
    if (!res || (needList && prefetchedData === null)) {
      return;
    }
    const dataNotModified = res.status === 304;
    if (!dataNotModified && !res.ok) throw Error();
    const nextDataEtag = dataNotModified ? dataEtag : res.headers?.get?.("etag") || null;
    const raw = dataNotModified ? null : await res.text();
    if (
      revision !== mutationRevision ||
      data.csrf !== csrf ||
      document.querySelector("dialog[open]")
    ) {
      pendingRefresh = true;
      return;
    }
    if (
      listSeqAtStart !== listSeq ||
      (needList && listUrl !== buildListUrl(diagnostics() && !loose))
    )
      return;
    const listNotModified = needList && prefetchedData === NOT_MODIFIED;
    const resolvedListData = listNotModified ? lastListData : prefetchedData;
    const rawList =
      needList && !listNotModified && resolvedListData ? JSON.stringify(resolvedListData) : null;
    const restoreMap = auto && (overview() || groups) ? captureMapPosition() : undefined;
    const dataUnchanged = dataNotModified || raw === lastPayload;
    const listUnchanged = !needList || listNotModified || rawList === lastListPayload;
    if (dataUnchanged && listUnchanged) {
      dataEtag = nextDataEtag;
      if (needList && !listNotModified && resolvedListData) {
        lastListUrl = listUrl;
        lastListData = resolvedListData;
      }
      if (location.hash !== "#loops") showStatus();
      if (overview()) {
        const focused = document.activeElement;
        const focusTarget = captureFocusTarget(focused);
        renderProjectBoard(visibleRepos());
        if (focused && !focused.isConnected) restoreFocusIfUnfocused(focusTarget);
      }
      if ($("notice").dataset.sync) clearNotice();
      restoreMap?.();
      return;
    }
    const fresh = dataNotModified ? data : JSON.parse(raw);
    const csrfChanged = fresh.csrf !== data.csrf;
    const prefetchedList =
      needList && resolvedListData
        ? { groups, url: listUrl, seq: listSeqAtStart, data: resolvedListData }
        : undefined;
    const focused = document.activeElement;
    const focusTarget = captureFocusTarget(focused);
    if (!dataNotModified) {
      lastPayload = raw;
      dataEtag = nextDataEtag;
      data = fresh;
    }
    if (needList && !listNotModified && resolvedListData) {
      lastListUrl = listUrl;
      lastListData = resolvedListData;
      lastListPayload = rawList;
    } else if (!needList) {
      lastListUrl = null;
      lastListData = null;
      lastListPayload = null;
    }
    if (csrfChanged) updateCsrf(data.csrf);
    display(prefetchedList);
    // A live update should not drop keyboard focus from a row or chart.
    if (focused && !focused.isConnected) {
      restoreFocusIfUnfocused(focusTarget);
    }
    if ($("notice").dataset.sync) clearNotice();
    restoreMap?.();
  } catch {
    notice(
      location.hash === "#loops"
        ? "No se pudo actualizar el resumen general. Los loops se consultan por separado."
        : "No se pudo actualizar el panel. Se muestran los últimos datos disponibles.",
      true,
      {
        label: "Reintentar",
        onClick: () => refresh(),
      },
    );
    $("notice").dataset.sync = "error";
  } finally {
    await Promise.allSettled([loopRead, tasksRead]);
    refreshing = false;
    if (seq === refreshSeq) {
      refreshBusyTimer = setTimeout(() => {
        refreshBusyTimer = null;
        if (seq === refreshSeq) $("refresh").removeAttribute("aria-busy");
      }, 500);
    }
  }
}
// Vista por tarea (#tareas). It reads the same private endpoints as the other
// sections and explains the worker's own reasons without changing any decision.
const taskSteps = ["Código", "Revisión", "CI", "develop"];
const taskLanes = {
  work: ["blue", "pulse"],
  you: ["purple", "edit"],
  wait: ["orange", "clock"],
  change: ["pink", "warning"],
};
// [reason, lane, step, title, how it continues, timing]. The first match wins.
// An unknown reason keeps its original text instead of a guessed explanation.
const taskRules = [
  [/Stitch está trabajando/, "work", 0, "Stitch escribe código", "Al terminar, vuelve a revisión."],
  [
    /propuesta para resolver|Aplicando la solución/,
    "work",
    0,
    "Resolviendo conflictos",
    "Al terminar, vuelve a revisión.",
  ],
  [/resultado de la rutina de (\w+)/, "work", 1, "Lo revisa $1", "Si aprueba, pasa a CI.", "hour"],
  [/^(\w+) está revisando/, "work", 1, "Lo revisa $1", "Si aprueba, pasa a CI.", "hour"],
  [/El PR está en revisión/, "work", 1, "En revisión", "Si aprueba, pasa a CI."],
  [/^CI de respaldo/, "work", 2, "Corre el CI en la PC", "Si pasa, se integra en develop."],
  [
    /Se comprueban el CI|controles de CI/,
    "work",
    2,
    "Corre el CI",
    "Si pasa, se integra en develop.",
  ],
  [/Se está integrando/, "work", 3, "Integrando en develop", "Falta confirmar el merge."],
  [/Se confirma el merge/, "work", 3, "Cerrando los PRs", "El merge ya está hecho."],
  [
    /pausa global|proyecto está en pausa|revisiones nuevas están en pausa|están en pausa\.$/i,
    "you",
    1,
    "Está en pausa",
    "Sigue cuando lo reanudes en Configuración.",
  ],
  [
    /cupo de revisiones en cero|API en cero/,
    "you",
    1,
    "Tiene el cupo en cero",
    "Sigue cuando subas el límite en Configuración.",
  ],
  [
    /pago[\s\S]*aprobación automática|aprobación automática[\s\S]*pago/i,
    "you",
    1,
    "Cambia pagos",
    "El worker no aprueba solo los cambios en pagos.",
  ],
  [
    /aprobación automática/,
    "you",
    1,
    "Queda fuera de la aprobación automática",
    "Revisalo antes de integrar.",
  ],
  [/Supera el límite de/, "you", 1, "Es demasiado grande", "Revisalo antes de integrar."],
  [
    /afecta credenciales|configuración protegida/,
    "you",
    1,
    "Toca configuración protegida",
    "Revisalo antes de integrar.",
  ],
  [
    /está en borrador/i,
    "you",
    0,
    "Está en borrador",
    "Sigue cuando lo marques como listo en GitHub.",
  ],
  [
    /próxima sincronización|sincronización de GitHub|cierre en GitHub/,
    "wait",
    0,
    "Falta sincronizar con GitHub",
    "El worker lo comprueba en la próxima sincronización.",
    "loop",
  ],
  [
    /^Espera a que termine la integración de (#[\d#, ]+)\./,
    "wait",
    1,
    "Espera al $1",
    "Empieza cuando termine esa integración.",
    "after",
  ],
  [
    /^Espera el CI en la PC del PR (#\d+)/,
    "wait",
    1,
    "Espera el CI del $1",
    "Empieza cuando termine ese CI.",
    "pc",
  ],
  [
    /Pendiente de verificación antes de enviarlo a (?!la rutina)(\w+)/,
    "wait",
    1,
    "Falta enviarlo a revisión",
    "El worker lo verifica y se lo ofrece a $1.",
    "loop",
  ],
  [
    /Pendiente de verificación antes de enviarlo a la rutina de (\w+)/,
    "wait",
    1,
    "Falta enviarlo a revisión",
    "El worker lo verifica y se lo manda a $1, que tiene hasta 1 h.",
    "loop",
  ],
  [
    /^Revisión recibida/,
    "wait",
    1,
    "Falta la comprobación final",
    "Ya tiene revisión. Loop la compara con develop.",
    "loop",
  ],
  [
    /^En cola para (\w+) en la PC/,
    "wait",
    1,
    "En cola para $1",
    "La PC tiene 5 minutos para tomarla.",
    "loop",
  ],
  [
    /no tomó la revisión en 5 minutos/,
    "wait",
    1,
    "La PC no la tomó a tiempo",
    "Loop verifica el PR y la vuelve a ofrecer.",
    "loop",
  ],
  [
    /^Aprobado para integrar en lote/,
    "wait",
    2,
    "Aprobado, espera CI",
    "El worker verifica el lote antes de correr el CI.",
    "cycle",
  ],
  [
    /^(\w+) no devolvió resultado después de una hora/,
    "wait",
    1,
    "$1 no respondió",
    "El worker busca la respuesta tardía y puede reintentar una vez.",
  ],
  [
    /requiere una revisión aprobada|espera una revisión nueva/,
    "wait",
    1,
    "Falta una revisión nueva",
    "Sigue cuando llegue esa revisión.",
  ],
  [
    /sugerencia ya no está activa/,
    "wait",
    0,
    "Falta confirmar el descarte",
    "Sigue cuando Loop confirme que ya no hace falta.",
  ],
  [
    /turnos están ocupados/,
    "wait",
    1,
    "Espera un turno libre",
    "Empieza cuando termine otra integración.",
  ],
  [
    /agotó (?:el|su) cupo|cupo restante|verificación de cupo/,
    "wait",
    1,
    "Sin cupo de revisiones",
    "Sigue cuando se libere el próximo lugar.",
    "quota",
  ],
  [/corrección está en cola/, "wait", 0, "Falló el CI", "La corrección ya está en cola.", "cycle"],
  [
    /preparando una release/,
    "wait",
    3,
    "Se prepara una release",
    "Sigue cuando termine la release.",
  ],
  [/Esperando otro commit/, "change", 0, "Espera un commit de Stitch", "Ya se le pidió el cambio."],
  [
    /^Revisión de (\w+) sin confirmar/,
    "change",
    1,
    "Se cortó la revisión de $1",
    "Se repite con otro commit o si avanza develop.",
  ],
  [
    /^El parche|evidencia|control(?:es)? .*regresión|corrección antes del reintento/,
    "change",
    0,
    "La revisión pidió cambios",
    "Se vuelve a revisar con un commit nuevo.",
  ],
];
const taskMinute = 60_000;
const clip = (text, max = 150) =>
  text.length > max ? text.slice(0, max).replace(/\s+\S*$/, "") + "…" : text;

function explainTask({ status, reason = "", until }) {
  const known = taskRules.find(([pattern]) => pattern.test(reason));
  if (known) {
    const [pattern, lane, step, title, how, timing = ""] = known;
    const match = pattern.exec(reason)[1] ?? "";
    const fill = (text) => text.replace("$1", match);
    return { lane, step, title: fill(title), how: fill(how), timing, until };
  }
  const text = clip(reason) || "Sin motivo registrado.";
  if (status === "active") return { lane: "work", step: 1, title: "En curso", how: text, until };
  if (status === "manual")
    return { lane: "you", step: 1, title: "Necesita tu revisión", how: text, until };
  if (status === "eligible")
    return { lane: "wait", step: 1, title: "En cola", how: text, timing: "cycle", until };
  // Reviewers write free-form objections. Anything else stays literal.
  if (reason.length > 150)
    return {
      lane: "change",
      step: 0,
      title: "La revisión pidió cambios",
      how: "Se vuelve a revisar con un commit nuevo.",
    };
  return { lane: "change", step: 1, title: "Bloqueado", how: text, until };
}

function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / taskMinute));
  if (minutes < 60) return minutes + " min";
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return Math.floor(hours / 24) + plural(Math.floor(hours / 24), " día", " días");
  return hours + " h" + (minutes % 60 ? " " + (minutes % 60) + " min" : "");
}

const queueClosed = () => ["draining", "deploying"].includes(data.rollout?.phase);
// The worker reopens its queue one hour after closing it if work never ends.
const queueReopens = () => data.rollout.drain + 60 * taskMinute;

function taskTiming(task, now) {
  const { lane, timing, until, since } = task;
  if (until > now) {
    const label = lane === "work" ? "como máximo" : "próximo intento";
    return [duration(until - now), label + " · " + timeOfDay(until)];
  }
  if (lane === "you") return ["Cuando decidas", ""];
  if (lane === "work") {
    if (since) return [duration(now - since), task.sinceLabel];
    return timing === "hour" ? ["Hasta 1 h", "límite de la revisión"] : ["Ahora", ""];
  }
  if (lane === "wait") {
    if (["loop", "cycle"].includes(timing) && queueClosed())
      return data.rollout.phase === "draining" && queueReopens() > now
        ? [duration(queueReopens() - now), "como máximo · cola cerrada"]
        : ["Al actualizarse", "cola cerrada"];
    if (timing === "loop") return ["~1 min", "próximo intento"];
    if (timing === "cycle")
      return ["~" + (data.quota?.busySeconds ?? 30) + " s", "próximo intento"];
    if (timing === "after") return ["Después", ""];
    if (timing === "quota" && data.quota?.nextAt > now)
      return [duration(data.quota.nextAt - now), "a las " + timeOfDay(data.quota.nextAt)];
  }
  return ["Sin hora", ""];
}

// A Stitch task and its PR are one piece of work. The PR is known only when
// the planner reports a single task for the project.
function collectTasks(rows, activity, now) {
  const tasks = [];
  const taken = new Set();
  const key = (repo, num) => repo + "/" + num;
  const byPR = new Map(rows.map((r) => [key(r.repo, r.num), r]));
  const turns = new Map(data.turns?.map((t) => [t.repo, t]));
  for (const t of activity?.loops ?? []) {
    // Reviews of finished tasks are also reported by their PR.
    if (/_(?:REVIEW|QUEUED)$/.test(t.state)) continue;
    const running = activity.loops.filter((o) => o.repo === t.repo && o.state === "ACTIVE");
    const work = (activity.usage?.background ?? []).filter((w) => w.repo === t.repo && w.tasks);
    const num =
      t.state === "ACTIVE" && running.length === 1 && work.length === 1 && work[0].tasks === 1
        ? work[0].pr
        : undefined;
    const row = num && byPR.get(key(t.repo, num));
    if (row) taken.add(key(t.repo, num));
    const base = {
      repo: t.repo,
      updated: t.updated,
      step: 0,
      prs: [row ?? { repo: t.repo, title: t.title }],
    };
    if (t.paused)
      tasks.push({
        ...base,
        lane: "you",
        title: "Está en pausa",
        how: "Sigue cuando lo reanudes en Configuración.",
      });
    else if (t.state === "ACTIVE")
      tasks.push({
        ...base,
        lane: "work",
        title: "Stitch escribe código",
        how:
          row?.processing.status === "manual"
            ? "Al terminar, te toca revisarlo."
            : "Al terminar, pasa a revisión.",
        since: t.updated,
        sinceLabel: t.stale ? "sin actualizar" : "desde el último avance",
      });
    else if (t.state === "AWAITING_USER_INPUT")
      tasks.push({
        ...base,
        lane: "you",
        title: "Stitch te hizo una pregunta",
        how: "Sigue cuando respondas en la tarea.",
      });
    else if (t.state === "BLOCKED")
      tasks.push({
        ...base,
        lane: "change",
        title: "Tarea bloqueada",
        how: "Abrí Loops para ver el motivo.",
      });
    else
      tasks.push({
        ...base,
        lane: "wait",
        title: "Tarea en cola",
        how: "Stitch todavía no la empezó.",
      });
  }
  for (const r of rows) {
    if (taken.has(key(r.repo, r.num))) continue;
    const info = explainTask(r.processing);
    const turn = turns.get(r.repo);
    if (info.timing === "pc") info.until ??= turn?.pcUntil;
    const batch = activity?.batches?.find((b) => b.repo === r.repo && b.prs.includes(r.num));
    if (batch && info.lane === "work" && !info.until)
      Object.assign(info, { since: batch.started, sinceLabel: "en este intento" });
    tasks.push({
      ...info,
      repo: r.repo,
      prs: [r],
      updated: batch?.started,
      batch: batch?.prs.join(","),
    });
  }
  // Blocked dependency updates can have left the live worker already.
  const dependencies = new Map();
  for (const d of data.dependabot?.recent ?? [])
    if (["blocked", "unresolved"].includes(d.status)) dependencies.set(key(d.repo, d.pr), d);
  for (const d of activity?.dependencies ?? data.dependabot?.active ?? [])
    dependencies.set(key(d.repo, d.pr), d);
  for (const d of dependencies.values()) {
    const [label] = dependabotStates[d.status] ?? [d.status];
    const lane = { waiting: "wait", blocked: "you", unresolved: "you" }[d.status] ?? "work";
    tasks.push({
      repo: d.repo,
      prs: [{ repo: d.repo, num: d.pr, title: "Dependabot", external: true }],
      lane,
      step: d.status === "review" ? 1 : ["repair", "sync"].includes(d.status) ? 0 : 2,
      title: "Dependabot · " + label,
      how:
        lane === "you"
          ? [formatDependabotReason(d), "Revisalo en GitHub."].filter(Boolean).join(" ")
          : "Si pasa, se integra.",
      since: d.updated,
      sinceLabel: "desde el último avance",
    });
  }
  for (const x of activity?.releases ?? [])
    tasks.push({
      repo: x.repo,
      prs: [{ repo: x.repo, title: "Release " + x.version, release: true }],
      lane: x.state === "queued" ? "wait" : "work",
      step: 3,
      title: x.state === "queued" ? "Release en cola" : "Publicando una release",
      how: x.state === "queued" ? "Empieza cuando el proyecto quede libre." : "De develop a main.",
      since: x.started,
      sinceLabel: "en curso",
    });
  return groupTasks(tasks, now);
}

// Waiting PRs can share a reason without sharing a CI run.
function groupTasks(tasks, now) {
  const groups = new Map();
  for (const [index, task] of tasks.entries()) {
    const key = [task.repo, task.lane, task.step, task.title];
    if (!task.prs[0].num) key.push("task", index);
    else if (task.batch) key.push("batch", task.batch);
    else key.push("waiting", task.how, task.since);
    const id = JSON.stringify(key);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(task);
  }
  // Only observed activity belongs in the order. A retry deadline is in the future.
  const at = (value) => (value ? new Date(value).getTime() || 0 : 0);
  return [...groups]
    .map(([id, members]) => {
      const first = members[0];
      const group = { ...first, id, prs: members.flatMap((t) => t.prs) };
      if (members.some((t) => t.how !== first.how))
        group.how = members.map((t) => "#" + t.prs[0].num + " · " + t.how).join(" · ");
      for (const { until } of members) {
        if (until) group.until = Math.min(group.until ?? until, until);
      }
      const updated = Math.max(
        ...members.map((item) =>
          Math.max(at(item.updated), at(item.since), at(item.prs[0].updated)),
        ),
      );
      group.prs.sort((a, b) => at(b.updated) - at(a.updated));
      return { ...group, updated, time: taskTiming(group, now) };
    })
    .sort((a, b) => b.updated - a.updated);
}

function taskAlert(feed, now) {
  const worker = feed.activity?.worker;
  if (feed.failed)
    return {
      color: "pink",
      time: "Sin conexión",
      title: "No se pudo leer el estado del worker",
      detail: feed.at
        ? "Lo que ves es de las " + timeOfDay(feed.at) + ". Se vuelve a consultar solo."
        : "Se vuelve a consultar solo.",
      retry: true,
    };
  if (stopped("*"))
    return {
      color: "purple",
      time: "En pausa",
      title: "El worker está en pausa global",
      detail: "Sigue cuando lo reanudes en Configuración.",
    };
  if (worker?.state === "stale")
    return {
      color: "pink",
      time: worker.updated ? duration(now - Date.parse(worker.updated)) : "Sin ciclos",
      title: "El worker no completa un ciclo",
      detail: "Las tareas pueden estar frenadas. Revisá el servicio si sigue así.",
    };
  const update = data.rollout;
  const degraded = rolloutAlert(update);
  if (degraded)
    return update.phase === "reverted"
      ? {
          color: degraded.color,
          time: "Revertida",
          title: "Se restauró la versión anterior del worker",
          detail: "Falló la actualización. Revisá el registro del controlador.",
          status: true,
          compare: update.repo && update.live && update.sha ? update : null,
        }
      : {
          color: degraded.color,
          time: "Sin respuesta",
          title: "Esperando al controlador del worker",
          detail:
            "Hace más de cinco minutos que la PC no confirma la versión. La cola sigue activa.",
          status: true,
        };
  if (update?.phase === "deploying")
    return {
      color: "orange",
      time: "Ahora",
      title: "El worker se está actualizando",
      detail: "Vuelve a tomar trabajo cuando se verifique la versión nueva.",
    };
  if (update?.phase === "draining") {
    const left = queueReopens() - now;
    return {
      color: "orange",
      time: left > 0 ? "Hasta " + duration(left) : "En breve",
      title: "El worker no toma trabajo nuevo porque se va a actualizar",
      detail:
        (update.projects.length
          ? "Espera que termine " + update.projects.join(", ") + ". "
          : "Está por actualizarse. ") +
        (left > 0 ? "Si no puede, vuelve a las " + timeOfDay(queueReopens()) + "." : ""),
      postpone: true,
    };
  }
  if (update?.phase === "pending" && update.drain > now)
    return {
      color: "orange",
      time: "En " + duration(update.drain - now),
      title:
        "A las " + timeOfDay(update.drain) + " el worker deja de tomar trabajo para actualizarse",
      detail:
        "Vuelve apenas termine lo que está en curso y se actualice. Si no termina, vuelve a las " +
        timeOfDay(queueReopens()) +
        ".",
      postpone: true,
    };
  if (data.quota?.paused)
    return {
      color: "purple",
      time: "En pausa",
      title: "Las revisiones nuevas están en pausa",
      detail: "Siguen cuando las reanudes en Configuración.",
    };
}

function renderTaskAlert(alert, { onRetry, busy = false } = {}) {
  const box = div(
    "task-alert " + alert.color,
    el("strong", "task-alert-time", alert.time),
    div("task-alert-copy", el("h2", "", alert.title), el("p", "", alert.detail)),
  );
  if (alert.retry && onRetry) {
    const retry = button("btn", "", onRetry, "Reintentar");
    retry.type = "button";
    retry.disabled = busy;
    retry.dataset.focusKey = "task:retry";
    box.append(retry);
  }
  if (alert.postpone) {
    const form = workerForm("", "/dashboard/rollout");
    const send = Object.assign(el("button", "btn", "Posponer 1 h"), {
      name: "action",
      value: "postpone",
      type: "submit",
    });
    send.dataset.focusKey = "task:postpone";
    form.append(
      Object.assign(el("input"), { type: "hidden", name: "sha", value: data.rollout.sha }),
      send,
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      if (event.submitter) void submitMutation(form, event.submitter, "worker");
    };
    box.append(form);
  }
  if (alert.status || alert.compare) {
    const actions = div("task-alert-actions");
    if (alert.status) {
      const openStatus = Object.assign(
        button("btn", "", () => healthDetail({ tab: "status" }), "Ver estado"),
        { type: "button" },
      );
      openStatus.dataset.focusKey = "task:status";
      actions.append(openStatus);
    }
    if (alert.compare) {
      actions.append(
        githubLink(
          alert.compare.repo,
          "/compare/" + alert.compare.live + "..." + alert.compare.sha,
          "text-link",
          "Ver cambios",
          icon("external"),
        ),
      );
    }
    box.append(actions);
  }
  return box;
}

function taskSource(pr) {
  const open = pr.release
    ? () => openProjectView(pr.repo, "releases")
    : !pr.num
      ? () => openProjectView(pr.repo, "loops")
      : () => prDetail(pr);
  const name = pr.num ? "#" + pr.num : pr.release ? "Release" : "Tarea";
  const title = pr.release ? pr.title.replace(/^Release /, "") : pr.title || "";
  const content = [
    icon(pr.release ? "rocket" : pr.num ? "pull" : "loops"),
    el("strong", "", name),
    span("truncate", title),
  ];
  const node = pr.external
    ? link(pr.repo, pr.num, ...content)
    : button("", "Ver " + name + " de " + pr.repo + " · " + title, open, ...content);
  node.className = "task-source flex";
  node.title = pr.processing?.reason || title;
  node.dataset.focusKey = "task:pr:" + pr.repo + ":" + (pr.num ?? title) + ":" + (pr.sha ?? "");
  if (pr.num && !pr.external) node.setAttribute("aria-haspopup", "dialog");
  return node;
}

const taskSourceHeight = 38;
function taskMerge(count) {
  const height = count * taskSourceHeight - 6;
  const middle = height / 2;
  const lines = svg("svg", {
    class: "task-merge",
    viewBox: "0 0 40 " + height,
    width: 40,
    height,
    "aria-hidden": true,
  });
  for (let i = 0; i < count; i++) {
    const y = i * taskSourceHeight + 16;
    lines.append(svg("path", { d: `M0 ${y}C24 ${y} 16 ${middle} 40 ${middle}` }));
  }
  return lines;
}

function taskFlow(task, symbol) {
  const flow = el("ol", "task-flow");
  flow.setAttribute("aria-label", "Recorrido");
  taskSteps.forEach((name, i) => {
    const state = i < task.step ? "done" : i === task.step ? "current" : "next";
    const step = el(
      "li",
      state,
      icon(state === "done" ? "check" : state === "current" ? symbol : "next"),
      name,
      span(
        "sr-only",
        state === "done" ? " · listo" : state === "current" ? " · " + task.title : " · pendiente",
      ),
    );
    if (state === "current") step.setAttribute("aria-current", "step");
    flow.append(step);
  });
  return flow;
}

function renderTask(task, expanded, toggle) {
  const [color, symbol] = taskLanes[task.lane];
  const count = task.prs.length;
  const loose = !task.batch && count > 1;
  const all = count === 1 || (expanded ?? count <= 4);
  const shown = all ? task.prs : task.prs.slice(0, Math.min(3, count - 1));
  const sources = shown.map(taskSource);
  const actions = [];
  if (task.title === "Está en pausa" && data.stopped) {
    const pause = button(
      "text-link",
      "Ver pausas de " + task.repo,
      () => healthDetail({ tab: "pause", repo: task.repo }),
      "Ver pausas",
    );
    pause.dataset.focusKey = "pause:" + task.id;
    actions.push(pause);
  }
  if (loose)
    sources.unshift(
      el("p", "task-count", count + " PRs con el mismo estado · " + taskSteps[task.step]),
    );
  if (count > 1) {
    const more = button(
      "task-source task-more",
      "",
      () => toggle(!all),
      all ? "Ver menos" : "Ver " + (count - shown.length) + " más",
    );
    more.dataset.focusKey = "task:more:" + task.id;
    more.setAttribute("aria-expanded", String(all));
    if (loose) sources.push(more);
    else actions.push(more);
  }
  const [value, note] = task.time;
  const row = el(
    "li",
    "task-row " + color + (loose ? " loose" : ""),
    div(
      "task-project flex",
      span("project-icon " + task.repo, icon(task.repo)),
      div("", task.repo, taskActivity(task.updated)),
    ),
    div(
      "task-path",
      div("task-sources", ...sources),
      ...(loose ? [] : [taskMerge(shown.length), taskFlow(task, symbol)]),
    ),
    div(
      "task-status",
      el("h3", "", task.title),
      div("task-time", el("strong", "", value), span("", note)),
      el("p", "", task.how),
      ...actions,
    ),
  );
  row.dataset.state = task.lane;
  return row;
}

function taskActivity(at) {
  const minutes = Math.floor((Date.now() - at) / taskMinute);
  const label = !at ? "Sin fecha" : minutes < 1 ? "Ahora" : duration(minutes * taskMinute);
  const stamp = el("time", "task-activity", label);
  stamp.title = at
    ? "Última actividad · " +
      new Date(at).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }) +
      " ART"
    : "Sin actividad fechada";
  stamp.setAttribute("aria-label", stamp.title);
  if (at) stamp.setAttribute("datetime", new Date(at).toISOString());
  return stamp;
}

function createTasksPanel() {
  const visible = () => tasksView() || (activityBoard?.workspace && overview());
  let filter = "";
  const feed = { rows: null, activity: null, at: 0, failed: false };
  const expanded = new Map();
  const pageCache = new Map();
  let cachedRepo = null;
  let timer = null;
  let loading = false;
  let inFlightRepo = null;
  let inFlightLoad = null;
  let activityRetrying = 0;
  let loadSeq = 0;
  let rowsAt = 0;
  let activityAt = 0;
  let rowsFailed = false;
  let activityFailed = false;
  let signature = "";

  function syncFeedStatus() {
    feed.failed = rowsFailed || activityFailed;
    if (rowsFailed && activityFailed) {
      feed.at = rowsAt && activityAt ? Math.min(rowsAt, activityAt) : 0;
    } else if (activityFailed) {
      feed.at = activityAt;
    } else if (rowsFailed) {
      feed.at = rowsAt;
    } else {
      feed.at = Math.max(rowsAt, activityAt);
    }
  }

  function syncActivity() {
    if (!activityBoard) return;
    const wasOffline = activityFailed;
    feed.activity = activityBoard.last ?? null;
    activityFailed = Boolean(activityBoard.offline);
    if ((!activityFailed || !activityAt) && activityBoard.at) activityAt = activityBoard.at;
    syncFeedStatus();
    if (wasOffline && !activityFailed && rowsFailed && visible()) void load();
  }
  if (activityBoard?.listeners) {
    activityBoard.listeners.add(() => {
      syncActivity();
      if (visible()) render();
    });
  }
  syncActivity();

  function rowsUrl(next, repo) {
    let url = "/dashboard/prs?category=open&pageSize=50&page=" + next;
    if (repo) url += "&repo=" + encodeURIComponent(repo);
    return url;
  }
  async function readRows(repo, seq) {
    const rows = [];
    const nextCache = new Map();
    let allNotModified = true;
    let finalPages = 1;
    for (let next = 0, pages = 1; next < pages; next++) {
      const url = rowsUrl(next, repo);
      const cached = pageCache.get(next);
      const etag = cached && cached.url === url ? cached.etag : null;
      const init = etag
        ? { signal: AbortSignal.timeout(15000), headers: { "If-None-Match": etag } }
        : { signal: AbortSignal.timeout(15000) };
      const res = await fetchDashboard(url, init);
      if (!res) return null;
      if (res.status === 304 && cached && cached.url === url) {
        const nextEtag = res.headers?.get?.("etag") || cached.etag;
        nextCache.set(next, { ...cached, etag: nextEtag });
        rows.push(...cached.items);
        pages = cached.pages;
      } else {
        if (!res.ok) throw Error("tasks_unavailable");
        const nextEtag = res.headers?.get?.("etag") || null;
        const result = await res.json();
        nextCache.set(next, { url, etag: nextEtag, items: result.items, pages: result.pages });
        rows.push(...result.items);
        pages = result.pages;
        allNotModified = false;
      }
      finalPages = pages;
    }
    if (seq === null) return { rows };
    if (seq !== loadSeq || cachedRepo !== repo) return null;
    pageCache.clear();
    const keepPages = Math.max(finalPages, 1);
    for (const [key, entry] of nextCache) {
      if (key < keepPages) pageCache.set(key, entry);
    }
    if (allNotModified && feed.rows) return { notModified: true, rows: feed.rows };
    // The list can shift between pages.
    return {
      notModified: false,
      rows: [...new Map(rows.map((r) => [r.repo + "/" + r.num, r])).values()].filter(
        (r) => r.state === "OPEN" && r.processing && !r.integration,
      ),
    };
  }
  async function load() {
    if (document.hidden) return;
    const repo = $("repo").value;
    if (repo !== cachedRepo) {
      pageCache.clear();
      cachedRepo = repo;
    }
    if (loading && inFlightRepo === repo) return inFlightLoad;
    const seq = ++loadSeq;
    loading = true;
    inFlightRepo = repo;
    if (visible() && feed.failed) render();
    const run = (async () => {
      try {
        const result = await readRows(repo, seq);
        if (!result || seq !== loadSeq) return;
        rowsFailed = false;
        rowsAt = Date.now();
        feed.rows = result.rows;
        syncFeedStatus();
      } catch {
        if (seq !== loadSeq) return;
        rowsFailed = true;
        syncFeedStatus();
      } finally {
        if (seq === loadSeq) {
          loading = false;
          inFlightRepo = null;
          inFlightLoad = null;
        }
      }
      if (visible()) render();
    })();
    inFlightLoad = run;
    return run;
  }
  function schedule() {
    if (timer !== null) return;
    timer = setTimeout(async () => {
      timer = null;
      if (!visible()) return;
      await load();
      schedule();
    }, 10000);
  }
  async function reload() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const retryActivity =
      !document.hidden && activityFailed && typeof activityBoard?.poll === "function";
    if (retryActivity) {
      activityRetrying++;
      if (visible() && feed.failed) render();
    }
    try {
      const reads = [load()];
      if (retryActivity) reads.push(Promise.resolve(activityBoard.poll()));
      await Promise.all(reads);
    } finally {
      if (retryActivity) {
        activityRetrying = Math.max(0, activityRetrying - 1);
        if (visible()) render();
      }
    }
    if (visible()) schedule();
  }
  function render() {
    const now = Date.now();
    const repo = $("repo").value;
    const box = $("tasks-view");
    const alert = taskAlert(feed, now);
    const retryBusy = Boolean(alert?.retry && (loading || activityRetrying > 0));
    const tasks = feed.rows
      ? collectTasks(feed.rows, feed.activity, now).filter((t) => !repo || t.repo === repo)
      : null;
    // Redraw only when something visible changed, so reading and focus stay put.
    const view = JSON.stringify([
      alert,
      retryBusy,
      tasksView(),
      filter,
      repo,
      [...expanded],
      data.csrf,
      data.quota?.usedTurns,
      tasks?.map((t) => [
        t.id,
        t.time,
        t.updated,
        t.updated ? Math.floor((now - t.updated) / taskMinute) : 0,
        t.how,
        t.prs.map((p) => [p.num, p.title, p.sha, p.processing?.reason]),
      ]),
    ]);
    if (view === signature) return;
    signature = view;
    const focused = document.activeElement;
    const target = captureFocusTarget(focused);
    const content = alert
      ? [renderTaskAlert(alert, { onRetry: () => void reload(), busy: retryBusy })]
      : [];
    if (!tasksView()) {
      activityBoard.workspace.renderQueue(tasks, feed.rows, content);
      if (focused && !focused.isConnected) restoreFocusIfUnfocused(target);
      return;
    }
    if (!tasks) {
      if (!alert)
        content.push(div("detail-loading flex", span("spinner"), span("", "Cargando tareas…")));
    } else {
      const tabs = div("view-tabs flex");
      const matches = (task, key) =>
        !key || (key === "blocked" ? ["you", "change"].includes(task.lane) : task.lane === key);
      for (const [key, name] of [
        ["", "Activas"],
        ["work", "En curso"],
        ["wait", "En espera"],
        ["blocked", "Bloqueadas"],
      ]) {
        const total = tasks.filter((task) => matches(task, key)).length;
        const tab = button(
          "",
          "",
          () => {
            filter = key;
            render();
          },
          name,
          span("section-count", total),
        );
        tab.dataset.focusKey = "task:filter:" + key;
        tab.setAttribute("aria-pressed", String(filter === key));
        tabs.append(tab);
      }
      const shown = tasks.filter((task) => matches(task, filter));
      const { usedTurns, activeRepos, parallelBatches } = data.quota ?? {};
      const used = usedTurns ?? activeRepos?.length;
      const heading = div(
        "task-lane-head flex",
        el("h2", "task-lane-title", "Cola de trabajo", span("section-count", shown.length)),
      );
      if (used != null && parallelBatches != null)
        heading.append(
          span("task-turns", used + " de " + parallelBatches + " turnos globales en uso"),
        );
      const rows = shown.map((task) =>
        renderTask(task, expanded.get(task.id), (open) => {
          expanded.set(task.id, open);
          render();
        }),
      );
      content.push(
        tabs,
        el(
          "section",
          "card task-lane",
          heading,
          rows.length ? el("ul", "", ...rows) : div("empty", "No hay tareas en este estado."),
        ),
      );
      const repos = repo ? [repo] : data.prRepos;
      const idle = repos.filter((name) => !tasks.some((t) => t.repo === name));
      if (idle.length) content.push(el("p", "task-idle", "Sin tareas: " + idle.join(", ") + "."));
    }
    box.replaceChildren(...content);
    if (focused && !focused.isConnected) restoreFocusIfUnfocused(target);
  }
  return {
    showAll() {
      filter = "";
    },
    async search(repo) {
      if (repo === cachedRepo && feed.rows && !rowsFailed && Date.now() - rowsAt < 10000)
        return feed.rows;
      try {
        const result = await readRows(repo, null);
        return (
          result && [
            ...new Map(
              result.rows
                .filter((r) => r.state === "OPEN" && !r.integration)
                .map((r) => [r.repo + "/" + r.num, r]),
            ).values(),
          ]
        );
      } catch {
        return null;
      }
    },
    display() {
      const repo = $("repo").value;
      const repoChanged = cachedRepo !== null && repo !== cachedRepo;
      if (repoChanged) {
        filter = "";
        pageCache.clear();
        cachedRepo = repo;
        feed.rows = null;
        rowsAt = 0;
        loadSeq++;
        loading = false;
        inFlightRepo = null;
        inFlightLoad = null;
      } else if (cachedRepo === null) {
        cachedRepo = repo;
      }
      syncActivity();
      signature = "";
      render();
      if (!feed.rows || repoChanged || !rowsAt || Date.now() - rowsAt > 5000) void load();
      schedule();
    },
    reload,
  };
}

const tasksPanel = createTasksPanel();
const loopPanel = createLoopPanel();
$("worker").onclick = () => healthDetail();
if (depActiveBtn) {
  depActiveBtn.onclick = () => healthDetail({ tab: "status", expandDependabot: true });
}
$("global-limits").onclick = () => healthDetail({ tab: "limits" });
$("actionable-pr").onclick = () => openQueue($("repo").value, "", "actionable");
$("integration-pr").onclick = () => openQueue($("repo").value, "", "integration");
const accountService = $("account-service");
if (accountService) {
  accountService.onclick = () => {
    const account = $("account");
    if (account) {
      account.open = false;
      account.querySelector("summary")?.focus({ preventScroll: true });
    }
    healthDetail();
  };
}
$("refresh").onclick = () => refresh({ manual: true });
$("repo").onchange = () => {
  page = 0;
  loopPanel.reset();
  display();
};
const releaseForm = $("modal").querySelector("form");
const releaseBodyEl = releaseForm?.querySelector?.(".dialog-body");
const releaseTitleEl = $("create-title");
const findReleaseLead = (box) =>
  Array.from(box?.children || []).find((n) => n.tagName === "P" && !n.id && !n.className) || null;
const releaseLeadEl = findReleaseLead(releaseBodyEl) || findReleaseLead(releaseForm);
const releaseSubmitSvg = $("submit")?.querySelector?.("svg");
const releaseSubmitIcon =
  releaseSubmitSvg?.tagName?.toLowerCase?.() === "svg" ? releaseSubmitSvg : null;
const defaultReleaseTitle = releaseTitleEl?.textContent || "Crear release manual";
const defaultReleaseLead =
  releaseLeadEl?.textContent ||
  "Si hay cambios, Stitch creará una rama desde develop. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción.";
const defaultReleaseSubmit = "Encolar release";
let releaseRetry = null;
let releaseRetryInput = null;
function syncReleaseRetryInput() {
  if (!releaseForm) return;
  if (releaseRetry?.version) {
    if (!releaseRetryInput) {
      releaseRetryInput = Object.assign(el("input"), { type: "hidden", name: "retry" });
    }
    releaseRetryInput.disabled = false;
    releaseRetryInput.value = releaseRetry.version;
    if (!releaseForm.contains?.(releaseRetryInput)) releaseForm.append(releaseRetryInput);
  } else if (releaseRetryInput) {
    releaseRetryInput.value = "";
    releaseRetryInput.disabled = true;
    releaseRetryInput.remove?.();
  }
}
function isLatestRelease(release, latest = latestReleaseFor(release?.repo)) {
  return Boolean(
    release && latest && latest.version === release.version && latest.start === release.start,
  );
}
function productionRetryHelp(repo) {
  return repo === data.releaseRunner
    ? "Solo comprueba el commit publicado. Si GitHub bloquea los jobs por facturación, la PC verifica los cuatro checks y prueba la tienda."
    : "Solo comprueba la publicación del commit integrado.";
}
function releaseRetryCopy(release, repo = release?.repo) {
  return {
    help: release?.merge
      ? productionRetryHelp(repo)
      : release?.onlyPR
        ? "Actualiza el PR y comprueba el CI sin publicar."
        : "Reanuda la solicitud y verifica el PR y sus checks antes de publicar.",
    actionLabel: release?.merge ? "Verificar producción" : "Reintentar release",
  };
}
const LEGACY_CREATION_INTERRUPTED = "Creation interrupted. Inspect branch before retrying.";
function isUnretryableCreationInterrupted(release) {
  return Boolean(
    release &&
      !release.merge &&
      !release.pr &&
      !release.recoverable &&
      (release.reason?.code === "creation_interrupted" ||
        release.message === LEGACY_CREATION_INTERRUPTED),
  );
}
function releaseRetryBlockReason(retry, latest = latestReleaseFor(retry?.repo)) {
  if (!retry) return "";
  if (latest && !isLatestRelease(retry, latest)) {
    return (
      "Ya existe una release posterior (" +
      latest.version +
      " · " +
      releaseState(latest.state, latest.reason)[0] +
      ")."
    );
  }
  if (latest && !["failed", "blocked"].includes(latest.state)) {
    return (
      "La release cambió de estado (" +
      releaseState(latest.state, latest.reason)[0] +
      "). Actualizá el panel."
    );
  }
  if (isUnretryableCreationInterrupted(latest ?? retry)) {
    return "La creación de esta release se interrumpió y no se puede reintentar. Inspeccioná la rama en GitHub y creá una nueva release.";
  }
  if (!latest) {
    return "No se puede confirmar si esta release es la última del proyecto. Actualizá el panel para reintentar.";
  }
  return "";
}
function setReleaseRetry(release) {
  releaseRetry =
    release?.repo && release.version
      ? {
          repo: release.repo,
          version: release.version,
          start: release.start,
          merge: Boolean(release.merge),
          onlyPR: Boolean(release.onlyPR),
          ...(release.pr ? { pr: release.pr } : {}),
          ...(release.recoverable ? { recoverable: true } : {}),
          ...(release.reason ? { reason: release.reason } : {}),
          ...(release.message ? { message: release.message } : {}),
        }
      : null;
  syncReleaseRetryInput();
}
function setReleaseSubmitLabel(label) {
  const submitBtn = $("submit");
  if (!submitBtn) return;
  if (releaseSubmitIcon) submitBtn.replaceChildren(releaseSubmitIcon, label);
  else submitBtn.textContent = label;
}
function syncReleaseModal(repo, busy, latest = latestReleaseFor(repo)) {
  if (releaseRetry && repo && repo !== releaseRetry.repo) setReleaseRetry(null);
  const activeRetry = releaseRetry?.repo === repo ? releaseRetry : null;
  const blockReason = activeRetry ? releaseRetryBlockReason(activeRetry, latest) : "";
  const retryCopy = activeRetry ? releaseRetryCopy(activeRetry, repo) : null;
  if (releaseTitleEl) {
    releaseTitleEl.textContent = activeRetry
      ? activeRetry.merge
        ? "Verificar producción"
        : activeRetry.onlyPR
          ? "Reintentar verificación"
          : "Reintentar release"
      : defaultReleaseTitle;
  }
  if (releaseLeadEl) {
    releaseLeadEl.textContent = retryCopy ? retryCopy.help : defaultReleaseLead;
  }
  setReleaseSubmitLabel(retryCopy ? retryCopy.actionLabel : defaultReleaseSubmit);
  if (activeRetry && blockReason) {
    $("warning").textContent = blockReason;
    $("submit").disabled = true;
  } else if (!busy && activeRetry) {
    $("warning").textContent = activeRetry.merge
      ? "Verificar producción · " + repo + " (" + activeRetry.version + ")"
      : activeRetry.onlyPR
        ? "Verificar sin publicar · " + repo + " (" + activeRetry.version + ")"
        : "Reintentar " + activeRetry.version + " · Publicar en producción · " + repo;
  }
}
function validateReleaseRetryBeforeSubmit() {
  if (!releaseRetry) return true;
  const repo = $("target")?.value || "";
  if (repo !== releaseRetry.repo) return true;
  const latest = latestReleaseFor(repo);
  const busy = isReleaseBusy(latest);
  const blockReason = releaseRetryBlockReason(releaseRetry, latest);
  if (!busy && !blockReason) return true;
  confirmRepo();
  const message = blockReason || releaseBusyMessage(repo, true);
  if (releaseMutation) {
    releaseMutation.setStale(message);
  } else if ($("warning")) {
    $("warning").textContent = message;
  }
  return false;
}
let releaseMutation = null;
if (releaseForm) {
  const releaseActions = releaseForm.querySelector(".dialog-actions");
  releaseMutation = createModalMutation({
    actions: releaseActions,
    closeButton: $("cancel"),
    submitButton: $("submit"),
    closeDialog: () => {
      if ($("modal")?.open) $("modal").close();
    },
  });
  releaseForm._modalMutation = releaseMutation;
  const existingFeedback = releaseForm.querySelector("#release-feedback");
  if (existingFeedback && typeof existingFeedback.replaceWith === "function") {
    existingFeedback.replaceWith(releaseMutation.feedback);
  } else if (releaseActions && releaseActions.parentNode === releaseForm) {
    releaseForm.insertBefore(releaseMutation.feedback, releaseActions);
  } else {
    releaseForm.append(releaseMutation.feedback);
  }
}
$("target").onchange = () => {
  setReleaseRetry(null);
  releaseMutation?.setIdle();
  confirmRepo();
};
function openReleaseModal(requestedRepo, retryRelease = null) {
  releaseDialog++;
  setReleaseRetry(retryRelease);
  if ($("cancel")) $("cancel").disabled = false;
  if ($("target")) $("target").disabled = false;
  releaseMutation?.setIdle();
  if (requestedRepo) {
    restoreReleaseTarget(requestedRepo);
  } else {
    if ($("repo").value) $("target").value = $("repo").value;
    confirmRepo();
  }
  const modal = $("modal");
  modal.showModal();
  modal.scrollTop = 0;
  const modalBody = modal.querySelector?.(".dialog-body");
  if (modalBody) modalBody.scrollTop = 0;
  if ($("target")) $("target").focus({ preventScroll: true });
  else $("submit")?.focus?.({ preventScroll: true });
}
$("new").onclick = () => openReleaseModal();
$("cancel").onclick = () => {
  setReleaseRetry(null);
  confirmRepo();
  $("modal").close();
};
$("modal").addEventListener?.("close", () => {
  setReleaseRetry(null);
  confirmRepo();
});
if (releaseForm) {
  releaseForm.onsubmit = (event) => {
    event.preventDefault();
    void submitMutation(event.currentTarget, event.submitter || $("submit"), "release");
  };
}
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("close", () => {
    if (dialog.id === "detail") {
      abortReleaseNotes();
      clearPcStatusTimer();
      clearBillingTimer();
      restoreDetailFocus();
    }
    if (pendingRefresh && !document.hidden && !document.querySelector("dialog[open]")) {
      pendingRefresh = false;
      void refresh();
    }
  });
}
$("detail").addEventListener?.("cancel", (event) => {
  if (
    detailBeforeClose &&
    detailBeforeClose({ reason: "cancel", origin: document.activeElement }) === false
  ) {
    event.preventDefault();
  }
});
$("detail").addEventListener?.("close", clearBillingTimer);
$("detail").onclose = () => {
  setDetailBeforeClose(null);
  clearPcStatusTimer();
  clearBillingTimer();
  detailSeq++;
  if (detailAbort) {
    detailAbort.abort();
    detailAbort = null;
  }
  $("detail-content").removeAttribute("aria-busy");
};
for (const b of document.querySelectorAll("dialog .dismiss"))
  b.onclick = () => {
    const dialog = b.closest("dialog");
    if (
      dialog?.id === "detail" &&
      detailBeforeClose &&
      detailBeforeClose({ reason: "dismiss", origin: b }) === false
    ) {
      return;
    }
    dialog.close();
  };
for (const b of document.querySelectorAll("[data-help]")) {
  b.onclick = () => openHelp(b.getAttribute("data-help-topic") || b.dataset?.helpTopic);
}
const helpEl = $("help");
const helpSearchInput = $("help-search");
if (helpSearchInput) {
  helpSearchInput.oninput = () => filterHelp(helpSearchInput.value);
}
const clearHelpSearch = () => {
  if (helpSearchInput) helpSearchInput.value = "";
  filterHelp("");
  helpSearchInput?.focus?.({ preventScroll: true });
};
const helpClearBtn = $("help-clear");
if (helpClearBtn) helpClearBtn.onclick = clearHelpSearch;
const helpEmptyClearBtn = $("help-empty-clear");
if (helpEmptyClearBtn) helpEmptyClearBtn.onclick = clearHelpSearch;
const helpTabList = helpEl?.querySelector?.(".help-tabs");
if (helpTabList) {
  const helpTabButtons = helpNodes(helpTabList, "[data-topic]");
  for (const tab of helpTabButtons) {
    tab.onclick = () => selectHelpTopic(tab.dataset?.topic || tab.getAttribute?.("data-topic"));
  }
  helpTabList.onkeydown = (event) => {
    const idx = helpTabButtons.indexOf(document.activeElement);
    if (idx < 0) return;
    let next = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (idx + 1) % helpTabButtons.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (idx - 1 + helpTabButtons.length) % helpTabButtons.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = helpTabButtons.length - 1;
    }
    if (next < 0) return;
    event.preventDefault();
    const target = helpTabButtons[next];
    selectHelpTopic(target.dataset?.topic || target.getAttribute?.("data-topic"));
    target.focus({ preventScroll: true });
  };
}
$("notice").querySelector(".dismiss").onclick = clearNotice;
function mode(unassigned, showFailed = false) {
  clearSearchTimer();
  if (loose === unassigned && failedMap === showFailed) return;
  loose = unassigned;
  if (failedMap !== showFailed) $("stage").value = "";
  failedMap = showFailed;
  page = 0;
  category = "";
  processingFilter = "";
  const inapplicable = unassigned
    ? ["stage", "state", "model", "verdict"]
    : ["state", "eligibility", "review", "base"];
  for (const id of inapplicable) $(id).value = "";
  updatePressed();
  displayList();
}
$("open-pr").onclick = () => {
  category = "open";
  $("state").value = "";
  location.hash = "prs";
};
$("unmerged").onclick = () => {
  location.hash = "prs";
};
$("integrated").onclick = () => {
  location.hash = integratedHash;
};
function scrollToWorkspace(force = false) {
  const workspace = $("workspace");
  if (force || workspace.getBoundingClientRect().top < 0)
    workspace.scrollIntoView({ block: "start" });
}
$("technical-history").onclick = () => $("help").close();
failedMapButton.onclick = () => mode(false, true);
$("groups").onclick = () => mode(false);
$("loose").onclick = () => mode(true);
$("clear").onclick = $("reset").onclick = () => {
  resetFilters();
  displayList();
  closeFilters(false);
};
$("filters-backdrop").onclick = () => closeFilters(true);
$("filters-close").onclick = () => closeFilters(true);
$("filters-apply").onclick = () => closeFilters(true);
$("filters").addEventListener?.("toggle", () => {
  updateFiltersLayout();
  if ($("filters").open && isMobileFilterSheet()) {
    const focusables = sheetFocusables();
    (focusables[0] || $("filters-close"))?.focus?.({ preventScroll: true });
  }
});
window.addEventListener?.("resize", updateFiltersLayout);
window.addEventListener?.("scroll", updateFiltersLayout, { passive: true });
$("search").oninput = () => {
  $("search-clear").hidden = !$("search").value;
  abortPendingList();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    page = 0;
    void displayList();
  }, 150);
};
$("search-clear").onclick = () => {
  clearSearchTimer();
  $("search").value = "";
  page = 0;
  displayList();
  $("search").focus();
};
$("order").onchange = () => {
  page = 0;
  displayList();
};
for (const id of filterKeys)
  $(id).onchange = () => {
    if (
      id === "stage" &&
      ["active", "done", "pending", "superseded", "discarded", "recovering", "requeued"].includes(
        $("stage").value,
      )
    )
      failedMap = false;
    reconcileCategory();
    page = 0;
    displayList();
  };
function paginate(step) {
  if (listAbort) return;
  const target = Math.max(0, Math.min(page + step, Math.max(0, listPages - 1)));
  if (target === page) return;
  page = target;
  void displayList();
  scrollToWorkspace();
}
$("prev").onclick = () => paginate(-1);
$("next").onclick = () => paginate(1);
window.onhashchange = ({ oldURL, newURL } = {}) => {
  clearSearchTimer();
  if (newURL && history.state?.dashboard === "/dashboard" + location.search + location.hash) {
    abortPendingList();
    resetFilters();
    loopPanel.reset({ reload: location.hash === "#loops" });
    $("repo").value = "";
    $("order").value = "";
    $("search").value = "";
    requestedState = "";
    requestedProcessing = "";
    hydrateFromUrl(new URLSearchParams(location.search));
    display();
    return;
  }
  if (section() === "#prs" && oldURL && section(new URL(oldURL).hash) === "#prs") {
    page = 0;
    processingFilter = "";
    $("state").value = "";
    $("eligibility").value = "";
    if (location.hash === integratedHash && category === "open") category = "";
    updatePressed();
    displayList();
    return;
  }
  loopPanel.reset({ reload: location.hash === "#loops" });
  if (location.hash !== "#loops" && $("notice")?.dataset?.scope === "loops") clearNotice();
  const filter = location.hash === "#prs" ? category : "";
  resetFilters();
  $("search").value = "";
  category = filter;
  $("state").value = requestedState;
  requestedState = "";
  processingFilter = requestedProcessing;
  requestedProcessing = "";
  loose = false;
  failedMap = false;
  if (overview() || diagnostics()) $("order").value = "";
  display();
  if (overview() && oldURL && new URL(oldURL).hash === "#loops") void refresh();
  window.scrollTo(0, 0);
};
document.addEventListener("click", (event) => {
  for (const menu of document.querySelectorAll(".menu[open]")) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (document.querySelector("dialog[open]")) return;
  if (event.key === "Tab" && $("filters").open && isMobileFilterSheet()) {
    const focusables = sheetFocusables();
    if (focusables.length) {
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const inside = $("filters-sheet")?.contains?.(document.activeElement);
      if (event.shiftKey) {
        if (!inside || document.activeElement === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    return;
  }
  if (event.key === "Escape") {
    for (const menu of document.querySelectorAll(".menu[open]")) {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
    updateFiltersLayout();
  }
  if (
    event.key === "/" &&
    !($("filters").open && isMobileFilterSheet()) &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.target.closest("input,select,textarea")
  ) {
    if (!$("workspace").hidden) {
      event.preventDefault();
      $("search").focus();
    } else if (!$("loop-panel").hidden) {
      event.preventDefault();
      $("loop-search").focus();
    }
  }
});
const params = new URLSearchParams(location.search);
const workerResult = params.get("worker");
if (workerResult) {
  const feedback = workerFeedback(workerResult);
  if (feedback) notice(feedback.message, feedback.bad);
}
const releaseResult = params.get("release");
if (releaseResult) {
  const feedback = releaseFeedback(releaseResult);
  notice(feedback.message, feedback.bad);
}
const recoverResult = params.get("recover");
if (recoverResult) {
  const feedback = recoverFeedback(recoverResult);
  if (feedback) notice(feedback.message, feedback.bad);
}
hydrateFromUrl(params);
display();
syncUrl();
setInterval(() => refresh({ auto: true }), 60000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

Object.assign(globalThis, { githubRestQueuedNote, stages });
