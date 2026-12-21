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
  const editor = div("");
  const back = button(
    "text-link",
    "Volver a Estado del servicio",
    () => healthDetail({ tab: "status" }),
    "← Estado del servicio",
  );
  section.append(back, el("label", "", "Proyecto", projectSelect), editor);
  function renderSelector(savedMessage = "") {
    const item = projects.find((s) => s.repo === projectSelect.value);
    const { repo, mode, settings, models, integrations, revision } = item;
    const form = el("form");
    const useAPI = Object.assign(el("input"), { type: "checkbox", name: "metered", value: "yes" });
    const consent = el(
      "label",
      "selector-consent",
      useAPI,
      "Autorizo enviar los diffs seleccionados a la API de OpenAI con facturación separada de ChatGPT.",
    );
    const controls = {};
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
      form.append(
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
        consent,
      );
    } else {
      form.append(
        el(
          "p",
          "",
          "Este proyecto usa una rutina por lote. La revisión individual está desactivada.",
        ),
      );
    }
    form.append(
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
      type: "submit",
      value: "preview",
    });
    const save = Object.assign(el("button", "btn primary", "Guardar"), {
      type: "submit",
      value: "save",
    });
    const actions = div("selector-actions flex");
    const mutation = createModalMutation({ actions });
    actions.append(mutation.feedback, reset, preview, save);
    form.append(actions);
    function update() {
      const paid = Object.values(controls).some((input) => input.value === "astra");
      consent.hidden = !paid;
      if (!paid) useAPI.checked = false;
      const unavailable = Object.values(controls).some(
        (input) => input.selectedOptions?.[0]?.disabled,
      );
      preview.disabled = unavailable;
      save.disabled = unavailable || (paid && !useAPI.checked);
      if (unavailable) {
        mutation.setError("Falta configurar un modelo elegido. Seleccioná otro para continuar.", {
          recoverable: true,
          showRefresh: false,
        });
      } else {
        mutation.setIdle();
      }
    }
    form.oninput = update;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const action = event.submitter?.value || "preview";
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
          showRefresh: true,
        };
      } finally {
        if (!reloaded) {
          if (saved) {
            projectSelect.disabled = false;
          } else {
            for (const input of fields) input.disabled = false;
            update();
            if (outcome?.kind === "status") {
              mutation.setStatus(outcome.message);
            } else if (outcome?.kind === "stale") {
              mutation.setStale(outcome.message, { keepSubmit: true });
            } else if (outcome?.kind === "error") {
              mutation.setError(outcome.message, {
                recoverable: true,
                showRefresh: outcome.showRefresh,
              });
            }
          }
        }
      }
    };
    editor.replaceChildren(form);
    update();
    if (savedMessage) mutation.setStatus(savedMessage);
  }
  projectSelect.onchange = () => renderSelector();
  renderSelector();
  showDetail("Selector de modelos", section);
}

globalThis.selectorDetail = selectorDetail;
