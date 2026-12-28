// Shared pure scope-repair state machine consumed by batch-map.js and panel.js.
function isProjectPaused(batch) {
  return Boolean(
    batch &&
      (active.includes(batch.state) || Boolean(batch.waitingOnPC)) &&
      typeof stopped === "function" &&
      stopped(batch.repo),
  );
}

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

function scopeRepairTrack(batch) {
  const paused = isProjectPaused(batch);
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

function scopeRepairVerdict(batch) {
  const paused = isProjectPaused(batch);
  return paused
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
}

globalThis.isProjectPaused = isProjectPaused;
globalThis.declinedFirstScopeRepair = declinedFirstScopeRepair;
globalThis.scopeRepairTrack = scopeRepairTrack;
globalThis.scopeRepairVerdict = scopeRepairVerdict;
