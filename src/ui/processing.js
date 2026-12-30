// Each unintegrated PR has one processing state, independent of its review verdict.
const processingStates = {
  eligible: ["Elegible", "Elegibles", "green", "check"],
  active: ["En curso", "En curso", "blue", "pulse"],
  blocked: ["Bloqueado", "Bloqueados", "pink", "reject"],
  manual: ["Manual", "Manuales", "orange", "pause"],
  closed: ["Cerrado", "Cerrados", "muted", "close"],
};
let processingFilter = "";
let requestedProcessing = "";
function processingInfo(r) {
  const { status, reason, until } = r.processing;
  const [label, , color, symbol] = processingStates[status];
  const hasFutureUntil = typeof until === "number" && Number.isFinite(until) && until > Date.now();
  const badgeIcon = status === "active" && hasFutureUntil ? "clock" : symbol;
  const heading = el("strong", "flex", icon(badgeIcon), label);
  const retry =
    hasFutureUntil && !/\bART\b/.test(reason || "")
      ? span("processing-until", "Reintenta " + timeOfDay(until) + " ART")
      : null;
  if (retry) retry.title = "Próximo reintento: " + date(until);
  const detail = span("processing-reason", reason);
  detail.title = reason;
  return div(
    "processing-info " + color,
    retry ? div("processing-head flex", heading, retry) : heading,
    detail,
  );
}

function setProcessing(status) {
  if (overview() && !loose) {
    requestedProcessing = status;
    location.hash = "prs";
    return;
  }
  processingFilter = processingFilter === status ? "" : status;
  page = 0;
  displayList();
}

function turnExplanation(turns) {
  const counts = new Map();
  for (const { status, eligible, loopWaiting = 0 } of turns) {
    counts.set(status, (counts.get(status) || 0) + eligible - loopWaiting);
    counts.set("loop", (counts.get("loop") || 0) + loopWaiting);
  }
  const reasons = [];
  for (const [status, wait] of [
    ["active", "que termine otro lote"],
    ["pc", "el CI en la PC"],
    ["loop", "la revisión de Loop"],
    ["full", "un turno libre"],
  ]) {
    const n = counts.get(status);
    if (n) reasons.push(n + plural(n, " espera ", " esperan ") + wait);
  }
  for (const [status, label] of [
    ["waiting", "en espera"],
    ["planning", "en evaluación"],
    ["pending", "sin espera registrada"],
  ]) {
    const n = counts.get(status);
    if (n) reasons.push(n + " " + label);
  }
  if (reasons.length) return "PRs elegibles · " + reasons.join(" · ");
  const pc = turns.filter((turn) => turn.status === "pc").length;
  if (pc)
    return (
      pc +
      plural(pc, " proyecto", " proyectos") +
      " en CI de respaldo · " +
      (data.quota?.paused ? "Revisiones nuevas en pausa" : "Sin otros PRs elegibles")
    );
  return data.quota?.paused ? "Revisiones nuevas en pausa" : "Sin PRs elegibles";
}

function projectTurn({ repo, status, eligible, reason, batchId }) {
  const batch =
    data.turnBatches?.[batchId] ||
    (data.currentBatches || []).find((b) => b.id === batchId) ||
    (data.batches || []).find((b) => b.id === batchId) ||
    byBatch.get(batchId);
  const heading = div("turn-project flex", span(repo, icon(repo)), el("strong", "", repo));
  if (eligible) {
    const label = eligible + plural(eligible, " elegible", " elegibles");
    heading.append(
      button(
        "turn-prs flex",
        "Ver " + label + " de " + repo,
        () => {
          $("repo").value = repo;
          setProcessing("eligible");
        },
        label,
        icon("arrow"),
      ),
    );
  }
  const entry = div("project-turn", heading);
  if (batch) {
    const id = "Lote " + batch.id.slice(0, 7);
    const label = status === "pc" ? "Sin ocupar turno" : batchStage(batch)[0];
    const open = button(
      "turn-batch flex",
      "Ver " + id + " de " + repo + " · " + label,
      () => batchDetail(batch),
      span("dot"),
      label,
      span("", id),
      icon("next"),
    );
    open.setAttribute("aria-haspopup", "dialog");
    entry.append(open);
    if (!reason) {
      const n = batch.items.length;
      entry.append(span("", n + plural(n, " PR", " PRs") + " en el lote · ", time(batch.started)));
    }
  } else if (status === "idle") {
    entry.append(span("", "Sin PRs elegibles"));
  } else if (status === "planning") {
    entry.append(span("turn-reason", "El worker está evaluando el próximo lote."));
  } else if (status === "pending") {
    entry.append(
      span("turn-reason", "Sin motivo de espera registrado."),
      span(
        "",
        ...(data.worker.updated
          ? ["Último ciclo del worker · ", time(data.worker.updated)]
          : ["Sin ciclos del worker"]),
      ),
    );
  }
  if (reason) entry.append(span("turn-reason", reason));
  entry.dataset.status = status;
  return entry;
}

function hasTurnWaits(turns) {
  if (!turns?.length) return false;
  for (const { status, eligible, loopWaiting } of turns) {
    if (status === "pc" || loopWaiting) return true;
    if (eligible > 0 && ["active", "full", "waiting", "planning", "pending"].includes(status))
      return true;
  }
  return false;
}

function waitSummaryText(turns) {
  if (!hasTurnWaits(turns) && !data.quota?.reservedRepos?.length) return "";
  const explanation = turnExplanation(turns);
  const parts = [explanation];
  if (data.quota) {
    const { parallelBatches = 0, activeRepos = [] } = data.quota;
    const reserved = data.quota.reservedRepos?.length ?? 0;
    if (reserved) parts.push(reserved + plural(reserved, " turno reservado", " turnos reservados"));
    const free = parallelBatches - (data.quota.usedTurns ?? activeRepos.length) - reserved;
    parts.push(
      free < 0
        ? "Se espera que terminen los lotes en curso"
        : free
          ? free + plural(free, " turno libre", " turnos libres")
          : "Sin turnos libres",
    );
  }
  const pc = turns.filter((turn) => turn.status === "pc").length;
  if (pc && !explanation.includes("en CI de respaldo")) {
    parts.push(pc + " en CI de respaldo");
  }
  return parts.join(" · ");
}

function renderWaitSummary(groups) {
  const note = $("wait-summary");
  if (!note) return;
  const text = groups ? waitSummaryText(data.turns) : "";
  note.textContent = text;
  note.hidden = !text;
}

// Capacity belongs to the whole worker, independent of map filters and pagination.
function renderTurns() {
  const { parallelBatches = 0, activeRepos = [] } = data.quota ?? {};
  const used = data.quota?.usedTurns ?? activeRepos.length;
  const free = parallelBatches - used - (data.quota?.reservedRepos?.length ?? 0);
  const pc = data.turns.filter((turn) => turn.status === "pc").length;
  $("turn-meter").replaceChildren(
    ...Array.from({ length: parallelBatches }, (_, i) => span(i < used ? "occupied" : "")),
  );
  $("turn-count").textContent = "Global · " + used + "/" + parallelBatches + " turnos en uso";
  $("turn-free").textContent =
    (free < 0
      ? "Se espera que terminen los lotes en curso"
      : (free ? free + plural(free, " turno libre", " turnos libres") : "Sin turnos libres") +
        " · 1 integración por proyecto") + (pc ? " · " + pc + " en CI de respaldo" : "");
  $("turn-explanation").textContent = turnExplanation(data.turns);
  $("turns").replaceChildren(...data.turns.map(projectTurn));
}

function processingOptions(source, groups, visible) {
  const options = $("processing-options");
  const { activeRepos = [], parallelBatches = 0 } = data.quota ?? {};
  $("processing-title").textContent = loose ? "PRs sin lote" : "PRs sin integrar";
  $("processing-capacity").hidden = !data.quota || (groups && !!data.turns?.length);
  const pc = data.turns?.filter((turn) => turn.status === "pc").length;
  $("processing-capacity").textContent =
    "Global · " +
    (data.quota?.usedTurns ?? activeRepos.length) +
    "/" +
    parallelBatches +
    " turnos en uso · 1 integración por proyecto" +
    (pc ? " · " + pc + " en CI de respaldo" : "");
  const counts = new Map();
  let total = 0;
  if (Array.isArray(source)) {
    total = source.length;
    for (const r of source) {
      const status = r.processing?.status;
      counts.set(status, (counts.get(status) || 0) + 1);
    }
  } else if (source) {
    total = source[""] || 0;
    for (const status of Object.keys(processingStates)) {
      counts.set(status, source[status] || 0);
    }
  }
  if (!options.children.length) {
    for (const status of ["", ...Object.keys(processingStates)]) {
      const [, label, color] = processingStates[status] || ["", "Todos", "all"];
      const option = el("button", color, ...(status ? [span("dot")] : []), label, el("strong"));
      option.dataset.status = status;
      option.onclick = () => setProcessing(status);
      options.append(option);
    }
  }
  for (const option of options.children) {
    const status = option.dataset.status;
    const count = status ? counts.get(status) || 0 : (visible ?? total);
    option.hidden =
      loose &&
      (status === "closed" ||
        (status === "active" && count === 0 && processingFilter !== "active"));
    option.lastElementChild.textContent = count;
    option.title = groups ? "Ver en Pull requests" : "Filtrar por procesamiento";
    if (groups) option.removeAttribute("aria-pressed");
    else option.setAttribute("aria-pressed", String(processingFilter === status));
  }
}

globalThis.processingInfo = processingInfo;
globalThis.processingOptions = processingOptions;
globalThis.renderTurns = renderTurns;
globalThis.renderWaitSummary = renderWaitSummary;
void requestedProcessing;
