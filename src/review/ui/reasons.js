// Shared es-AR reason formatting for both server processing and dashboard UI.
const releaseStates = {
  done: ["Desplegada", "green"],
  blocked: ["Bloqueada", "orange"],
  failed: ["Falló", "pink"],
  monitoring: ["Verificando deploy", "blue"],
  skipped: ["Sin cambios", "muted"],
  queued: ["En cola", "purple"],
  checking: ["Validando CI", "blue"],
  merging: ["Integrando", "blue"],
  creating: ["Creando rama", "purple"],
};

const batchReasons = {
  result_timeout:
    "Claude no devolvió resultado después de una hora. El worker busca respuestas tardías y puede reintentar una vez los lotes automáticos con sesión confirmada.",
  missing_session_id:
    "Claude no confirmó el identificador de sesión. Revisá el lote antes de reintentar.",
  review_blocked:
    "Claude bloqueó el lote durante la revisión. Revisá los PRs de origen para corregir conflictos o comentarios.",
  backend_requires_opus:
    "El cambio toca código de backend y requiere revisión con Opus. Verificá la rutina de Opus antes de reintentar.",
  session_mismatch:
    "La sesión de Claude del commit no coincide con la esperada. Inspeccioná la rama antes de continuar.",
  unexpected_base:
    "El commit generado no parte del commit base esperado de develop. Esperá la recuperación o reintentá sobre develop actualizado.",
  invalid_result_header:
    "El formato del commit de resultado no coincide con este lote. Revisá la rama generada por Claude.",
  empty_result:
    "El resultado de Claude no incluye cambios. Revisá los PRs de origen o relanzá la revisión.",
  unexpected_file:
    "El resultado incluye un archivo inesperado o renombrado fuera del alcance del lote. Revisá el diff antes de integrar.",
  incomplete_patch: (p) =>
    (p?.path ? "El parche llegó incompleto para " + p.path + "." : "El parche llegó incompleto.") +
    " Revisá el tamaño del cambio en el PR de origen.",
  missing_files: (p) =>
    (p?.paths?.length
      ? "Faltan archivos del lote (" + p.paths.join(", ") + ")."
      : "Faltan archivos del lote.") + " Revisá si el cambio ya estaba en develop.",
  missing_files_unverified: (p) =>
    (p?.paths?.length
      ? "Faltan archivos del lote (" +
        p.paths.join(", ") +
        ") y no se pudo demostrar equivalencia con develop."
      : "Faltan archivos del lote y no se pudo demostrar equivalencia con develop.") +
    " Revisá el diff manualmente.",
  invalid_diff_size: "GitHub no informó un recuento válido de líneas para el resultado.",
  diff_too_large: (p) =>
    "El resultado supera el límite de " +
    (p?.limit ?? 2500) +
    " líneas para lotes de varios PRs. Revisá los PRs por separado.",
  verified_test_changed:
    "Cambió el test cuya equivalencia se había verificado. Revisá los cambios antes de volver a integrar.",
  requeued_develop_advanced:
    "Se verificó la equivalencia del test, pero develop avanzó durante la revisión. El lote se volverá a revisar automáticamente.",
  inputs_changed:
    "Cambiaron develop o los PRs de origen durante el proceso. El worker evaluará la recuperación automáticamente.",
  inspection_required:
    "Revisado por Opus. Incluye cambios de datos o de gran tamaño y requiere inspección manual antes de integrar.",
  backend_inspection_required:
    "Este cambio de backend requiere inspección manual antes de integrar.",
  candidate_changed:
    "El PR de integración cambió fuera del orquestador. Revisá la rama y los commits en GitHub.",
  externally_merged:
    "El PR de integración se fusionó manualmente fuera del orquestador. Verificá que los PRs de origen estén cerrados.",
  candidate_or_inputs_stale:
    "El PR de integración o los PRs de origen quedaron desactualizados. Revisá el estado en GitHub o esperá la recuperación.",
  ci_timeout:
    "El CI superó el tiempo máximo de espera de dos horas. Revisá los checks del PR de integración en GitHub.",
  too_many_checks:
    "El commit supera el máximo de 100 checks permitidos para validar automáticamente. Revisá el PR en GitHub.",
  external_ci_failure:
    "Falló un check externo o de infraestructura en GitHub. Reejecutá el workflow en el PR de integración.",
  required_ci_unavailable: (p) =>
    p?.detail
      ? "Los checks obligatorios de CI no están disponibles o fueron omitidos: " + p.detail
      : "Los checks obligatorios de CI no están disponibles o fueron omitidos. Revisá los workflows del repositorio.",
  ci_failed_twice: (p) =>
    p?.detail
      ? "El CI falló en dos intentos consecutivos: " + p.detail
      : "El CI falló en dos intentos consecutivos. Revisá los logs del PR de integración para corregir el error.",
  missing_opus_routine:
    "Falta configurar la rutina de Opus para reintentar tras el fallo de CI. Configurá las credenciales de Opus del proyecto.",
  ci_retry_queued: (p) =>
    (p?.detail ? "Falló el CI en " + p.detail + "." : "Falló el CI.") +
    " La corrección con Opus sigue en cola. El worker verifica el alcance, las aprobaciones y el cupo antes de enviarla.",
  ci_state_changed:
    "Cambió el estado del CI mientras el lote esperaba turno. Revisá el PR de integración en GitHub.",
  review_required:
    "Hay cambios solicitados en el PR de integración. Resolvé los comentarios en GitHub para destrabarlo.",
  merge_declined:
    "GitHub rechazó el merge del PR de integración. Revisá las reglas de protección de rama o conflictos.",
  requeued_equivalent_test: (p) =>
    (p?.path
      ? "Se verificó que " + p.path + " ya contenía el cambio."
      : "Se verificó la equivalencia del test.") +
    " El lote quedó en cola para revisarse sobre develop actualizado.",
  superseded_equivalent_test: (p) =>
    "Test equivalente verificado. Continuó en el lote " +
    (p?.next || "siguiente") +
    " sobre develop actualizado.",
  recovery_inputs_changed:
    "Cambió un PR de origen o el test verificado antes del reintento. Se requiere una nueva inspección.",
  routine_dispatch_rejected: (p) =>
    (p?.detail
      ? "Claude rechazó el envío de la rutina (" + p.detail + ")."
      : "Claude rechazó el envío de la rutina.") +
    " Verificá las credenciales y el ID del trigger antes de reintentar.",
  routine_retry_exhausted: (p) =>
    (p?.detail
      ? "Se agotaron los reintentos por límite de Claude (" + p.detail + ")."
      : "Se agotaron los reintentos por límite de Claude.") +
    " Reintentá el lote cuando se recupere el cupo.",
  blocked_or_unexpected:
    "El resultado original quedó bloqueado o fuera del alcance del lote. Revisá los PRs de origen.",
};

const legacyBatchMessages = {
  "No result after 1h": "result_timeout",
  "Blocked or unexpected result": "blocked_or_unexpected",
  "Inputs changed": "inputs_changed",
  "Candidate changed": "candidate_changed",
  "Externally merged": "externally_merged",
  "Candidate or inputs stale": "candidate_or_inputs_stale",
  "CI timeout": "ci_timeout",
  "Too many checks": "too_many_checks",
  "External or infrastructure failure": "external_ci_failure",
  "Required CI unavailable": "required_ci_unavailable",
  "CI failed twice": "ci_failed_twice",
  "Missing Opus routine": "missing_opus_routine",
  "Review required": "review_required",
  "Merge declined": "merge_declined",
};

function formatReason(dict, code, params) {
  const entry = Object.hasOwn(dict, code) ? dict[code] : undefined;
  if (!entry) return "";
  return typeof entry === "function" ? entry(params) : entry;
}

function formatKnownBatchReason(b) {
  if (b?.reason?.code) {
    const text = formatReason(batchReasons, b.reason.code, b.reason.params);
    if (text) return text;
  }
  const message = b?.message;
  if (!message) return "";
  if (message.startsWith("Required CI unavailable · "))
    return formatReason(batchReasons, "required_ci_unavailable", {
      detail: message.slice("Required CI unavailable · ".length),
    });
  if (message.startsWith("CI failed twice · "))
    return formatReason(batchReasons, "ci_failed_twice", {
      detail: message.slice("CI failed twice · ".length),
    });
  const legacy = Object.hasOwn(legacyBatchMessages, message)
    ? legacyBatchMessages[message]
    : undefined;
  if (legacy) return formatReason(batchReasons, legacy);
  return "";
}

function formatBatchReason(b) {
  return formatKnownBatchReason(b) || b?.message || "";
}

const releaseReasons = {
  develop_changed:
    "El historial de develop cambió. Verificá el ancestro del último candidato antes de actualizar la rama.",
  cannot_refresh:
    "No se pudo actualizar la rama de release con develop. Revisá los conflictos y el historial del PR.",
  release_refused:
    "GitHub rechazó la operación. Revisá los permisos y las reglas del repositorio antes de reintentar.",
  retry_exhausted:
    "Se agotaron los reintentos. Revisá el estado de GitHub y volvé a verificar la release.",
  prepared:
    "CI confirmado para el nuevo commit. La publicación queda pendiente del próximo pedido manual o programado.",
  write_unconfirmed:
    "No se pudo confirmar la operación. Verificá la rama y el PR en GitHub. El worker no repetirá el envío.",
  timeout: (p) =>
    "La release superó el tiempo máximo de espera" +
    (p?.state && Object.hasOwn(releaseStates, p.state)
      ? " en la etapa «" + releaseStates[p.state][0] + "»"
      : "") +
    ". Revisá el estado del PR y los workflows en GitHub.",
  no_changes: "No hubo cambios nuevos en develop respecto de main.",
  open_release:
    "Ya existe un PR de release abierto hacia main. Cerralo o completalo antes de iniciar otra release.",
  ci_disabled:
    "El workflow de CI requerido está desactivado en GitHub. Reactivalo para continuar con la release.",
  existing_branch:
    "Ya existe una rama con el nombre de esta release. Revisala o eliminala en GitHub antes de reintentar.",
  unexpected_branch:
    "La rama de release creada no coincide con el commit esperado de develop. Revisá la rama en GitHub.",
  branches_moved_during_pause:
    "Las ramas main, develop o release cambiaron durante la pausa. Revisá el estado en GitHub y creá una nueva release.",
  cannot_reconcile_main:
    "No se pudo reconciliar main con la rama de release por conflictos. Resolvelos manualmente antes de publicar.",
  branches_moved_preparing_notes:
    "Las ramas cambiaron mientras se preparaban las notas de la release. Volvé a encolar la release cuando se estabilicen.",
  creation_interrupted: (p) =>
    p?.recoverable
      ? "La creación de la release se interrumpió a mitad del proceso. Inspeccioná la rama o el PR en GitHub antes de continuar."
      : "La creación de la release se interrumpió a mitad del proceso. Inspeccioná la rama en GitHub y creá una nueva release.",
  production_deployment: (p) =>
    p?.detail
      ? p.detail
      : p?.state === "done"
        ? "Despliegue en producción verificado correctamente."
        : p?.state === "failed"
          ? "Falló el despliegue o la verificación en producción. Revisá los workflows y logs de producción en GitHub."
          : "La verificación en producción quedó bloqueada. Comprobá los checks y el estado de main en GitHub.",
  production_workflow_failed: (p) => {
    const wf = p?.workflow || "Actions";
    const jobs = Array.isArray(p?.jobs) && p.jobs.length ? p.jobs.join(", ") : "";
    if (p?.conclusion === "cancelled") {
      return jobs ? "Se canceló " + wf + " en " + jobs + "." : "Se canceló el workflow " + wf + ".";
    }
    if (p?.conclusion === "timed_out") {
      return jobs
        ? "Se agotó el tiempo de " + wf + " en " + jobs + "."
        : "Se agotó el tiempo del workflow " + wf + ".";
    }
    if (p?.conclusion === "error") {
      return jobs
        ? "Terminó con error " + wf + " en " + jobs + "."
        : "El workflow " + wf + " terminó con error.";
    }
    return jobs ? "Falló " + wf + " en " + jobs + "." : "Falló el workflow " + wf + ".";
  },
  production_missing_jobs: (p) => {
    const wf = p?.workflow || "Actions";
    const jobs = Array.isArray(p?.jobs) && p.jobs.length ? p.jobs.join(", ") : "";
    return jobs
      ? "Faltan jobs requeridos en " + wf + ": " + jobs + "."
      : "Faltan jobs requeridos en el workflow " + wf + ".";
  },
  production_unexpected_commit: (p) =>
    p?.sha ? "Commit inesperado en main (" + p.sha + ")." : "Commit inesperado en main.",
  production_vercel_failed: (p) => {
    const inProd = p?.target === "production";
    if (p?.vercelState === "error") {
      return inProd
        ? "Error en el despliegue de Vercel en producción."
        : "Error en el despliegue de Vercel.";
    }
    return inProd
      ? "Falló el despliegue de Vercel en producción."
      : "Falló el despliegue de Vercel.";
  },
  candidate_changed:
    "El PR o la rama de release se modificó fuera del orquestador. Revisá los commits del PR en GitHub.",
  base_or_pr_changed:
    "El PR de release se cerró, pasó a borrador o cambió main. Revisá el PR en GitHub antes de reintentar.",
  release_ci: (p) =>
    p?.detail
      ? p.detail
      : p?.state === "failed"
        ? "Falló el CI del PR de release. Revisá los checks fallidos en GitHub."
        : "El CI de la release quedó bloqueado o con jobs omitidos. Revisá los checks obligatorios en GitHub.",
  review_requested:
    "Hay cambios solicitados en el PR de release. Resolvé los comentarios en GitHub para habilitar el merge.",
  branches_moved:
    "Cambiaron main o develop antes de hacer merge. Revisá las ramas y volvé a encolar la release.",
  merge_rejected:
    "GitHub rechazó el merge del PR de release. Revisá las reglas de protección de main o posibles conflictos.",
};

const legacyReleaseMessages = {
  "No changes": "no_changes",
  "Open release": "open_release",
  "CI disabled": "ci_disabled",
  "Existing branch": "existing_branch",
  "Unexpected branch": "unexpected_branch",
  "Branches moved during pause": "branches_moved_during_pause",
  "Cannot reconcile main": "cannot_reconcile_main",
  "Branches moved while preparing notes": "branches_moved_preparing_notes",
  "Creation interrupted. Inspect branch before retrying.": "creation_interrupted",
  "Candidate changed": "candidate_changed",
  "Base or PR changed": "base_or_pr_changed",
  "Review requested": "review_requested",
  "Branches moved": "branches_moved",
  "Merge rejected": "merge_rejected",
};

function isRecoverableRelease(x) {
  return Boolean(x && (x.merge || x.pr || x.recoverable));
}

function formatReleaseReason(x) {
  if (x?.reason?.code) {
    const params =
      x.reason.code === "creation_interrupted"
        ? { ...x.reason.params, recoverable: isRecoverableRelease(x) }
        : x.reason.params;
    const text = formatReason(releaseReasons, x.reason.code, params);
    if (text) return text;
  }
  const msg = x?.message;
  if (!msg) return "";
  if (msg === "Release CI") return formatReason(releaseReasons, "release_ci", { state: x.state });
  if (msg.startsWith("Timeout in "))
    return formatReason(releaseReasons, "timeout", { state: msg.slice("Timeout in ".length) });
  if (msg.startsWith("Production deployment "))
    return formatReason(releaseReasons, "production_deployment", {
      state: msg.slice("Production deployment ".length),
    });
  const legacy = Object.hasOwn(legacyReleaseMessages, msg) ? legacyReleaseMessages[msg] : undefined;
  if (legacy)
    return formatReason(
      releaseReasons,
      legacy,
      legacy === "creation_interrupted" ? { recoverable: isRecoverableRelease(x) } : undefined,
    );
  return msg;
}

function formatReleaseTechnicalDetail(x) {
  const detail = x?.reason?.params?.technicalDetail;
  return typeof detail === "string" ? detail.trim() : "";
}

const dependabotReasons = {
  timeout:
    "El mantenimiento superó el límite de 35 minutos sin completarse. Revisá el PR y los workflows en GitHub.",
  workflow_edit:
    "El PR modifica archivos en .github/ y no admite reintentos ni respaldo automático. Revisá los cambios y ejecutá el CI en GitHub.",
  merge_conflict:
    "El PR tiene conflictos con develop que Dependabot no pudo resolver. Rebaseá la rama o resolvé los conflictos en GitHub.",
  ci_failed:
    "Falló el CI y no se pudo aplicar una corrección automática. Revisá los logs del PR en GitHub.",
  ci_blocked:
    "Faltan checks obligatorios de CI, fueron omitidos o el workflow está desactivado. Revisá los workflows y el PR en GitHub.",
  retry_exhausted:
    "Se agotaron los reintentos automáticos de CI para este commit. Revisá los checks en GitHub antes de reintentar.",
  repair_exhausted:
    "Ya se intentó la reparación o regeneración automática sin resolver el PR. Revisá el lockfile o el diff manualmente en GitHub.",
  review_blocked:
    "La revisión automática bloqueó esta actualización. Revisá el diff y las notas de compatibilidad en GitHub.",
  review_unresolved:
    "La revisión automática no pudo confirmar si la actualización es segura. Revisá el PR manualmente en GitHub.",
  sync_failed:
    "No se pudo sincronizar la rama del PR con develop. Actualizá la rama o ejecutá @dependabot rebase en GitHub.",
  merge_blocked:
    "GitHub no habilitó el merge automático por reglas de protección o estado de la rama. Revisá los requisitos del PR en GitHub.",
  merge_unconfirmed:
    "GitHub no confirmó el merge del PR. Verificá si quedó integrado en GitHub antes de intervenir.",
  close_unconfirmed:
    "GitHub no confirmó el cierre de este PR obsoleto. Verificá su estado en GitHub.",
  pr_or_base_changed:
    "Cambió el PR, la rama develop o el estado de revisión durante el proceso. Esperá el próximo ciclo o revisá el PR en GitHub.",
  pr_unavailable:
    "El PR dejó de estar abierto o elegible mientras estaba en curso. Verificá su estado, etiquetas o revisores en GitHub.",
  invalid_evidence:
    "El PR no pasó las validaciones de elegibilidad, firmas o archivos permitidos. Revisá los commits, comentarios y el diff en GitHub.",
  github_error:
    "GitHub devolvió un error al consultar o actualizar el PR. Esperá el próximo ciclo o revisá el PR en GitHub.",
};

function formatDependabotReason(x) {
  if (typeof x?.reason === "string" && x.reason) {
    const text = formatReason(dependabotReasons, x.reason);
    if (text) return text;
  }
  if (x?.status === "blocked") {
    return "La actualización quedó bloqueada y requiere intervención manual. Revisá el PR en GitHub.";
  }
  if (x?.status === "unresolved") {
    return "No se pudo resolver automáticamente esta actualización. Revisá el PR y los checks en GitHub.";
  }
  return "";
}

globalThis.releaseStates = releaseStates;
globalThis.batchReasons = batchReasons;
globalThis.legacyBatchMessages = legacyBatchMessages;
globalThis.formatKnownBatchReason = formatKnownBatchReason;
globalThis.formatBatchReason = formatBatchReason;
globalThis.releaseReasons = releaseReasons;
globalThis.legacyReleaseMessages = legacyReleaseMessages;
globalThis.formatReleaseReason = formatReleaseReason;
globalThis.formatReleaseTechnicalDetail = formatReleaseTechnicalDetail;
globalThis.dependabotReasons = dependabotReasons;
globalThis.formatDependabotReason = formatDependabotReason;
