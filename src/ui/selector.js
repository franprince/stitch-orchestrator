// Keep edits local to this dialog. A preview never changes the worker.
function selectorDetail() {
  const projects = data.selectors;
  const projectSelect = el("select");
  for (const { repo } of projects) projectSelect.add(new Option(repo, repo));
  if (projects.some((s) => s.repo === $("repo").value)) projectSelect.value = $("repo").value;
  const section = div("selector-panel");
  const editor = div("");
  const back = button(
    "text-link",
    "Volver a configuración",
    healthDetail,
    "← Configuración del orquestador",
  );
  section.append(back, el("label", "", "Proyecto", projectSelect), editor);
  function renderSelector() {
    const item = projects.find((s) => s.repo === projectSelect.value);
    const { repo, mode, settings, models, integrations, revision } = item;
    const form = el("form");
    const feedback = el("p", "selector-feedback");
    feedback.setAttribute("role", "status");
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
            ? "Codex Cloud usa GitHub sin fijar modelo. Astra por API requiere una clave del proyecto. Opus valida los posibles bloqueos."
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
        "Backend, reintentos de CI y recuperaciones individuales mantienen Opus. Los cambios se aplican al iniciar un lote. Podés simular la integración de los últimos 20 lotes sin enviar revisiones.",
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
    form.append(feedback, div("selector-actions flex", reset, preview, save));
    function update() {
      const paid = Object.values(controls).some((input) => input.value === "astra");
      consent.hidden = !paid;
      if (!paid) useAPI.checked = false;
      const unavailable = Object.values(controls).some(
        (input) => input.selectedOptions?.[0]?.disabled,
      );
      preview.disabled = unavailable;
      save.disabled = unavailable || (paid && !useAPI.checked);
      feedback.className = "selector-feedback";
      feedback.textContent = unavailable
        ? "Falta configurar un modelo elegido. Seleccioná otro para continuar."
        : "";
    }
    form.oninput = update;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const action = event.submitter?.value || "preview";
      const body = new URLSearchParams(new FormData(form));
      for (const [name, value] of Object.entries({ repo, mode, revision, action, csrf: data.csrf }))
        body.set(name, value);
      const fields = [projectSelect, ...form.elements];
      for (const input of fields) input.disabled = true;
      feedback.textContent = action === "preview" ? "Simulando…" : "Guardando…";
      let message,
        error = false;
      try {
        const response = await fetch("/dashboard/selector", {
          method: "POST",
          body,
          signal: AbortSignal.timeout(15000),
        });
        if (response.status === 403) return location.reload();
        if (response.status === 409)
          message = "La configuración cambió. Actualizá el panel antes de guardar.";
        if (response.status === 400) message = "Revisá los modelos y los umbrales disponibles.";
        if (!response.ok) throw Error();
        const result = await response.json();
        if (result.result === "preview") {
          const { opus, sonnet, changed, forced } = result.counts;
          const total = opus + sonnet;
          message = total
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
        } else {
          data.csrf = result.csrf;
          for (const input of document.querySelectorAll('input[name="csrf"]'))
            input.value = data.csrf;
          Object.assign(item, result.selector);
          if (form.isConnected) {
            renderSelector();
            editor.querySelector(".selector-feedback").textContent =
              "Configuración guardada para " + repo + ".";
          }
          return;
        }
      } catch {
        error = true;
        message ||=
          "No se pudo confirmar la operación. Actualizá el panel para comprobar el resultado.";
      } finally {
        for (const input of fields) input.disabled = false;
        update();
        feedback.classList.toggle("orange", error);
        feedback.textContent = message || "";
      }
    };
    editor.replaceChildren(form);
    update();
  }
  projectSelect.onchange = renderSelector;
  renderSelector();
  showDetail("Selector de modelos", section);
}

globalThis.selectorDetail = selectorDetail;
