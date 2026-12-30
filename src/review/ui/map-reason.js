function isDeclinedFirstScopeRepair(b) {
  return Boolean(
    b?.scopeRepair &&
      !b.scopeRepair.alternative &&
      !b.scopeRepair.publishing &&
      b.state === "waiting" &&
      !b.pr &&
      (b.reason?.code === "review_blocked" ||
        b.message === "Claude bloqueó el lote durante la revisión."),
  );
}

function mapReason(b) {
  if (b.selected || b.loop)
    return b.items.length > 1
      ? "Integración automática de varios PRs con Loop."
      : "Integración automática del PR original con Loop.";
  if (b.scopeRepair) {
    if (isProjectPaused(b))
      return "Corrección de alcance en pausa hasta que se reanude el proyecto.";
    if (b.state === "superseded" && b.scopeRepair.published)
      return "Corrección de alcance publicada por Opus en la rama del PR. Requiere revisión y CI desde cero.";
    if (b.state === "superseded")
      return "Intento de corrección de alcance reemplazado; ya no está vigente.";
    if (b.state === "hold")
      return "Corrección de alcance en pausa. Revisá el motivo antes de continuar.";
    if (b.state === "waiting")
      return isDeclinedFirstScopeRepair(b)
        ? "Opus rechazó el primer intento de corrección. El worker puede evaluar una única alternativa independiente."
        : "Corrección de alcance detenida. No se ejecutará un reintento automático.";
    if (b.state === "recovering")
      return "Llegó un nuevo commit en el PR. La recuperación está en cola para reevaluar la nueva revisión.";
    if (b.state === "awaiting" && b.scopeRepair.publishing)
      return "Opus preparó la corrección. Confirmando publicación en la rama del PR.";
    if (b.state === "awaiting" && b.scopeRepair.alternative)
      return "Opus consulta una alternativa independiente para el hallazgo de alcance.";
    if (b.state === "awaiting")
      return "Opus prepara una corrección aislada para el hallazgo de alcance.";
    return "Intento de corrección de alcance sin actividad en curso.";
  }
  if (b.astra === "manual")
    return "Resolución con Astra interrumpida. Revisá el motivo antes de retomarla.";
  if (b.reassess === "inspection")
    return "Reevaluación con Astra y Opus. El candidato requiere inspección antes del merge.";
  if (b.reassess === "manual") return "Reevaluación con Astra · integración con Opus.";
  if (b.astra) return "Resolución con Astra · integración con Opus.";
  if (b.cli || b.cloud)
    return (
      (b.cloud ? "Revisión individual en la nube. " : "Revisión individual por CLI. ") +
      (b.integrationSent || b.pr || b.inspected
        ? "Integración con " + reviewModels[b.review.model] + "."
        : "Elegí un PR para ver su revisión.")
    );
  if (!b.review) return "No se registró el criterio de este intento.";
  const { reasons, model } = b.review;
  if (b.items.length > 1 && b.items.every((i) => i.classification?.level === "standard")) {
    const thresholds = {
      "large-diff": (b.review.thresholds?.lines ?? 400) + " líneas",
      "many-files": (b.review.thresholds?.files ?? 8) + " archivos",
    };
    if (reasons.length && reasons.every((r) => Object.hasOwn(thresholds, r)))
      return (
        "Todos los PRs son estándar. Juntos alcanzan " +
        reasons.map((r) => thresholds[r]).join(" y ") +
        ". Modelo elegido · " +
        reviewModels[model]
      );
  }
  if (!reasons.length && model === "sonnet")
    return "Stitch eligió Sonnet porque el lote cumple los criterios de revisión estándar.";
  return (reviewModels[model] || "Claude") + " · " + selection(b.review);
}

function repairLabel() {
  return "Opus";
}

Object.assign(globalThis, { mapReason, repairLabel });
