// The expanded map shares the compact row's state and exact source revisions.
// All labels, including GitHub titles, go through text nodes.
function isProjectPaused(b) {
  return (
    (active.includes(b.state) || Boolean(b.waitingOnPC)) &&
    typeof stopped === "function" &&
    stopped(b.repo)
  );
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
  const repair = Boolean(b.scopeRepair);
  const paused = isProjectPaused(b);
  const { ci, merge } = progress(b);
  const ciStatus = {
    current: b.waitingOnPC ? "CI en la PC" : "Validando CI",
    waiting: b.loop && b.pr ? "Pendiente" : "Sin abrir",
    stopped:
      b.state === "retryQueued" ? "CI fallido" : b.state === "waiting" ? "En espera" : "En pausa",
    complete: "CI aprobado",
    replaced: "Reemplazado",
  };
  const destination =
    merge === "complete"
      ? "Integrado"
      : merge === "current"
        ? "Integrando"
        : b.state === "observing"
          ? "En observación"
          : b.state === "hold"
            ? "En pausa"
            : b.state === "waiting"
              ? "En espera"
              : b.state === "recovering"
                ? "En cola"
                : b.state === "superseded" || b.state === "discarded"
                  ? "Sin integrar"
                  : "Pendiente";
  const pr = b.pr ? link(b.repo, b.pr, "#" + b.pr, icon("external")) : "PR + CI";
  const sources = div("map-sources");
  const wires = join(b.items.length);
  const verdict = verdictKey(b);
  const reviewer = modelName(b) || (repair ? repairLabel() : "Sin registro");
  let nodes;
  if (repair) {
    const repairPhase = paused
      ? "stopped"
      : b.state === "superseded" && b.scopeRepair.published
        ? "complete"
        : b.state === "superseded"
          ? "replaced"
          : b.state === "awaiting" && b.scopeRepair.publishing
            ? "current"
            : b.state === "waiting" || b.state === "hold"
              ? "stopped"
              : "waiting";
    const repairDestination =
      paused || b.state === "hold"
        ? "En pausa"
        : b.state === "recovering"
          ? "En cola"
          : repairPhase === "complete"
            ? "Publicada"
            : repairPhase === "replaced"
              ? "Reemplazada"
              : repairPhase === "current"
                ? "Publicando"
                : repairPhase === "stopped"
                  ? "Detenida"
                  : "Pendiente";
    const repairCaption =
      paused || b.state === "hold"
        ? "En pausa"
        : b.state === "superseded" && b.scopeRepair.published
          ? "Corrección"
          : b.state === "superseded"
            ? "Reemplazado"
            : b.state === "waiting"
              ? "Detenido"
              : b.state === "recovering"
                ? "En recuperación"
                : b.state === "awaiting" && b.scopeRepair.publishing
                  ? "Publicando"
                  : b.state === "awaiting" && b.scopeRepair.alternative
                    ? "Alternativa"
                    : b.state === "awaiting"
                      ? "Corrección"
                      : "Sin actividad";
    const repairBranch = b.scopeRepair.branch || b.originalBranch || "Rama del PR";
    const repairBranchLabel =
      (b.scopeRepair.branch || b.originalBranch) && typeof branchLink === "function"
        ? branchLink(b.repo, repairBranch)
        : repairBranch;
    nodes = div(
      "map-nodes repair",
      mapNode(
        "review",
        repairPhase === "waiting" || repairPhase === "current" ? "pending" : repairPhase,
        reviewer,
        icon(modelIcon(reviewer)),
        repairCaption,
      ),
      mapNode(
        "destination",
        repairPhase,
        repairBranchLabel,
        repairPhase === "complete" ? icon("check") : icon("branch"),
        repairDestination,
      ),
    );
  } else {
    nodes = div(
      "map-nodes",
      mapNode(
        "review",
        verdict,
        reviewer,
        icon(modelIcon(reviewer)),
        (verdicts[verdict] || verdicts.unknown)[0],
      ),
      mapNode("checks", ci, pr, nodeStatus(ci), ciStatus[ci]),
      mapNode("destination", merge, "develop", icon("branch"), destination),
    );
  }
  const diagram = div("map-track", sources, wires, span("mobile-join"), nodes);
  const note = div("map-note");
  note.setAttribute("aria-live", "polite");
  function highlight(index) {
    diagram.classList.toggle("following", index >= 0);
    for (let i = 0; i < sources.children.length; i++) {
      wires.children[i].classList.toggle("highlight", i === index);
      sources.children[i].classList.toggle("highlight", i === index);
    }
  }
  let selected = -1;
  function describe(index) {
    selected = index;
    highlight(index);
    for (const [i, control] of Array.from(sources.children).entries())
      control.setAttribute("aria-pressed", String(i === selected));
    const item = b.items[index];
    if (!item) {
      const count = b.items.length + " " + plural(b.items.length, "PR", "PRs");
      note.replaceChildren(el("strong", "", count), span("", mapReason(b)));
      return;
    }
    const others = otherPRs(b, item.pr);
    note.replaceChildren(
      link(b.repo, item.pr, "#" + item.pr, icon("external")),
      span(
        "",
        [
          others ? "Comparte lote con " + others : "Revisión individual",
          item.primary
            ? cliDescription(item.primary)
            : item.classification
              ? selection(item.classification)
              : "Sin clasificar",
          item.sha ? item.sha.slice(0, 7) : "",
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
  }
  b.items.forEach((item, i) => {
    const { changed, label } = sourceLabel(item);
    const levelKey = item.classification?.level;
    const level = (Object.hasOwn(levels, levelKey) ? levels[levelKey] : levels.unknown)[0];
    const size = item.classification
      ? item.classification.lines + " " + plural(item.classification.lines, "línea", "líneas")
      : b.loop && !item.files
        ? "Sin datos de tamaño"
        : item.files + " " + plural(item.files, "archivo", "archivos");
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
  const state = batchStage(b)[0];
  diagram.setAttribute("role", "group");
  diagram.setAttribute(
    "aria-label",
    repair
      ? "PR de origen, corrección de alcance y rama destino"
      : "PRs de origen, revisión, CI y destino",
  );
  const tone =
    b.state === "hold" || (repair && (paused || b.state === "waiting"))
      ? "paused"
      : repair && b.state === "superseded" && b.scopeRepair.published
        ? "done"
        : active.includes(b.state)
          ? "live"
          : "past";
  return div(
    "batch-map " + tone,
    div("map-heading flex", el("h3", "", b.repo), span("", state)),
    diagram,
    note,
  );
}

globalThis.batchMap = batchMap;
