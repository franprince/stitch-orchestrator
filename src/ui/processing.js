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
  const { status, reason } = r.processing;
  const [label, , color, symbol] = processingStates[status];
  return div(
    "processing-info " + color,
    el("strong", "flex", icon(symbol), label),
    span("processing-reason", reason),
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

function processingOptions(rows, groups, visible = rows.length) {
  const options = $("processing-options");
  const { activeRepos, parallelBatches } = data.quota;
  $("processing-title").textContent = loose ? "PRs sin lote" : "PRs sin integrar";
  $("processing-capacity").textContent =
    "Global · " + activeRepos.length + "/" + parallelBatches + " lotes activos · 1 por proyecto";
  const counts = new Map();
  for (const r of rows) {
    const status = r.processing?.status;
    counts.set(status, (counts.get(status) || 0) + 1);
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
    const count = status ? counts.get(status) || 0 : visible;
    option.hidden = loose && (status === "active" || status === "closed");
    option.lastElementChild.textContent = count;
    option.title = groups ? "Ver en Pull requests" : "Filtrar por procesamiento";
    if (groups) option.removeAttribute("aria-pressed");
    else option.setAttribute("aria-pressed", String(processingFilter === status));
  }
}

globalThis.processingInfo = processingInfo;
globalThis.processingOptions = processingOptions;
void requestedProcessing;
