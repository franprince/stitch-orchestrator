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
        inventory.currentBatches?.find((item) => item.id === turn?.batchId);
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
    return span(
      "live-line " + item.kind,
      el("strong", "flex", icon(item.symbol), item.title),
      span("live-description", item.detail),
      ...(item.timing ? [span("live-time", item.timing)] : []),
    );
  }

  let last;
  let offline = false;
  let pending = false;
  const render = (activity) => {
    const reading = last ? clock.format(last.now) + " ART" : "";
    const status = $("live-status");
    const brief = $("live-brief");
    const state = offline ? "offline" : last.worker.state;
    for (const id of ["live-work", "live-compact"]) $(id).setAttribute("data-state", state);
    if (offline) {
      status.title =
        status.textContent =
        brief.textContent =
          "Sin conexión" + (reading ? " · Última lectura " + reading : "");
      if (!last) {
        for (const { primary, more } of activityBoard.rows.values())
          primary.textContent = more.textContent = "Actividad no disponible";
        return;
      }
    }
    const { projects, operations, capacity, state: label } = activity ?? groupActivity(last, data);
    const running = operations.filter((item) => item.kind === "running").length;
    if (!offline) {
      status.textContent = label;
      status.title = "Lectura de las " + reading + " · Se consulta cada 5 segundos";
      brief.textContent =
        "Global · " +
        running +
        (running === 1 ? " operación" : " operaciones") +
        " en curso · " +
        label;
    }
    updateLog(operations);
    if (overview()) {
      renderCapacity(capacity);
      for (const [repo, { primary, more }] of activityBoard.rows) {
        const [first, ...others] = projects.get(repo) ?? [];
        if (!first) continue;
        primary.replaceChildren(
          activityLine(first),
          ...(others.length ? [span("live-extra", others.length + " más")] : []),
        );
        // Expanded rows show the full reading in their own scroll area.
        more.replaceChildren(activityLine(first), ...others.map(activityLine));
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

  // Keep the log live at the top, but leave the reader's position intact
  // while they inspect older events.
  function updateLog(operations) {
    const log = $("live-log");
    if (!log?.isConnected || !$("detail").open) return;
    const stamp = clock.format(last.now) + " ART";
    const scrolled = log.closest(".dialog-body").scrollTop > 0;
    if (!scrolled) log.dataset.stamp = stamp;
    $("log-summary").textContent =
      (offline ? "Sin conexión · " : "") + "Todos los proyectos · " + log.dataset.stamp;
    if (scrolled) return;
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
  for (const trigger of document.querySelectorAll("[data-log]"))
    trigger.onclick = () => {
      const summary = div("log-summary", offline ? "Sin conexión al worker." : "Conectando…");
      summary.id = "log-summary";
      const log = div("");
      log.id = "live-log";
      showDetail("Registro del worker", summary, log);
      if (last) updateLog(groupActivity(last, data).operations);
    };

  async function pollActivity() {
    if (pending || document.hidden) return;
    pending = true;
    let activity;
    try {
      const response = await fetchDashboard("/dashboard/activity", {
        signal: AbortSignal.timeout(10000),
      });
      if (!response?.ok) throw Error();
      const snapshot = await response.json();
      activity = groupActivity(snapshot, data);
      last = snapshot;
      offline = false;
    } catch {
      offline = true;
    } finally {
      pending = false;
    }
    render(activity);
  }
  void pollActivity();
  setInterval(pollActivity, 5000);
  document.addEventListener("visibilitychange", pollActivity);
}
