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
  let rateLimited = false;
  while (current() && (queue.length || pending.length)) {
    if (shouldStop()) {
      stopped = true;
      for (const other of queue) report(other, { result: "stopped", unsent: true });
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
      if (state.result === "rate_limited") {
        rateLimited = true;
        if (typeof syncGithubRetryAt === "function") syncGithubRetryAt(state.retryAt);
        report(task, state);
        const remaining = [];
        for (const other of queue) {
          if (other.action === "discard") {
            report(other, {
              result: "rate_limited",
              retryAt: state.retryAt,
              deferred: true,
            });
          } else {
            remaining.push(other);
          }
        }
        queue.length = 0;
        queue.push(...remaining);
        continue;
      }
      report(task, state);
      if (state.result === "preparing" || state.result === "applying")
        pending.push({ task, after: Date.now() + 1500 });
    } catch {
      aborted = true;
      report(task, {
        result: "error",
        aborted: true,
        error:
          "Sin confirmación. Revisá el panel y GitHub antes de repetir. (Excluido del reintento automático)",
      });
      for (const other of queue)
        report(other, {
          result: "error",
          aborted: true,
          unsent: true,
          error: "Sin enviar · listo para reintentar",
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
  const outcome = { sessionExpired };
  if (aborted) outcome.aborted = true;
  else if (stopped) outcome.stopped = true;
  if (rateLimited) outcome.rateLimited = true;
  return outcome;
}

function unblockDialog(rows) {
  const panel = div("unblock-panel resolution-panel");
  const current = () => panel.isConnected && $("detail").open;
  const close = button("btn", "Cerrar", () => $("detail").close(), "Cerrar");
  const check = () => Object.assign(el("input"), { type: "checkbox" });
  const actions = (...controls) => div("dialog-actions flex", ...controls);
  const prName = (r) => r.repo + " #" + r.num;
  const prKey = (r) => r.repo + "#" + r.num + ":" + r.sha;
  const prCount = (n) => n + (n === 1 ? " PR" : " PRs");
  const activeGithubRetryAt = () =>
    typeof githubRestRetryAt === "function"
      ? githubRestRetryAt()
      : typeof data !== "undefined" && data.githubRetryAt > Date.now()
        ? data.githubRetryAt
        : 0;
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
  const pickerCooldown = div("");
  const picker = div("unblock-picker", pickerCooldown);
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
  const clear = button(
    "btn",
    "Limpiar selección",
    () => {
      for (const { input } of choices) input.checked = false;
      for (const update of updateGroups) update();
      close.focus();
    },
    "Limpiar selección",
  );
  const updateGroups = [];
  function count() {
    const n = selected().length;
    clear.disabled = !n;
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
    updateGroups.push(update);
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
  picker.append(actions(close, clear, next));
  function choose() {
    const retryAt = activeGithubRetryAt();
    if (retryAt > 0 && typeof githubRestCallout === "function") {
      pickerCooldown.replaceChildren(
        githubRestCallout(
          retryAt,
          "Los cierres de PR en GitHub están en pausa hasta el reinicio de la cuota. Las acciones con Astra o propuestas de conflicto siguen disponibles.",
        ),
      );
    } else {
      pickerCooldown.replaceChildren();
    }
    panel.replaceChildren(picker);
    showDetail("Desbloquear PRs", panel);
  }

  next.onclick = () => {
    const tasks = selected();
    const summary = div("unblock-list");
    const submit = el("button");
    const cooldown = div("");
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
      cooldown.replaceChildren();
      permissions.replaceChildren();
      submit.disabled = false;
      const proposals = tasks.filter((t) => t.action === "propose");
      const astra = tasks.filter((t) => t.action === "astra" || t.action === "reevaluate");
      const discard = tasks.filter((t) => t.action === "discard");
      const retryAt = activeGithubRetryAt();
      if (retryAt > 0) {
        if (discard.length && typeof githubRestCallout === "function") {
          cooldown.append(githubRestCallout(retryAt));
        } else if (astra.length && typeof githubRestQueuedNote === "function") {
          cooldown.append(githubRestQueuedNote(retryAt));
        }
      }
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
      cooldown,
      summary,
      permissions,
      actions(button("btn", "Volver", choose, "Volver"), submit),
    );
    showDetail("Confirmar selección", panel);
  };

  async function execute(tasks) {
    const total = tasks.length;
    const done = new Set();
    const failed = new Set();
    const deferred = new Set();
    const retryable = new Map();
    const unsent = new Set();
    const unconfirmed = new Set();
    let stopRequested = false;
    let running = false;
    let retryTimer = 0;
    const clearRetryTimer = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = 0;
      }
    };
    const retryTasks = () => tasks.map((t) => retryable.get(prKey(t.r))).filter(Boolean);
    const progress = el("p", "");
    progress.setAttribute("role", "status");
    const resultsCooldown = div("");
    const formatCounts = () => {
      const parts = [done.size + " de " + total];
      if (failed.size) parts.push(failed.size + " con error");
      if (deferred.size)
        parts.push(deferred.size === 1 ? "1 postergado" : deferred.size + " postergados");
      return parts.join(" · ");
    };
    const updateProgress = () => {
      const counter = formatCounts();
      progress.textContent = stopRequested
        ? "Deteniendo tras el envío en curso… (" + counter + ")"
        : counter +
          " · Mantené esta ventana abierta. Si la cerrás se detendrán los envíos pendientes.";
    };
    const closeConfirm = createInlineConfirm({
      className: "unblock-confirm",
      message:
        "Hay envíos en curso. Si cerrás la ventana ahora, se detendrán los envíos pendientes.",
      cancelLabel: "Seguir enviando",
      proceedLabel: "Detener y cerrar",
      onProceed: () => {
        stopRequested = true;
        stop.disabled = true;
        stop.textContent = "Deteniendo…";
      },
    });
    const list = div("unblock-results");
    const proposalsSection = div("unblock-proposals");
    const states = new Map();
    for (const task of tasks) {
      const status = span("muted", "Pendiente");
      states.set(prKey(task.r), status);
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
    panel.replaceChildren(
      progress,
      closeConfirm.node,
      resultsCooldown,
      list,
      proposalsSection,
      footer,
    );
    $("detail").addEventListener("close", clearRetryTimer, { once: true });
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
    let remainingProposals = [];
    let lastOutcome = null;
    let offeredRetry = [];

    function retryState() {
      const allRetry = retryTasks();
      const retryAt = activeGithubRetryAt();
      const discardRetry = allRetry.filter((t) => t.action === "discard");
      const immediateRetry = allRetry.filter((t) => t.action !== "discard");
      const cooldownBlocksDiscard = retryAt > 0 && discardRetry.length > 0;
      const cooldownBlocksAll = cooldownBlocksDiscard && immediateRetry.length === 0;
      const runnableRetry = cooldownBlocksDiscard ? immediateRetry : allRetry;
      const blockedCount = cooldownBlocksDiscard ? discardRetry.length : 0;
      return {
        allRetry,
        retryAt,
        cooldownBlocksDiscard,
        cooldownBlocksAll,
        runnableRetry,
        blockedCount,
      };
    }

    function renderSummary(outcome) {
      const counts = formatCounts();
      const { runnableRetry, blockedCount } = retryState();
      const runnableCount = runnableRetry.length;
      const unsentCount = unsent.size;
      const unconfirmedCount = unconfirmed.size;
      const unconfirmedNote =
        unconfirmedCount === 1
          ? "Revisá el PR sin confirmación en GitHub"
          : unconfirmedCount > 1
            ? "Revisá los " + unconfirmedCount + " PRs sin confirmación en GitHub"
            : "";
      const retryGeneralNote =
        runnableCount > 0 && blockedCount > 0
          ? "Podés reintentar " +
            (runnableCount === 1 ? "1 PR pendiente" : runnableCount + " PRs pendientes") +
            " ahora; " +
            (blockedCount === 1 ? "1 cierre queda" : blockedCount + " cierres quedan") +
            " en pausa por la cuota de GitHub."
          : runnableCount > 0
            ? runnableCount === 1
              ? "Podés reintentar 1 PR pendiente desde acá."
              : "Podés reintentar " + runnableCount + " PRs pendientes desde acá."
            : blockedCount > 0
              ? blockedCount === 1
                ? "Podrás reintentar 1 cierre pendiente cuando finalice el límite de GitHub."
                : "Podrás reintentar " +
                  blockedCount +
                  " cierres pendientes cuando finalice el límite de GitHub."
              : "";
      const retryAbortedNote =
        unsentCount > 0
          ? blockedCount > 0
            ? (unsentCount === 1
                ? "1 PR quedó sin enviar"
                : unsentCount + " PRs quedaron sin enviar") +
              "; " +
              retryGeneralNote.charAt(0).toLowerCase() +
              retryGeneralNote.slice(1)
            : unsentCount === runnableCount
              ? unsentCount === 1
                ? "1 PR quedó sin enviar y podés reintentarlo ahora."
                : unsentCount + " PRs quedaron sin enviar y podés reintentarlos ahora."
              : (unsentCount === 1
                  ? "1 PR quedó sin enviar"
                  : unsentCount + " PRs quedaron sin enviar") +
                " y podés reintentar " +
                runnableCount +
                " PRs pendientes desde acá."
          : retryGeneralNote;
      if (outcome?.aborted) {
        progress.className = "orange";
        progress.setAttribute("role", "alert");
        if (unconfirmedNote && retryAbortedNote) {
          progress.textContent =
            "Envío interrumpido por un error de red (" +
            counts +
            "). " +
            unconfirmedNote +
            "; " +
            (unsentCount > 0
              ? retryAbortedNote
              : retryAbortedNote.charAt(0).toLowerCase() + retryAbortedNote.slice(1));
        } else if (unconfirmedNote) {
          progress.textContent =
            "Envío interrumpido por un error de red (" +
            counts +
            "). " +
            unconfirmedNote +
            " antes de repetir.";
        } else if (retryAbortedNote) {
          progress.textContent =
            "Envío interrumpido por un error de red (" + counts + "). " + retryAbortedNote;
        } else {
          progress.textContent =
            "Envío interrumpido por un error de red (" +
            counts +
            "). Revisá el panel y GitHub antes de repetir los pendientes.";
        }
      } else if (outcome?.stopped) {
        if (unconfirmedNote && retryGeneralNote) {
          progress.textContent =
            "Envío detenido (" + counts + "). " + unconfirmedNote + "; " + retryGeneralNote;
        } else if (retryGeneralNote) {
          progress.textContent =
            "Envío detenido (" +
            counts +
            "). Los PRs ya procesados conservaron su resultado. " +
            retryGeneralNote;
        } else if (unconfirmedNote) {
          progress.textContent = "Envío detenido (" + counts + "). " + unconfirmedNote + ".";
        } else {
          progress.textContent =
            "Envío detenido (" + counts + "). Los PRs ya procesados conservaron su resultado.";
        }
      } else if (unconfirmedNote && retryGeneralNote) {
        progress.textContent = counts + " · " + unconfirmedNote + "; " + retryGeneralNote;
      } else if (retryGeneralNote) {
        progress.textContent = counts + " · " + retryGeneralNote;
      } else if (unconfirmedNote) {
        progress.textContent = counts + " · " + unconfirmedNote + ".";
      } else {
        progress.textContent =
          counts + " · Consultá el resultado de cada PR antes de repetir una acción.";
      }
    }

    function renderCooldownCallout(retryAt, blocksAll) {
      resultsCooldown.replaceChildren();
      if (retryAt > 0 && typeof githubRestCallout === "function") {
        resultsCooldown.append(
          githubRestCallout(
            retryAt,
            blocksAll
              ? "Los cierres de PR en GitHub están en pausa hasta el reinicio de la cuota. Podrás reintentar los pendientes cuando finalice el límite."
              : "Los cierres de PR en GitHub están en pausa hasta el reinicio de la cuota. Podés reintentar ahora los demás PRs pendientes.",
          ),
        );
      }
    }

    function scheduleRetryRefresh(retryAt, blocksAll, retryBtn) {
      clearRetryTimer();
      const timeoutMs = Math.max(0, retryAt - Date.now()) + 50;
      if (timeoutMs > 2147483647) return;
      retryTimer = setTimeout(() => {
        retryTimer = 0;
        if (!current() || running) return;
        const nextRetryAt = activeGithubRetryAt();
        if (nextRetryAt > 0) {
          if (nextRetryAt !== retryAt) renderCooldownCallout(nextRetryAt, blocksAll);
          scheduleRetryRefresh(nextRetryAt, blocksAll, retryBtn);
          return;
        }
        syncRetryControls(retryBtn);
      }, timeoutMs);
    }

    function syncRetryControls(retryBtn) {
      clearRetryTimer();
      resultsCooldown.replaceChildren();
      if (!retryBtn) {
        offeredRetry = [];
        return;
      }
      const { allRetry, retryAt, cooldownBlocksDiscard, cooldownBlocksAll, runnableRetry } =
        retryState();
      offeredRetry = runnableRetry;
      const retryCount = cooldownBlocksAll ? allRetry.length : runnableRetry.length;
      retryBtn.textContent = "Reintentar pendientes (" + retryCount + ")";
      retryBtn.disabled = cooldownBlocksAll;
      if (cooldownBlocksDiscard) {
        renderCooldownCallout(retryAt, cooldownBlocksAll);
        scheduleRetryRefresh(retryAt, cooldownBlocksAll, retryBtn);
      }
      if (lastOutcome && !lastOutcome.sessionExpired) renderSummary(lastOutcome);
    }

    function renderProposals() {
      clearRetryTimer();
      resultsCooldown.replaceChildren();
      proposalsSection.replaceChildren();
      offeredRetry = [];
      const allRetry = retryTasks();
      const controls = [close];
      let disableProposals = null;
      if (allRetry.length) {
        const retryBtn = el("button", remainingProposals.length ? "btn" : "btn primary");
        retryBtn.onclick = () => {
          if (running || retryBtn.disabled) return;
          const activeCooldown = activeGithubRetryAt() > 0;
          const offeredKeys = new Set(offeredRetry.map((t) => prKey(t.r)));
          const target = retryTasks().filter(
            (t) => offeredKeys.has(prKey(t.r)) && (!activeCooldown || t.action !== "discard"),
          );
          if (!target.length) {
            syncRetryControls(retryBtn);
            return;
          }
          disableProposals?.();
          return runPass(target, { retryPass: true });
        };
        syncRetryControls(retryBtn);
        controls.push(retryBtn);
      }
      if (!remainingProposals.length) {
        footer.replaceChildren(...controls);
        return;
      }
      const apply = el("button", "btn primary");
      const all = check();
      const picks = [];
      disableProposals = () => {
        all.disabled = true;
        for (const { input } of picks) input.disabled = true;
      };
      function update() {
        const n = picks.filter(({ input }) => input.checked).length;
        all.checked = n === picks.length;
        all.indeterminate = n > 0 && !all.checked;
        apply.disabled = !n;
        apply.textContent = n ? "Aplicar a " + prCount(n) : "Aplicar propuestas";
      }
      proposalsSection.append(
        el("h3", "", "Revisá las propuestas"),
        el("label", "flex", all, "Seleccionar todas las propuestas"),
      );
      for (const { r, state } of remainingProposals) {
        const input = check();
        picks.push({ input, r, action: "apply", id: state.id });
        input.onchange = update;
        proposalsSection.append(
          div("unblock-proposal", el("label", "flex", input, prName(r)), conflictPreview(r, state)),
        );
      }
      all.onchange = () => {
        for (const { input } of picks) input.checked = all.checked;
        update();
      };
      apply.onclick = () => {
        const chosen = picks.filter(({ input }) => input.checked);
        if (!chosen.length) return;
        disableProposals();
        return runPass(chosen, { secondPass: true });
      };
      update();
      controls.push(apply);
      footer.replaceChildren(...controls);
    }

    async function runPass(passTasks, { secondPass = false, retryPass = false } = {}) {
      clearRetryTimer();
      resultsCooldown.replaceChildren();
      offeredRetry = [];
      stopRequested = false;
      stop.disabled = false;
      stop.textContent = "Detener";
      progress.className = "";
      progress.setAttribute("role", "status");
      if (secondPass || retryPass) {
        for (const task of passTasks) {
          const key = prKey(task.r);
          done.delete(key);
          failed.delete(key);
          deferred.delete(key);
          retryable.delete(key);
          unsent.delete(key);
          unconfirmed.delete(key);
          const status = states.get(key);
          if (status) {
            status.className = "muted";
            status.textContent = "Pendiente";
          }
        }
      }
      updateProgress();
      footer.replaceChildren(stop);
      running = true;
      closeConfirm.guardClose(() => running);
      const nextProposals = [];
      const settledApplyKeys = new Set();
      let outcome;
      try {
        outcome = await runUnblock(
          passTasks,
          current,
          (task, state) => {
            const key = prKey(task.r);
            const status = states.get(key);
            if (state.result === "rate_limited" && typeof syncGithubRetryAt === "function")
              syncGithubRetryAt(state.retryAt);
            const rateLimitDetail = state.deferred
              ? "Cierre postergado sin enviar."
              : "No se cerró el PR.";
            const isTerminalStatusError =
              task.action === "status" && state.result === "error" && !state.aborted;
            if (status) {
              const baseText =
                state.error ||
                (state.result === "rate_limited"
                  ? typeof githubRateLimitMessage === "function"
                    ? githubRateLimitMessage(state.retryAt, rateLimitDetail)
                    : "GitHub limitó las consultas REST. " + rateLimitDetail
                  : messages[state.result]) ||
                "Revisá el estado del PR.";
              status.textContent = isTerminalStatusError
                ? baseText +
                  " Pedí una nueva propuesta eligiendo modelo y autorizando la facturación por API."
                : baseText;
              status.className = ["proposed", "applied", "queued", "discarded"].includes(
                state.result,
              )
                ? "green"
                : ["preparing", "applying"].includes(state.result) ||
                    (state.result === "stopped" && !state.error)
                  ? "muted"
                  : "orange";
            }
            if (state.result === "proposed") nextProposals.push({ r: task.r, state });
            if (
              (secondPass || task.action === "apply") &&
              !state.aborted &&
              !["preparing", "applying", "session_expired"].includes(state.result) &&
              !(state.result === "stopped" && !state.error)
            ) {
              settledApplyKeys.add(key);
            }
            const isQueuedStopped = state.result === "stopped" && !state.error;
            const isQueuedAborted = state.result === "error" && state.aborted && state.unsent;
            const isRetryableOutcome =
              task.action !== "apply" &&
              (isQueuedStopped ||
                isQueuedAborted ||
                state.result === "rate_limited" ||
                (state.result === "error" && !state.aborted && !isTerminalStatusError));
            const isUnconfirmedOutcome =
              (state.result === "error" && state.aborted && !state.unsent) ||
              (state.result === "stopped" && Boolean(state.error)) ||
              state.result === "unknown" ||
              state.result === "unconfirmed";
            if (isRetryableOutcome) {
              retryable.set(key, task);
              unconfirmed.delete(key);
              if (isQueuedStopped || isQueuedAborted) unsent.add(key);
              else unsent.delete(key);
            } else {
              retryable.delete(key);
              unsent.delete(key);
              if (isUnconfirmedOutcome) unconfirmed.add(key);
              else unconfirmed.delete(key);
            }
            if (state.result === "rate_limited") {
              deferred.add(key);
              done.delete(key);
              failed.delete(key);
              updateProgress();
            } else if (state.result === "error") {
              if (!state.aborted) {
                failed.add(key);
                done.delete(key);
                deferred.delete(key);
              }
              updateProgress();
            } else if (
              !state.aborted &&
              !["preparing", "applying", "stopped", "session_expired"].includes(state.result)
            ) {
              done.add(key);
              failed.delete(key);
              deferred.delete(key);
              updateProgress();
            }
          },
          {
            shouldStop: () => stopRequested,
            onActive: (task, { poll }) => {
              const status = states.get(prKey(task.r));
              if (!status) return;
              status.className = "unblock-active blue";
              status.replaceChildren(span("spinner"), span("", activeLabel(task, poll)));
            },
          },
        );
      } finally {
        running = false;
        closeConfirm.clear();
        if (current() && typeof setDetailBeforeClose === "function") setDetailBeforeClose(null);
      }
      if (!current()) {
        clearRetryTimer();
        return refresh();
      }
      if (secondPass || retryPass) {
        const nextByKey = new Map(nextProposals.map((item) => [prKey(item.r), item]));
        remainingProposals = remainingProposals
          .filter(({ r }) => !settledApplyKeys.has(prKey(r)) && !nextByKey.has(prKey(r)))
          .concat(nextProposals);
      } else {
        remainingProposals = nextProposals;
      }
      lastOutcome = outcome;
      const counts = formatCounts();
      if (outcome?.sessionExpired) {
        progress.className = "orange";
        progress.setAttribute("role", "alert");
        progress.textContent =
          "Tu sesión venció (" +
          counts +
          "). Los PRs ya procesados conservaron su resultado. Iniciá sesión de nuevo para continuar con los pendientes.";
        const signIn = Object.assign(el("a", "btn primary", "Iniciar sesión"), {
          href: "/dashboard",
        });
        footer.replaceChildren(close, signIn);
        return;
      }
      renderSummary(outcome);
      renderProposals();
    }

    await runPass(tasks);
  }

  choose();
  $("detail").addEventListener("close", () => refresh(), { once: true });
}

globalThis.batchSources = batchSources;
globalThis.canUnblock = canUnblock;
globalThis.unblockDialog = unblockDialog;
