// Only the latest attempt for each visible PR can offer a decision.
function reviewNode(batch) {
  const content = [modelLabel(batch), verdictLabel(batch)];
  const rows = batch.items.map((i) => i.prRow).filter((r) => r?.resolution?.batch === batch.id);
  const single = batch.items.length === 1;
  const target = rows.find((r) => ["blocked", "observing", "manual"].includes(r.resolution.status));
  if (target) {
    const resume = single && target.resolution.status === "observing";
    const label = resume
      ? "Retomar"
      : single && target.resolution.status === "manual"
        ? "Reevaluar"
        : "Resolver";
    const action = button(
      "node review-node retry-node",
      label + " · " + batch.repo + (single ? " #" + target.num : " · lote " + batch.id.slice(0, 7)),
      () => (single ? resolutionDialog(target) : batchDetail(batch.id)),
      ...content,
      span("flex retry-label", icon(resume ? "play" : "stitch"), label),
    );
    action.setAttribute("aria-haspopup", "dialog");
    action.dataset.focusKey = "batch-review:" + batch.id;
    action.dataset.focusFallback = "batch:" + batch.id;
    return action;
  }
  if (single && rows.length)
    content.push(
      span(
        "retry-label queued",
        rows[0].resolution.status === "queued" ? "Astra en cola" : "Cerrando…",
      ),
    );
  return div("node review-node", ...content);
}

function resolutionAction(r) {
  const status = r.resolution.status;
  if (status === "queued" || status === "closing")
    return span(
      "review-action queued",
      icon("clock"),
      status === "queued" ? "Astra en cola" : "Cerrando…",
    );
  const resume = status === "observing";
  const label = resume
    ? "Retomar"
    : status === "manual"
      ? "Reevaluar con Astra"
      : "Resolver bloqueo";
  return wirePrDialogTrigger(
    button(
      "text-link review-action",
      label + (status === "manual" ? " · " : " de ") + r.repo + " #" + r.num,
      () => resolutionDialog(r),
      icon(resume ? "play" : "stitch"),
      label,
    ),
    "resolution",
    r,
  );
}

function resolutionDialog(r, confirm) {
  const pr = r.repo + " #" + r.num;
  const { status, batch, astra, stopped, error, reassess } = r.resolution;
  const manual = status === "manual";
  const id = link(r.repo, r.num, pr + " · " + r.title, icon("external"));
  const meta = span(
    "resolution-meta",
    "Commit " + r.sha.slice(0, 7) + (batch ? " · Lote " + batch.slice(0, 7) : ""),
  );
  const panel = div("resolution-panel", id, meta);
  const notifyDetached = createDetachedNotifier(panel, pr);
  const send = async (action, mutation) => {
    if (mutation.isLocked?.()) return;
    const loadingLabels = {
      astra: "Encolando resolución con Astra…",
      reevaluate: "Encolando reevaluación con Astra…",
      observe: "Pasando el PR a observación…",
      resume: "Retomando el PR…",
      discard: "Cerrando el PR en GitHub…",
    };
    mutation.setSubmitting(loadingLabels[action] || "Enviando acción…");
    const guard = guardControls(panel.querySelectorAll("button,input"));
    let restore = true;
    const body = new URLSearchParams({ repo: r.repo, pr: r.num, sha: r.sha, batch, action });
    if (action === "astra" || action === "reevaluate") body.set("metered", "yes");
    if (action === "discard") body.set("confirm", "close");
    try {
      const response = await postForm("/dashboard/resolve", body, {
        timeoutMs: 95000,
        staleStatuses: [400, 409],
      });
      if (response.reloaded) {
        restore = false;
        return;
      }
      if (response.stale) {
        const message =
          "Cambió el PR, la cola o la configuración. Actualizá el panel antes de continuar.";
        restore = false;
        mutation.setStale(message);
        notifyDetached(message);
        return;
      }
      restore = false;
      const { result, retryAt } = response.data;
      if (result === "rate_limited") {
        if (typeof syncGithubRetryAt === "function") syncGithubRetryAt(retryAt);
        const message =
          typeof githubRateLimitMessage === "function"
            ? githubRateLimitMessage(retryAt, "El PR no se cerró ni pasó a observación.")
            : "GitHub limitó las consultas REST temporalmente. El PR no se cerró ni pasó a observación. Intentá de nuevo tras el reinicio.";
        guard.release();
        mutation.setError(message, { recoverable: true });
        notifyDetached(message);
        return;
      }
      const messages = {
        queued: manual ? "Reevaluación con Astra en cola." : "Resolución con Astra en cola.",
        observing: "En observación hasta que lo retomes.",
        resumed: "El worker volverá a comprobar el PR.",
        discarded: "PR cerrado en GitHub sin integrar.",
        unconfirmed:
          "Cierre sin confirmar. El PR quedó en observación. Revisá GitHub antes de retomarlo.",
      };
      if (panel.isConnected && $("detail").open) $("detail").close();
      notice(pr + " · " + messages[result], result === "unconfirmed");
      await refresh();
    } catch {
      const message =
        "Sin confirmación. Actualizá el panel y revisá GitHub antes de repetir la acción.";
      restore = false;
      mutation.setError(message, { recoverable: false, showRefresh: true });
      notifyDetached(message);
    } finally {
      if (restore) guard.release();
    }
  };
  const resume = status === "observing";
  if (resume || manual || confirm) {
    const action = resume ? "resume" : manual ? "reevaluate" : confirm;
    const [title, detail, label] = {
      reevaluate: [
        "Reevaluar con Astra",
        reassess === "inspection"
          ? "Astra revisará el diff de datos o backend y Opus preparará un candidato para tu inspección. El merge seguirá siendo manual."
          : "Astra revisará este commit por separado. Si Opus verifica la propuesta y pasan los controles y el CI, Stitch podrá integrar el PR en develop.",
        "Encolar reevaluación",
      ],
      astra: [
        "Usar Astra",
        "Astra revisará este commit y propondrá una corrección. Opus verificará la propuesta y preparará la integración. Si pasa los controles y el CI, Stitch podrá integrarlo en develop.",
        "Encolar con Astra",
      ],
      discard: [
        "Descartar PR",
        "Stitch cerrará " +
          pr +
          " en GitHub sin integrarlo. Los demás PRs del lote seguirán su curso.",
        "Cerrar PR en GitHub",
      ],
      resume: [
        "Retomar PR",
        "Stitch volverá a evaluar el commit actual. Si el PR es apto, podrá revisarse e integrarse en develop.",
        "Retomar",
      ],
    }[action];
    let mutation;
    const cancel = button(
      "btn",
      "Cancelar",
      () =>
        mutation?.isLocked?.() || resume || manual ? $("detail").close() : resolutionDialog(r),
      "Cancelar",
    );
    const submit = button(
      "btn " + (action === "discard" ? "discard" : "primary"),
      label,
      () => send(action, mutation),
      label,
    );
    const retryAt =
      typeof githubRestRetryAt === "function"
        ? githubRestRetryAt()
        : typeof data !== "undefined" && data.githubRetryAt > Date.now()
          ? data.githubRetryAt
          : 0;
    if ((resume || manual) && r.processing?.reason)
      panel.append(el("p", "orange", r.processing.reason));
    if (retryAt > 0 && action === "discard" && typeof githubRestCallout === "function")
      panel.append(
        githubRestCallout(
          retryAt,
          "Las acciones manuales de PR en GitHub están en pausa hasta el reinicio de la cuota.",
        ),
      );
    panel.append(el("p", "", detail));
    if (
      retryAt > 0 &&
      (action === "astra" || action === "reevaluate" || action === "resume") &&
      typeof githubRestQueuedNote === "function"
    )
      panel.append(githubRestQueuedNote(retryAt));
    if (manual && astra) {
      panel.append(el("p", "orange", astra), div("dialog-actions flex", cancel));
      return showDetail(title, panel);
    }
    let consent = null;
    if (action === "astra" || manual) {
      consent = Object.assign(el("input"), { type: "checkbox" });
      submit.disabled = true;
      consent.onchange = () => {
        if (mutation?.isLocked?.()) return;
        submit.disabled = !consent.checked;
      };
      panel.append(
        el(
          "label",
          "selector-consent",
          consent,
          "Autorizo enviar los diffs a la API de OpenAI con la clave del servidor y facturación separada de ChatGPT.",
        ),
      );
    }
    const actions = div("dialog-actions flex", cancel, submit);
    mutation = createModalMutation({
      initialError: error || "",
      actions,
      closeButton: cancel,
      submitButton: submit,
      onLock: () => {
        if (consent) consent.disabled = true;
      },
    });
    panel.append(mutation.feedback, actions);
    return showDetail(title, panel);
  }

  const close = button("btn", "Cerrar", () => $("detail").close(), "Cerrar");
  const actions = div("dialog-actions flex", close);
  const optionButtons = [];
  const mutation = createModalMutation({
    initialError: error || "",
    actions,
    closeButton: close,
    onLock: () => {
      for (const btn of optionButtons) btn.disabled = true;
    },
  });
  function option(symbol, label, description, run, disabled = false) {
    const control = button(
      "resolution-option flex",
      label,
      run,
      icon(symbol),
      div("", el("strong", "", label), span("", description)),
      icon("next"),
    );
    control.disabled = disabled;
    optionButtons.push(control);
    return control;
  }
  const options = div(
    "resolution-options",
    option(
      "stitch",
      "Usar Astra",
      astra || "Pedir una revisión y una propuesta de corrección para este PR.",
      () => resolutionDialog(r, "astra"),
      !!astra,
    ),
    option(
      "pause",
      "Pasar a observación",
      "Dejarlo abierto y pausado hasta que lo retomes desde el panel.",
      () => send("observe", mutation),
    ),
    option(
      "reject",
      "Descartar",
      stopped ? "El proyecto está en pausa." : "Cerrar este PR en GitHub sin integrarlo.",
      () => resolutionDialog(r, "discard"),
      stopped,
    ),
  );
  panel.append(options, mutation.feedback, actions);
  showDetail("Resolver bloqueo", panel);
}

globalThis.reviewNode = reviewNode;
globalThis.resolutionAction = resolutionAction;
