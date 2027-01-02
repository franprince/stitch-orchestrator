{
  const clock = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const activityStages = {
    awaiting: "En revisión",
    checking: "Verificando CI",
    merging: "Integrando en develop",
    closing: "Cerrando PRs",
    queued: "En cola",
    creating: "Creando PR",
    monitoring: "Verificando despliegue",
    ...reviewStages,
    ACTIVE: "Tarea de Loop",
    ACCEPTED: "Aceptada",
    PENDING: "Pendiente",
    QUEUED: "En cola",
    BLOCKED: "Bloqueada",
    AWAITING_USER_INPUT: "Necesita respuesta",
    UNKNOWN: "Sin confirmar",
    AWAITING_SOLUTION: "Sin solución",
  };

  // A planner turn, a task and a PR are different units. Only the planner
  // accounts for shared turns. Older workers expose active batches instead.
  function groupActivity(snapshot, inventory) {
    const {
      now,
      worker,
      limit,
      usage,
      running,
      batches,
      loops,
      pc,
      releases,
      reservations = [],
      held = [],
      checks = [],
      dependencies,
    } = snapshot;
    const age = (at) => {
      const s = Math.max(0, Math.floor((now - new Date(at).getTime()) / 1000));
      if (s >= 86400) return Math.floor(s / 86400) + (s < 172800 ? " día" : " días");
      if (s >= 3600) return Math.floor(s / 3600) + " h";
      return s < 60 ? s + " s" : Math.floor(s / 60) + " min";
    };
    const state = {
      active: worker.updated
        ? "Último ciclo hace " + age(worker.updated)
        : "Sin ciclos completados",
      stale: "Sin ciclo reciente",
      paused: "Pausa global",
      unconfigured: "Sin configurar",
    }[worker.state];
    const turns = new Map(inventory.turns?.map((t) => [t.repo, t]));
    const progress = new Map(inventory.batchProgress?.map((p) => [p.repo, p]));
    const repos = inventory.prRepos ?? inventory.repos ?? [...turns.keys()];
    const projects = new Map(repos.map((repo) => [repo, []]));
    const operations = [];
    const reserved = new Set(usage?.reserved);
    const workItems = [...(usage?.active ?? []), ...(usage?.background ?? [])];
    // Older planners combined tasks and a possible PR review in one row.
    const used = usage
      ? usage.background
        ? usage.active.length
        : usage.active.filter((w) => w.reviewPR || (!w.tasks && w.stage !== "Selección de tarea"))
            .length
      : new Set(batches.filter((b) => !b.paused).map((b) => b.repo)).size;
    const numbers = (b) =>
      b.prs.map((n) => "#" + n).join(", ") + (b.pr && !b.prs.includes(b.pr) ? " → #" + b.pr : "");
    const status = (t) => activityStages[t.state] || stages[t.state]?.[0] || t.state;
    const paused = (repo) =>
      worker.state === "paused" ||
      inventory.stopped?.includes("*") ||
      inventory.stopped?.includes(repo);

    function add(item, title, detail, timing = "", waiting = false, symbol = "pulse") {
      const pause = worker.state === "paused" || (item.paused ?? paused(item.repo));
      const warning = pause ? "En pausa" : item.stale ? "Sin actualizar" : "";
      const operation = {
        at: item.updated || item.started || item.at || 0,
        repo: item.repo,
        title: warning || title,
        detail: warning ? [title, detail].filter(Boolean).join(" · ") : detail,
        timing,
        kind: warning || waiting ? "wait" : "running",
        symbol: pause ? "pause" : warning || waiting ? "clock" : symbol,
      };
      operations.push(operation);
      projects.get(item.repo)?.push(operation);
    }

    for (const b of batches) {
      if (reserved.has(b.repo)) continue;
      const turn = turns.get(b.repo);
      const known =
        inventory.turnBatches?.[turn?.batchId] ??
        inventory.projectMap?.items?.find((item) => item.id === turn?.batchId) ??
        inventory.batchResults?.items?.find((item) => item.id === turn?.batchId);
      // The project map is updated less often. Never carry a title, reviewer
      // or integration number across a batch handoff.
      const match =
        known &&
        known.repo === b.repo &&
        known.started === b.started &&
        known.items.length === b.prs.length &&
        known.items.every((item, i) => item.pr === b.prs[i]);
      const batch = match ? known : null;
      const reviewer = b.state === "awaiting" && batch && modelName(batch);
      const title =
        b.state === "checking" && batch?.pr
          ? "Verificando CI del PR #" + batch.pr
          : reviewer
            ? "En revisión · " + reviewer
            : status(b);
      const detail =
        b.prs.length === 1
          ? ["PR " + numbers(b), batch?.items[0]?.title].filter(Boolean).join(" · ")
          : "PRs " + numbers(b);
      add(b, title, detail, "Hace " + age(b.started));
    }
    for (const t of loops) {
      const waiting = t.state !== "ACTIVE" && !reviewInProgress(t.state);
      const stale =
        t.stale ||
        (t.state === "ACTIVE" && workItems.some((w) => w.repo === t.repo && w.tasks && w.stale));
      add(
        { ...t, stale },
        status(t),
        t.title,
        t.updated ? "Hace " + age(t.updated) : "",
        waiting,
        "loops",
      );
    }
    for (const r of releases)
      add(
        r,
        r.state === "merging" ? "Integrando en main" : status(r),
        "Release " + r.version,
        "Hace " + age(r.started),
        r.state === "queued",
        "rocket",
      );
    for (const b of inventory.loopIntegrations ?? []) {
      // A historical integration can remain in the minute snapshot after a handoff.
      if (usage && !usage.active.some((w) => w.repo === b.repo && w.pr === b.pr)) continue;
      add(b, b.detail, "Loop · " + numbers(b), b.pc ? "CI en PC" : "", b.pc && !usage, "merge");
    }
    for (const d of dependencies)
      add(
        d,
        "Dependabot · " + (dependabotStates[d.status]?.[0] ?? d.status),
        "PR #" + d.pr,
        "Hace " + age(d.updated),
        ["waiting", "blocked", "unresolved"].includes(d.status),
      );
    for (const work of workItems) {
      if (work.reviewPR) add({ repo: work.repo }, reviewActivityTitle, "PR #" + work.reviewPR);
      // Avoid repeating activity already reported by the individual workflow.
      if (
        (!work.tasks && batches.some((b) => b.repo === work.repo)) ||
        (work.tasks && loops.some((t) => t.repo === work.repo && t.state === "ACTIVE")) ||
        (work.stage === "Publicación" && releases.some((r) => r.repo === work.repo)) ||
        (work.stage === "Dependabot" && dependencies.some((d) => d.repo === work.repo)) ||
        (work.pr &&
          inventory.loopIntegrations?.some((b) => b.repo === work.repo && b.pr === work.pr))
      )
        continue;
      add(work, work.stage, work.pr ? "PR #" + work.pr : "Actividad del proyecto");
    }
    for (const c of checks)
      for (const job of c.jobs.length ? c.jobs : [c])
        add(
          c,
          job.state === "running" ? "Ejecutando " + job.name : "En espera · " + job.name,
          [job.runner, c.branch, "Post-merge"].filter(Boolean).join(" · "),
          "",
          job.state !== "running",
        );
    for (const t of running) {
      const parts = t.description.split(" · ");
      const repo = parts.length > 1 && projects.has(parts[0]) ? parts.shift() : "";
      add({ repo, paused: false }, parts.join(" · "), "Worker", "Hace " + age(t.at));
    }
    for (const repo of reserved)
      add({ repo }, "Turno reservado", "Falta confirmar la ejecución.", "", true);
    for (const c of pc)
      add(
        c,
        "Esperando CI en PC",
        (c.pr ? "PR #" + c.pr + " · " : "") + "Reserva el proyecto",
        "Hasta " + clock.format(c.until) + " ART",
        true,
      );
    for (const b of reservations) {
      const p = progress.get(b.repo);
      const reason = p && (!p.blockerPR || b.prs.includes(p.blockerPR)) ? p.reason : status(b);
      add(b, "Proyecto reservado", numbers(b) + " · " + reason, "", true);
    }
    for (const h of held) add(h, "Espera del PR #" + h.pr, h.reason, "Sin reservar proyecto", true);

    for (const [repo, items] of projects) {
      items.sort((a, b) => Number(a.kind === "wait") - Number(b.kind === "wait"));
      const turn = turns.get(repo);
      const p = progress.get(repo);
      const counts = inventory.processingCounts?.[repo];
      const eligible = p?.eligible ?? turn?.eligible ?? counts?.eligible;
      const reason = p?.blockerPR
        ? "#" + p.blockerPR + " · " + p.reason
        : p?.reason || turn?.reason;
      const changed =
        turn?.status === "active" || turn?.status === "pc" || (turn?.batchId && !reason);
      const pending = (title, detail, kind = "wait") => {
        items.push({ repo, title, detail, kind, symbol: kind === "idle" ? "pause" : "clock" });
      };
      if (items.length) {
        if (
          reason &&
          !changed &&
          !reserved.has(repo) &&
          !items.some((item) => item.detail.includes(reason))
        )
          pending("Próximo paso", reason);
      } else if (paused(repo)) pending("En pausa", "La automatización está en pausa.");
      else if (changed)
        pending("Actualizando", "La actividad cambió desde la última sincronización.");
      else if (reason)
        pending(p?.blocked || turn?.status === "blocked" ? "Bloqueado" : "En espera", reason);
      else if (counts?.active) {
        const pr = inventory.rows?.find(
          (r) => r.repo === repo && !r.integration && r.processing?.status === "active",
        );
        pending(
          "Seguimiento de PR",
          pr?.processing?.reason
            ? "#" + pr.num + " · " + pr.processing.reason
            : counts.active + (counts.active === 1 ? " PR en curso" : " PRs en curso"),
        );
      } else if (eligible)
        pending(
          "Pendiente de evaluación",
          eligible + (eligible === 1 ? " PR elegible" : " PRs elegibles"),
        );
      else if (counts?.manual || counts?.blocked)
        pending(
          "Revisar PRs",
          [
            counts.manual && counts.manual + (counts.manual === 1 ? " manual" : " manuales"),
            counts.blocked &&
              counts.blocked + (counts.blocked === 1 ? " bloqueado" : " bloqueados"),
          ]
            .filter(Boolean)
            .join(" · "),
        );
      else if (eligible == null) pending("Sin datos", "Falta sincronizar el proyecto.");
      else pending("Sin actividad", "Sin PRs elegibles", "idle");
    }
    return { projects, operations, state, capacity: { used, limit, reserved: reserved.size } };
  }

  function activityLine(item) {
    const title = el("strong", "flex", icon(item.symbol), item.title);
    const desc = span("live-description", item.detail);
    const node = span(
      "live-line " + item.kind,
      title,
      desc,
      ...(item.timing ? [span("live-time", item.timing)] : []),
    );
    if (node.dataset) {
      node.dataset.symbol = item.symbol;
      node.dataset.title = item.title;
    }
    return node;
  }

  function updateActivityLine(node, item) {
    const nextClass = "live-line " + item.kind;
    if (node.className !== nextClass) node.className = nextClass;
    const title = node.querySelector?.("strong");
    if (title && (node.dataset?.symbol !== item.symbol || node.dataset?.title !== item.title)) {
      title.replaceChildren(icon(item.symbol), item.title);
      if (node.dataset) {
        node.dataset.symbol = item.symbol;
        node.dataset.title = item.title;
      }
    }
    const desc = node.querySelector?.(".live-description");
    if (desc && desc.textContent !== item.detail) desc.textContent = item.detail;
    const timeEl = node.querySelector?.(".live-time");
    if (item.timing) {
      if (timeEl) {
        if (timeEl.textContent !== item.timing) timeEl.textContent = item.timing;
      } else {
        node.append?.(span("live-time", item.timing));
      }
    } else if (timeEl) {
      timeEl.remove?.();
    }
  }

  function activityEntries(items) {
    const seen = new Map();
    return items.map((item) => {
      const base = [item.repo, item.title, item.detail].join("|");
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const key = count ? base + "#" + count : base;
      return {
        key,
        create: () => activityLine(item),
        update: (node) => updateActivityLine(node, item),
      };
    });
  }

  function reconcileKeyed(container, entries) {
    if (typeof container.insertBefore !== "function") {
      container.replaceChildren(...entries.map((entry) => entry.create()));
      return;
    }
    for (const child of Array.from(container.childNodes ?? [])) {
      if (child.nodeType !== 1) child.remove?.();
    }
    const nextKeys = new Set(entries.map((entry) => entry.key));
    const existing = new Map();
    for (const child of Array.from(container.children ?? [])) {
      const key = child.dataset?.liveKey;
      if (key && nextKeys.has(key) && !existing.has(key)) existing.set(key, child);
      else child.remove?.();
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      let node = existing.get(entry.key);
      if (node) {
        existing.delete(entry.key);
        entry.update(node);
      } else {
        node = entry.create();
        if (node.dataset) node.dataset.liveKey = entry.key;
      }
      const current = container.children[i] ?? null;
      if (current !== node) container.insertBefore(node, current);
    }
  }

  const workerStateMessages = {
    active: "Actividad en vivo: worker activo.",
    stale: "Actividad en vivo: sin ciclo reciente.",
    paused: "Actividad en vivo: pausa global.",
    offline: "Actividad en vivo: sin conexión con el worker.",
    unconfigured: "Actividad en vivo: sin configurar.",
  };

  const liveCollapseKey = "stitch-live-collapsed";
  let last;
  let activityEtag = null;
  let offline = false;
  let pending = null;
  let lastWorkerState = null;
  let renderedEventKeys = new Set();

  function readCollapsedPreference() {
    try {
      const stored =
        typeof localStorage !== "undefined" ? localStorage.getItem(liveCollapseKey) : null;
      if (stored === "1") return true;
      if (stored === "0") return false;
    } catch {}
    return (
      typeof window !== "undefined" && Boolean(window.matchMedia?.("(max-width: 690px)")?.matches)
    );
  }

  let collapsed = readCollapsedPreference();

  function applyCollapsedState() {
    const card = $("live-work");
    const body = $("live-body");
    const summary = $("live-summary");
    const toggle = $("live-toggle");
    const label = $("live-toggle-label");
    card?.setAttribute?.("data-collapsed", String(collapsed));
    if (body) body.hidden = collapsed;
    if (summary) summary.hidden = !collapsed;
    if (toggle) {
      toggle.setAttribute?.("aria-expanded", String(!collapsed));
      const text = collapsed ? "Mostrar detalle" : "Ocultar detalle";
      if (label) label.textContent = text;
      else toggle.textContent = text;
    }
  }

  const liveToggle = $("live-toggle");
  if (liveToggle) {
    liveToggle.onclick = () => {
      collapsed = !collapsed;
      try {
        if (typeof localStorage !== "undefined")
          localStorage.setItem(liveCollapseKey, collapsed ? "1" : "0");
      } catch {}
      applyCollapsedState();
    };
  }
  applyCollapsedState();

  function eventKey(e) {
    return String(e.at) + "|" + e.description;
  }

  function announceWorkerState(state) {
    const previous = lastWorkerState;
    lastWorkerState = state;
    if (previous === null && state === "active") return;
    if (previous === state) return;
    const region = $("notice-status");
    const message = workerStateMessages[state];
    if (region && message) region.textContent = message;
  }

  const render = (activity) => {
    const reading = last ? clock.format(last.now) + " ART" : "";
    const status = $("live-status");
    const brief = $("live-brief");
    const summary = $("live-summary");
    const state = offline ? "offline" : last.worker.state;
    for (const id of ["live-work", "live-compact"]) $(id).setAttribute("data-state", state);
    applyCollapsedState();
    announceWorkerState(state);
    if (offline) {
      const offlineText = "Sin conexión" + (reading ? " · Última lectura " + reading : "");
      status.title = status.textContent = brief.textContent = offlineText;
      if (summary) summary.textContent = offlineText;
      if (!last) {
        activityBoard.workspace?.renderActivity([]);
        for (const { primary, more } of activityBoard.rows.values())
          primary.textContent = more.textContent = "Actividad no disponible";
        return;
      }
    }
    const { projects, operations, capacity, state: label } = activity ?? groupActivity(last, data);
    const running = operations.filter((item) => item.kind === "running").length;
    const waiting = operations.filter((item) => item.kind === "wait").length;
    if (!offline) {
      status.textContent = label;
      status.title = "Lectura de las " + reading + " · Se consulta cada 5 segundos";
      const briefParts = [
        "Global",
        running + (running === 1 ? " operación" : " operaciones") + " en curso",
      ];
      if (waiting) briefParts.push(waiting + " en espera");
      if (capacity.limit != null) briefParts.push(capacity.used + "/" + capacity.limit + " turnos");
      briefParts.push(label);
      brief.textContent = briefParts.join(" · ");
      if (summary) {
        const summaryParts = [running + " en curso"];
        if (waiting) summaryParts.push(waiting + " en espera");
        if (capacity.limit != null)
          summaryParts.push(capacity.used + "/" + capacity.limit + " turnos");
        summaryParts.push(label);
        summary.textContent = summaryParts.join(" · ");
      }
    }
    updateLog(operations);
    activityBoard.workspace?.renderActivity(operations, capacity);
    if (overview()) {
      renderCapacity(capacity);
      for (const [repo, { primary, more }] of activityBoard.rows) {
        const [first, ...others] = projects.get(repo) ?? [];
        if (!first) continue;
        const primaryEntries = activityEntries([first]);
        if (others.length) {
          const extraText = others.length + " más";
          primaryEntries.push({
            key: "__extra__",
            create: () => span("live-extra", extraText),
            update: (node) => {
              if (node.textContent !== extraText) node.textContent = extraText;
            },
          });
        }
        reconcileKeyed(primary, primaryEntries);
        // Expanded rows show the full reading in their own scroll area.
        reconcileKeyed(more, activityEntries([first, ...others]));
      }
      const general = operations.filter((op) => !projects.has(op.repo));
      // Global operations already appear in Registro. An inline count keeps
      // transient operations from inserting rows ahead of the project list.
      const count = $("worker-operations");
      count.textContent = general.length ? String(general.length) : "";
      count.title = general.map((op) => op.title).join(" · ");
      count.setAttribute(
        "aria-label",
        general.length + (general.length === 1 ? " operación general" : " operaciones generales"),
      );
      count.hidden = !general.length || !!$("repo").value;
    }
  };
  activityBoard.refresh = () => {
    if (last || offline) render();
  };

  function syncLogPausedBanner(scrolled) {
    const banner = $("live-log-paused");
    if (!banner) return;
    banner.hidden = !scrolled;
    if (!scrolled) return;
    const buffered = (last?.events ?? []).filter((e) => !renderedEventKeys.has(eventKey(e))).length;
    const label = $("live-log-paused-text");
    const text = buffered
      ? "Pausado · " + buffered + (buffered === 1 ? " evento nuevo" : " eventos nuevos")
      : "Pausado";
    if (label && label.textContent !== text) label.textContent = text;
  }

  // Keep the log live at the top, but leave the reader's position intact
  // while they inspect older events.
  function updateLog(operations) {
    const log = $("live-log");
    if (!log?.isConnected || !$("detail").open) return;
    const stamp = clock.format(last.now) + " ART";
    const body = log.closest(".dialog-body");
    const scrolled = (body?.scrollTop ?? 0) > 0;
    if (!scrolled) log.dataset.stamp = stamp;
    $("log-summary").textContent =
      (offline ? "Sin conexión · " : "") + "Todos los proyectos · " + log.dataset.stamp;
    syncLogPausedBanner(scrolled);
    if (scrolled) return;
    renderedEventKeys = new Set((last.events ?? []).map(eventKey));
    const events = last.events.map((e) => {
      const parts = e.description.split(" · ");
      const tag = parts.length > 1 ? parts.shift() : "Evento";
      return div(
        "live-event",
        span("live-time", clock.format(e.at)),
        span(tag === "Error" ? "pink" : tag === "Fin" ? "green" : "blue", tag),
        span("", parts.join(" · ")),
      );
    });
    log.replaceChildren(
      el("h3", "", "Operaciones y esperas"),
      div(
        "live-records",
        ...(operations.length
          ? operations.map((op) =>
              div("live-record", el("strong", "", op.repo || "General"), activityLine(op)),
            )
          : ["Sin operaciones registradas."]),
      ),
      el("h3", "", "Últimos eventos"),
      div(
        "live-records",
        ...(events.length ? events : ["Sin eventos desde el inicio del worker."]),
      ),
    );
  }
  let logScrollBody = null;
  function detachLogScroll() {
    logScrollBody?.removeEventListener?.("scroll", handleLogScroll);
    logScrollBody = null;
  }
  function handleLogScroll() {
    const log = $("live-log");
    const body = logScrollBody;
    if (!log?.isConnected || !body || !$("detail")?.open) {
      detachLogScroll();
      return;
    }
    const scrolled = body.scrollTop > 0;
    syncLogPausedBanner(scrolled);
    if (!scrolled && last) updateLog(groupActivity(last, data).operations);
  }
  $("detail")?.addEventListener?.("close", detachLogScroll);

  for (const trigger of document.querySelectorAll("[data-log]"))
    trigger.onclick = () => {
      const summary = div("log-summary", offline ? "Sin conexión al worker." : "Conectando…");
      summary.id = "log-summary";
      const pausedText = span("live-log-paused-text", "Pausado");
      pausedText.id = "live-log-paused-text";
      const resume = el("button", "text-link", "Ir al inicio");
      resume.id = "live-log-resume";
      resume.type = "button";
      const pausedBanner = div("live-log-paused flex", pausedText, resume);
      pausedBanner.id = "live-log-paused";
      pausedBanner.hidden = true;
      const log = div("");
      log.id = "live-log";
      showDetail("Registro del worker", summary, pausedBanner, log);
      const body = log.closest?.(".dialog-body");
      resume.onclick = () => {
        if (body) body.scrollTop = 0;
        pausedBanner.hidden = true;
        if (last) updateLog(groupActivity(last, data).operations);
      };
      if (logScrollBody !== body) {
        detachLogScroll();
        if (body) {
          logScrollBody = body;
          body.addEventListener?.("scroll", handleLogScroll);
        }
      }
      if (last) updateLog(groupActivity(last, data).operations);
    };

  function publishActivity() {
    activityBoard.last = last ?? null;
    activityBoard.offline = offline;
    if (!offline && last) activityBoard.at = last.now || Date.now();
    if (activityBoard.listeners) {
      for (const listener of activityBoard.listeners) listener(activityBoard);
    }
  }

  async function pollActivity() {
    if (document.hidden) return;
    if (pending) return pending;
    const run = (async () => {
      let activity;
      try {
        const init =
          activityEtag && last
            ? { signal: AbortSignal.timeout(10000), headers: { "If-None-Match": activityEtag } }
            : { signal: AbortSignal.timeout(10000) };
        const response = await fetchDashboard("/dashboard/activity", init);
        if (!response) return;
        if (response.status === 304 && last) {
          const nextEtag = response.headers?.get?.("etag");
          if (nextEtag) activityEtag = nextEtag;
          last = { ...last, now: Date.now() };
          activity = groupActivity(last, data);
          offline = false;
        } else {
          if (!response.ok) throw Error();
          const nextEtag = response.headers?.get?.("etag");
          const snapshot = await response.json();
          activityEtag = nextEtag || null;
          activity = groupActivity(snapshot, data);
          last = snapshot;
          offline = false;
        }
      } catch {
        offline = true;
      } finally {
        pending = null;
      }
      publishActivity();
      render(activity);
    })();
    pending = run;
    return run;
  }
  activityBoard.poll = pollActivity;
  void pollActivity();
  setInterval(pollActivity, 5000);
  document.addEventListener("visibilitychange", pollActivity);
}
