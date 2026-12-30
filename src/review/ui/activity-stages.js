const reviewStages = {
  CLAUDE_REVIEW: "Revisa Claude",
  CODEX_REVIEW: "Revisa Codex",
  CODEX_QUEUED: "Espera a Codex",
};
const reviewInProgress = (state) => ["CLAUDE_REVIEW", "CODEX_REVIEW"].includes(state);
const reviewActivityTitle = "Revisión de Codex";

Object.assign(globalThis, { reviewActivityTitle, reviewInProgress, reviewStages });
