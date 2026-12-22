// The map can contain previous attempts. Only act on the current displayed revision.
function batchSources(batches) {
  return batches.flatMap((b) =>
    b.items.map((item) => item.prRow).filter((r) => r?.batchId === b.id),
  );
}

function unblockTask(r, choice) {
  if (!r.conflict) {
    if (r.resolution.status === "manual")
      return {
        r,
        action: "reevaluate",
        disabled: r.resolution.astra,
        label:
          r.resolution.reassess === "inspection"
            ? "Astra y Opus · inspección obligatoria"
            : "Reevaluar con Astra y Opus",
      };
    const close = choice === "discard";
    return {
      r,
      action: choice,
      disabled: !close && r.resolution.astra,
      label: close ? "Cerrar en GitHub" : "Corregir con Astra y Opus",
    };
  }
  const { result, models } = r.conflictFix;
  if (result === "preparing" || result === "proposed")
    return { r, action: "status", label: "Ver propuesta existente" };
  const model = models.find((m) => m.family === choice);
  return {
    r,
    action: "propose",
    model: choice,
    provider: model?.provider,
    disabled: !model?.available && "Falta la clave del modelo para este proyecto.",
    label: "Proponer solución con " + reviewModels[choice],
  };
}

// Each write rotates the owner session's CSRF token. Submit in order, using
// the individual endpoints so every PR has its own checks and receipt.
async function unblockRequest({ r, action, model, id }) {
  const review = action === "astra" || action === "reevaluate" || action === "discard";
  const body = new URLSearchParams({ repo: r.repo, pr: r.num, sha: r.sha, action });
  if (review) {
    body.set("batch", r.resolution.batch);
    body.set("cause", "review");
  }
  if (action === "propose") body.set("model", model);
  if (action === "propose" || action === "astra" || action === "reevaluate")
    body.set("metered", "yes");
  if (action === "discard") body.set("confirm", "close");
  if (action === "apply") {
    body.set("id", id);
    body.set("confirm", "branch");
  }
  const response = await postForm(review ? "/dashboard/resolve" : "/dashboard/conflicts", body, {
    timeoutMs: action === "discard" ? 95000 : 15000,
    reloadOn403: false,
    returnOnSessionExpired: true,
    staleStatuses: [400, 409],
  });
  if (response.sessionExpired)
    return {
      result: "session_expired",
      error: "Tu sesión venció. Volvé a iniciar sesión en el panel para continuar.",
    };
  if (response.stale)
    return {
      result: "error",
      error: "Cambió el PR, la cola o la configuración. Actualizá el panel.",
    };
  return response.data;
}

async function runUnblock(tasks, current, report, options = {}) {
  const { shouldStop = () => false, onActive } = options;
  // Limit concurrent GitHub/model jobs. Poll only status, never replay a write.
  const pending = [];
  const queue = tasks.slice();
  let sessionExpired = false;
  let stopped = false;
  let aborted = false;
  while (current() && (queue.length || pending.length)) {
    if (shouldStop()) {
      stopped = true;
      for (const other of queue) report(other, { result: "stopped" });
      for (const other of pending)
        report(other.task, {
          result: "stopped",
          error: "Detenido. Consultá el estado desde el PR.",
        });
      break;
    }
    const poll = pending.length && (!queue.length || pending.length >= 3);
    if (poll) {
      const wait = pending[0].after - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (!current()) break;
      if (shouldStop()) continue;
    }
    const task = poll ? pending.shift().task : queue.shift();
    onActive?.(task, { poll: !!poll });
    try {
      const state = await unblockRequest(poll ? { r: task.r, action: "status" } : task);
      if (state.result === "session_expired") {
        sessionExpired = true;
        report(task, state);
        for (const other of queue)
          report(other, {
            result: "session_expired",
            error: "Sin enviar. Tu sesión venció; iniciá sesión de nuevo.",
          });
        for (const other of pending)
          report(other.task, {
            result: "session_expired",
            error: "Tu sesión venció. Consultá el estado desde el PR tras iniciar sesión.",
          });
        break;
      }
      report(task, state);
      if (state.result === "preparing" || state.result === "applying")
        pending.push({ task, after: Date.now() + 1500 });
    } catch {
      aborted = true;
      report(task, {
        result: "error",
        aborted: true,
        error: "Sin confirmación. Revisá el panel y GitHub antes de repetir.",
      });
      for (const other of queue)
        report(other, {
          result: "error",
          aborted: true,
          error: "Sin enviar. Actualizá el panel.",
        });
      for (const other of pending)
        report(other.task, {
          result: "error",
          aborted: true,
          error: "Consultá el estado desde el PR.",
        });
      break;
    }
  }
  if (aborted) return { sessionExpired, aborted: true };
  return stopped ? { sessionExpired, stopped: true } : { sessionExpired };
}

function unblockDialog(rows) {
  const panel = div("unblock-panel resolution-panel");
  const current = () => panel.isConnected && $("detail").open;
  const close = button("btn", "Cerrar", () => $("detail").close(), "Cerrar");
  const check = () => Object.assign(el("input"), { type: "checkbox" });
  const actions = (...controls) => div("dialog-actions flex", ...controls);
  const prName = (r) => r.repo + " #" + r.num;
  const prCount = (n) => n + (n === 1 ? " PR" : " PRs");
  const title = (r, linked = false) =>
    div(
      "unblock-title",
      linked ? link(r.repo, r.num, prName(r), icon("external")) : el("strong", "", prName(r)),
      span("", r.title),
      el("code", "", r.sha.slice(0, 7)),
    );
  const conflicts = rows.filter((r) => r.conflict);
  const reviews = rows.filter((r) => !r.conflict && r.resolution.status === "blocked");
  const manual = rows.filter((r) => !r.conflict && r.resolution.status === "manual");
  const choices = [];
  const next = el("button", "btn primary");
  const picker = div("unblock-picker");
  function reviewSelect(label) {
    const select = el("select");
    select.setAttribute("aria-label", label);
    select.append(
      new Option("Corregir con Astra y Opus", "astra"),
      new Option("Cerrar y quitar de la lista", "discard"),
    );
    return select;
  }

  function selected() {
    return choices.filter(({ input }) => input.checked && !input.disabled).map(({ task }) => task);
  }
  function count() {
    const n = selected().length;
    next.disabled = !n;
    next.textContent = n ? "Continuar con " + prCount(n) : "Continuar";
  }
  function group(name, entries, select, note) {
    const all = check();
    const list = div("unblock-list");
    const heading = el("label", "flex", all, name + " · " + entries.length);
    const items = entries.map((r) => {
      const input = check();
      const reason = span("orange");
      const info = title(r);
      info.append(reason);
      list.append(el("label", "unblock-row", input, info));
      input.onchange = update;
      return { input, r, reason };
    });
    choices.push(...items);
    function update() {
      const available = items.filter(({ input }) => !input.disabled);
      const n = available.filter(({ input }) => input.checked).length;
      all.disabled = !available.length;
      all.checked = n > 0 && n === available.length;
      all.indeterminate = n > 0 && !all.checked;
      count();
    }
    all.onchange = () => {
      for (const { input } of items) input.checked = all.checked && !input.disabled;
      update();
    };
    const clearedNote = el("p", "unblock-notice orange");
    clearedNote.setAttribute("role", "status");
    function change() {
      let cleared = 0;
      for (const item of items) {
        const { input, r, reason } = item;
        const wasChecked = input.checked;
        item.task = unblockTask(r, select?.value);
        const disabled = !!item.task.disabled;
        input.disabled = disabled;
        if (disabled) {
          if (wasChecked) cleared++;
          input.checked = false;
        }
        reason.textContent =
          item.task.disabled ||
          (item.task.action === "status"
            ? item.task.label
            : item.task.action === "reevaluate"
              ? r.processing?.reason
              : "");
      }
      clearedNote.textContent = cleared
        ? cleared === 1
          ? "Se desmarcó 1 PR que dejó de ser elegible con esta opción."
          : "Se desmarcaron " + cleared + " PRs que dejaron de ser elegibles con esta opción."
        : "";
      update();
    }
    if (select) select.onchange = change;
    change();
    picker.append(
      div(
        "unblock-group",
        div("unblock-heading flex", heading, ...(select ? [select] : [])),
        note,
        clearedNote,
        list,
      ),
    );
  }
  if (conflicts.length) {
    const fresh = conflicts.filter((r) => ["ready", "error"].includes(r.conflictFix.result));
    let select;
    if (fresh.length) {
      const models = fresh[0].conflictFix.models.map((m) => ({
        ...m,
        available: fresh.some((r) =>
          r.conflictFix.models.some((x) => x.family === m.family && x.available),
        ),
      }));
      select = conflictModelSelect(models);
      select.setAttribute("aria-label", "Modelo para conflictos");
      const preferred =
        models.find((m) => m.available && m.family === "opus") || models.find((m) => m.available);
      if (preferred) select.value = preferred.family;
      else select.disabled = true;
    }
    group(
      "Conflictos con develop",
      conflicts,
      select,
      el("p", "", "Revisá las propuestas antes de aplicarlas a las ramas de los PRs."),
    );
  }
  if (reviews.length) {
    const select = reviewSelect("Acción para bloqueos de revisión");
    const note = el("p");
    const describe = () => {
      note.className = select.value === "discard" ? "orange" : "";
      note.textContent =
        select.value === "discard"
          ? "Se cerrarán los PRs seleccionados en GitHub sin integrarlos. Podés consultarlos en Cerrados."
          : "Astra propone la corrección. Opus la verifica y puede integrarla en develop si pasa los controles y el CI.";
    };
    select.addEventListener("change", describe);
    describe();
    group("Revisión bloqueada", reviews, select, note);
  }
  if (manual.length)
    group(
      "Manuales",
      manual,
      null,
      el(
        "p",
        "",
        "Astra reevaluará cada PR por separado. Opus verificará los cambios antes del CI. Los que requieren inspección seguirán sin merge automático.",
      ),
    );
  picker.append(actions(close, next));
  function choose() {
    panel.replaceChildren(picker);
    showDetail("Desbloquear en lote", panel);
  }

  next.onclick = () => {
    const tasks = selected();
    const summary = div("unblock-list");
    const submit = el("button");
    const permissions = div("");
    const mixed =
      tasks.filter(({ action }) => action === "astra" || action === "discard").length > 1;
    for (const [i, { r, label, action }] of tasks.entries()) {
      let decision = span(action === "discard" ? "orange" : "purple", label);
      if (mixed && (action === "astra" || action === "discard") && !r.resolution.astra) {
        decision = reviewSelect("Acción para " + prName(r));
        decision.value = action;
        decision.onchange = () => {
          tasks[i] = unblockTask(r, decision.value);
          confirmActions();
        };
      }
      summary.append(div("unblock-summary", title(r), decision));
    }
    const consent = [];
    function requireCheck(text) {
      const input = check();
      consent.push(input);
      input.onchange = () => {
        submit.disabled = consent.some((c) => !c.checked);
      };
      submit.disabled = true;
      permissions.append(el("label", "selector-consent", input, text));
    }
    function confirmActions() {
      // Any change of action invalidates both kinds of consent.
      consent.length = 0;
      permissions.replaceChildren();
      submit.disabled = false;
      const proposals = tasks.filter((t) => t.action === "propose");
      const astra = tasks.filter((t) => t.action === "astra" || t.action === "reevaluate");
      const discard = tasks.filter((t) => t.action === "discard");
      if (proposals.length || astra.length) {
        const usage = [];
        if (proposals.length)
          usage.push(
            "los conflictos y su contexto de " +
              prCount(proposals.length) +
              " a " +
              proposals[0].provider,
          );
        if (astra.length) usage.push("los diffs de " + prCount(astra.length) + " a OpenAI");
        requireCheck(
          "Autorizo enviar " +
            usage.join(" y ") +
            " por API con la clave del servidor y facturación por uso.",
        );
      }
      if (discard.length)
        requireCheck(
          "Confirmo el cierre sin merge en GitHub y el retiro de la lista de " +
            discard.map(({ r }) => prName(r)).join(", ") +
            ".",
        );
      const closing = discard.length === tasks.length;
      submit.className = closing ? "btn discard" : "btn primary";
      submit.textContent = closing
        ? "Cerrar " + prCount(tasks.length) + " en GitHub"
        : "Confirmar · " + prCount(tasks.length);
    }
    confirmActions();
    submit.onclick = () => execute(tasks);
    panel.replaceChildren(
      summary,
      permissions,
      actions(button("btn", "Volver", choose, "Volver"), submit),
    );
    showDetail("Confirmar selección", panel);
  };

  async function execute(tasks) {
    const total = tasks.length;
    const done = new Set();
    let stopRequested = false;
    const progress = el("p", "");
    progress.setAttribute("role", "status");
    const updateProgress = () => {
      const counter = done.size + " de " + total;
      progress.textContent = stopRequested
        ? "Deteniendo tras el envío en curso… (" + counter + ")"
        : counter +
          " · Mantené esta ventana abierta. Si la cerrás se detendrán los envíos pendientes.";
    };
    updateProgress();
    const list = div("unblock-results");
    const proposals = [];
    const states = new Map();
    for (const task of tasks) {
      const status = span("muted", "Pendiente");
      states.set(task, status);
      list.append(div("unblock-summary", title(task.r, true), status));
    }
    const stop = button(
      "btn",
      "Detener envíos pendientes",
      () => {
        if (stopRequested) return;
        stopRequested = true;
        stop.disabled = true;
        stop.textContent = "Deteniendo…";
        updateProgress();
      },
      "Detener",
    );
    const footer = actions(stop);
    panel.replaceChildren(progress, list, footer);
    showDetail("Resultado por PR", panel);
    const activeLabel = (task, poll) => {
      if (poll) return "Consultando estado…";
      if (task.action === "discard") return "Cerrando PR…";
      if (task.action === "apply") return "Aplicando propuesta…";
      if (task.action === "propose") return "Solicitando propuesta…";
      if (task.action === "status") return "Consultando propuesta…";
      return "Enviando…";
    };
    const messages = {
      preparing: "Preparando propuesta…",
      applying: "Actualizando la rama…",
      proposed: "Propuesta lista",
      applied: "Rama actualizada",
      queued: "Astra en cola",
      discarded: "Cerrado y retirado de la lista",
      ready: "Propuesta vencida. Pedí una nueva.",
      unknown: "Actualización sin confirmar. Revisá GitHub.",
      unconfirmed: "Cierre sin confirmar. Quedó en observación. Revisá GitHub.",
      stopped: "Detenido antes de enviar",
    };
    const outcome = await runUnblock(
      tasks,
      current,
      (task, state) => {
        const status = states.get(task);
        if (state.result === "rate_limited" && typeof syncGithubRetryAt === "function")
          syncGithubRetryAt(state.retryAt);
        status.textContent =
          state.error ||
          (state.result === "rate_limited"
            ? typeof githubRateLimitMessage === "function"
              ? githubRateLimitMessage(state.retryAt, "No se cerró el PR.")
              : "GitHub limitó las consultas REST. No se cerró el PR."
            : messages[state.result]) ||
          "Revisá el estado del PR.";
        status.className = ["proposed", "applied", "queued", "discarded"].includes(state.result)
          ? "green"
          : ["preparing", "applying"].includes(state.result) ||
              (state.result === "stopped" && !state.error)
            ? "muted"
            : "orange";
        if (state.result === "proposed") proposals.push({ r: task.r, state });
        if (
          !state.aborted &&
          !["preparing", "applying", "stopped", "session_expired"].includes(state.result)
        ) {
          done.add(task);
          updateProgress();
        }
      },
      {
        shouldStop: () => stopRequested,
        onActive: (task, { poll }) => {
          const status = states.get(task);
          status.className = "unblock-active blue";
          status.replaceChildren(span("spinner"), span("", activeLabel(task, poll)));
        },
      },
    );
    if (!current()) return refresh();
    if (outcome?.sessionExpired) {
      progress.className = "orange";
      progress.setAttribute("role", "alert");
      progress.textContent =
        "Tu sesión venció (" +
        done.size +
        " de " +
        total +
        "). Los PRs ya procesados conservaron su resultado. Iniciá sesión de nuevo para continuar con los pendientes.";
      const signIn = Object.assign(el("a", "btn primary", "Iniciar sesión"), {
        href: "/dashboard",
      });
      footer.replaceChildren(close, signIn);
      return;
    }
    if (outcome?.aborted) {
      progress.className = "orange";
      progress.setAttribute("role", "alert");
      progress.textContent =
        "Envío interrumpido por un error de red (" +
        done.size +
        " de " +
        total +
        "). Revisá el panel y GitHub antes de repetir los pendientes.";
    } else {
      progress.textContent = outcome?.stopped
        ? "Envío detenido (" +
          done.size +
          " de " +
          total +
          "). Los PRs ya procesados conservaron su resultado."
        : done.size +
          " de " +
          total +
          " · Consultá el resultado de cada PR antes de repetir una acción.";
    }
    if (!proposals.length) {
      footer.replaceChildren(close);
      return;
    }
    const apply = el("button", "btn primary");
    const all = check();
    const picks = [];
    function update() {
      const n = picks.filter(({ input }) => input.checked).length;
      all.checked = n === picks.length;
      all.indeterminate = n > 0 && !all.checked;
      apply.disabled = !n;
      apply.textContent = n ? "Aplicar a " + prCount(n) : "Aplicar propuestas";
    }
    panel.append(
      el("h3", "", "Revisá las propuestas"),
      el("label", "flex", all, "Seleccionar todas las propuestas"),
    );
    for (const { r, state } of proposals) {
      const input = check();
      picks.push({ input, r, action: "apply", id: state.id });
      input.onchange = update;
      panel.append(
        div("unblock-proposal", el("label", "flex", input, prName(r)), conflictPreview(r, state)),
      );
    }
    all.onchange = () => {
      for (const { input } of picks) input.checked = all.checked;
      update();
    };
    apply.onclick = () => execute(picks.filter(({ input }) => input.checked));
    update();
    footer.replaceChildren(close, apply);
    panel.append(footer);
  }

  choose();
  $("detail").addEventListener("close", () => refresh(), { once: true });
}

globalThis.batchSources = batchSources;
globalThis.canUnblock = canUnblock;
globalThis.unblockDialog = unblockDialog;
