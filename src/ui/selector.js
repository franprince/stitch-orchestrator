// Keep edits local to this dialog. A preview never changes the worker.
function postSelector(body) {
  return postForm("/dashboard/selector", body, {
    timeoutMs: 15000,
    staleStatuses: [400, 409],
    // A delayed preview can echo a token from before a more recent save.
    autoRotateCsrf: body.get("action") === "save",
  });
}

function selectorDetail() {
  const projects = data.selectors;
  const projectSelect = el("select");
  for (const { repo } of projects) projectSelect.add(new Option(repo, repo));
  if (projects.some((s) => s.repo === $("repo").value)) projectSelect.value = $("repo").value;
  const section = div("selector-panel");
  const editor = div("selector-editor");
  let activeRepo = projectSelect.value;
  let isCurrentDirty = () => false;
  let requestDiscardConfirm = () => {};
  const back = button(
    "text-link",
    "Volver a Estado del servicio",
    () => {
      if (isCurrentDirty()) {
        requestDiscardConfirm({ type: "back", origin: back });
        return;
      }
      healthDetail({ tab: "status" });
    },
    "← Estado del servicio",
  );
  section.append(back, el("label", "", "Proyecto", projectSelect), editor);
  function renderSelector(savedMessage = "") {
    const item = projects.find((s) => s.repo === projectSelect.value);
    const { repo, mode, settings, models, integrations, revision } = item;
    activeRepo = repo;
    const form = el("form", "dialog-form");
    const formBody = div("dialog-body");
    const useAPI = Object.assign(el("input"), { type: "checkbox", name: "metered", value: "yes" });
    const consent = el(
      "label",
      "selector-consent",
      useAPI,
      "Autorizo enviar los diffs seleccionados a la API de OpenAI con facturación separada de ChatGPT.",
    );
    const dirtyMessage = el("p", "", "");
    const dirtyCancel = Object.assign(el("button", "btn", "Seguir editando"), {
      type: "button",
    });
    const dirtyProceed = Object.assign(el("button", "btn warn", "Descartar"), {
      type: "button",
    });
    const dirtyConfirm = div(
      "pause-confirm selector-confirm",
      dirtyMessage,
      div("pause-confirm-actions flex", dirtyCancel, dirtyProceed),
    );
    dirtyConfirm.setAttribute("role", "alert");
    dirtyConfirm.hidden = true;
    let pendingDiscard = null;
    function clearDirtyConfirm() {
      pendingDiscard = null;
      dirtyConfirm.hidden = true;
    }
    requestDiscardConfirm = (next) => {
      const origin =
        !dirtyConfirm.hidden &&
        pendingDiscard?.origin &&
        (!next.origin ||
          next.origin === dirtyCancel ||
          next.origin === dirtyProceed ||
          dirtyConfirm.contains?.(next.origin))
          ? pendingDiscard.origin
          : next.origin;
      pendingDiscard = { ...next, origin };
      if (next.type === "back") {
        dirtyMessage.textContent =
          "Hay cambios sin guardar en " +
          repo +
          ". Si volvés a Estado del servicio, se van a descartar.";
        dirtyProceed.textContent = "Descartar y salir";
      } else if (next.type === "close") {
        dirtyMessage.textContent =
          "Hay cambios sin guardar en " + repo + ". Si cerrás el selector, se van a descartar.";
        dirtyProceed.textContent = "Descartar y cerrar";
      } else {
        dirtyMessage.textContent =
          "Hay cambios sin guardar en " +
          repo +
          ". Si cambiás a " +
          next.repo +
          ", se van a descartar.";
        dirtyProceed.textContent = "Descartar y cambiar";
      }
      dirtyConfirm.hidden = false;
      dirtyCancel.focus?.();
    };
    dirtyCancel.onclick = () => {
      const origin = pendingDiscard?.origin;
      projectSelect.value = activeRepo;
      clearDirtyConfirm();
      origin?.focus?.();
    };
    dirtyProceed.onclick = () => {
      const next = pendingDiscard;
      clearDirtyConfirm();
      if (!next) return;
      if (next.type === "back") {
        healthDetail({ tab: "status" });
      } else if (next.type === "close") {
        if (typeof setDetailBeforeClose === "function") setDetailBeforeClose(null);
        $("detail")?.close?.();
      } else {
        projectSelect.value = next.repo;
        renderSelector();
      }
    };
    const controls = {};
    const isDirty = () =>
      Object.entries(controls).some(([k, input]) => String(input.value) !== String(settings[k]));
    isCurrentDirty = isDirty;
    const labels = {
      ...reviewModels,
      codex: mode === "github" ? "Codex Cloud" : "Codex · Astra",
      astra: "GPT-6.3 Astra · API",
    };
    function pick(name, label, options) {
      const select = Object.assign(el("select"), { name, required: true });
      for (const option of options) {
        const disabled = name.endsWith("Batch")
          ? !integrations.includes(option)
          : !models.includes(option);
        const choice = new Option(labels[option] + (disabled ? " · sin configurar" : ""), option);
        choice.disabled = disabled;
        select.add(choice);
      }
      select.value = settings[name];
      controls[name] = select;
      return el("label", "", label, select);
    }
    function threshold(name, label) {
      const input = Object.assign(el("input"), {
        type: "number",
        min: 1,
        max: item.bounds[name],
        value: settings[name],
        name,
        inputMode: "numeric",
        required: true,
      });
      controls[name] = input;
      return el("label", "", label, input);
    }
    if (mode !== "routine") {
      const options = mode === "github" ? ["haiku", "codex", "sonnet", "opus", "astra"] : models;
      formBody.append(
        el("h3", "", "Revisión de cada PR"),
        div(
          "selector-grid primary-grid",
          pick("simple", "Simple", options),
          pick("standard", "Estándar", options),
          pick("complex", "Complejo", options),
        ),
        el(
          "p",
          "",
          "Simple incluye estilos, textos y cambios mecánicos. La lógica y los tests son estándar. Los conflictos, el backend y los cambios concurrentes elevan la complejidad.",
        ),
        el(
          "p",
          "",
          mode === "github"
            ? "Codex Cloud usa GitHub sin fijar modelo. Astra usa la clave de OpenAI del servidor. Opus valida los posibles bloqueos."
            : "La CLI local de Codex solicita GPT-6.3 Astra. Opus valida los posibles bloqueos.",
        ),
      );
    } else {
      formBody.append(
        el(
          "p",
          "",
          "Este proyecto usa una rutina por lote. La revisión individual está desactivada.",
        ),
      );
    }
    formBody.append(
      el("h3", "", "Umbrales de complejidad"),
      div(
        "selector-grid",
        threshold("lines", "Líneas desde"),
        threshold("files", "Archivos desde"),
      ),
      el(
        "p",
        "",
        "Alcanzar cualquiera de los dos umbrales es suficiente. Se evalúan por PR y por lote.",
      ),
      el("h3", "", "Integración del lote"),
      div(
        "selector-grid",
        pick("standardBatch", "Estándar", ["sonnet", "opus"]),
        pick("complexBatch", "Complejo", ["sonnet", "opus"]),
      ),
      el(
        "p",
        "",
        "Backend, reintentos de CI y recuperaciones mantienen Opus. Los cambios se aplican al iniciar un lote. Podés simular la integración de los últimos 20 lotes sin enviar revisiones.",
      ),
    );
    const reset = button(
      "text-link",
      "Restaurar valores iniciales",
      () => {
        for (const [k, input] of Object.entries(controls)) input.value = item.defaults[k];
        useAPI.checked = false;
        update();
      },
      "Restaurar predeterminados",
    );
    reset.type = "button";
    const preview = Object.assign(el("button", "btn", "Simular lotes"), {
      type: "button",
      value: "preview",
    });
    const save = Object.assign(el("button", "btn primary", "Guardar"), {
      type: "submit",
      value: "save",
    });
    const actions = div("selector-actions flex");
    const mutation = createModalMutation({ actions, submitButton: save });
    actions.append(mutation.feedback, consent, dirtyConfirm, reset, preview, save);
    form.append(formBody, actions);
    function syncButtons() {
      const paid = Object.values(controls).some((input) => input.value === "astra");
      consent.hidden = !paid;
      if (!paid) useAPI.checked = false;
      const unavailable = Object.values(controls).some(
        (input) => input.selectedOptions?.[0]?.disabled,
      );
      const needsConsent = paid && !useAPI.checked;
      preview.disabled = unavailable;
      save.disabled = unavailable || needsConsent;
      return { unavailable, needsConsent };
    }
    function update() {
      if (!isDirty()) clearDirtyConfirm();
      if (mutation.isLocked?.()) {
        preview.disabled = true;
        save.disabled = true;
        save.hidden = true;
        return;
      }
      const { unavailable, needsConsent } = syncButtons();
      if (unavailable) {
        mutation.setError("Falta configurar un modelo elegido. Seleccioná otro para continuar.", {
          recoverable: true,
          showRefresh: false,
        });
      } else if (needsConsent) {
        mutation.setError("Autorizá el envío de diffs a la API de OpenAI para poder guardar.", {
          recoverable: true,
          showRefresh: false,
        });
      } else {
        mutation.setIdle();
      }
      preview.disabled = unavailable;
      save.disabled = unavailable || needsConsent;
    }
    let submitting = false;
    async function submitSelector(action) {
      if (submitting || mutation.isLocked?.()) return;
      if (action === "save" && save.disabled) return;
      if (action === "preview" && preview.disabled) return;
      submitting = true;
      clearDirtyConfirm();
      const body = new URLSearchParams(new FormData(form));
      for (const [name, value] of Object.entries({ repo, mode, revision, action }))
        body.set(name, value);
      mutation.setSubmitting(action === "preview" ? "Simulando…" : "Guardando…");
      const fields = [projectSelect, ...form.elements];
      for (const input of fields) input.disabled = true;
      let outcome = null;
      let saved = false;
      let reloaded = false;
      try {
        const response = await postSelector(body);
        if (response.reloaded) {
          reloaded = true;
          return;
        }
        if (response.stale) {
          outcome =
            response.status === 409
              ? {
                  kind: "stale",
                  message: "La configuración cambió. Actualizá el panel antes de guardar.",
                }
              : {
                  kind: "error",
                  message: "Revisá los modelos y los umbrales disponibles.",
                  recoverable: true,
                  showRefresh: false,
                };
          return;
        }
        const result = response.data;
        if (result.result === "preview") {
          const { opus, sonnet, changed, forced } = result.counts;
          const total = opus + sonnet;
          const message = total
            ? "Integración · " +
              total +
              (total === 1 ? " lote" : " lotes") +
              " · Opus " +
              opus +
              " · Sonnet " +
              sonnet +
              ". Cambios de modelo respecto del historial · " +
              changed +
              ". Lotes que requieren Opus por backend, CI o recuperación · " +
              forced +
              "."
            : "Todavía no hay lotes de este proyecto para simular.";
          outcome = { kind: "status", message };
        } else {
          Object.assign(item, result.selector);
          saved = true;
          projectSelect.disabled = false;
          if (form.isConnected) {
            renderSelector("Configuración guardada para " + repo + ".");
          }
          return;
        }
      } catch {
        outcome = {
          kind: "error",
          message:
            "No se pudo confirmar la operación. Actualizá el panel para comprobar el resultado.",
          recoverable: false,
          showRefresh: true,
        };
      } finally {
        submitting = false;
        if (!reloaded) {
          if (saved) {
            projectSelect.disabled = false;
          } else {
            const locked =
              outcome?.kind === "stale" ||
              (outcome?.kind === "error" && outcome.recoverable === false);
            for (const input of fields) {
              if (locked && (input === save || input === preview)) continue;
              input.disabled = false;
            }
            if (!locked) update();
            if (outcome?.kind === "status") {
              mutation.setStatus(outcome.message);
            } else if (outcome?.kind === "stale") {
              mutation.setStale(outcome.message);
            } else if (outcome?.kind === "error") {
              mutation.setError(outcome.message, {
                recoverable: outcome.recoverable !== false,
                showRefresh: outcome.showRefresh,
              });
              if (!locked) syncButtons();
            }
          }
        }
      }
    }
    preview.onclick = () => {
      if (submitting || preview.disabled) return;
      if (typeof form.reportValidity === "function" && !form.reportValidity()) return;
      return submitSelector("preview");
    };
    useAPI.onchange = update;
    form.oninput = update;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const action = event.submitter?.value || "save";
      await submitSelector(action);
    };
    editor.replaceChildren(form);
    update();
    if (savedMessage) mutation.setStatus(savedMessage);
  }
  projectSelect.onchange = () => {
    const nextRepo = projectSelect.value;
    if (nextRepo === activeRepo) return;
    if (isCurrentDirty()) {
      projectSelect.value = activeRepo;
      requestDiscardConfirm({ type: "switch", repo: nextRepo, origin: projectSelect });
      return;
    }
    renderSelector();
  };
  renderSelector();
  showDetail("Selector de modelos", section);
  if (typeof setDetailBeforeClose === "function") {
    setDetailBeforeClose(({ origin } = {}) => {
      if (!isCurrentDirty()) return true;
      requestDiscardConfirm({ type: "close", origin });
      return false;
    });
  }
}

globalThis.selectorDetail = selectorDetail;
