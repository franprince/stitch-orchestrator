function conflictAction(r) {
  const labels = {
    preparing: "Preparando solución",
    proposed: "Ver propuesta",
    applying: "Aplicando solución",
    applied: "Ver corrección",
    unknown: "Verificar corrección",
  };
  const label = labels[r.conflictFix.result] || "Resolver conflictos";
  const control = button(
    "text-link review-action",
    label + " de " + r.repo + " #" + r.num,
    () => conflictDialog(r),
    icon("merge"),
    label,
  );
  control.setAttribute("aria-haspopup", "dialog");
  return control;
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
  const pr = r.repo + " #" + r.num;
  const panel = div("resolution-panel");
  const feedback = el("p", "orange");
  feedback.setAttribute("role", "status");
  const close = button("btn", "Cerrar", () => $("detail").close(), "Cerrar");
  const actions = (...buttons) => div("dialog-actions flex", ...buttons);
  const heading = link(r.repo, r.num, pr + " · " + r.title, icon("external"));
  const current = () => panel.isConnected && $("detail").open;
  function choose(error) {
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
    feedback.textContent = error || "";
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
            "Configurá ANTHROPIC_API_KEY u OPENAI_API_KEY en el servidor para generar una propuesta.",
          ),
      feedback,
      actions(close, submit),
    );
  }

  function preview(proposal) {
    const { id } = proposal;
    const discard = button(
      "btn",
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
    feedback.textContent = "";
    panel.replaceChildren(heading, conflictPreview(r, proposal), feedback, actions(discard, apply));
    $("detail").scrollTop = 0;
  }

  async function send(action, params = {}) {
    if (!current()) return;
    for (const control of panel.querySelectorAll("button,input,select")) control.disabled = true;
    try {
      const response = await fetch("/dashboard/conflicts", {
        method: "POST",
        body: new URLSearchParams({
          csrf: data.csrf,
          repo: r.repo,
          pr: r.num,
          sha: r.sha,
          action,
          ...params,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 403) return location.reload();
      if (!response.ok) throw Error();
      const state = await response.json();
      updateCsrf(state.csrf);
      if (r.conflictFix.result !== state.result) {
        r.conflictFix.result = state.result;
        displayList();
      }
      if (!current()) return;
      close.disabled = false;
      if (state.result === "ready" || state.result === "error") return choose(state.error);
      if (state.result === "proposed") return preview(state);
      if (state.result === "applied") {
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
        feedback.textContent =
          "GitHub no confirmó la actualización. Revisá la rama antes de volver a intentarlo.";
        panel.replaceChildren(heading, feedback, actions(close));
        return;
      }
      const text =
        state.result === "preparing"
          ? "Preparando la propuesta con " + reviewModels[state.family] + "…"
          : "Actualizando la rama del PR…";
      panel.replaceChildren(
        heading,
        el("p", "flex", span("spinner"), text),
        el("p", "", "Podés cerrar esta ventana y volver desde el PR."),
        actions(close),
      );
      setTimeout(() => send("status"), 1500);
    } catch {
      close.disabled = false;
      feedback.textContent =
        "No se pudo confirmar el estado. Actualizá el panel y revisá el PR antes de repetir la acción.";
      panel.replaceChildren(heading, feedback, actions(close));
    }
  }
  showDetail("Resolver conflictos", panel);
  $("detail").addEventListener("close", () => refresh(), { once: true });
  if (r.conflictFix.result === "ready") choose();
  else {
    panel.append(heading, el("p", "", "Consultando la propuesta…"));
    send("status");
  }
}

globalThis.conflictAction = conflictAction;
