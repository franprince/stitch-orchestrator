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
    CLAUDE_REVIEW: "Revisa Claude",
    CODEX_REVIEW: "Revisa Codex",
    CODEX_QUEUED: "Cola de Codex",
    ACTIVE: "En ejecución",
    ACCEPTED: "Aceptada",
    PENDING: "Pendiente",
    QUEUED: "En cola",
    BLOCKED: "Bloqueada",
    AWAITING_USER_INPUT: "Necesita respuesta",
    UNKNOWN: "Sin confirmar",
    AWAITING_SOLUTION: "Sin solución",
  };
  let pending = false;
  let last = "";
  const views = [...document.querySelectorAll("#live-views button")];
  const select = (id) => {
    for (const btn of views) {
      const name = btn.getAttribute("aria-controls");
      btn.setAttribute("aria-pressed", String(name === id));
      $(name).hidden = name !== id;
    }
    $("live-summary").hidden =
      id === "live-projects" || !$("live-summary").firstElementChild.textContent;
  };
  for (const btn of views) btn.onclick = () => select(btn.getAttribute("aria-controls"));
  $("live-summary").onclick = () => {
    select("live-projects");
    $("live-projects").focus({ preventScroll: true });
  };
  $("live-expand").onclick = () => {
    const expanded = $("live-work").classList.toggle("expanded");
    $("live-expand").setAttribute("aria-expanded", String(expanded));
    $("live-expand").textContent = expanded ? "Reducir" : "Ampliar";
  };
  function renderActivity({
    running,
    usage,
    events,
    now,
    worker,
    limit,
    batches,
    loops,
    pc,
    releases,
    reservations,
    held = [],
    checks,
    dependencies,
  }) {
    const age = (at) => {
      const seconds = Math.max(0, Math.floor((now - new Date(at).getTime()) / 1000));
      if (seconds >= 86400)
        return Math.floor(seconds / 86400) + " d " + Math.floor((seconds % 86400) / 3600) + " h";
      if (seconds >= 3600)
        return Math.floor(seconds / 3600) + " h " + Math.floor((seconds % 3600) / 60) + " min";
      return seconds < 60 ? seconds + " s" : Math.floor(seconds / 60) + " min";
    };
    const used =
      usage?.active.reduce((n, p) => n + (p.reviewPR ? 2 : 1), 0) ??
      batches.filter((b) => !b.paused).length;
    const state = {
      active: "Último ciclo hace " + age(worker.updated),
      stale: "Sin ciclo reciente",
      paused: "Pausa global",
      unconfigured: "Sin configurar",
    }[worker.state];
    last = clock.format(now) + " ART";
    $("live-work").setAttribute("data-state", worker.state);
    $("live-status").textContent = state;
    $("live-status").title = "Actualizado a las " + last;
    $("live-slots").textContent = used + "/" + limit + " turnos";
    const jobs = [],
      waits = [],
      projects = [];
    const rows = new Map((data.batchProgress ?? []).map((p) => [p.repo, p]));
    const turns = new Map((data.turns ?? []).map((t) => [t.repo, t]));
    // Use the unfiltered overview inventory. A turn describes shared
    // capacity and is optional, just like a reservation or a CI run.
    const inventory = new Set(data.prRepos ?? data.repos ?? turns.keys());
    const integrations = data.loopIntegrations ?? [];
    const numbers = (b) =>
      b.prs.map((n) => "#" + n).join(", ") + (b.pr && !b.prs.includes(b.pr) ? " → #" + b.pr : "");
    const status = (t) =>
      t.paused
        ? "En pausa"
        : t.stale
          ? "Sin sincronizar"
          : activityStages[t.state] || stages[t.state]?.[0] || t.state;
    function row(type, repo, description, detail, tone = "blue") {
      return div(
        "live-job",
        span("live-kind " + tone, type),
        el("strong", "", repo),
        span("live-description", description),
        span("live-detail", detail),
      );
    }
    const add = (item, waiting, ...columns) =>
      (item.paused || item.stale || waiting ? waits : jobs).push(row(...columns));
    for (const b of batches)
      add(
        b,
        false,
        "Lote",
        b.repo,
        numbers(b) + " · " + status(b),
        "Inicio hace " + age(b.started),
        "green",
      );
    for (const t of loops) {
      const waiting = !["ACTIVE", "CLAUDE_REVIEW", "CODEX_REVIEW"].includes(t.state);
      add(
        t,
        waiting,
        "Loop",
        t.repo,
        t.title,
        status(t) + (t.updated ? " · Act. hace " + age(t.updated) : ""),
        "purple",
      );
    }
    for (const b of integrations)
      add(
        b,
        b.pc,
        "Loop",
        b.repo,
        numbers(b) + " · " + b.detail,
        b.pc ? "CI en PC" : "Integración",
        "purple",
      );
    for (const r of releases)
      add(
        r,
        r.state === "queued",
        "Release",
        r.repo,
        r.version + " · " + (r.state === "merging" && !r.paused ? "Integrando en main" : status(r)),
        "Inicio hace " + age(r.started),
        "green",
      );
    for (const c of checks) {
      for (const job of c.jobs.length ? c.jobs : [c])
        add(
          c,
          job.state !== "running",
          "CI",
          c.repo,
          c.branch + " · " + (job.runner ? job.runner + " · " : "") + job.name,
          c.stale ? "Sin sincronizar" : job.state === "running" ? "Ejecutando" : "En cola",
        );
    }
    for (const d of dependencies)
      add(
        d,
        ["waiting", "blocked", "unresolved"].includes(d.status),
        "Dependabot",
        d.repo,
        "#" + d.pr + " · " + (dependabotStates[d.status]?.[0] ?? d.status),
        d.paused ? "En pausa" : "Actualizado hace " + age(d.updated),
      );
    for (const t of running) {
      const parts = t.description.split(" · ");
      const repo = parts.length > 1 && inventory.has(parts[0]) ? parts.shift() : "General";
      jobs.push(row("Worker", repo, parts.join(" · "), "Hace " + age(t.at), "muted"));
    }
    for (const b of reservations) {
      const progress = rows.get(b.repo);
      const reason =
        progress && (!progress.blockerPR || b.prs.includes(progress.blockerPR))
          ? progress.reason
          : status(b);
      waits.push(
        row(
          "Lote",
          b.repo,
          numbers(b) + " · " + reason,
          b.paused ? "En pausa" : "Reserva el proyecto",
          "orange",
        ),
      );
    }
    for (const c of pc)
      waits.push(
        row(
          "CI en PC",
          c.repo,
          (c.pr ? "#" + c.pr + " · " : "") +
            "Esperando checks hasta las " +
            clock.format(c.until) +
            " ART",
          c.paused ? "En pausa" : "Reserva el proyecto",
          "orange",
        ),
      );
    for (const h of held)
      waits.push(
        row(
          "PR",
          h.repo,
          "#" + h.pr + " · " + h.reason,
          h.paused ? "En pausa" : "Sin reservar proyecto",
          "orange",
        ),
      );
    let eligible = 0,
      waiting = 0;
    for (const repo of inventory) {
      const turn = turns.get(repo);
      const p = rows.get(repo);
      const counts = data.processingCounts?.[repo];
      const batch = batches.find((b) => b.repo === repo);
      const reservation = reservations.find((b) => b.repo === repo);
      const ci = pc.find((c) => c.repo === repo);
      const currentIntegrations = integrations.filter((b) => b.repo === repo);
      const n = p?.eligible ?? turn?.eligible ?? counts?.eligible ?? 0;
      eligible += n;
      waiting += p?.waitingForLoop ?? turn?.loopWaiting ?? 0;
      let label = n ? "En cola" : "Sin elegibles";
      let reason = p?.blockerPR
        ? "#" + p.blockerPR + " · " + p.reason
        : p?.reason || turn?.reason || (n ? "Pendiente de evaluación." : "No hay PRs elegibles.");
      const work = usage?.active.find((p) => p.repo === repo);
      if (work && !batch) {
        label = "Activo";
        reason =
          work.stage +
          (work.pr ? " · #" + work.pr : "") +
          (work.reviewPR ? " · Codex revisa #" + work.reviewPR : "");
      } else if (batch) {
        label = batch.paused ? "En pausa" : "Activo";
        reason = numbers(batch) + " · " + status(batch);
      } else if (ci) {
        label = ci.paused ? "En pausa" : "CI en PC";
        reason =
          turn?.status === "blocked"
            ? turn.reason
            : "Esperando checks" +
              (ci.pr ? " de #" + ci.pr : "") +
              " hasta las " +
              clock.format(ci.until) +
              " ART.";
      } else if (reservation) {
        label = reservation.paused ? "En pausa" : "Reservado";
        reason =
          numbers(reservation) +
          " · " +
          (p && (!p.blockerPR || reservation.prs.includes(p.blockerPR))
            ? p.reason
            : status(reservation));
      } else if (data.stopped?.includes("*") || data.stopped?.includes(repo)) {
        label = "En pausa";
        reason = "La automatización está en pausa.";
      } else if (!usage && currentIntegrations.length) {
        label = currentIntegrations.every((b) => b.pc) ? "CI en PC" : "Activo";
        reason = currentIntegrations.map((b) => numbers(b) + " · " + b.detail).join(" · ");
      } else if (turn?.status === "active" || turn?.status === "pc" || turn?.batchId) {
        label = "Actualizando";
        reason = "El lote cambió desde la última lectura del mapa.";
      } else if (p?.blocked || turn?.status === "blocked") {
        label = "Bloqueado";
      } else if (turn?.status === "planning") {
        label = "Evaluando";
      } else if (n ? turn?.loopWaiting === n : p?.waitingForLoop) {
        label = "Espera Loop";
      } else if (!p && !turn?.reason && counts?.active) {
        label = "Activo";
        reason = counts.active + (counts.active === 1 ? " PR en curso." : " PRs en curso.");
      } else if (!n && !p && !turn?.reason && (counts?.blocked || counts?.manual)) {
        label = counts.blocked ? "Bloqueado" : "Manual";
        reason = [
          counts.blocked &&
            counts.blocked + (counts.blocked === 1 ? " PR bloqueado" : " PRs bloqueados"),
          counts.manual &&
            counts.manual +
              (counts.manual === 1 ? " PR requiere intervención" : " PRs requieren intervención"),
        ]
          .filter(Boolean)
          .join(" · ");
      }
      projects.push(
        row(
          label,
          repo,
          reason,
          n + (n === 1 ? " elegible" : " elegibles"),
          label === "Activo"
            ? "green"
            : ["CI en PC", "Reservado", "Bloqueado", "Manual"].includes(label)
              ? "orange"
              : "muted",
        ),
      );
    }
    const free = Math.max(0, limit - used - (usage?.reserved.length ?? 0));
    const summary = $("live-summary");
    const occupied = reservations.length + pc.length;
    summary.firstElementChild.textContent = [
      free + (free === 1 ? " turno libre" : " turnos libres"),
      occupied ? occupied + (occupied === 1 ? " proyecto reservado" : " proyectos reservados") : "",
      eligible + (eligible === 1 ? " PR elegible" : " PRs elegibles"),
      waiting ? waiting + (waiting === 1 ? " espera a Loop" : " esperan a Loop") : "",
    ]
      .filter(Boolean)
      .join(" · ");
    summary.hidden = !$("live-projects").hidden || !projects.length;
    $("live-count").textContent = jobs.length;
    $("live-wait-count").textContent = waits.length;
    const empty = (message) => div("live-empty", message);
    $("live-jobs").replaceChildren(
      ...(jobs.length
        ? jobs
        : [
            empty(
              "Sin tareas en ejecución. " +
                (events.length
                  ? "Último evento a las " +
                    clock.format(events[0].at) +
                    " · " +
                    events[0].description
                  : ""),
            ),
          ]),
    );
    $("live-waits").replaceChildren(
      ...(waits.length ? waits : [empty("No hay tareas en espera.")]),
    );
    $("live-projects").replaceChildren(
      ...projects,
      empty(
        projects.length +
          (projects.length === 1 ? " proyecto" : " proyectos") +
          " · El contador muestra los turnos compartidos del worker. El mapa se actualiza cada minuto.",
      ),
    );
    const log = $("live-log");
    if (!log.scrollTop || log.hidden) {
      log.replaceChildren(
        ...(events.length
          ? events.map((e) => {
              const parts = e.description.split(" · ");
              const tag = parts.length > 1 ? parts.shift() : "Evento";
              return div(
                "live-event",
                span("live-detail", clock.format(e.at) + " ART"),
                span(tag === "Error" ? "pink" : tag === "Fin" ? "green" : "blue", tag),
                span("", parts.join(" · ")),
              );
            })
          : [empty("Sin eventos desde el inicio del worker.")]),
      );
    }
  }
  async function pollActivity() {
    if (pending || document.hidden) return;
    pending = true;
    try {
      const response = await fetchDashboard("/dashboard/activity", {
        signal: AbortSignal.timeout(10000),
      });
      if (!response?.ok) throw Error();
      renderActivity(await response.json());
    } catch {
      $("live-work").setAttribute("data-state", "offline");
      $("live-status").textContent = "Sin conexión" + (last ? " · Última lectura " + last : "");
    } finally {
      pending = false;
    }
  }
  void pollActivity();
  setInterval(pollActivity, 5000);
  document.addEventListener("visibilitychange", pollActivity);
}
