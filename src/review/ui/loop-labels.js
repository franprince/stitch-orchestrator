const loopReview = {
  selectionHelp:
    "Revisar · Un PR del mismo objetivo aporta contexto. El agente decide si iniciar, descartar o esperar. Si Astra tiene dudas, el worker pide una segunda opinión a Fable o a Astra con razonamiento alto. Si la segunda opinión resuelve la duda, el worker la prioriza en casos similares durante 30 días.",
  stages: " Las etapas con Claude usan su cupo de suscripción. Codex usa ChatGPT en la PC.",
  quota: "Cupo de Claude agotado. Las nuevas rutinas de Claude esperan hasta ",
  feedbackField: "codexReview",
  retryField: "claudeRetryAt",
};

Object.assign(globalThis, { loopReview });
