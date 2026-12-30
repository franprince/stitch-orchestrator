// Only fetch the Loop inventory while its private tab is open.
function createLoopPanel() {
  const labels = {
    AWAITING_SOLUTION: ["Sin solución", "muted"],
    PENDING: ["En cola local", "blue"],
    ACCEPTED: ["Aceptada", "blue"],
    QUEUED: ["En cola de Stitch", "blue"],
    ACTIVE: ["En ejecución", "purple"],
    BLOCKED: ["Bloqueada", "orange"],
    AWAITING_USER_INPUT: ["Necesita respuesta", "orange"],
    UNKNOWN: ["Sin confirmar", "orange"],
    COMPLETED: ["Completada", "green"],
    FAILED: ["Fallida", "pink"],
    SKIPPED: ["Omitida", "muted"],
    REFUSED: ["Rechazada", "pink"],
    CANCELLED: ["Cancelada", "muted"],
    CANCELED: ["Cancelada", "muted"],
    CLOSED: ["Cerrada", "muted"],
  };
  const dismissalStates = {
    SENT: ["Descartada", "muted"],
    REFUSED: ["Rechazada", "pink"],
    UNKNOWN: ["Sin confirmar", "orange"],
    ACKNOWLEDGED: ["Aviso oculto", "muted"],
  };
  const dismissalState = (d) => dismissalStates[d.state] || ["Estado pendiente", "muted"];
  const risk = {
    LOW: ["Riesgo bajo", "green"],
    MEDIUM: ["Riesgo medio", "orange"],
    HIGH: ["Riesgo alto", "pink"],
    CRITICAL: ["Riesgo crítico", "pink"],
  };
  const scope = {
    SMALL: ["Alcance chico", "muted"],
    MEDIUM: ["Alcance medio", "muted"],
    LARGE: ["Alcance grande", "muted"],
  };
  const scopeInfo = (value) => scope[value] || ["Alcance sin evaluar", "muted"];
  const scopePill = (value) => {
    const [label, color] = scopeInfo(value);
    return span("badge " + color + " loop-scope", label);
  };
  function stitchExternalLink(href, className, label) {
    if (!href) return null;
    const a = externalLink(href, label, icon("external"));
    a.className = className;
    return a;
  }
  function stitchGoalUrl(repo, goalId) {
    if (!goalId) return "";
    return "https://stitch.google.com/loop/" + githubPath(repo) + "/loops/" + goalId;
  }
  function stitchGoalLink(repo, goalId, className, label) {
    return stitchExternalLink(stitchGoalUrl(repo, goalId), className, label);
  }
  function goalHealthInfo(health) {
    if (typeof health !== "number") return null;
    if (health === 3) return { label: "Óptimo", tone: "healthy" };
    if (health >= 1) return { label: "Bien", tone: "good" };
    if (health === 0) return { label: "Estable", tone: "neutral" };
    if (health >= -2) return { label: "En riesgo", tone: "risk" };
    return { label: "Crítico", tone: "critical" };
  }
  function goalProgressTone(g) {
    if (g.blocked) return "blocked";
    if (
      g.progressTone === "healthy" ||
      g.progressTone === "info" ||
      g.progressTone === "blocked" ||
      g.progressTone === "error"
    ) {
      return g.progressTone;
    }
    if (g.health === 3) return "healthy";
    return "info";
  }
  function goalProgressText(g, tone) {
    const raw =
      g.progress ||
      (tone === "blocked"
        ? "Stitch solicita información."
        : tone === "error"
          ? "No se pudo confirmar el estado del objetivo."
          : "");
    const normalized =
      raw === "Great"
        ? "Óptimo"
        : raw.startsWith("Great · ")
          ? "Óptimo · " + raw.slice("Great · ".length)
          : raw;
    if (
      (g.blocked || tone === "blocked") &&
      (normalized === "Óptimo" || normalized.startsWith("Óptimo · "))
    ) {
      return "Stitch solicita información.";
    }
    return normalized;
  }
  function stitchInsightUrl(repo, goalId, insightId) {
    if (!goalId || !insightId) return "";
    return stitchGoalUrl(repo, goalId) + "/insights/" + insightId;
  }
  function stitchInsightLink(repo, goalId, insightId, className, label) {
    return stitchExternalLink(stitchInsightUrl(repo, goalId, insightId), className, label);
  }
  const verdicts = {
    suggest: ["Sugerida", "green", "check"],
    readonly: ["Solo lectura", "muted", "info"],
    review: ["Revisar", "orange", "warning"],
    stale: ["Sin verificar", "muted", "clock"],
    reject: ["Descartar", "pink", "reject"],
    waiting: ["Sin solución", "muted", "clock"],
  };
  const order = Object.keys(verdicts);
  const riskOrder = { reject: 0, review: 1, stale: 2, suggest: 3, readonly: 4 };
  const adviceVerdict = (p, s) => {
    const raw = s?.advice?.verdict;
    return p?.readOnly && raw === "suggest" ? "readonly" : raw;
  };
  const adviceOrder = (pA, a, pB, b) =>
    error ? 0 : order.indexOf(adviceVerdict(pA, a)) - order.indexOf(adviceVerdict(pB, b));
  async function postLoopMutation(body, { onStale, onSuccess }) {
    const r = await postForm("/dashboard/loops", body, {
      timeoutMs: 15000,
      staleStatuses: [400, 409],
    });
    if (r.reloaded) return;
    boardEtag = null;
    if (r.stale) {
      onStale?.();
      return;
    }
    board = r.data.board;
    saving = false;
    onSuccess?.(r.data);
    if (location.hash === "#loops") display();
  }
  async function retryConsultation(p, s, btn) {
    if (saving || !board) return;
    saving = true;
    let needsRefresh = false;
    const label = "Reintentar consulta";
    const restoreButton = () => {
      if (!btn?.isConnected) return;
      btn.replaceChildren(icon("refresh"), label);
      btn.disabled = false;
    };
    if (btn) {
      btn.disabled = true;
      btn.replaceChildren(icon("refresh"), "Reintentando…");
    }
    try {
      const body = new URLSearchParams({
        action: "retry",
        revision: String(board.revision),
        pick: s.key,
        confirm: "retry:" + s.key,
      });
      await postLoopMutation(body, {
        onStale() {
          needsRefresh = true;
          loopNotice(
            "Cambió el estado del panel. Actualizá los loops antes de volver a intentar.",
            true,
          );
        },
        onSuccess() {
          loopNotice("Consulta reencolada para " + p.repo + ". El worker volverá a evaluarla.");
        },
      });
    } catch {
      restoreButton();
      loopNotice(
        "Sin confirmación. Actualizá el panel para comprobar el resultado antes de volver a intentar.",
        true,
      );
    } finally {
      saving = false;
    }
    if (needsRefresh) {
      await refresh();
      restoreButton();
    }
  }
  async function mutateDismissal(action, p, d, btn, { closeDetail = false, siblings = [] } = {}) {
    if (saving || !board || !p.ready || p.readOnly) return;
    saving = true;
    let needsRefresh = false;
    const isRetry = action === "retry_dismissal";
    const controls = siblings.length ? siblings : btn ? [btn] : [];
    const restoreControls = () => {
      for (const control of controls) {
        if (!control?.isConnected) continue;
        control.disabled = !p.ready || !!p.readOnly || !!error;
      }
      if (btn?.isConnected) {
        if (isRetry) btn.replaceChildren(icon("refresh"), "Reintentar descarte");
        else btn.replaceChildren("Ocultar aviso");
      }
    };
    for (const control of controls) {
      if (control) control.disabled = true;
    }
    if (btn) {
      if (isRetry) btn.replaceChildren(icon("refresh"), "Reintentando…");
      else btn.replaceChildren("Ocultando…");
    }
    try {
      const body = new URLSearchParams({
        action,
        revision: String(board.revision),
        repo: p.repo,
        insight: d.insight,
        confirm: action + ":" + p.repo + ":" + d.insight,
      });
      await postLoopMutation(body, {
        onStale() {
          needsRefresh = true;
          loopNotice(
            "Cambió el estado del panel. Actualizá los loops antes de volver a intentar.",
            true,
          );
        },
        onSuccess() {
          if (closeDetail) $("detail")?.close?.();
          loopNotice(
            isRetry
              ? "Descarte reencolado para " + p.repo + ". El worker volverá a intentarlo."
              : "Aviso de descarte ocultado para " + p.repo + ".",
          );
        },
      });
    } catch {
      restoreControls();
      loopNotice(
        "Sin confirmación. Actualizá el panel para comprobar el resultado antes de volver a intentar.",
        true,
      );
    } finally {
      saving = false;
    }
    if (needsRefresh) {
      await refresh();
      restoreControls();
    }
  }
  function dismissalRecoveryButtons(p, d, { detail = false } = {}) {
    if (d.state !== "REFUSED" && d.state !== "UNKNOWN") return [];
    const labelTitle = d.title || d.insight;
    const keyPrefix = detail ? "loop-detail-dismissal-" : "loop-dismissal-";
    const disabled = saving || !p.ready || !!p.readOnly || !!error;
    const retryBtn = button(
      detail ? "btn loop-dismissal-retry flex" : "loop-alert-dismissal-retry flex",
      "Reintentar descarte de " + labelTitle,
      () =>
        mutateDismissal("retry_dismissal", p, d, retryBtn, {
          closeDetail: detail,
          siblings: [retryBtn, clearBtn],
        }),
      icon("refresh"),
      "Reintentar descarte",
    );
    retryBtn.type = "button";
    retryBtn.disabled = disabled;
    retryBtn.dataset.focusKey = keyPrefix + "retry:" + p.repo + ":" + d.insight;
    retryBtn.dataset.focusFallback =
      keyPrefix + "clear:" + p.repo + ":" + d.insight + (detail ? "" : ",loop-tab:0,loop-search");
    const clearBtn = button(
      detail ? "text-link loop-dismissal-clear" : "text-link loop-alert-dismissal-clear",
      "Ocultar aviso de " + labelTitle,
      () =>
        mutateDismissal("clear_dismissal", p, d, clearBtn, {
          closeDetail: detail,
          siblings: [retryBtn, clearBtn],
        }),
      "Ocultar aviso",
    );
    clearBtn.type = "button";
    clearBtn.disabled = disabled;
    clearBtn.dataset.focusKey = keyPrefix + "clear:" + p.repo + ":" + d.insight;
    if (!detail) clearBtn.dataset.focusFallback = "loop-tab:0,loop-search";
    return [retryBtn, clearBtn];
  }
  function recommendation(p, s, allowRetry = false) {
    const { reason, pr } = s.advice;
    const key = adviceVerdict(p, s);
    const [label, color, symbol] =
      s.sharedGoalPR && s.automatic
        ? ["Mismo objetivo", "muted", "info"]
        : (key && verdicts[key]) || verdicts.review;
    const note = div("loop-advice " + color, el("strong", "", icon(symbol), label), " ", reason);
    if (pr) note.append(" ", link(p.repo, pr, "#" + pr, icon("external")));
    if (s.automatic) {
      const meta = el(
        "div",
        s.retryConsultation ? "loop-meta flex pink" : "loop-meta",
        s.automatic,
      );
      if (allowRetry && !error && p.ready && s.retryConsultation) {
        const retryBtn = button(
          "text-link loop-consult-retry",
          "Reintentar consulta de " + s.problem,
          () => retryConsultation(p, s, retryBtn),
          icon("refresh"),
          "Reintentar consulta",
        );
        retryBtn.type = "button";
        retryBtn.dataset.focusKey = "loop-retry-consult:" + s.key;
        meta.append(retryBtn);
      }
      note.append(meta);
    }
    return note;
  }
  const tabs = ["Pendientes", "En curso", "Por revisar", "Historial"];
  const tabKeys = ["pending", "active", "review", "history"];
  const historyViews = ["tasks", "archived", "dismissed"];
  const metrics = [
    "Sugerencias pendientes",
    "Tareas en curso",
    "PRs por revisar",
    "Tareas en historial",
    "Tareas archivadas",
    "Sugerencias descartadas",
  ];
  const size = 8;
  let board,
    boardEtag = null,
    loading,
    error,
    timer,
    cooldownTimer = null,
    cooldownRemainingMs = 0,
    cooldownUntil = 0,
    cooldownNotice = false,
    pollScheduled = false,
    syncPoll = null,
    syncing = false,
    saving = false;
  let loop = "",
    verdict = "",
    tab,
    tabExplicit = false,
    page = 0,
    historyView = "tasks",
    staleExpanded = false,
    staleRefreshBtn = null,
    staleRefreshLabel = null,
    reviewSyncBtn = null;
  const picks = new Map();
  let visibleKeys = new Set();
  const goals = (p, s) => p.goals.filter((g) => (s.goals || []).includes(g.id));
  const description = (p, s) =>
    goals(p, s)
      .map((g) => g.title)
      .join(" · ") || "Sin loop asociado";
  const prBadge = (t) => {
    const info = t.prStatus;
    if (info?.stale) return ["Sin verificar", "muted"];
    if (info?.conflict) return ["Con conflictos", "orange"];
    if (info?.rejected) return ["Cambios pedidos", "pink"];
    if (info?.waitingOnPC || ["checking", "merging", "closing"].includes(info?.batchStage))
      return ["Validando CI", "blue"];
    if (info?.batchStage === "awaiting" || info?.[loopReview.feedbackField] === "RUNNING")
      return ["En revisión", "purple"];
    return ["Listo para revisar", "green"];
  };
  const prCue = (t) => {
    if (!t.readyForReview) return "";
    const info = t.prStatus;
    const base = info?.base || "develop";
    if (info?.stale) return "Último estado de GitHub sin confirmar";
    if (info?.conflict) return "Conflictos con " + base;
    if (info?.rejected) return "Cambios pedidos en revisión";
    if (info?.waitingOnPC) return "CI de respaldo en curso";
    if (["checking", "merging", "closing"].includes(info?.batchStage))
      return "Checks de CI en curso";
    if (info?.batchStage === "awaiting" || info?.[loopReview.feedbackField] === "RUNNING")
      return "Revisión automática en curso";
    return "Abierto hacia " + base;
  };
  const openPR = (p, t) => prDetail({ repo: p.repo, num: t.pr });
  const state = (t) =>
    t.readyForReview ? prBadge(t) : labels[t.state] || ["Estado pendiente", "muted"];
  const terminal = (t) =>
    ["COMPLETED", "FAILED", "REFUSED", "SKIPPED", "CANCELLED", "CANCELED", "CLOSED"].includes(
      t.state,
    );
  const status = (message, ...extra) =>
    $("loop-list").replaceChildren(div("empty", icon("loops"), message, ...extra));
  function isInside(container, node) {
    if (!container || !node) return false;
    if (typeof container.contains === "function") return container.contains(node);
    let cur = node;
    while (cur) {
      if (cur === container) return true;
      cur = cur._parent || cur.parentElement || null;
    }
    return false;
  }
  function withFocusPreserved(container, render) {
    const active = document.activeElement;
    const dialogOpen = !!document.querySelector("dialog[open]");
    const target = !dialogOpen && isInside(container, active) ? captureFocusTarget(active) : null;
    const result = render();
    if (
      target &&
      !document.querySelector("dialog[open]") &&
      !isFocusableCandidate(target.element)
    ) {
      restoreFocusTarget(target, { root: $("loop-panel") });
    }
    return result;
  }

  function loopNotice(message, tone = false, action = null, { sync = false } = {}) {
    notice(message, tone, action);
    const box = $("notice");
    if (box?.dataset) {
      box.dataset.scope = "loops";
      if (sync) box.dataset.sync = "loops";
    }
  }
  function clearLoopNotice() {
    if ($("notice")?.dataset?.scope === "loops") clearNotice();
  }
  function cooldownSeconds() {
    return cooldownRemainingMs > 0 ? Math.ceil(cooldownRemainingMs / 1000) : 0;
  }
  function syncRefreshControls() {
    const seconds = cooldownSeconds();
    if (staleRefreshBtn?.isConnected) {
      staleRefreshBtn.disabled = syncing || seconds > 0;
      if (syncing) staleRefreshBtn.setAttribute("aria-busy", "true");
      else staleRefreshBtn.removeAttribute("aria-busy");
      if (staleRefreshLabel) {
        staleRefreshLabel.replaceChildren(syncing ? "Actualizando…" : "Actualizar");
      }
      staleRefreshBtn.setAttribute(
        "aria-label",
        syncing ? "Actualizando loops" : "Actualizar loops",
      );
      staleRefreshBtn.title =
        seconds > 0 ? "Esperá " + seconds + " s para volver a actualizar" : "Actualizar loops";
    }
    if (reviewSyncBtn?.isConnected) {
      const label = syncing ? "Sincronizando…" : "Sincronizar ahora";
      reviewSyncBtn.disabled = syncing || seconds > 0;
      if (syncing) reviewSyncBtn.setAttribute("aria-busy", "true");
      else reviewSyncBtn.removeAttribute("aria-busy");
      reviewSyncBtn.replaceChildren(label);
      reviewSyncBtn.setAttribute("aria-label", label);
      reviewSyncBtn.title = seconds > 0 ? "Esperá " + seconds + " s para volver a actualizar" : "";
    }
  }
  function applyRefreshCooldown() {
    const seconds = cooldownSeconds();
    const btn = $("refresh");
    if (location.hash === "#loops" && seconds > 0) {
      btn.disabled = true;
      btn.title = "Esperá " + seconds + " s para volver a actualizar";
    } else {
      btn.disabled = false;
      if (location.hash === "#loops") btn.title = "Actualizar loops";
    }
    syncRefreshControls();
  }
  function clearCooldown({ dismissNotice = false } = {}) {
    clearTimeout(cooldownTimer);
    cooldownTimer = null;
    cooldownRemainingMs = 0;
    cooldownUntil = 0;
    $("refresh").disabled = false;
    if (location.hash === "#loops") $("refresh").title = "Actualizar loops";
    if (dismissNotice && cooldownNotice) {
      cooldownNotice = false;
      clearLoopNotice();
    } else {
      cooldownNotice = false;
    }
    syncRefreshControls();
  }
  function startCooldown(ms) {
    clearTimeout(cooldownTimer);
    cooldownTimer = null;
    const remaining = typeof ms === "number" && Number.isFinite(ms) ? Math.max(0, ms) : 0;
    if (remaining <= 0) {
      cooldownRemainingMs = 0;
      cooldownUntil = 0;
      cooldownNotice = false;
      applyRefreshCooldown();
      loopNotice("Ya se sincronizó recién. Mostrando los últimos datos disponibles.", "info");
      return;
    }
    cooldownRemainingMs = remaining;
    cooldownUntil = Date.now() + remaining;
    cooldownNotice = true;
    const renderNotice = (seconds) => {
      const text = "Ya se sincronizó recién. Podés volver a actualizar en " + seconds + " s.";
      const box = $("notice");
      if (cooldownNotice && !box.hidden && box.dataset.scope === "loops") {
        box.firstElementChild.textContent = text;
      }
    };
    const schedule = () => {
      const step = cooldownRemainingMs % 1000 || 1000;
      cooldownTimer = setTimeout(() => {
        if (location.hash !== "#loops") {
          clearCooldown({ dismissNotice: true });
          return;
        }
        cooldownRemainingMs = Math.min(
          Math.max(0, cooldownRemainingMs - step),
          Math.max(0, cooldownUntil - Date.now()),
        );
        const seconds = cooldownSeconds();
        if (seconds <= 0) {
          clearCooldown({ dismissNotice: true });
          return;
        }
        applyRefreshCooldown();
        renderNotice(seconds);
        schedule();
      }, step);
    };
    const seconds = cooldownSeconds();
    applyRefreshCooldown();
    loopNotice("Ya se sincronizó recién. Podés volver a actualizar en " + seconds + " s.", "info");
    schedule();
  }

  function reset({ reload = false } = {}) {
    if (reload && !saving) {
      invalidate();
      $("loop-advisor").hidden = $("loop-history").hidden = $("loop-selection").hidden = true;
      if ($("loop-review-banner")) $("loop-review-banner").hidden = true;
      $("loop-alerts").replaceChildren();
      staleExpanded = false;
      staleRefreshBtn = null;
      staleRefreshLabel = null;
      reviewSyncBtn = null;
    } else if (location.hash !== "#loops") {
      syncPoll = null;
      staleExpanded = false;
      staleRefreshBtn = null;
      staleRefreshLabel = null;
      reviewSyncBtn = null;
      clearPoll();
      clearCooldown();
      clearLoopNotice();
    }
    page = 0;
    loop = "";
    verdict = "";
    tab = undefined;
    tabExplicit = false;
    historyView = "tasks";
    picks.clear();
    $("loop-search").value = "";
    $("loop-search-clear").hidden = true;
  }

  function serializeUrl(next) {
    const set = (k, v) => {
      if (v) next.set(k, v);
    };
    set("loop", loop);
    const includeHistoryTab = tab === 3 && historyView !== "tasks";
    const tabIndex = includeHistoryTab ? 3 : tabExplicit ? tab : undefined;
    if (tabIndex !== undefined && tabKeys[tabIndex]) {
      next.set("tab", tabKeys[tabIndex]);
    }
    if ((tab === undefined || tab === 0) && verdict && Object.hasOwn(verdicts, verdict)) {
      next.set("advice", verdict);
    }
    if (tab === 3 && historyView !== "tasks" && historyViews.includes(historyView)) {
      next.set("history", historyView);
    }
    set("q", $("loop-search").value.trim());
    if (page > 0) next.set("page", String(page));
  }

  function hydrateUrl(urlParams) {
    const loopParam = (urlParams.get("loop") || "").trim();
    if (loopParam) loop = loopParam;
    const tabParam = urlParams.get("tab");
    const tabIdx = tabParam ? tabKeys.indexOf(tabParam) : -1;
    if (tabIdx >= 0) {
      tab = tabIdx;
      tabExplicit = true;
    }
    const adviceParam = urlParams.get("advice");
    if ((tab === undefined || tab === 0) && adviceParam && Object.hasOwn(verdicts, adviceParam)) {
      verdict = adviceParam;
      if (tab === undefined) tab = 0;
    }
    const historyParam = urlParams.get("history");
    if (tab === 3 && historyParam && historyViews.includes(historyParam)) {
      historyView = historyParam;
    }
    const q = (urlParams.get("q") || "").trim();
    if (q) {
      $("loop-search").value = q;
      $("loop-search-clear").hidden = false;
    }
    const rawPage = urlParams.get("page") || "";
    if (/^\d+$/.test(rawPage)) {
      const parsed = Number.parseInt(rawPage, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) page = parsed;
    }
  }

  function clearPoll() {
    clearTimeout(timer);
    timer = undefined;
    pollScheduled = false;
  }

  function schedulePoll() {
    clearPoll();
    if (!board) return;
    const projects = board.projects.filter(selectedRepo);
    const pending = projects.some((p) => !p.at && !p.error && !p.paused);
    pollScheduled = true;
    timer = setTimeout(
      () => {
        pollScheduled = false;
        timer = undefined;
        if (location.hash !== "#loops" || document.hidden) return;
        if (document.querySelector("dialog[open]")) {
          schedulePoll();
          return;
        }
        void load().then((changed) => {
          if (changed !== false) display();
        });
      },
      pending || syncPoll ? 4000 : 20_000,
    );
  }

  let generation = 0;
  function invalidate() {
    generation++;
    board = loading = undefined;
    boardEtag = null;
    error = "";
    syncPoll = null;
    clearPoll();
    clearCooldown();
  }

  function updateSyncPoll(fresh) {
    if (!syncPoll) return;
    syncPoll.remaining--;
    const cycleDone =
      syncPoll.cycle !== null &&
      typeof fresh?.syncCycle === "number" &&
      fresh.syncCycle > syncPoll.cycle;
    let done = cycleDone;
    if (!done) {
      const byRepo = new Map((fresh?.projects || []).map((p) => [p.repo, p]));
      done = true;
      for (const [repo, prevAt] of syncPoll.baseline) {
        const current = byRepo.get(repo);
        if (current && !current.paused && (current.at || 0) <= prevAt) {
          done = false;
          break;
        }
      }
    }
    if ((done || syncPoll.githubOnly) && !fresh.githubSyncing) syncPoll = null;
    else if (syncPoll.remaining <= 0) {
      syncPoll = null;
      loopNotice(
        "La sincronización sigue pendiente. El panel volverá a consultar los datos automáticamente.",
        true,
      );
    }
  }

  function runBoardRequest(
    executor,
    { coalesce = false, bumpGeneration = false, onStart, onFinally } = {},
  ) {
    if (coalesce && loading) return loading;
    if (saving || !data.loopRepos.length) return;
    clearPoll();
    onStart?.();
    const request = bumpGeneration ? ++generation : generation;
    loading = (async () => {
      try {
        return await executor(() => request === generation);
      } catch {
        if (request !== generation) return false;
        syncPoll = null;
        error = "No se pudieron actualizar los loops. Volvé a intentar con Actualizar.";
        return true;
      } finally {
        onFinally?.();
        if (request === generation) loading = undefined;
      }
    })();
    return loading;
  }

  async function load() {
    return runBoardRequest(
      async (isCurrent) => {
        const fetchOpts =
          board && boardEtag
            ? { signal: AbortSignal.timeout(15000), headers: { "If-None-Match": boardEtag } }
            : { signal: AbortSignal.timeout(15000) };
        const res = await fetchDashboard("/dashboard/loops", fetchOpts);
        if (!res) return false;
        if (res.status === 304) {
          if (!isCurrent()) return false;
          const nextEtag = res.headers?.get?.("etag");
          if (nextEtag) boardEtag = nextEtag;
          const hadError = Boolean(error);
          error = "";
          const wasSyncing = Boolean(syncPoll);
          updateSyncPoll(board);
          schedulePoll();
          return hadError || (wasSyncing && !syncPoll);
        }
        if (!res.ok) throw Error();
        const fresh = await res.json();
        if (!isCurrent()) return false;
        boardEtag = res.headers?.get?.("etag") || null;
        board = fresh;
        error = "";
        updateSyncPoll(fresh);
        return true;
      },
      { coalesce: true },
    );
  }

  async function sync() {
    if (syncing) return loading;
    if (cooldownSeconds() > 0) return;
    return runBoardRequest(
      async (isCurrent) => {
        const r = await postForm("/dashboard/loops", { action: "sync" }, { timeoutMs: 15000 });
        if (r.reloaded) return;
        const result = r.data;
        if (!isCurrent()) return;
        board = result.board;
        error = "";
        const active = (board?.projects || []).filter((p) => selectedRepo(p) && !p.paused);
        if (result.result === "cooldown" && syncPoll) {
          updateSyncPoll(board);
        } else if ((result.result === "syncing" || board?.githubSyncing) && active.length) {
          if (result.result === "syncing") clearCooldown({ dismissNotice: true });
          syncPoll = {
            githubOnly: result.result === "cooldown",
            cycle: typeof board?.syncCycle === "number" ? board.syncCycle : null,
            baseline: new Map(active.map((p) => [p.repo, p.at || 0])),
            remaining: 15,
          };
        } else if (result.result === "cooldown") {
          startCooldown(result.cooldownMs);
        } else if (result.result === "syncing") {
          clearCooldown({ dismissNotice: true });
        }
      },
      {
        coalesce: false,
        // Ignore an older GET even if it arrives after the sync response.
        bumpGeneration: true,
        onStart() {
          boardEtag = null;
          syncing = true;
          $("refresh").setAttribute("aria-busy", "true");
          syncRefreshControls();
        },
        onFinally() {
          syncing = false;
          $("refresh").removeAttribute("aria-busy");
          syncRefreshControls();
        },
      },
    );
  }

  // Filter the view independently from the draft. The server receives only
  // changed bindings and validates the membership version before committing.
  function repositoryPicker(apps, version, list, save, feedback, submitCatalog) {
    const search = Object.assign(el("input", "loop-repo-search"), {
      type: "search",
      value: "",
      placeholder: "Buscar repositorio de GitHub",
    });
    search.setAttribute("aria-label", "Buscar repositorio de GitHub");
    const count = span("muted");
    count.setAttribute("role", "status");
    const all = button("btn", "", null, "Marcar visibles");
    all.id = "loop-picker-all";
    const empty = el("p", "muted");
    const group = div("loop-app-group");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Repositorios de Loops");
    list.append(search, div("loop-repo-tools flex", count, all), group, empty);
    save.id = "loop-picker-save";
    save.hidden = false;
    let confirming = false;
    const entries = apps.map((app) => {
      const name = githubRepo(app.repo);
      const included = app.status === "added";
      const available = app.status === "available" && !!app.key;
      const input = Object.assign(el("input"), {
        type: "checkbox",
        value: app.repo,
        checked: included,
        disabled: !included && !available,
      });
      const branch = app.branch ? "Rama " + app.branch : "Sin rama base";
      const description = app.conflict
        ? "Sin verificar · Revisá el workspace en Stitch"
        : app.status === "ambiguous"
          ? "Hay más de un workspace asociado"
          : app.status === "paused"
            ? "Proyecto en pausa"
            : !included && !available
              ? "No disponible"
              : app.readOnly || app.branch !== "develop"
                ? branch + " · Solo lectura"
                : branch;
      const badge = el("small", "loop-app-badge");
      const row = el(
        "label",
        "loop-app",
        input,
        div("loop-app-info", span("loop-app-name", name), el("small", "", description)),
        badge,
      );
      group.append(row);
      input.onchange = update;
      return { app, input, row, badge, included, name };
    });
    function changes() {
      const changed = entries.filter((e) => !e.input.disabled && e.included !== e.input.checked);
      return { add: changed.filter((e) => !e.included), remove: changed.filter((e) => e.included) };
    }
    const visible = () => entries.filter((e) => !e.row.hidden && !e.input.disabled);
    function update() {
      confirming = false;
      const term = search.value.trim().toLowerCase();
      for (const entry of entries) {
        const { app, input, row, badge, included, name } = entry;
        row.hidden = ![app.repo, name].some((n) => n.toLowerCase().includes(term));
        badge.textContent = input.disabled
          ? "No disponible"
          : included
            ? input.checked
              ? "En Loops"
              : "Quitar"
            : input.checked
              ? "Agregar"
              : "Disponible";
        row.classList.toggle("loop-repo-removing", included && !input.checked);
      }
      const rows = visible();
      all.disabled = !rows.length;
      all.textContent =
        rows.length && rows.every((e) => e.input.checked)
          ? "Desmarcar visibles"
          : "Marcar visibles";
      empty.hidden = entries.some((e) => !e.row.hidden);
      empty.textContent = entries.length
        ? "No hay repositorios que coincidan."
        : "No hay repositorios vinculados. Conectá un repositorio de GitHub a un workspace de Stitch.";
      const { add, remove } = changes();
      const edits = add.length + remove.length;
      count.textContent =
        entries.filter((e) => e.input.checked).length + " de " + entries.length + " seleccionados";
      save.disabled = !edits || edits > 50;
      save.textContent = edits ? "Guardar cambios (" + edits + ")" : "Guardar selección";
      feedback.textContent = edits > 50 ? "Hacé hasta 50 cambios por vez." : "";
    }
    all.onclick = () => {
      const entries = visible();
      const check = entries.some((e) => !e.input.checked);
      for (const entry of entries) entry.input.checked = check;
      update();
    };
    search.oninput = update;
    save.onclick = async () => {
      if (save.disabled || saving) return;
      const { add, remove } = changes();
      if (remove.length && !confirming) {
        confirming = true;
        feedback.textContent =
          "Se quitarán del planificador y del panel: " +
          remove.map((e) => e.name).join(", ") +
          ". Se conservan el historial y los workspaces de Stitch.";
        save.textContent = "Confirmar cambios";
        return;
      }
      const body = new URLSearchParams({
        action: "select",
        version,
        confirm: "select:" + add.length + ":" + remove.length,
      });
      for (const { app } of add) body.append("pick", app.key);
      const removed = new Set(remove.map((e) => e.app.repo));
      for (const repo of removed) body.append("repo", repo);
      await submitCatalog(
        body,
        save,
        "Guardando…",
        "No se pudo confirmar la selección. Volvé a consultar los repositorios.",
        () => {
          for (const repo of removed) expanded.delete(repo);
          for (const { app } of add) expanded.add(app.repo);
          for (const [key, { p }] of picks) if (removed.has(p.repo)) picks.delete(key);
          if (removed.has($("repo").value)) $("repo").value = "";
          if (location.hash === "#loops") {
            if (!picks.size) reset();
            else if (removed.has(loop.split("/")[0])) {
              loop = "";
              page = 0;
            }
            invalidate();
            loopNotice("Selección guardada. Sincronizando Loops…", false, null, { sync: true });
          }
        },
      );
    };
    update();
    search.focus({ preventScroll: true });
  }

  async function importApps() {
    if (saving) return;
    const path = "/dashboard/loops/apps";
    const status = el("p", "muted", "Buscando apps en Stitch…");
    status.setAttribute("role", "status");
    const list = div("loop-app-list");
    const cancel = button("btn", "", () => $("detail").close(), "Cancelar");
    const retry = button("btn primary", "", importApps, "Volver a consultar");
    const submit = button("btn primary", "", null, "Importar");
    retry.hidden = submit.hidden = submit.disabled = true;
    const feedback = el("p", "loop-error");
    feedback.setAttribute("role", "alert");
    const content = div(
      "loop-form",
      div("dialog-body", status, list),
      div("loop-modal-footer", feedback, div("dialog-actions flex", cancel, retry, submit)),
    );
    showDetail("Elegir repositorios de Loops", content);
    const current = () => content.isConnected && $("detail").open;
    const selected = new Set();
    let available = [];
    const setListDisabled = (disabled) => {
      for (const control of list.querySelectorAll("input")) control.disabled = disabled;
      for (const control of list.querySelectorAll("button")) control.disabled = disabled;
    };
    const failed = (
      message,
      { unlockList = false, focusTarget = retry, notifyOnClose = false } = {},
    ) => {
      feedback.textContent = message;
      const showSubmit = unlockList && available.length > 0;
      submit.hidden = !showSubmit;
      submit.disabled = !showSubmit || !selected.size || selected.size > 50;
      retry.hidden = false;
      retry.disabled = false;
      retry.className = showSubmit ? "btn" : "btn primary";
      cancel.disabled = false;
      cancel.textContent = "Cerrar";
      cancel.setAttribute("aria-label", "Cerrar");
      if (unlockList) setListDisabled(false);
      if (current()) focusTarget?.focus?.({ preventScroll: true });
      else if (notifyOnClose) loopNotice(message, true);
    };
    const lockControls = () => {
      submit.disabled = retry.disabled = cancel.disabled = true;
      setListDisabled(true);
    };
    let apps, version;
    try {
      const res = await fetchDashboard(path, { signal: AbortSignal.timeout(20000) });
      if (!res) return;
      if (res.status === 412) return failed("Cambió el catálogo. Volvé a consultar las apps.");
      if (res.status === 409) {
        status.textContent = "Reanudá el orquestador para consultar Stitch.";
        submit.hidden = true;
        retry.hidden = false;
        cancel.textContent = "Cerrar";
        cancel.setAttribute("aria-label", "Cerrar");
        if (current()) retry.focus?.({ preventScroll: true });
        return;
      }
      if (!res.ok) throw Error();
      ({ apps, version } = await res.json());
    } catch {
      if (!current()) return;
      status.textContent = "";
      return failed("No se pudieron consultar las apps de Stitch.");
    }
    if (!current()) return;
    const unavailable = {
      ambiguous: "Más de un workspace coincide",
      paused: "Proyecto en pausa",
    };
    const imported = apps.filter((a) => a.status === "added");
    available = apps.filter((a) => a.status === "available" && a.key);
    const configured = apps.filter((a) => a.status === "configured");
    const other = apps.filter(
      (a) => a.status !== "added" && a.status !== "available" && a.status !== "configured",
    );
    status.textContent = available.length
      ? "Las apps seleccionadas comparten el planificador de integraciones y se procesan hasta Great. Se consumen créditos, se inician tareas y se integran PRs de Loop aprobados en develop. Las releases no cambian. Podés quitar las apps importadas en cualquier momento sin afectar Stitch."
      : "No hay apps nuevas disponibles para importar. Podés quitar las apps importadas en cualquier momento sin afectar Stitch.";
    submit.hidden = !available.length;
    if (!available.length) cancel.textContent = "Cerrar";

    const section = (title, rows) =>
      el(
        "section",
        "loop-app-section",
        el("h3", "loop-app-section-title", title),
        div("loop-app-group", ...rows),
      );
    const readonlyRow = (app, badge) =>
      div(
        "loop-app loop-app-readonly",
        span("loop-app-name", githubRepo(app.repo)),
        el("small", "loop-app-badge", badge),
      );
    const submitCatalog = async (
      body,
      busyBtn,
      busyLabel,
      errorMessage,
      onSuccess,
      { onFailure, errorOptions } = {},
    ) => {
      if (saving || !current()) return;
      saving = true;
      lockControls();
      busyBtn.textContent = busyLabel;
      feedback.textContent = "";
      try {
        const result = await postForm(path, body, { timeoutMs: 30000, staleStatuses: [400, 409] });
        if (result.reloaded) return;
        if (result.stale) {
          onFailure?.();
          return failed("Cambió el catálogo. Volvé a consultar las apps.", {
            unlockList: false,
            focusTarget: retry,
            notifyOnClose: true,
          });
        }
        if (current()) $("detail").close();
        onSuccess();
      } catch {
        onFailure?.();
        return failed(errorMessage, { ...errorOptions, notifyOnClose: true });
      } finally {
        saving = false;
      }
      await refresh();
    };

    if (version) {
      status.textContent =
        "Elegí los repositorios de GitHub vinculados a Loops. Los proyectos habilitados pueden consumir créditos, iniciar tareas e integrar PRs aprobados en develop.";
      repositoryPicker(apps, version, list, submit, feedback, submitCatalog);
      return;
    }

    let activeConfirm = null;
    const removeApp = (app, confirmBtn, closeConfirm, removeBtn) => {
      const restoreConfirm = () => {
        confirmBtn.textContent = "Confirmar";
        closeConfirm(false, { force: true });
      };
      return submitCatalog(
        new URLSearchParams({
          action: "remove",
          repo: app.repo,
          confirm: "remove:1",
        }),
        confirmBtn,
        "Quitando…",
        "No se pudo quitar la app. Consultá el catálogo antes de reintentar.",
        () => {
          expanded.delete(app.repo);
          if ($("repo").value === app.repo) $("repo").value = "";
          if (location.hash === "#loops") {
            if (!picks.size) {
              reset();
            } else if (loop === app.repo || loop.startsWith(app.repo + "/")) {
              loop = "";
              page = 0;
            }
            invalidate();
            loopNotice("App quitada del panel.");
          }
        },
        {
          onFailure: restoreConfirm,
          errorOptions: { unlockList: true, focusTarget: removeBtn },
        },
      );
    };

    if (imported.length) {
      const rows = imported.map((app) => {
        const name = githubRepo(app.repo);
        const meta = app.conflict
          ? "Sin verificar · Revisá el workspace en Stitch o quitá la asociación"
          : app.readOnly
            ? app.branch === "develop"
              ? "Solo lectura · Revisá el acceso y los workflows de GitHub"
              : "Solo lectura · Configurá develop en Stitch"
            : app.branch
              ? "Importada · Rama " + app.branch
              : "Importada";
        const removeBtn = button("btn loop-app-remove", "", null, "Quitar");
        const row = div(
          "loop-app loop-app-imported",
          div("loop-app-info", span("loop-app-name", name), el("small", "", meta)),
          removeBtn,
        );
        removeBtn.onclick = () => {
          if (saving) return;
          activeConfirm?.(false);
          const note = el(
            "small",
            "loop-app-confirm-note",
            "¿Quitar del planificador y del panel? Se conserva el historial y el workspace de Stitch.",
          );
          const closeConfirm = (focusBack, { force = false } = {}) => {
            if (saving && !force) return;
            confirmBar.remove();
            row.classList.remove("is-confirming");
            removeBtn.hidden = false;
            if (activeConfirm === closeConfirm) activeConfirm = null;
            if (focusBack) removeBtn.focus?.();
          };
          const cancelRemove = button("btn", "", () => closeConfirm(true), "Cancelar");
          const confirmRemove = button(
            "btn primary",
            "",
            () => removeApp(app, confirmRemove, closeConfirm, removeBtn),
            "Confirmar",
          );
          const confirmBar = div(
            "loop-app-confirm",
            note,
            div("loop-app-confirm-actions flex", cancelRemove, confirmRemove),
          );
          removeBtn.hidden = true;
          row.classList.add("is-confirming");
          row.append(confirmBar);
          activeConfirm = closeConfirm;
          cancelRemove.focus?.();
        };
        return row;
      });
      list.append(section("Importadas (" + imported.length + ")", rows));
    }

    if (available.length) {
      const rows = available.map((app) => {
        const pick = Object.assign(el("input"), { type: "checkbox" });
        const note =
          app.branch === "develop"
            ? "Rama develop"
            : (app.branch ? "Rama " + app.branch : "Sin rama base") + " · Solo lectura";
        const name = githubRepo(app.repo);
        pick.onchange = () => {
          if (pick.checked) selected.add(app.key);
          else selected.delete(app.key);
          submit.disabled = !selected.size || selected.size > 50;
          feedback.textContent = selected.size > 50 ? "Seleccioná hasta 50 apps por vez." : "";
          submit.textContent = selected.size ? "Importar (" + selected.size + ")" : "Importar";
        };
        return el("label", "loop-app", pick, span("", name, el("small", "", note)));
      });
      list.append(section("Disponibles (" + available.length + ")", rows));
    }

    if (configured.length) {
      const rows = configured.map((app) => readonlyRow(app, "Configurada en el servidor"));
      list.append(section("Configuradas en el servidor (" + configured.length + ")", rows));
    }

    if (other.length) {
      const rows = other.map((app) => readonlyRow(app, unavailable[app.status] || "No disponible"));
      list.append(section("No disponibles (" + other.length + ")", rows));
    }

    if (!apps.length) {
      list.append(el("p", "muted", "No hay apps disponibles en Stitch."));
    }

    submit.onclick = async () => {
      if (submit.disabled) return;
      const body = new URLSearchParams({ confirm: "import:" + selected.size });
      for (const key of selected) body.append("pick", key);
      await submitCatalog(
        body,
        submit,
        "Importando…",
        "No se pudo confirmar la importación. Consultá el catálogo antes de reintentar.",
        () => {
          for (const app of apps) if (selected.has(app.key)) expanded.add(app.repo);
          if (location.hash === "#loops") {
            $("repo").value = "";
            if (!picks.size) reset();
            invalidate();
            loopNotice(
              selected.size === 1
                ? "App importada. Sincronizando…"
                : "Apps importadas. Sincronizando…",
              false,
              null,
              { sync: true },
            );
          }
        },
      );
    };
  }

  function submitForm(action, confirm, fields, label) {
    const form = el("form", "loop-form");
    const isCurrent = () => form.isConnected && $("detail").open;
    let modalState = "idle";
    let baseLabel = label;
    const setState = (next) => {
      modalState = next;
      form.dataset.state = next;
    };
    setState("idle");
    const cancel = button(
      "btn",
      "Cancelar",
      () => {
        if (saving) return;
        $("detail").close();
      },
      "Cancelar",
    );
    cancel.type = "button";
    const send = el("button", "btn primary", label);
    const recovery = button(
      "btn primary loop-recovery",
      "",
      () => {
        if (saving) return;
        $("detail").close();
        void refresh();
      },
      "",
    );
    recovery.type = "button";
    recovery.hidden = true;
    const feedback = el("p", "loop-error");
    feedback.setAttribute("role", "alert");
    const actions = div("dialog-actions flex", cancel, send, recovery);
    const footer = div("loop-modal-footer", feedback, actions);
    const rev = board.revision;
    form.setSubmitLabel = (next) => {
      baseLabel = next;
      if (modalState === "idle") send.textContent = next;
    };
    form.append(div("dialog-body", ...fields), footer);

    function enterRecovery(nextState, message, actionLabel) {
      setState(nextState);
      feedback.textContent = message;
      send.textContent = baseLabel;
      send.disabled = true;
      cancel.textContent = "Cerrar";
      cancel.setAttribute("aria-label", "Cerrar");
      cancel.disabled = false;
      recovery.textContent = actionLabel;
      recovery.setAttribute("aria-label", actionLabel);
      recovery.hidden = false;
      recovery.disabled = false;
      if (isCurrent()) recovery.focus?.({ preventScroll: true });
    }

    function enterStaleRecovery() {
      enterRecovery(
        "stale",
        "Cambió la selección o la configuración. Actualizá el panel antes de continuar.",
        "Actualizar panel",
      );
    }

    form.onsubmit = async (e) => {
      e.preventDefault();
      if (saving || modalState !== "idle" || !isCurrent()) return;
      const body = new URLSearchParams(new FormData(form));
      body.set("action", action);
      body.set("revision", rev);
      if (confirm !== null) body.set("confirm", confirm);
      saving = true;
      feedback.textContent = "";
      const guard = guardControls(form.querySelectorAll("button,select,input,textarea"));
      try {
        if (loading) {
          setState("waiting_sync");
          send.textContent = "Esperando sincronización…";
          await loading;
          if (!isCurrent()) {
            guard.release();
            setState("idle");
            send.textContent = baseLabel;
            return;
          }
          if (error || !board) {
            enterRecovery(
              "error",
              error ||
                "No se pudo sincronizar el panel. Comprobá el estado antes de volver a enviar.",
              "Comprobar estado",
            );
            return;
          }
          if (board.revision !== rev) {
            enterStaleRecovery();
            return;
          }
        }
        setState("submitting");
        send.textContent = "Enviando…";
        await postLoopMutation(body, {
          onStale() {
            enterStaleRecovery();
            if (!isCurrent()) loopNotice(feedback.textContent, true);
          },
          onSuccess(result) {
            picks.clear();
            if (isCurrent()) $("detail").close();
            if (action === "start") {
              tab = 1;
              tabExplicit = true;
              page = 0;
            }
            loopNotice(
              {
                queued: "Solicitud en cola. Se validará de nuevo antes de enviarla a Stitch.",
                saved: "Configuración de Loops guardada.",
                cancelled: "Se quitó la tarea de la cola local.",
                archived: "Tareas archivadas. Podés restaurarlas desde el historial.",
                restored: "Tareas restauradas en el historial.",
              }[result.result],
            );
          },
        });
      } catch {
        enterRecovery(
          "error",
          "Sin confirmación. Actualizá el panel para comprobar el resultado antes de volver a enviar.",
          "Comprobar estado",
        );
        if (!isCurrent()) loopNotice(feedback.textContent, true);
      } finally {
        saving = false;
      }
    };
    return form;
  }

  function confirm(rows) {
    const readOnlyMode = rows.length > 0 && rows.every(({ p }) => p.readOnly);
    const activeRows = readOnlyMode ? rows : rows.filter(({ p }) => !p.readOnly);
    if (!activeRows.length) return;
    function detailTitle() {
      const first = $("detail-content").children[0];
      return first?.id === "detail-title" ? first : $("detail-title") || null;
    }
    function choiceCard(rowData, { readOnly, onChange, onRemove } = {}) {
      const { p, options, selected } = rowData;
      const select = el("select");
      if (!readOnly) select.name = "pick";
      select.setAttribute("aria-label", "Solución para " + selected.problem);
      const summary = el("p", "loop-choice-summary");
      const meta = div("flex loop-choice-meta");
      const advice = div("loop-choice-advice");
      const links = div("flex loop-choice-links");
      for (const s of options) select.add(new Option(s.title, s.key));
      select.value = selected.key;
      const removeBtn = readOnly
        ? null
        : button(
            "text-link loop-choice-remove",
            "Quitar " + selected.problem,
            () => onRemove?.(),
            "Quitar",
          );
      if (removeBtn) removeBtn.type = "button";
      const header = div(
        "loop-choice-head flex",
        div(
          "loop-choice-title",
          span("muted", p.repo + " · " + description(p, selected)),
          el("strong", "", selected.problem),
        ),
        ...(removeBtn ? [removeBtn] : []),
      );
      const card = div("loop-choice", header, select, meta, summary, advice, links);
      select.onchange = () => {
        if (saving) return;
        const s = options[select.selectedIndex] || selected;
        summary.textContent = s.summary;
        advice.replaceChildren(recommendation(p, s));
        meta.replaceChildren(
          badge(risk[s.risk] || ["Riesgo sin evaluar", "muted"]),
          scopePill(s.size),
          span("muted", "Opción " + (select.selectedIndex + 1) + " de " + options.length),
        );
        const insightIds = s.insights || [];
        const goalId = s.goals?.[0];
        const stitchLinks = insightIds
          .map((insightId, idx) =>
            stitchInsightLink(
              p.repo,
              goalId,
              insightId,
              "text-link loop-choice-link",
              insightIds.length > 1
                ? "Ver sugerencia " + (idx + 1) + " en Stitch"
                : "Ver sugerencia en Stitch",
            ),
          )
          .filter(Boolean);
        links.hidden = !stitchLinks.length;
        links.replaceChildren(...stitchLinks);
        onChange?.(s);
      };
      select.onchange();
      return { card, removeBtn };
    }
    if (readOnlyMode) {
      const target = activeRows[0].p;
      const noticeCopy =
        target.baseBranch && target.baseBranch !== "develop"
          ? el(
              "p",
              "loop-readonly-note muted",
              "Este proyecto apunta a ",
              el("strong", "", target.baseBranch),
              ". Configurá ",
              el("strong", "", "develop"),
              " como rama base en Stitch para iniciar tareas.",
            )
          : el(
              "p",
              "loop-readonly-note muted",
              "Este proyecto está en modo solo lectura. Revisá la rama ",
              el("strong", "", "develop"),
              " en Stitch y el acceso a GitHub en Elegir repositorios para iniciar tareas.",
            );
      const cards = activeRows.map((rowData) => choiceCard(rowData, { readOnly: true }).card);
      const closeBtn = button("btn", "Cerrar", () => $("detail").close(), "Cerrar");
      closeBtn.type = "button";
      const footer = div("loop-modal-footer", div("dialog-actions flex", closeBtn));
      showDetail(
        "Detalle de solución",
        div("loop-form loop-readonly-modal", div("dialog-body", noticeCopy, ...cards), footer),
      );
      const heading = detailTitle();
      if (heading) {
        heading.className = "loop-readonly-heading flex";
        heading.append(span("badge muted loop-readonly-badge", "Solo lectura"));
      }
      return;
    }
    const ordered = [...activeRows].sort(
      (a, b) =>
        (riskOrder[a.selected.advice?.verdict] ?? 3) - (riskOrder[b.selected.advice?.verdict] ?? 3),
    );
    const confirmInput = Object.assign(el("input"), {
      type: "hidden",
      name: "confirm",
      value: String(ordered.length),
    });
    const warning = div("loop-warning flex");
    warning.setAttribute("role", "status");
    warning.hidden = true;
    const entries = [];
    let form;
    const modalTitle = (n) => (n === 1 ? "Iniciar tarea" : "Iniciar " + n + " tareas");

    function updateModal() {
      if (saving) return;
      const count = entries.length;
      if (!count) {
        $("detail").close();
        display();
        return;
      }
      const nextTitle = modalTitle(count);
      confirmInput.value = String(count);
      const heading = detailTitle();
      if (heading) heading.textContent = nextTitle;
      form?.setSubmitLabel?.(nextTitle);
      let rejectCount = 0;
      let reviewCount = 0;
      let staleCount = 0;
      for (const item of entries) {
        const v = item.current.advice?.verdict;
        if (v === "reject") rejectCount++;
        else if (v === "review") reviewCount++;
        else if (v === "stale") staleCount++;
      }
      warning.hidden = !rejectCount && !reviewCount && !staleCount;
      if (!warning.hidden) {
        const copy = el("p", "loop-warning-text", "Tu selección incluye ");
        if (rejectCount) {
          copy.append(
            el(
              "strong",
              "pink",
              rejectCount === 1
                ? "1 tarea marcada para Descartar"
                : rejectCount + " tareas marcadas para Descartar",
            ),
          );
        }
        if (rejectCount && reviewCount) copy.append(staleCount ? ", " : " y ");
        if (reviewCount) {
          copy.append(
            el(
              "strong",
              "orange",
              reviewCount === 1
                ? rejectCount
                  ? "1 para Revisar"
                  : "1 tarea marcada para Revisar"
                : rejectCount
                  ? reviewCount + " para Revisar"
                  : reviewCount + " tareas marcadas para Revisar",
            ),
          );
        }
        if (staleCount) {
          if (rejectCount || reviewCount) copy.append(" y ");
          copy.append(
            el(
              "strong",
              "orange",
              staleCount === 1 ? "1 tarea sin verificar" : staleCount + " tareas sin verificar",
            ),
          );
        }
        copy.append(".");
        const content = [div("loop-warning-body flex", icon("warning"), copy)];
        if (rejectCount) {
          const dropLabel = "Quitar Descartar (" + rejectCount + ")";
          const drop = button(
            "btn loop-warning-action",
            dropLabel,
            () => {
              removeEntries((item) => item.current.advice?.verdict === "reject");
            },
            dropLabel,
          );
          drop.type = "button";
          content.push(drop);
        }
        warning.replaceChildren(...content);
      } else {
        warning.replaceChildren();
      }
    }

    function removeEntries(predicate) {
      if (saving) return;
      let removed = false;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (!predicate(entries[i])) continue;
        const [item] = entries.splice(i, 1);
        picks.delete(item.pickKey);
        item.card.remove();
        removed = true;
      }
      if (!removed) return;
      updateModal();
      if (entries.length) {
        display();
        const nextFocus = entries[0].removeBtn || detailTitle();
        nextFocus?.focus?.({ preventScroll: true });
      }
    }

    const fields = [
      confirmInput,
      el(
        "p",
        "",
        "Stitch implementará cada solución y podrá abrir un PR hacia develop. Las tareas consumen cupo y esperarán en la cola si se alcanza el límite.",
      ),
      warning,
    ];
    for (const rowData of ordered) {
      const { selected } = rowData;
      const entry = {
        pickKey: rowData.t ? rowData.t.key : selected.key,
        current: selected,
        card: null,
        removeBtn: null,
      };
      const built = choiceCard(rowData, {
        readOnly: false,
        onChange: (s) => {
          entry.current = s;
          if (form) updateModal();
        },
        onRemove: () => removeEntries((item) => item === entry),
      });
      entry.card = built.card;
      entry.removeBtn = built.removeBtn;
      entries.push(entry);
      fields.push(built.card);
    }
    const title = modalTitle(entries.length);
    // The hidden confirmation field tracks removals in this form.
    form = submitForm("start", null, fields, title);
    showDetail(title, form);
    updateModal();
  }

  function taskDetail(p, t) {
    const cue = prCue(t);
    const body = [
      badge(state(t)),
      fields(
        ["Proyecto", p.repo],
        ["Loop", description(p, t)],
        ["Actualización", date(t.updated)],
        ...(cue ? [["Estado del PR", cue]] : []),
        t.state === "AWAITING_SOLUTION"
          ? ["Solución", t.advice.reason]
          : [
              "Pull request",
              t.pr ? link(p.repo, t.pr, "#" + t.pr, icon("external")) : "Sin PR asociado",
            ],
      ),
    ];
    if (t.pr) {
      const viewPR = button(
        "btn loop-detail-pr",
        "Ver detalle del PR #" + t.pr,
        () => void openPR(p, t),
        "Ver PR",
      );
      body.push(viewPR);
    }
    const outcome = typeof t.outcome === "string" ? t.outcome.trim() : "";
    if (outcome) {
      const failed = t.state === "FAILED";
      body.push(
        el(
          "section",
          "loop-task-outcome" + (failed ? " loop-task-outcome-error" : ""),
          el("h3", "loop-task-outcome-title", failed ? "Motivo del fallo" : "Resumen de Stitch"),
          el("p", "loop-task-outcome-text", outcome),
        ),
      );
    }
    if (t.problem && t.title !== t.problem) body.push(el("p", "", t.title));
    if (t.progress) body.push(el("p", "", t.progress));
    if (t.automatic) body.push(el("p", "", "Inicio automático · " + t.automatic));
    if (t.state === "PENDING") body.push(submitForm("cancel", t.id, [], "Quitar de la cola"));
    if (t.state === "UNKNOWN")
      body.push(
        el(
          "p",
          "",
          "Stitch todavía no confirmó la solicitud. Se reserva un turno y se comprueba su estado sin repetir el envío.",
        ),
      );
    if (t.state === "SKIPPED")
      body.push(el("p", "", "La solución cambió o dejó de estar disponible antes del envío."));
    if (t.state === "REFUSED")
      body.push(el("p", "", "Stitch rechazó el pedido. Revisá el acceso y el cupo en Stitch."));
    if (t.archiveKey) {
      const label = t.archived ? "Restaurar tarea" : "Archivar tarea";
      body.push(button("text-link related", label, () => clean([{ p, t }], t.archived), label));
    }
    const stitchLink = stitchInsightLink(
      p.repo,
      t.goals?.[0],
      t.insights?.[0],
      "text-link related",
      "Ver sugerencia en Stitch",
    );
    if (stitchLink) body.push(stitchLink);
    showDetail(t.problem || t.title, ...body);
  }

  function dismissalDetail(p, d) {
    const title = d.title || d.insight;
    const body = [
      badge(dismissalState(d)),
      fields(
        ["Proyecto", p.repo],
        ["Loop", description(p, d)],
        ["Fecha", date(d.created)],
        ["Motivo", d.reason],
      ),
    ];
    if (d.state === "UNKNOWN") {
      body.push(
        el(
          "p",
          "",
          "Stitch todavía no confirmó el descarte. Revisá la sugerencia en Stitch antes de tomar otra acción.",
        ),
      );
    }
    if (d.state === "REFUSED") {
      body.push(
        el("p", "", "Stitch rechazó el descarte automático. Revisá la sugerencia en Stitch."),
      );
    }
    if (d.state === "ACKNOWLEDGED") {
      body.push(
        el(
          "p",
          "",
          "El aviso de este descarte fue ocultado. El worker no volverá a intentarlo automáticamente.",
        ),
      );
    }
    const recovery = dismissalRecoveryButtons(p, d, { detail: true });
    if (recovery.length) {
      body.push(div("loop-dismissal-actions flex", ...recovery));
    }
    const stitchLink = stitchInsightLink(
      p.repo,
      d.goals?.[0],
      d.insight,
      "text-link related",
      "Ver sugerencia en Stitch",
    );
    if (stitchLink) body.push(stitchLink);
    showDetail(title, ...body);
  }

  function clean(rows, restore) {
    const action = restore ? "restore" : "archive";
    const title =
      (restore ? "Restaurar " : "Archivar ") +
      rows.length +
      (rows.length === 1 ? " tarea" : " tareas");
    const list = el("ul", "loop-preview");
    for (const { p, t } of rows) {
      const input = Object.assign(el("input"), {
        type: "hidden",
        name: "pick",
        value: t.archiveKey,
      });
      list.append(
        el(
          "li",
          "",
          input,
          t.title,
          span("muted", p.repo + (t.pr ? " · PR #" + t.pr : " · " + state(t)[0])),
        ),
      );
    }
    const hint = el(
      "p",
      "",
      restore
        ? "Estas tareas volverán al historial del panel."
        : "Se ocultarán del historial las tareas cerradas o canceladas y las finalizadas con PR cerrado o integrado. Podés restaurarlas. Stitch y GitHub conservarán sus datos.",
    );
    showDetail(title, submitForm(action, action + ":" + rows.length, [hint, list], title));
  }

  function selection({ preserveFocus = true } = {}) {
    const render = () => {
      const target = $("loop-selection");
      target.hidden = !picks.size;
      let hiddenCount = 0;
      for (const key of picks.keys()) if (!visibleKeys.has(key)) hiddenCount++;
      const start = "Iniciar selección (" + picks.size + ")";
      const clear = button(
        "text-link",
        "Limpiar selección",
        () => {
          picks.clear();
          display();
        },
        "Limpiar selección",
      );
      clear.dataset.focusKey = "loop-selection-clear";
      clear.dataset.focusFallback = "loop-selection-bulk,loop-search";
      const startBtn = button(
        "btn primary",
        start,
        () => confirm([...picks.values()]),
        icon("play"),
        start,
      );
      startBtn.disabled = !!error;
      startBtn.dataset.focusKey = "loop-selection-start";
      startBtn.dataset.focusFallback = "loop-selection-bulk,loop-search";
      const left = hiddenCount
        ? div(
            "loop-selection-meta flex",
            span(
              "loop-selection-summary",
              (picks.size === 1 ? "1 seleccionada" : picks.size + " seleccionadas") +
                " (" +
                (hiddenCount === 1 ? "1 oculta por filtro" : hiddenCount + " ocultas por filtro") +
                ")",
            ),
            clear,
          )
        : clear;
      target.replaceChildren(left, startBtn);
    };
    if (preserveFocus) withFocusPreserved($("loop-selection"), render);
    else render();
  }

  function row({ p, t, options, dismissed }) {
    const line = div("loop-row");
    const pending = !!options;
    const name = dismissed ? t.title || t.insight : t.problem || t.title;
    const rowId = dismissed
      ? "dismissal:" + p.repo + ":" + t.insight
      : t.key || p.repo + ":" + (t.id || t.title);
    const show = () =>
      pending
        ? confirm([{ p, options, selected: t }])
        : dismissed
          ? dismissalDetail(p, t)
          : taskDetail(p, t);
    const title = button("loop-name", name, show, name);
    title.dataset.focusKey = "loop-row:" + rowId;
    title.dataset.focusFallback = "loop-search";
    const readOnly = !!p.readOnly;
    if (pending) title.disabled = !p.ready || !!error;
    if (pending && !readOnly) {
      const pick = Object.assign(el("input"), {
        type: "checkbox",
        checked: picks.has(t.key) || (!!error && options.some((o) => picks.has(o.key))),
      });
      pick.setAttribute("aria-label", "Seleccionar " + name);
      pick.dataset.focusKey = "loop-pick:" + rowId;
      pick.dataset.focusFallback = "loop-row:" + rowId + ",loop-search";
      pick.disabled = title.disabled;
      pick.onchange = () => {
        if (pick.checked && picks.size >= 50) {
          pick.checked = false;
          return loopNotice("Seleccioná hasta 50 tareas por vez.", true);
        }
        if (pick.checked) picks.set(t.key, { p, options, selected: t });
        else picks.delete(t.key);
        if (picks.size) selection();
        else display();
      };
      line.append(pick);
      line.classList.add("can-pick");
    } else line.append(span("project-icon " + p.repo, icon(p.repo)));
    const meta = div("loop-meta flex", span("", p.repo), span("", description(p, t)));
    if (pending || dismissed || t.state === "AWAITING_SOLUTION") {
      const stitchLink = stitchInsightLink(
        p.repo,
        t.goals?.[0],
        dismissed ? t.insight : t.insights?.[0],
        "loop-stitch-link",
        "Ver en Stitch",
      );
      if (stitchLink) meta.append(stitchLink);
    } else if (t.readyForReview) {
      const cue = prCue(t);
      if (cue) meta.append(span("loop-pr-cue", cue));
    } else if (t.automatic) {
      meta.append(span("", "Inicio automático"));
    }
    const info = div("loop-copy", title, meta);
    if (t.progress) info.append(span("loop-solution", t.progress));
    if (pending) {
      info.append(
        span(
          "loop-solution",
          t.title,
          options.length > 1 ? " · " + options.length + " soluciones" : "",
        ),
      );
      if (!error) info.append(recommendation(p, t, true));
      const actionBtn = readOnly
        ? button("btn", "Ver detalle de " + name, show, "Ver detalle")
        : button("btn", "Iniciar " + name, show, icon("play"), "Iniciar");
      actionBtn.disabled = title.disabled;
      actionBtn.dataset.focusKey = (readOnly ? "loop-detail:" : "loop-start:") + rowId;
      actionBtn.dataset.focusFallback = "loop-row:" + rowId + ",loop-search";
      const badges = div(
        "loop-badges flex",
        scopePill(t.size),
        badge(risk[t.risk] || ["Sin evaluar", "muted"]),
      );
      line.append(info, badges, actionBtn);
    } else if (dismissed) {
      if (t.reason) info.append(span("loop-solution", t.reason));
      const more = button("quiet", "Detalles de " + name, show, icon("next"));
      more.dataset.focusKey = "loop-detail:" + rowId;
      more.dataset.focusFallback = "loop-row:" + rowId + ",loop-search";
      line.append(info, badge(dismissalState(t)), div("loop-result flex", time(t.created), more));
    } else {
      const more = button("quiet", "Detalles de " + name, show, icon("next"));
      more.dataset.focusKey = "loop-detail:" + rowId;
      more.dataset.focusFallback = "loop-row:" + rowId + ",loop-search";
      const prLink = t.pr ? link(p.repo, t.pr, "#" + t.pr, icon("external")) : null;
      if (prLink) {
        prLink.dataset.focusKey = "loop-pr:" + rowId;
        prLink.dataset.focusFallback = "loop-row:" + rowId + ",loop-search";
      }
      const actions = [];
      if (t.readyForReview && t.pr) {
        line.classList.add("is-review");
        const viewPR = button(
          "btn loop-pr-btn",
          "Ver detalle del PR #" + t.pr,
          () => void openPR(p, t),
          "Ver PR",
        );
        viewPR.dataset.focusKey = "loop-pr-detail:" + rowId;
        viewPR.dataset.focusFallback = "loop-row:" + rowId + ",loop-search";
        actions.push(viewPR);
      }
      actions.push(prLink || time(t.updated), more);
      line.append(info, badge(state(t)), div("loop-result flex", ...actions));
    }
    return line;
  }

  function choose(key) {
    loop = key;
    page = 0;
    display();
  }

  function advisorHelp() {
    showDetail(
      "Asesor de tareas",
      el(
        "p",
        "",
        "El asesor compara cada solución con las tareas del proyecto y los PRs de Stitch hacia la rama base del proyecto (develop por defecto). Los modelos deciden qué iniciar y descartar. Podés pausar el proyecto desde Configuración.",
      ),
      el(
        "p",
        "",
        "Sugerida · No se detectó trabajo en curso para ese objetivo ni coincidencias de título. El riesgo es bajo o medio.",
      ),
      el("p", "", loopReview.selectionHelp),
      el(
        "p",
        "",
        "Descartar · El título coincide con trabajo en curso o integrado. El worker informa el descarte a Stitch cuando se descartan todas las alternativas.",
      ),
      el(
        "p",
        "",
        "Sin verificar · Faltan datos actualizados de Stitch o GitHub para comparar la solución con el historial.",
      ),
      el(
        "p",
        "",
        "Solo lectura · El proyecto no usa develop como rama base en Stitch o el registro no habilita escritura en GitHub (revisá el acceso en Elegir repositorios). Podés revisar las soluciones y coincidencias de PRs en su rama base, pero no iniciar tareas.",
      ),
      el(
        "p",
        "",
        "Cada sugerencia se cuenta una vez. Podés comparar las alternativas al confirmar o desde Ver detalle en proyectos de solo lectura. Las que figuran sin solución se pueden iniciar cuando Stitch publique una opción disponible.",
      ),
    );
  }

  function filterAdvice(items) {
    const filters = div("loop-filters flex");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "Filtrar por recomendación");
    const present = new Set(items.map(({ p, t }) => adviceVerdict(p, t)));
    for (const key of [
      "",
      ...order.filter(
        (k) => !["stale", "readonly", "waiting"].includes(k) || present.has(k) || verdict === k,
      ),
    ]) {
      const [label, color] = key ? verdicts[key] : ["Todas", "purple"];
      const name = key === "suggest" ? "Sugeridas" : label;
      const count = key
        ? items.filter(({ p, t }) => adviceVerdict(p, t) === key).length
        : items.length;
      const b = button(
        color,
        name + " (" + count + ")",
        () => {
          verdict = key;
          page = 0;
          display();
        },
        name,
        el("strong", "", count),
      );
      b.setAttribute("aria-pressed", String(key === verdict));
      b.dataset.focusKey = "loop-verdict:" + (key || "all");
      b.dataset.focusFallback = "loop-verdict:all,loop-search";
      filters.append(b);
    }
    const help = button(
      "loop-help flex",
      "Cómo funciona el asesor de tareas",
      advisorHelp,
      "Asesor de tareas",
      icon("info"),
    );
    help.dataset.focusKey = "loop-advisor-help";
    help.dataset.focusFallback = "loop-tab:0,loop-search";
    $("loop-advisor").replaceChildren(help, filters);
    return verdict ? items.filter(({ p, t }) => adviceVerdict(p, t) === verdict) : items;
  }

  function catalog(projects, counts) {
    const select = $("loop-select");
    const nav = $("loop-groups");
    const all = "Todos los loops";
    $("loop-metric").textContent = counts.label;
    const entry = (key, nameNode, caption, tooltip) => {
      const b = button("loop-option flex", "", () => choose(key), nameNode, caption);
      b.setAttribute("aria-pressed", String(key === loop));
      if (tooltip) b.title = tooltip;
      b.dataset.focusKey = "loop-group:" + (key || "all");
      b.dataset.focusFallback = "loop-group:all";
      return b;
    };
    select.replaceChildren(new Option(all + " (" + counts.total + ")", ""));
    nav.replaceChildren(div("loop-groups-pin", entry("", span("", all), span("", counts.total))));
    for (const p of projects) {
      const projectCount = counts.byProject?.get(p.repo) || 0;
      const blockedCount = p.goals.filter((g) => g.blocked).length;
      const group = el("details", "loop-group" + (projectCount === 0 ? " is-empty" : ""));
      const opt = Object.assign(el("optgroup"), {
        label: p.repo + (p.readOnly ? " · Solo lectura" : "") + " (" + projectCount + ")",
      });
      const key = p.repo;
      const active = p.goals.some((g) => loop === p.repo + "/" + g.id);
      const header = el(
        "summary",
        "",
        span("project-icon " + p.repo, icon(p.repo)),
        Object.assign(span("loop-group-name", p.repo), { title: p.repo }),
        ...(p.readOnly ? [span("badge muted loop-readonly-pill", "Solo lectura")] : []),
        ...(blockedCount
          ? [
              span(
                "loop-group-blocked",
                blockedCount + (blockedCount === 1 ? " bloqueado" : " bloqueados"),
              ),
            ]
          : []),
        span("loop-group-count", projectCount),
        icon("down"),
      );
      header.dataset.focusKey = "loop-project:" + p.repo;
      header.dataset.focusFallback = "loop-group:all";
      group.append(header);
      group.open = active || projects.length === 1 || expanded.has(key);
      group.ontoggle = () => {
        if (group.isConnected && projects.length > 1) {
          if (group.open) expanded.add(key);
          else expanded.delete(key);
        }
      };
      for (const g of p.goals) {
        const loopKey = p.repo + "/" + g.id;
        const count = counts.byLoop.get(loopKey) || 0;
        const health = goalHealthInfo(g.health);
        const labelNode = health
          ? span(
              "loop-option-label",
              g.title,
              span("loop-goal-health is-" + health.tone, " · " + health.label),
            )
          : span("loop-option-label", g.title);
        const captionNode = g.blocked
          ? span(
              "loop-option-end flex",
              span("loop-goal-blocked", "Bloqueado"),
              span("muted", count),
            )
          : span("muted", count);
        const tooltipParts = [];
        if (health) tooltipParts.push("Salud: " + health.label + " (" + g.health + "/3)");
        if (g.blocked) tooltipParts.push("Bloqueado: Stitch solicita información.");
        group.append(entry(loopKey, labelNode, captionNode, tooltipParts.join(" · ")));
        const selectLabel =
          g.title + (health ? " · " + health.label : "") + (g.blocked ? " · Bloqueado" : "");
        opt.append(new Option(selectLabel + " (" + count + ")", loopKey));
      }
      if (!p.goals.length)
        group.append(span("muted", p.error || (p.paused ? "En pausa" : "Sin loops")));
      nav.append(group);
      select.append(opt);
    }
    select.value = loop;
  }

  const expanded = new Set();
  function display() {
    if (location.hash !== "#loops") return;
    withFocusPreserved($("loop-panel"), () => {
      $("loop-import").hidden = !data.canImportLoops;
      $("loop-settings").disabled = !data.projectSettings?.length && (!board || !!error);
      applyRefreshCooldown();
      $("stamp").textContent = "Consultando Stitch…";
      if (!data.loopRepos.length || (!board && error)) {
        $("stamp").textContent = "Actualizar";
        if (!board && error && data.loopRepos.length) {
          const retry = button(
            "btn",
            "Reintentar",
            () => void refresh(),
            icon("refresh"),
            "Reintentar",
          );
          retry.dataset.focusKey = "loop-retry";
          retry.dataset.focusFallback = "loop-tab:0,loop-search,refresh";
          return status(error, div("empty-actions flex", retry));
        }
        return status(error || "No hay una conexión a Stitch configurada.");
      }
      if (!board) {
        status("Cargando los loops…");
        void load().then((changed) => {
          if (changed !== false) display();
        });
        return;
      }
      const projects = board.projects.filter(selectedRepo);
      if (loop) {
        const hasLoop = projects.some((p) =>
          (p.goals || []).some((g) => p.repo + "/" + g.id === loop),
        );
        if (!hasLoop) {
          const loopProject = projects.find(
            (p) => loop === p.repo || loop.startsWith(p.repo + "/"),
          );
          if (!loopProject || loopProject.at > 0) {
            loop = "";
            page = 0;
            loopNotice(
              "El filtro de loop anterior ya no existe. Mostrando todos los loops.",
              "info",
            );
          }
        }
      }
      const activeProjects = projects.filter((p) => !p.paused);
      const pausedCount = projects.length - activeProjects.length;
      const hasGithubMeta = activeProjects.some(
        (p) => p.githubAt !== undefined || p.githubStale !== undefined || p.githubError,
      );
      const githubIssue = (p) => !p.paused && !!(p.githubStale || p.githubError);
      const at = activeProjects.length ? Math.min(...activeProjects.map((p) => p.at)) : 0;
      const stale = !!at && Date.now() - at > 6 * 60_000;
      let stamp = !projects.length
        ? "Loops desactivados"
        : !activeProjects.length
          ? "Loops en pausa"
          : syncPoll
            ? syncPoll.githubOnly
              ? "Sincronizando GitHub…"
              : "Sincronizando Stitch…"
            : at
              ? (stale || error || activeProjects.some((p) => p.error)
                  ? "Última sincronización de Stitch "
                  : "Stitch actualizado ") + ago(at)
              : "Esperando sincronización";
      if (activeProjects.length && hasGithubMeta) {
        const githubAt = Math.min(...activeProjects.map((p) => p.githubAt || 0));
        const githubNote = activeProjects.some((p) => p.githubError)
          ? "GitHub con error"
          : activeProjects.some((p) => p.githubStale)
            ? githubAt
              ? "GitHub desactualizado (" + ago(githubAt) + ")"
              : "GitHub sin sincronizar"
            : githubAt
              ? "GitHub actualizado " + ago(githubAt)
              : "";
        if (githubNote) stamp += " · " + githubNote;
      }
      if (activeProjects.length && pausedCount) {
        stamp += " · " + pausedCount + " en pausa";
      }
      $("stamp").textContent = stamp;
      $("refresh").classList.toggle(
        "stale-sync",
        stale || !!error || activeProjects.some((p) => p.error || githubIssue(p)),
      );
      const queued = board.projects.reduce(
        (n, p) => n + p.tasks.filter((t) => t.state === "PENDING").length,
        0,
      );
      data.loopCapacity = {
        ...data.loopCapacity,
        automation: board.automation,
        credit: board.credit,
        limit: board.limit,
        revision: board.revision,
        active: board.active,
        pending: queued,
      };
      const automated = projects.filter((p) => board.automation?.[p.repo]?.enabled).length;
      const readOnlyCount = projects.filter((p) => p.readOnly).length;
      $("loop-capacity").textContent =
        board.active +
        " en curso · Límite " +
        board.limit +
        " · " +
        queued +
        " en cola local" +
        (projects.length === 1
          ? projects[0].readOnly
            ? " · Solo lectura"
            : automated
              ? " · Inicio automático"
              : " · Esperando configuración"
          : " · Inicio automático en " +
            automated +
            " proyectos" +
            (readOnlyCount ? " · " + readOnlyCount + " en solo lectura" : ""));
      $("loop-capacity").title =
        "En proyectos con integración automática, las tareas en curso o pendientes y los PRs abiertos de Loop a develop cuentan para la próxima integración. Las correcciones verificadas reutilizan la rama original.";
      const globalAlerts = [];
      const urgentGoalAlerts = [];
      const projectAlerts = [];
      const staleProjects = [];
      const goalStatuses = [];
      if (board.credit)
        $("loop-capacity").textContent +=
          " · API de modelos " + board.credit.used + "/" + board.credit.limit + " en 24 h";
      if (error) globalAlerts.push(el("p", "", error));
      if (board.credit?.remaining === 0) {
        const credit = board.credit;
        const warning = el(
          "p",
          "",
          (credit.limit ? "Cupo de API directa agotado." : "Cupo de API directa en cero.") +
            (credit.nextAt
              ? " Próxima consulta a partir de " + date(credit.nextAt).replace(/\.$/, "") + "."
              : "") +
            loopReview.stages,
        );
        globalAlerts.push(warning);
      }
      if (board[loopReview.retryField] > Date.now())
        globalAlerts.push(el("p", "", loopReview.quota + date(board[loopReview.retryField]) + "."));
      if (board.stitchRetryAt > Date.now())
        globalAlerts.push(
          el("p", "", "Stitch limitó los pedidos hasta " + date(board.stitchRetryAt) + "."),
        );

      if (board.githubRetryAt > Date.now())
        globalAlerts.push(
          el(
            "p",
            "",
            "GitHub limitó las consultas de revisión hasta " +
              date(board.githubRetryAt) +
              ". Stitch sigue sincronizando.",
          ),
        );
      const readOnlyProjects = [];
      for (const p of projects) {
        if (p.paused) {
          projectAlerts.push(el("p", "", p.repo + " · En pausa"));
          continue;
        }
        for (const g of p.goals) {
          const tone = goalProgressTone(g);
          const message = goalProgressText(g, tone);
          const urgent = g.blocked || tone === "blocked" || tone === "error";
          if (urgent) {
            const alertTone = g.blocked || tone === "blocked" ? "blocked" : "error";
            const copy = span(
              "loop-alert-copy flex",
              icon("warning"),
              span("", p.repo + " · " + g.title + " · " + message),
            );
            const row = el("p", "loop-alert-goal loop-alert-" + alertTone + " flex", copy);
            const stitchLink = stitchGoalLink(p.repo, g.id, "loop-stitch-link", "Ver en Stitch");
            if (stitchLink) row.append(stitchLink);
            urgentGoalAlerts.push(row);
          } else if (
            message &&
            (loop === p.repo + "/" + g.id || (!loop && projects.length === 1))
          ) {
            const statusTone = tone === "healthy" ? "healthy" : "info";
            const copy = span(
              "loop-alert-copy flex",
              icon(statusTone === "healthy" ? "check" : "clock"),
              span("", p.repo + " · " + g.title + " · " + message),
            );
            goalStatuses.push(el("p", "loop-alert-goal loop-alert-" + statusTone + " flex", copy));
          }
        }
        const stitchStale = !p.error && Boolean(p.at && Date.now() - p.at > 6 * 60_000);
        if (p.error) projectAlerts.push(el("p", "", p.repo + " · " + p.error));
        if (p.readOnly) readOnlyProjects.push(p);
        const githubStale = !p.githubError && Boolean(p.githubStale);
        if (p.githubError) {
          const detail =
            p.githubError !== "Error de sincronización" ? " (" + p.githubError + ")" : "";
          projectAlerts.push(el("p", "", p.repo + " · Error de sincronización de GitHub" + detail));
        }
        if (stitchStale || githubStale) {
          staleProjects.push({
            repo: p.repo,
            stitchAt: stitchStale ? p.at : 0,
            githubStale,
            githubAt: githubStale ? p.githubAt || 0 : 0,
          });
        }
        for (const d of p.dismissalErrors || []) {
          const copy = span(
            "loop-alert-copy flex",
            icon("warning"),
            span("", p.repo + " · " + (d.title || d.insight) + " · " + d.error),
          );
          const actions = span("loop-alert-actions flex", ...dismissalRecoveryButtons(p, d));
          const stitchLink = stitchInsightLink(
            p.repo,
            d.goals?.[0],
            d.insight,
            "loop-stitch-link",
            "Ver en Stitch",
          );
          if (stitchLink) actions.append(stitchLink);
          const alert = el("p", "loop-alert-dismissal flex", copy, actions);
          projectAlerts.push(alert);
        }
      }
      if (readOnlyProjects.length) {
        const names = readOnlyProjects.map((p) => p.repo).join(", ");
        const branchNote =
          readOnlyProjects.length === 1 && readOnlyProjects[0].baseBranch
            ? " · rama " + readOnlyProjects[0].baseBranch
            : "";
        projectAlerts.push(
          el(
            "p",
            "loop-alert-readonly",
            "Solo lectura (" +
              names +
              branchNote +
              "). Revisá la rama develop en Stitch y el acceso a GitHub en Elegir repositorios para iniciar tareas.",
          ),
        );
      }
      staleRefreshBtn = null;
      staleRefreshLabel = null;
      let staleSummary = null;
      if (staleProjects.length) {
        const refreshLabel = span("", syncing ? "Actualizando…" : "Actualizar");
        const refreshBtn = button(
          "loop-alert-stale-refresh flex",
          syncing ? "Actualizando loops" : "Actualizar loops",
          () => {
            if (syncing || cooldownSeconds() > 0) return;
            void refresh({ manual: true });
          },
          icon("refresh"),
          refreshLabel,
        );
        refreshBtn.type = "button";
        refreshBtn.dataset.focusKey = "loop-stale-refresh";
        refreshBtn.dataset.focusFallback =
          staleProjects.length > 1
            ? "loop-stale-toggle,loop-tab:0,loop-search"
            : "loop-tab:0,loop-search";
        staleRefreshBtn = refreshBtn;
        staleRefreshLabel = refreshLabel;
        if (staleProjects.length === 1) {
          const entry = staleProjects[0];
          const singleParts = [];
          if (entry.stitchAt) {
            singleParts.push("Stitch desactualizado (" + ago(entry.stitchAt) + ")");
          }
          if (entry.githubStale) {
            singleParts.push(
              entry.githubAt
                ? "GitHub desactualizado (" + ago(entry.githubAt) + ")"
                : "GitHub sin sincronizar",
            );
          }
          staleSummary = div(
            "loop-alert-stale loop-alert-stale-single flex",
            span(
              "loop-alert-copy flex",
              icon("warning"),
              span("", entry.repo + " · " + singleParts.join(" · ")),
            ),
            refreshBtn,
          );
        } else {
          const summaryParts = [];
          const stitchTimes = staleProjects.map((s) => s.stitchAt).filter((ts) => ts > 0);
          if (stitchTimes.length) {
            summaryParts.push("Stitch " + ago(Math.min(...stitchTimes)));
          }
          const githubEntries = staleProjects.filter((s) => s.githubStale);
          if (githubEntries.length) {
            const oldestGithub = Math.min(...githubEntries.map((s) => s.githubAt || 0));
            summaryParts.push(
              oldestGithub ? "GitHub " + ago(oldestGithub) : "GitHub sin sincronizar",
            );
          }
          const summaryText =
            "Sincronización desactualizada en " +
            staleProjects.length +
            " proyectos · " +
            summaryParts.join(" · ");
          const toggleLabel = span("", staleExpanded ? "Ocultar detalle" : "Ver detalle");
          const summary = el(
            "summary",
            "loop-alert-stale-summary flex",
            span("loop-alert-copy flex", icon("warning"), span("", summaryText)),
            span("loop-alert-stale-toggle flex", toggleLabel, icon("down")),
          );
          summary.dataset.focusKey = "loop-stale-toggle";
          summary.dataset.focusFallback = "loop-stale-refresh,loop-tab:0,loop-search";
          const breakdown = el(
            "ul",
            "loop-alert-stale-list",
            ...staleProjects.map((entry) => {
              const ages = [];
              if (entry.stitchAt) ages.push("Stitch " + ago(entry.stitchAt));
              if (entry.githubStale) {
                ages.push(
                  entry.githubAt ? "GitHub " + ago(entry.githubAt) : "GitHub sin sincronizar",
                );
              }
              return el(
                "li",
                "flex",
                span("loop-alert-stale-repo", entry.repo),
                span("loop-alert-stale-age", ages.join(" · ")),
              );
            }),
          );
          const details = el("details", "loop-alert-stale-details", summary, breakdown);
          details.open = staleExpanded;
          details.ontoggle = () => {
            if (details.isConnected) {
              staleExpanded = details.open;
              toggleLabel.replaceChildren(details.open ? "Ocultar detalle" : "Ver detalle");
            }
          };
          staleSummary = div("loop-alert-stale", details, refreshBtn);
        }
      }
      $("loop-alerts").replaceChildren(
        ...globalAlerts,
        ...urgentGoalAlerts,
        ...projectAlerts,
        ...(staleSummary ? [staleSummary] : []),
        ...goalStatuses,
      );
      syncRefreshControls();
      const groups = new Map();
      const lists = tabs.map(() => []);
      const archived = [];
      const dismissed = [];
      const pendingAll = new Set();
      const pendingByLoop = new Map();
      const bucketTotals = metrics.map(() => 0);
      const bucketByLoop = metrics.map(() => new Map());
      const bucketByProject = metrics.map(() => new Map());
      const matchesLoop = (p, x) => !loop || goals(p, x).some((g) => p.repo + "/" + g.id === loop);
      for (const p of projects) {
        const projectPending = new Set();
        const waiting = (p.waiting ?? []).map((i) => ({
          ...i,
          insights: [i.id],
          state: "AWAITING_SOLUTION",
          advice: {
            verdict: "waiting",
            reason: "Todavía no hay una solución disponible en Stitch.",
          },
        }));
        for (const s of [...p.solutions, ...waiting]) {
          const id = p.repo + "/" + s.insights.join("/");
          pendingAll.add(id);
          projectPending.add(id);
          for (const g of goals(p, s)) {
            const loopKey = p.repo + "/" + g.id;
            if (!pendingByLoop.has(loopKey)) pendingByLoop.set(loopKey, new Set());
            pendingByLoop.get(loopKey).add(id);
          }
          if (s.state === "AWAITING_SOLUTION") {
            if (matchesLoop(p, s)) lists[0].push({ p, t: s });
            continue;
          }
          if (!groups.has(id)) groups.set(id, { p, options: [] });
          groups.get(id).options.push(s);
        }
        bucketByProject[0].set(p.repo, projectPending.size);
        for (const t of p.tasks) {
          const bucket = t.archived ? 4 : t.readyForReview ? 2 : terminal(t) ? 3 : 1;
          bucketTotals[bucket]++;
          bucketByProject[bucket].set(p.repo, (bucketByProject[bucket].get(p.repo) || 0) + 1);
          for (const g of goals(p, t)) {
            const loopKey = p.repo + "/" + g.id;
            bucketByLoop[bucket].set(loopKey, (bucketByLoop[bucket].get(loopKey) || 0) + 1);
          }
          if (matchesLoop(p, t)) (t.archived ? archived : lists[bucket]).push({ p, t });
        }
        for (const d of p.dismissals || []) {
          bucketTotals[5]++;
          bucketByProject[5].set(p.repo, (bucketByProject[5].get(p.repo) || 0) + 1);
          for (const g of goals(p, d)) {
            const loopKey = p.repo + "/" + g.id;
            bucketByLoop[5].set(loopKey, (bucketByLoop[5].get(loopKey) || 0) + 1);
          }
          if (matchesLoop(p, d)) dismissed.push({ p, t: d, dismissed: true });
        }
      }
      bucketTotals[0] = pendingAll.size;
      for (const [loopKey, ids] of pendingByLoop) bucketByLoop[0].set(loopKey, ids.size);
      const allPendingGroups = [];
      for (const group of groups.values()) {
        group.options.sort(
          (a, b) =>
            (b.automatic ? 1 : 0) - (a.automatic ? 1 : 0) ||
            adviceOrder(group.p, a, group.p, b) ||
            (a.rank ?? 999) - (b.rank ?? 999),
        );
        group.t = group.options[0];
        allPendingGroups.push(group);
        if (group.options.some((s) => matchesLoop(group.p, s))) lists[0].push(group);
      }
      if (!error) {
        for (const k of picks.keys()) {
          const group = allPendingGroups.find((x) => x.t.key === k && x.p.ready && !x.p.readOnly);
          if (!group || group.t.advice.verdict !== picks.get(k).selected.advice.verdict)
            picks.delete(k);
          else picks.set(k, { ...group, selected: group.t });
        }
      }
      const pending = projects.some((p) => !p.at && !p.error && !p.paused);
      schedulePoll();
      if (tab === undefined && !pending) {
        const first = lists.findIndex((list) => list.length);
        tab = first < 0 ? 3 : first;
      }
      const index = tab ?? 0;
      const isArchived = index === 3 && historyView === "archived";
      const isDismissed = index === 3 && historyView === "dismissed";
      const activeBucket = isArchived ? 4 : isDismissed ? 5 : index;
      catalog(projects, {
        label: metrics[activeBucket],
        total: bucketTotals[activeBucket],
        byLoop: bucketByLoop[activeBucket],
        byProject: bucketByProject[activeBucket],
      });
      $("loop-tabs").replaceChildren(
        ...tabs.map((name, i) => {
          const b = button(
            "",
            "",
            () => {
              tab = i;
              tabExplicit = true;
              page = 0;
              verdict = "";
              historyView = "tasks";
              picks.clear();
              display();
            },
            name,
            span("", lists[i].length),
          );
          b.setAttribute("aria-pressed", String(index === i));
          b.dataset.focusKey = "loop-tab:" + i;
          b.dataset.focusFallback = "loop-tab:0";
          return b;
        }),
      );
      const rawQuery = $("loop-search").value;
      $("loop-search-clear").hidden = !rawQuery;
      const query = rawQuery.trim().toLowerCase();
      const sourceList = isArchived ? archived : isDismissed ? dismissed : lists[index];
      const matches = sourceList.filter(
        ({ p, t, options, dismissed: isDismissal }) =>
          !query ||
          [
            p.repo,
            description(p, t),
            t.problem,
            t.title,
            ...(isDismissal
              ? [t.insight, t.reason, dismissalState(t)[0]]
              : [
                  t.pr && "#" + t.pr,
                  ...(!error && t.advice
                    ? [
                        verdicts[adviceVerdict(p, t)]?.[0],
                        t.advice.reason,
                        t.advice.pr && "#" + t.advice.pr,
                      ]
                    : []),
                  ...(options
                    ? options.flatMap((s) => [s.title, scopeInfo(s.size)[0]])
                    : [state(t)[0], prCue(t)]),
                ]),
          ]
            .join(" ")
            .toLowerCase()
            .includes(query),
      );
      reviewSyncBtn = null;
      const reviewBanner = $("loop-review-banner");
      if (reviewBanner) {
        const staleRepos = activeProjects.filter((p) => p.githubStale || p.githubError);
        const showBanner = index === 2 && staleRepos.length > 0;
        reviewBanner.hidden = !showBanner;
        if (showBanner) {
          const allErrors = staleRepos.every((p) => p.githubError);
          const knownStamps = staleRepos.map((p) => p.githubAt || 0).filter((ts) => ts > 0);
          const oldest = knownStamps.length ? Math.min(...knownStamps) : 0;
          const prefix = allErrors
            ? "Error al sincronizar GitHub"
            : oldest
              ? "GitHub desactualizado " + ago(oldest)
              : "GitHub sin sincronizar";
          const syncBtn = button(
            "text-link loop-review-sync",
            syncing ? "Sincronizando…" : "Sincronizar ahora",
            () => {
              if (syncing || cooldownSeconds() > 0) return;
              void refresh({ manual: true });
            },
            syncing ? "Sincronizando…" : "Sincronizar ahora",
          );
          syncBtn.type = "button";
          syncBtn.dataset.focusKey = "loop-review-sync";
          syncBtn.dataset.focusFallback = "loop-tab:2,loop-search";
          reviewBanner.replaceChildren(
            div(
              "loop-review-banner-copy flex",
              icon("warning"),
              span("", prefix + " · Mostrando el último estado conocido de los PRs."),
            ),
            syncBtn,
          );
          reviewSyncBtn = syncBtn;
          syncRefreshControls();
        } else {
          reviewBanner.replaceChildren();
        }
      }
      $("loop-advisor").hidden = index !== 0 || !lists[0].length || !!error;
      const items = $("loop-advisor").hidden ? matches : filterAdvice(matches);
      items.sort(
        (a, b) =>
          (index === 0 && adviceOrder(a.p, a.t, b.p, b.t)) ||
          (b.t.updated ?? b.t.created ?? 0) - (a.t.updated ?? a.t.created ?? 0),
      );
      const history = $("loop-history");
      history.hidden = index !== 3;
      if (index === 3) {
        const toggle = isArchived ? "Volver al historial" : "Archivadas (" + archived.length + ")";
        const toggleBtn = button(
          "text-link",
          toggle,
          () => {
            historyView = isArchived ? "tasks" : "archived";
            page = 0;
            display();
          },
          toggle,
        );
        toggleBtn.dataset.focusKey = "loop-history-toggle";
        toggleBtn.dataset.focusFallback = "loop-tab:3";
        const dismissedLabel = isDismissed
          ? "Volver al historial"
          : "Descartadas (" + dismissed.length + ")";
        const dismissedBtn = button(
          "text-link",
          dismissedLabel,
          () => {
            historyView = isDismissed ? "tasks" : "dismissed";
            page = 0;
            display();
          },
          dismissedLabel,
        );
        dismissedBtn.dataset.focusKey = "loop-history-dismissed";
        dismissedBtn.dataset.focusFallback = "loop-tab:3";
        const views = div("loop-history-views flex", toggleBtn, dismissedBtn);
        if (isDismissed) {
          history.replaceChildren(views);
        } else {
          const eligible = items.filter((x) => x.t.archiveKey).slice(0, 50);
          const action = (isArchived ? "Restaurar" : "Archivar") + " (" + eligible.length + ")";
          const act = button("text-link", action, () => clean(eligible, isArchived), action);
          act.disabled = !eligible.length || !!error;
          act.dataset.focusKey = "loop-history-action";
          act.dataset.focusFallback = "loop-history-toggle,loop-tab:3";
          history.replaceChildren(views, act);
        }
      }
      visibleKeys = new Set(items.map((x) => x.t.key));
      selection({ preserveFocus: false });
      const selectable = items.filter((r) => r.p.ready && !r.p.readOnly && r.options && !error);
      if (!picks.size && selectable.length > 1) {
        const suggested = selectable.filter((r) => r.t.advice.verdict === "suggest");
        let batch = selectable.slice(0, 50);
        let label = selectable.length > 50 ? "Seleccionar 50" : "Seleccionar todas";
        if (!verdict && suggested.length < selectable.length) {
          batch = suggested.slice(0, 50);
          label = "Seleccionar sugeridas (" + batch.length + ")";
        }
        if (batch.length) {
          const bulkBtn = button(
            "text-link",
            label,
            () => {
              for (const entry of batch) picks.set(entry.t.key, { ...entry, selected: entry.t });
              display();
            },
            label,
          );
          bulkBtn.dataset.focusKey = "loop-selection-bulk";
          bulkBtn.dataset.focusFallback = "loop-selection-start,loop-search";
          $("loop-selection").hidden = false;
          $("loop-selection").replaceChildren(span("", "Una solución por sugerencia"), bulkBtn);
        }
      }
      const pages = Math.max(1, Math.ceil(items.length / size));
      page = Math.min(page, pages - 1);
      if (typeof syncUrl === "function") syncUrl();
      $("loop-count").textContent =
        items.length +
        (index === 0 || isDismissed
          ? items.length === 1
            ? " sugerencia"
            : " sugerencias"
          : index === 2
            ? items.length === 1
              ? " PR"
              : " PRs"
            : items.length === 1
              ? " tarea"
              : " tareas");
      $("loop-page").textContent = page + 1 + " de " + pages;
      $("loop-prev").disabled = page === 0;
      $("loop-next").disabled = page + 1 >= pages;
      if (!projects.length)
        return status("Este proyecto no tiene un espacio de trabajo de Stitch configurado.");
      if (!items.length) {
        const actions = [];
        if (!pending && query) {
          const clearSearch = button(
            "text-link",
            "Limpiar búsqueda",
            () => $("loop-search-clear").click(),
            "Limpiar búsqueda",
          );
          clearSearch.dataset.focusKey = "loop-clear-search";
          clearSearch.dataset.focusFallback = "loop-search";
          actions.push(clearSearch);
        }
        if (!pending && index === 0 && verdict) {
          const clearVerdict = button(
            "text-link",
            "Mostrar todas las recomendaciones",
            () => {
              verdict = "";
              page = 0;
              display();
            },
            "Mostrar todas",
          );
          clearVerdict.dataset.focusKey = "loop-clear-verdict";
          clearVerdict.dataset.focusFallback = "loop-verdict:all,loop-search";
          actions.push(clearVerdict);
        }
        return status(
          pending
            ? "Sincronizando los proyectos…"
            : query && !(index === 0 && verdict)
              ? "No hay resultados para esta búsqueda."
              : query || (index === 0 && verdict)
                ? "No hay resultados para estos filtros."
                : isArchived
                  ? "No hay tareas archivadas."
                  : isDismissed
                    ? "No hay sugerencias descartadas."
                    : [
                        "No hay sugerencias pendientes.",
                        "No hay tareas en curso.",
                        "No hay PRs por revisar.",
                        "Todavía no hay tareas finalizadas.",
                      ][index],
          ...(actions.length ? [div("empty-actions flex", ...actions)] : []),
        );
      }
      $("loop-list").replaceChildren(...items.slice(page * size, page * size + size).map(row));
    });
  }
  $("loop-select").onchange = (e) => choose(e.target.value);
  $("loop-search").oninput = () => {
    page = 0;
    display();
  };
  $("loop-search-clear").onclick = () => {
    $("loop-search").value = "";
    page = 0;
    display();
    $("loop-search").focus();
  };
  function activeSettingsRepo() {
    if (location.hash === "#loops" && loop) {
      const match = (board?.projects || []).find(
        (p) => loop === p.repo || loop.startsWith(p.repo + "/"),
      );
      if (match) return match.repo;
    }
    return $("repo").value;
  }
  $("loop-settings").onclick = () =>
    healthDetail({
      tab: data.projectSettings?.length ? "projects" : "limits",
      repo: activeSettingsRepo(),
    });
  $("loop-import").onclick = importApps;
  $("loop-prev").onclick = () => {
    page--;
    display();
  };
  $("loop-next").onclick = () => {
    page++;
    display();
  };
  return {
    display,
    load,
    sync,
    reset,
    invalidate,
    serializeUrl,
    hydrateUrl,
    polling: () => pollScheduled || Boolean(loading),
  };
}

globalThis.createLoopPanel = createLoopPanel;
