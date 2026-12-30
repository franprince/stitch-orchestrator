function reviewAction(r) {
  const { kind, status, error } = r.reviewAction;
  if (status === "sent") return requestLink(r, r.reviewAction, "Ver solicitud");
  if (status === "unknown")
    return span("review-action orange", icon("warning"), "Envío sin confirmar");
  if (status === "queued") return span("review-action queued", icon("clock"), "Revisión en cola");
  if (status === "paused") return span("review-action muted", icon("pause"), "Revisiones en pausa");
  const label =
    kind === "codex" ? "Pedir a Codex" : error ? "Reintentar revisión" : "Nueva revisión";
  const action = wirePrDialogTrigger(
    button(
      "text-link review-action",
      label + " de " + r.repo + " #" + r.num,
      () => confirmReview(r),
      icon("refresh"),
      label,
    ),
    "review",
    r,
  );
  if (error) action.title = error;
  return action;
}
function confirmReview(r) {
  const pr = r.repo + " #" + r.num;
  const codex = r.reviewAction.kind === "codex";
  const submit = codex ? "Pedir revisión" : "Encolar revisión";
  const cancel = button("btn", "Cancelar", () => $("detail").close(), "Cancelar");
  const send = button(
    "btn primary",
    submit,
    async () => {
      send.disabled = cancel.disabled = true;
      mutation.setSubmitting(codex ? "Enviando solicitud a Codex…" : "Encolando revisión…");
      const notifyDetached = createDetachedNotifier(send, pr);
      try {
        const res = await postForm(
          codex ? "/dashboard/codex-review" : "/dashboard/review",
          { repo: r.repo, pr: r.num, sha: r.sha, batch: r.batchId || "" },
          { timeoutMs: codex ? 45000 : 15000, staleStatuses: [400, 409], autoRotateCsrf: false },
        );
        if (res.reloaded) return;
        if (res.stale) {
          const message =
            "Cambió el PR, la cola o la configuración. Actualizá el panel para ver el estado actual.";
          mutation.setStale(message);
          notifyDetached(message);
          return;
        }
        const { csrf, result, commentId, retryAt } = res.data;
        if (result === "rate_limited") {
          syncGithubRetryAt(retryAt);
          const message = githubRateLimitMessage(retryAt, "No se publicó ningún comentario.");
          mutation.setError(message, { recoverable: true });
          notifyDetached(message);
          return;
        }
        if (result === "refused" || result === "unavailable") {
          const message =
            result === "refused"
              ? "GitHub rechazó el comentario. Revisá los permisos y el cupo antes de reintentar."
              : "No se pudo verificar el PR en GitHub. No se publicó ningún comentario.";
          mutation.setError(message, { recoverable: true });
          notifyDetached(message);
          return;
        }
        updateCsrf(csrf);
        const nextAction = codex
          ? { kind: "codex", status: result, commentId, requested: Date.now() }
          : { status: "queued" };
        r.reviewAction = nextAction;
        const cached = data.rows?.find(
          (x) => x.repo === r.repo && x.num === r.num && x.sha === r.sha,
        );
        if (cached) cached.reviewAction = nextAction;
        if (send.isConnected) $("detail").close();
        display();
        void refresh();
        if (result === "unknown")
          notice(
            "Envío sin confirmar para " +
              pr +
              ". Revisá el PR en GitHub. Stitch no repetirá el pedido.",
            true,
          );
        else if (codex)
          notice("Revisión solicitada a Codex para " + pr + ". El merge queda en tus manos.");
        else
          notice(
            "Revisión en cola para " + pr + ". El worker verificará el commit antes de enviarlo.",
          );
      } catch {
        const message = "Sin confirmación. Actualizá el panel antes de volver a pedir la revisión.";
        mutation.setError(message, { recoverable: false, showRefresh: true });
        notifyDetached(message);
      }
    },
    icon("play"),
    submit,
  );
  const actions = div("dialog-actions flex", cancel, send);
  const mutation = createModalMutation({
    initialError: r.reviewAction.error || "",
    actions,
    closeButton: cancel,
    submitButton: send,
  });
  const retryAt = githubRestRetryAt();
  showDetail(
    codex ? "Revisión de Codex sin merge" : "Nueva revisión",
    link(r.repo, r.num, pr + " · " + r.title, icon("external")),
    fields(["Estado", badge(prState(r))], ["Commit", r.sha.slice(0, 7)], ["Destino", r.base]),
    ...(retryAt > 0 && codex
      ? [
          githubRestCallout(
            retryAt,
            "Las acciones manuales de PR en GitHub están en pausa hasta el reinicio de la cuota.",
          ),
        ]
      : []),
    ...(r.reviewAction.previous
      ? [
          el(
            "p",
            "",
            "El commit cambió desde el pedido anterior. Esta solicitud revisará la nueva versión. ",
            previousRequest(r),
          ),
        ]
      : []),
    el(
      "p",
      "",
      codex
        ? "Stitch verificará el commit y publicará @codex review en este PR de GitHub. La revisión consume cupo de Codex. El PR seguirá abierto y el merge será manual."
        : "Stitch dará prioridad a este commit y podrá agruparlo con PRs compatibles. Cada lote consume una sesión. Si pasa los controles y el CI, Stitch lo integrará en develop.",
    ),
    ...(retryAt > 0 && !codex ? [githubRestQueuedNote(retryAt)] : []),
    ...(!codex && data.quota?.order && !data.quota.order.includes(r.repo)
      ? [el("p", "orange", "La revisión esperará el próximo turno con cupo disponible.")]
      : []),
    div("modal-footer", mutation.feedback, actions),
  );
}
function retryScopeAction(r, loop = false) {
  const feedback = el("p", "muted");
  feedback.setAttribute("role", "alert");
  feedback.hidden = true;
  const label = loop ? "Volver a verificar" : "Reintentar evaluación de Astra";
  const btn = button(
    "btn",
    label + " de " + r.repo + " #" + r.num,
    async () => {
      btn.disabled = true;
      btn.textContent = "Reintentando…";
      feedback.hidden = true;
      feedback.textContent = "";
      try {
        const res = await postForm(
          loop ? "/dashboard/recheck-loop" : "/dashboard/retry-scope",
          { repo: r.repo, pr: r.num, sha: r.sha },
          { timeoutMs: 15000, staleStatuses: [400, 409] },
        );
        if (res.reloaded) return;
        if (res.stale) {
          feedback.textContent =
            "Cambió el estado del PR o la evaluación. Actualizá el panel para ver el estado actual.";
          feedback.hidden = false;
          btn.textContent = label;
          btn.disabled = false;
          return;
        }
        if (loop) {
          if (btn.isConnected) $("detail").close();
          notice(
            "Se priorizó la verificación de " +
              r.repo +
              " #" +
              r.num +
              " para el próximo ciclo de Loops.",
          );
          void refresh();
          return;
        }
        const nextEligibility = { status: "waiting", source: "worker", reason: "astra-pending" };
        if (r.eligibility?.status === "excluded" && r.eligibility.reasons?.includes("astra-error"))
          r.eligibility = nextEligibility;
        const cached = data.rows?.find(
          (x) => x.repo === r.repo && x.num === r.num && x.sha === r.sha,
        );
        if (
          cached?.eligibility?.status === "excluded" &&
          cached.eligibility.reasons?.includes("astra-error")
        )
          cached.eligibility = nextEligibility;
        if (btn.isConnected) $("detail").close();
        display();
        void refresh();
        notice(
          "Evaluación de Astra reencolada para " +
            r.repo +
            " #" +
            r.num +
            ". El worker volverá a comprobar este commit.",
        );
      } catch {
        feedback.textContent =
          "Sin confirmación. Actualizá el panel antes de volver a reintentar la evaluación.";
        feedback.hidden = false;
        btn.textContent = label;
        btn.disabled = false;
      }
    },
    icon("refresh"),
    label,
  );
  btn.dataset.focusKey = (loop ? "recheck-loop:" : "retry-scope:") + r.repo + "#" + r.num;
  return div("scope-retry", btn, feedback);
}

Object.assign(globalThis, { retryScopeAction, reviewAction });
