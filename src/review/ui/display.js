const reviewDisplay = {
  quotaWait:
    "La sincronización GraphQL sigue activa, pero las revisiones automáticas y las acciones manuales de PR (merge, Codex y descarte) esperan el reinicio.",
  missingRoutines: "Faltan rutinas de Sonnet u Opus",
  reviewProgress: " · Codex revisa #",
  scopeError: "astra-error",
  errorBadge: "Error de Astra",
  attribution: " · Codex · ",
  protectedNotice: "Este repositorio revisa con Codex y requiere confirmación antes del merge.",
  branchPrefix: "claude/stitch-",
  branchLabel: "Rama claude/stitch-",
  retryWarning: "Si todavía no hay resultado, el reintento puede consumir otra sesión de Claude.",
  lateResponse: "Se buscará una respuesta tardía antes de iniciar otra sesión de Claude.",
  receipt: "Solicitud de Codex · ",
  model: "Codex",
  githubLabel: "Codex en GitHub",
  approval:
    "El merge requiere tu confirmación. Codex debe aprobar el commit actual o marcarlo sin hallazgos. El PR debe apuntar a develop y estar libre de conflictos.",
  settings:
    "Todos los proyectos se procesan automáticamente hasta Great (+3). Un PR abierto permite pedir propuestas para otras sugerencias del mismo objetivo. Usá Pausa para detener un proyecto. Las sesiones de Stitch, Codex y las integraciones tienen cupos separados.",
  unavailable: "Sin Astra ni Fable · evaluación en espera",
  parallel:
    "Cada proyecto puede usar un turno adicional para revisar otro PR independiente con Codex mientras Stitch trabaja. Las integraciones siguen de a una por proyecto. Si bajás los límites, el trabajo en curso continúa.",
  providerHelp:
    "Codex espera a la PC con ChatGPT. La revisión incluye tareas sin PR. Si elegís Claude para revisión, Codex puede cubrir PRs y alcance cuando se agota el cupo. Los pedidos en curso conservan su proveedor.",
  limitField: "claudeLimit",
  limitValidation: "Tope de Claude en 5 h debe ser un número entero entre 0 y 9999.",
  limitLabel: "Tope de Claude en 5 h",
  recent: "Claude · ",
  routineHelp:
    "El tope cuenta envíos, incluso sin confirmar. Con 0 se frenan las rutinas de Loops y las opiniones de Dependabot en Claude. El saldo de la cuenta se mide por separado.",
  missingSession: "El lote no tiene una sesión de Claude confirmada.",
  feedbackField: "codexReview",
  assessmentField: "astra",
};

Object.assign(globalThis, { reviewDisplay });
