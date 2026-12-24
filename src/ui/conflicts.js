function conflictAction(r) {
  const labels = {
    preparing: "Preparando solución",
    proposed: "Ver propuesta",
    applying: "Aplicando solución",
    applied: "Ver corrección",
    unknown: "Verificar corrección",
  };
  const label = labels[r.conflictFix.result] || "Resolver conflictos";
  return wirePrDialogTrigger(
    button(
      "text-link review-action",
      label + " de " + r.repo + " #" + r.num,
      () => conflictDialog(r),
      icon("merge"),
      label,
    ),
    "conflict",
    r,
  );
}

function conflictModelSelect(models) {
  const select = el("select");
  for (const { family, provider, available } of models) {
    const label = reviewModels[family] + " · " + provider + (available ? "" : " · sin clave");
    select.append(Object.assign(el("option", "", label), { value: family, disabled: !available }));
  }
  return select;
}

function conflictPreview(r, { model, branch, base, blocks }) {
  const code = (text) => el("pre", "", text || "∅");
  const pieces = blocks.map((block) =>
    div(
      "conflict-block",
      el("strong", "", block.id + " · " + block.path),
      div(
        "conflict-sides",
        div("", span("purple", "PR"), code(block.pr)),
        div("", span("orange", "develop"), code(block.develop)),
      ),
      el(
        "section",
        "",
        el("strong", "", "Propuesta"),
        block.text ? code(block.text) : el("p", "", "Eliminar este bloque."),
      ),
      el(
        "details",
        "",
        el("summary", "", "Ver contexto de la solución"),
        code(block.before + block.text + block.after),
      ),
    ),
  );
  return div(
    "conflict-preview",
    fields(
      ["Modelo", model],
      ["Rama del PR", branch],
      ["Commits", r.sha.slice(0, 7) + " + develop " + base.slice(0, 7)],
    ),
    ...pieces,
    el(
      "p",
      "",
      "Se agregará un commit a la rama del PR con estos cambios y los de develop que Git combinó sin conflictos. El PR seguirá abierto para revisión.",
    ),
  );
}

function conflictDialog(r) {
  const POLL_INTERVAL_MS = 1500;
  const POLL_RETRY_DELAYS = [1500, 3000, 6000];
  const pr = r.repo + " #" + r.num;
  const panel = div("resolution-panel");
  const close = button("btn", "Cerrar", () => $("detail").close(), "Cerrar");
  const actions = (...buttons) => div("dialog-actions flex", ...buttons);
  const heading = link(r.repo, r.num, pr + " · " + r.title, icon("external"));
  const current = () => panel.isConnected && $("detail").open;
  const mutation = createModalMutation({ closeButton: close });
  const pollingStatus = span("");
  let view = "loading";
  let pollTimer = null;
  let pollFailures = 0;

  function clearPollTimer() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll(delayMs) {
    clearPollTimer();
    if (!current()) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void send("status");
    }, delayMs);
  }

  function choose(error) {
    clearPollTimer();
    view = "choose";
    const models = r.conflictFix.models;
    const select = conflictModelSelect(models);
    const selected = models.find((m) => m.available);
    const consent = Object.assign(el("input"), { type: "checkbox" });
    const description = span("");
    const submit = button(
      "btn primary",
      "Generar propuesta",
      () => send("propose", { model: select.value, metered: consent.checked ? "yes" : "" }),
      "Generar propuesta",
    );
    select.onchange = () => {
      const model = models.find((m) => m.family === select.value);
      description.textContent =
        "Autorizo enviar los fragmentos en conflicto y su contexto a la API de " +
        model.provider +
        " con la clave del servidor y facturación por uso.";
      consent.checked = false;
      submit.disabled = true;
    };
    consent.onchange = () => {
      submit.disabled = !consent.checked;
    };
    if (selected) {
      select.value = selected.family;
      select.onchange();
    } else {
      submit.disabled = select.disabled = true;
    }
    mutation.setIdle(error || "");
    panel.replaceChildren(
      heading,
      span("resolution-meta", "Commit " + r.sha.slice(0, 7) + " → develop"),
      el(
        "p",
        "",
        "Se usará la última versión disponible del modelo. Vas a poder revisar la solución antes de actualizar la rama del PR.",
      ),
      el("label", "", "Modelo", select),
      selected
        ? el("label", "selector-consent", consent, description)
        : el(
            "p",
            "orange",
            "No hay ningún proveedor de IA configurado en el servidor. Pedile al administrador que habilite un modelo para generar propuestas.",
          ),
      mutation.feedback,
      actions(close, submit),
    );
  }

  function preview(proposal) {
    clearPollTimer();
    view = "preview";
    const { id } = proposal;
    const discard = button(
      "btn discard",
      "Descartar propuesta",
      () => send("discard", { id }),
      "Descartar propuesta",
    );
    const apply = button(
      "btn primary",
      "Aplicar al PR",
      () => send("apply", { id, confirm: "branch" }),
      icon("merge"),
      "Aplicar al PR",
    );
    mutation.setIdle("");
    panel.replaceChildren(
      heading,
      conflictPreview(r, proposal),
      mutation.feedback,
      actions(close, discard, apply),
    );
    const detail = $("detail");
    if (detail) detail.scrollTop = 0;
    const scroller = panel.closest?.(".dialog-body") || detail?.querySelector?.(".dialog-body");
    if (scroller) scroller.scrollTop = 0;
  }

  async function send(action, params = {}) {
    if (!current()) return;
    clearPollTimer();
    if (action !== "status") {
      for (const control of panel.querySelectorAll("button,input,select")) control.disabled = true;
      const loadingLabels = {
        propose: "Generando propuesta…",
        apply: "Aplicando propuesta al PR…",
        discard: "Descartando propuesta…",
      };
      mutation.setSubmitting(loadingLabels[action] || "Consultando la propuesta…");
    }
    try {
      const response = await postForm(
        "/dashboard/conflicts",
        { repo: r.repo, pr: r.num, sha: r.sha, action, ...params },
        { timeoutMs: 15000, staleStatuses: [400, 409] },
      );
      if (response.reloaded) return;
      if (response.stale) {
        if (!current()) return;
        clearPollTimer();
        view = "stale";
        const actionRow = actions(close);
        mutation.setStale(
          "El PR, los conflictos o la propuesta cambiaron. Actualizá el panel para ver el estado actual.",
          { actions: actionRow, closeButton: close },
        );
        panel.replaceChildren(heading, mutation.feedback, actionRow);
        return;
      }
      const hadPollFailures = pollFailures > 0;
      pollFailures = 0;
      const state = response.data;
      if (r.conflictFix.result !== state.result) {
        r.conflictFix.result = state.result;
        displayList();
      }
      if (!current()) return;
      close.disabled = false;
      if (state.result === "ready" || state.result === "error") return choose(state.error);
      if (state.result === "proposed") return preview(state);
      if (state.result === "applied") {
        clearPollTimer();
        view = "applied";
        mutation.setIdle("");
        const commit = link(
          r.repo,
          r.num,
          "Ver commit " + state.commit.slice(0, 7),
          icon("external"),
        );
        commit.href =
          "https://github.com/franprince/" + githubRepo(r.repo) + "/commit/" + state.commit;
        panel.replaceChildren(
          heading,
          el(
            "p",
            "",
            "Rama actualizada. La próxima sincronización mostrará el nuevo commit para revisión.",
          ),
          commit,
          actions(close),
        );
        return;
      }
      if (state.result === "unknown") {
        clearPollTimer();
        view = "unknown";
        const actionRow = actions(close);
        mutation.setError(
          "GitHub no confirmó la actualización. Revisá la rama antes de volver a intentarlo.",
          { recoverable: false, showRefresh: true, actions: actionRow, closeButton: close },
        );
        panel.replaceChildren(heading, mutation.feedback, actionRow);
        return;
      }
      const text =
        state.result === "preparing"
          ? "Preparando la propuesta con " + reviewModels[state.family] + "…"
          : "Actualizando la rama del PR…";
      if (pollingStatus.textContent !== text) pollingStatus.textContent = text;
      if (view !== "polling") {
        view = "polling";
        mutation.setIdle("");
        panel.replaceChildren(
          heading,
          el("p", "flex", span("spinner"), pollingStatus),
          el("p", "", "Podés cerrar esta ventana y volver desde el PR."),
          mutation.feedback,
          actions(close),
        );
      } else if (hadPollFailures) {
        mutation.setIdle("");
      }
      schedulePoll(POLL_INTERVAL_MS);
    } catch {
      if (!current()) return;
      if (action === "status") {
        pollFailures++;
        if (pollFailures <= POLL_RETRY_DELAYS.length) {
          mutation.setStatus(
            "No se pudo consultar el estado. Reintentando automáticamente (" +
              pollFailures +
              "/" +
              POLL_RETRY_DELAYS.length +
              ")…",
          );
          schedulePoll(POLL_RETRY_DELAYS[pollFailures - 1]);
          return;
        }
        clearPollTimer();
        view = "poll-error";
        const retry = button(
          "btn primary",
          "Reintentar consulta",
          () => {
            pollFailures = 0;
            retry.disabled = true;
            mutation.setSubmitting("Consultando el estado…");
            void send("status");
          },
          "Reintentar consulta",
        );
        const actionRow = actions(close, retry);
        mutation.setError(
          "No se pudo consultar el estado tras varios intentos. Podés reintentar la consulta o actualizar el panel.",
          {
            recoverable: true,
            showRefresh: true,
            actions: actionRow,
            closeButton: close,
            submitButton: retry,
          },
        );
        panel.replaceChildren(heading, mutation.feedback, actionRow);
        return;
      }
      clearPollTimer();
      view = "error";
      const actionRow = actions(close);
      mutation.setError(
        "No se pudo confirmar el estado. Actualizá el panel y revisá el PR antes de repetir la acción.",
        { recoverable: false, showRefresh: true, actions: actionRow, closeButton: close },
      );
      panel.replaceChildren(heading, mutation.feedback, actionRow);
    }
  }
  showDetail("Resolver conflictos", panel);
  $("detail").addEventListener(
    "close",
    () => {
      clearPollTimer();
      refresh();
    },
    { once: true },
  );
  if (r.conflictFix.result === "ready") choose();
  else {
    mutation.setSubmitting("Consultando la propuesta…");
    panel.append(heading, mutation.feedback, actions(close));
    void send("status");
  }
}

globalThis.conflictAction = conflictAction;
