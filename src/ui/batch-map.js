// The expanded map shares the compact row's state and exact source revisions.
// All labels, including GitHub titles, go through text nodes.
function mapWires(pair, mobile) {
  const wires = svg("svg", {
    class: mobile ? "map-mobile" : "map-desktop",
    viewBox: mobile ? "0 0 300 44" : "0 0 100 160",
    preserveAspectRatio: "none",
    "aria-hidden": true,
  });
  const paths = mobile
    ? ["M75 0V8Q75 19 61 19H60Q50 19 50 29V44", "M225 0V8Q225 19 211 19H60Q50 19 50 29V44"]
    : ["M0 40H27C54 40 46 80 72 80H100", "M0 120H27C54 120 46 80 72 80H100"];
  const single = mobile ? "M50 0V44" : "M0 80H100";
  for (const d of pair ? paths : [single]) wires.append(svg("path", { d }));
  return wires;
}

function mapReason(b) {
  if (!b.review) return "No se registró el criterio de este intento.";
  const { reasons, model } = b.review;
  const standardPair = b.items.length === 2 && b.items.every((i) => i.classification?.level === "standard");
  if (standardPair && reasons.length === 1) {
    if (reasons[0] === "large-diff")
      return "Los dos PRs son estándar. Juntos alcanzan el umbral de 400 líneas para Opus.";
    if (reasons[0] === "many-files")
      return "Los dos PRs son estándar. Juntos alcanzan el umbral de 8 archivos para Opus.";
  }
  if (!reasons.length && model === "sonnet")
    return "Stitch eligió Sonnet porque el lote cumple los criterios de revisión estándar.";
  return (reviewModels[model] || "Claude") + " · " + selection(b.review);
}

function mapNode(kind, phase, name, symbol, caption) {
  return div(
    "map-node " + kind + " " + phase,
    span("node-name", name),
    span("junction", symbol),
    span("node-caption", caption),
  );
}

function batchMap(b) {
  const { ci, merge } = progress(b);
  const ciStatus = {
    current: "Validando CI",
    waiting: "Sin abrir",
    stopped: b.state === "retryQueued" ? "CI fallido" : b.state === "waiting" ? "En espera" : "En pausa",
    complete: "CI aprobado",
    replaced: "Reemplazado",
  };
  const destination =
    merge === "complete"
      ? "Integrado"
      : merge === "current"
        ? "Integrando"
        : b.state === "hold"
          ? "En pausa"
          : b.state === "waiting" ? "En espera"
          : b.state === "recovering" ? "En cola"
          : b.state === "superseded"
            ? "Sin integrar"
            : "Pendiente";
  const pr = b.pr ? link(b.repo, b.pr, "#" + b.pr, icon("external")) : "PR + CI";
  const sources = div("map-sources");
  const pair = b.items.length > 1;
  const diagram = div(
    "map-track" + (pair ? "" : " single"),
    sources,
    mapWires(pair, false),
    mapWires(pair, true),
    div(
      "map-nodes",
      mapNode(
        "review",
        b.verdict,
        reviewModels[b.review?.model] || "Sin registro",
        icon("stitch"),
        verdicts[b.verdict || "unknown"][0],
      ),
      mapNode("checks", ci, pr, nodeStatus(ci), ciStatus[ci]),
      mapNode("destination", merge, "develop", icon("branch"), destination),
    ),
  );
  const note = div("map-note");
  note.setAttribute("aria-live", "polite");
  function highlight(index) {
    if (index < 0) delete diagram.dataset.arm;
    else diagram.dataset.arm = index;
  }
  let selected = -1;
  function describe(index) {
    selected = index;
    highlight(index);
    for (const [i, control] of Array.from(sources.children).entries())
      control.setAttribute("aria-pressed", String(i === selected));
    const item = b.items[index];
    if (!item) {
      const count = b.review ? b.review.lines + (b.review.lines === 1 ? " línea" : " líneas") : "Modelo";
      note.replaceChildren(el("strong", "", count), span("", mapReason(b)));
      return;
    }
    const partner = b.items.find((i) => i !== item);
    note.replaceChildren(
      link(b.repo, item.pr, "#" + item.pr, icon("external")),
      span(
        "",
        [
          partner ? "Comparte lote con #" + partner.pr : "Revisión individual",
          item.classification ? selection(item.classification) : "Sin clasificar",
          item.sha.slice(0, 7),
        ].join(" · "),
      ),
    );
  }
  b.items.forEach((item, i) => {
    const { changed, label } = sourceLabel(b, item);
    const level = levels[item.classification?.level || "unknown"][0];
    const size = item.classification
      ? item.classification.lines + (item.classification.lines === 1 ? " línea" : " líneas")
      : item.files + (item.files === 1 ? " archivo" : " archivos");
    const control = button(
      "map-pr" + (changed ? " stale" : ""),
      "Seguir PR #" + item.pr + " · " + label + " · " + level + " · " + size,
      () => describe(selected === i ? -1 : i),
      span("map-name", el("b", "", "#" + item.pr), " ", label),
      span("map-size", level + " · " + size),
    );
    control.title = label;
    control.onpointerenter = (e) => {
      if (e.pointerType === "mouse") highlight(i);
    };
    control.onpointerleave = control.onblur = () => highlight(selected);
    control.onfocus = () => highlight(i);
    sources.append(control);
  });
  describe(-1);
  const state = stages[b.state]?.[0] || b.state;
  diagram.setAttribute("role", "group");
  diagram.setAttribute("aria-label", "PRs de origen, revisión de Claude, CI y destino");
  const tone = b.state === "hold" ? "paused" : active.includes(b.state) ? "live" : "past";
  return div(
    "batch-map " + tone,
    div("map-heading flex", el("h3", "", b.repo), span("", state)),
    diagram,
    note,
  );
}
