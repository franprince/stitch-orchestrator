const reviewModels = {
  claude: "Claude",
  sonnet: "Sonnet",
  opus: "Opus",
  haiku: "Haiku",
  codex: "Codex",
  astra: "Astra",
  luna: "Luna",
  terra: "Terra",
  fable: "Fable",
};
function declinedFirstScopeRepair(batch) {
  return Boolean(
    batch?.scopeRepair &&
      !batch.scopeRepair.alternative &&
      !batch.scopeRepair.publishing &&
      batch.state === "waiting" &&
      !batch.pr &&
      (batch.reason?.code === "review_blocked" ||
        batch.message === "Claude bloqueó el lote durante la revisión."),
  );
}
function batchStage(batch) {
  if ((active.includes(batch.state) || batch.waitingOnPC) && stopped(batch.repo))
    return ["En pausa", "orange", "El lote conserva su progreso hasta que se reanude el proyecto."];
  if (batch.selected && batch.state === "awaiting")
    return ["En proceso", "purple", "Verificando los cambios aprobados para iniciar CI."];
  if (batch.loop) {
    if (batch.waitingOnPC) return ["CI en la PC", "blue", batch.loop.detail];
    if (batch.state === "awaiting") return ["En proceso", "purple", batch.loop.detail];
    if (batch.state === "waiting" && batch.verdict === "blocked")
      return ["Cambios pedidos", "orange", batch.loop.detail];
    const [label, color] = stages[batch.state] || ["En espera", "muted"];
    return [label, color, batch.loop.detail];
  }
  if (batch.scopeRepair) {
    if (batch.state === "awaiting") {
      if (batch.scopeRepair.publishing)
        return [
          "Publicando corrección",
          "blue",
          "Opus preparó una corrección segura. El worker confirma la publicación en la rama del PR de origen.",
        ];
      if (batch.scopeRepair.alternative)
        return [
          "Buscando alternativa",
          "purple",
          "Opus evalúa una alternativa independiente para corregir el hallazgo de alcance sin afectar las garantías de develop.",
        ];
      return [
        "Corrigiendo alcance",
        "purple",
        "Opus prepara una corrección aislada en la rama del PR de origen para resolver el hallazgo de alcance.",
      ];
    }
    if (batch.state === "superseded") {
      if (batch.scopeRepair.published)
        return [
          "Corrección publicada",
          "green",
          "La corrección se publicó en la rama del PR de origen. El nuevo commit requiere revisión y CI desde cero.",
        ];
      return [
        "Corrección reemplazada",
        "muted",
        "Este intento de corrección de alcance fue reemplazado y ya no está vigente.",
      ];
    }
    if (batch.state === "hold")
      return [
        "Corrección en pausa",
        "orange",
        "La corrección de alcance está en pausa. Revisá el motivo antes de continuar.",
      ];
    if (batch.state === "waiting") {
      if (declinedFirstScopeRepair(batch))
        return [
          "Corrección detenida",
          "orange",
          "Opus rechazó el primer intento. El worker puede intentar una única alternativa independiente si las condiciones siguen vigentes.",
        ];
      return [
        "Corrección detenida",
        "orange",
        "La corrección automática de alcance se detuvo y no se reintentará automáticamente.",
      ];
    }
    if (batch.state === "recovering")
      return [
        "Recuperación en cola",
        "blue",
        "Llegó un nuevo commit en el PR de origen. La recuperación está en cola para reevaluar la nueva revisión.",
      ];
  }
  if (batch.waitingOnPC) {
    if (data.projectSettings?.find((p) => p.repo === batch.repo)?.ci === "github")
      return [
        "CI en GitHub",
        "orange",
        "El respaldo en la PC está desactivado para los PRs de este proyecto.",
      ];
    const wait = data.turns?.find((t) => t.status === "pc" && t.batchId === batch.id);
    return [
      "CI en la PC",
      "blue",
      "El CI de respaldo no ocupa un turno global. " +
        (wait ? wait.reason : "El worker espera los checks del commit aprobado."),
    ];
  }
  if (batch.state === "awaiting" && batch.verdict === "ok")
    return [
      "Validando base",
      "blue",
      "La revisión terminó. El worker comprueba la base y el resultado antes de solicitar CI.",
    ];
  if (batch.originalBranch && batch.state === "checking")
    return ["Validando CI", "blue", "Los checks y el merge se verifican en el PR original."];
  if (batch.originalBranch && batch.state === "closing")
    return [
      "Confirmando merge",
      "blue",
      "Esperando la confirmación del merge del PR original en develop.",
    ];
  if (fixingCI(batch))
    return [
      "Corrigiendo CI",
      "orange",
      "Opus está preparando una corrección. El nuevo commit debe pasar el CI de integración.",
    ];
  return stages[batch.state] || [batch.state, "muted"];
}
const reviewReasons = {
  style: "Estilos",
  wording: "Textos",
  mechanical: "Cambio mecánico",
  concurrent: "Cambios en develop",
  code: "Código o pruebas",
  "external-resource": "Recursos externos",
  backend: "Código de backend",
  "ci-retry": "Reintento de CI",
  "source-ci-failure": "Falló el CI del PR de origen",
  "scope-repair": "Corrección de un riesgo detectado en la revisión de alcance",
  "isolated-recovery": "Recuperación individual",
  "grouped-recovery": "Recuperación en lote",
  conflict: "Conflicto de merge",
  "incomplete-diff": "Diff incompleto o archivo eliminado",
  "large-diff": "400 o más líneas",
  "many-files": "8 o más archivos",
  "shared-state-or-native": "Estado compartido o código nativo",
};
function selection(review) {
  const labels = { ...reviewReasons };
  if (review.thresholds) {
    labels["large-diff"] = review.thresholds.lines + " o más líneas";
    labels["many-files"] = review.thresholds.files + " o más archivos";
  }
  return review.reasons.map((k) => labels[k] || k).join(" · ") || "Revisión estándar";
}
const levels = {
  simple: ["Simple", "blue"],
  standard: ["Estándar", "blue"],
  complex: ["Complejo", "purple"],
  backend: ["Backend", "orange"],
  unknown: ["Sin clasificar", "muted"],
};
const verdicts = {
  fixing: ["En corrección", "orange", "refresh"],
  failed: ["CI fallido", "pink", "warning"],
  manual: ["Manual", "orange", "help"],
  ok: ["Revisión OK", "blue", "check"],
  blocked: ["Bloqueado", "pink", "reject"],
  pending: ["En revisión", "purple", "clock"],
  unknown: ["Sin veredicto", "muted", "help"],
};
function classification(item) {
  const detail = item?.classification ?? item?.preliminary;
  const [label, color] = Object.hasOwn(levels, detail?.level)
    ? levels[detail.level]
    : levels.unknown;
  const chip = span("level " + color, label);
  chip.title = detail ? selection(detail) : "No hay datos de clasificación para este SHA.";
  if (item?.preliminary) {
    chip.classList.add("estimate");
    chip.title = "Clasificación preliminar con datos de GitHub · " + chip.title;
    chip.setAttribute("aria-label", label + " (preliminar)");
  }
  return chip;
}
function modelName(batch, item) {
  if (batch?.selected) return reviewModels[batch.selectionReviewer] || "Loop";
  if (batch?.loop) return reviewModels[batch.loop.reviewer] || "Loop";
  if (batch?.scopeRepair) return reviewModels[batch.review?.model] || reviewModels.opus;
  if (batch?.astra) return reviewModels.astra;
  if (fixingCI(batch)) return reviewModels.opus;
  if (!batch && hasFeedback(item)) return reviewModels.codex;
  if (!batch?.cli && !batch?.cloud) return reviewModels[batch?.review?.model];
  if (item) return reviewModels[item.primary?.model];
  const models = new Set(batch.items.map((i) => i.primary?.model).filter(Boolean));
  return models.size > 1
    ? "Mixto"
    : reviewModels[[...models][0]] || (batch.cloud ? "Cloud" : "CLI");
}
function modelIcon(name) {
  if (name === reviewModels.claude) return "claude";
  if (name === reviewModels.codex) return "codex";
  if ([reviewModels.astra, reviewModels.luna, reviewModels.terra].includes(name)) return "openai";
  if (
    [reviewModels.opus, reviewModels.sonnet, reviewModels.haiku, reviewModels.fable].includes(name)
  )
    return "claude";
  return name === "Mixto" ? "layers" : "stitch";
}
function cliDescription(primary) {
  const validation = {
    pending: "Esperando a Opus",
    confirm: "Opus confirmó",
    dismiss: "Opus descartó",
    uncertain: "Opus pidió revisión manual",
  };
  const tier = Object.hasOwn(levels, primary.tier) ? levels[primary.tier][0] : null;
  const verdict = (
    Object.hasOwn(verdicts, primary.verdict) ? verdicts[primary.verdict] : verdicts.unknown
  )[0];
  return [
    reviewModels[primary.model],
    tier,
    selection(primary),
    validation[primary.validation],
    verdict,
  ]
    .filter(Boolean)
    .join(" · ");
}
function modelLabel(batch, item) {
  const name = modelName(batch, item);
  if (!name) return span("muted", batch ? "Sin registro" : "—");
  const label = span("flex model-name", icon(modelIcon(name)), name);
  if (batch?.selected || batch?.loop) {
    label.title = mapReason(batch);
    return label;
  }
  label.title = batch?.scopeRepair
    ? batch.review
      ? "Corrección de alcance con " + name + " · " + selection(batch.review)
      : "Corrección de alcance con " + name
    : batch?.astra
      ? mapReason(batch)
      : !batch
        ? "Review de Codex en GitHub para este commit"
        : batch.cli || batch.cloud
          ? item?.primary
            ? cliDescription(item.primary)
            : "Revisión por PR"
          : "Rutina de Claude " + name + " · " + selection(batch.review);
  return label;
}
function verdictKey(batch, item) {
  return classifyVerdict(batch, item, data.repos, verdicts);
}
function verdictReason(batch, key) {
  if (batch?.loop) return batch.loop.detail;
  if (key === "failed")
    return formatBatchReason(batch) || "Falló el CI. Abrí el lote para ver los checks.";
  if (key !== "blocked") return "";
  const sources = batch.items.filter((i) => i.primary?.verdict === "blocked");
  if (sources.length)
    return (
      "La revisión pidió corregir " +
      sources.map((i) => "#" + i.pr).join(", ") +
      ". " +
      (sources.every((i) => i.primary.validation === "confirm")
        ? "Opus confirmó el hallazgo."
        : "Revisá el detalle del lote.")
    );
  const conflicts = batch.items.filter((i) => i.conflict);
  if (conflicts.length)
    return "Hay conflictos con develop en " + conflicts.map((i) => "#" + i.pr).join(", ") + ".";
  if (batch.reason?.code === "review_blocked" || !formatBatchReason(batch))
    return (
      "La revisión bloqueó la integración. Solo se registró el veredicto." +
      (batch.inspected ? " Podés consultar el commit revisado." : "")
    );
  return formatBatchReason(batch);
}
function verdictLabel(batch, item) {
  if (!batch && item && outsideWorker(item.repo)) {
    if (item.codexReview) {
      const state = item.codexReview;
      const color = ["CLEAN", "APPROVED"].includes(state)
        ? "green"
        : state === "RUNNING"
          ? "purple"
          : "orange";
      const label =
        state === "UNKNOWN"
          ? "Sin confirmar"
          : Object.hasOwn(feedbackStates, state)
            ? feedbackStates[state]
            : state;
      return span("verdict " + color, label);
    }
    if (item.reviewAction?.status === "sent") return span("verdict blue", "Solicitada");
  }
  if (batch?.scopeRepair) {
    const paused =
      (active.includes(batch.state) || Boolean(batch.waitingOnPC)) && stopped(batch.repo);
    const [label, color, symbol, title] = paused
      ? [
          "En pausa",
          "orange",
          "pause",
          "Corrección de alcance en pausa hasta que se reanude el proyecto.",
        ]
      : batch.state === "superseded" && batch.scopeRepair.published
        ? ["Corrección", "green", "check", "Corrección publicada en la rama del PR de origen."]
        : batch.state === "superseded"
          ? [
              "Reemplazado",
              "muted",
              "reject",
              "Este intento de corrección de alcance fue reemplazado y ya no está vigente.",
            ]
          : batch.state === "hold"
            ? ["En pausa", "orange", "pause", "Corrección de alcance en pausa."]
            : batch.state === "waiting"
              ? [
                  "Detenido",
                  "orange",
                  "pause",
                  declinedFirstScopeRepair(batch)
                    ? "Opus rechazó el primer intento. Puede evaluarse una única alternativa."
                    : "Corrección de alcance detenida.",
                ]
              : batch.state === "recovering"
                ? [
                    "En recuperación",
                    "blue",
                    "refresh",
                    "Llegó un nuevo commit en el PR. La recuperación está en cola para reevaluarlo.",
                  ]
                : batch.state === "awaiting" && batch.scopeRepair.publishing
                  ? [
                      "Publicando",
                      "blue",
                      "clock",
                      "Confirmando publicación en la rama del PR de origen.",
                    ]
                  : batch.state === "awaiting" && batch.scopeRepair.alternative
                    ? [
                        "Alternativa",
                        "purple",
                        "refresh",
                        "Opus busca una alternativa independiente.",
                      ]
                    : batch.state === "awaiting"
                      ? ["Corrección", "purple", "refresh", "Opus prepara una corrección aislada."]
                      : [
                          "Sin actividad",
                          "muted",
                          "clock",
                          "Intento de corrección de alcance inactivo.",
                        ];
    const result = span("flex verdict " + color, icon(symbol), label);
    result.title = title;
    return result;
  }
  const key = verdictKey(batch, item);
  const [label, color, symbol] = Object.hasOwn(verdicts, key) ? verdicts[key] : verdicts.unknown;
  const result = span("flex verdict " + color, icon(symbol), label);
  result.title =
    verdictReason(batch, key) ||
    (item?.primary
      ? cliDescription(item.primary)
      : "Revisión de código. El CI se valida por separado.");
  return result;
}
const feedbackStates = {
  APPROVED: "Aprobado",
  COMMENTED: "Con comentarios",
  CHANGES_REQUESTED: "Cambios solicitados",
  CLEAN: "Sin hallazgos",
  RUNNING: "En revisión",
  FINDINGS: "Con hallazgos",
  UNKNOWN: "Sin veredicto verificable",
};
function githubReview(r) {
  if (r.reviewDecision === "CHANGES_REQUESTED") return "Cambios solicitados";
  if (r.rejected) return "Etiqueta de rechazo";
  if (r.reviewDecision === "APPROVED") return "Aprobado";
  if (r.reviewDecision === "REVIEW_REQUIRED") return "Revisión requerida";
  if (r.codexReview && !r.githubReviewed) return "Sin review formal";
  return r.githubReviewed ? "Revisado sin decisión registrada" : "Sin revisión registrada";
}

Object.assign(globalThis, { batchStage, classification, githubReview, modelLabel, verdictLabel });
