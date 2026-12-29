{
  const clock = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const activityStages = {
    awaiting: "Revisión del lote",
    checking: "Validación de CI y condiciones de merge",
    merging: "Integración en develop",
    closing: "Confirmación del merge y cierre de PRs",
    queued: "En cola",
    creating: "Creación del PR",
    monitoring: "Verificación del despliegue",
    CLAUDE_REVIEW: "Revisión de Claude en curso",
    CODEX_REVIEW: "Revisión de Codex en curso",
    CODEX_QUEUED: "Revisión de Codex en cola",
    ACTIVE: "En ejecución",
    ACCEPTED: "Aceptada",
    QUEUED: "En cola",
    BLOCKED: "Bloqueada",
    AWAITING_USER_INPUT: "Necesita respuesta",
    UNKNOWN: "Sin confirmar",
    AWAITING_SOLUTION: "Sin solución",
  };
  let pending = false;
  let last = "";
  function renderActivity({
    running,
    events,
    now,
    worker,
    limit,
    batches,
    loops,
    pc,
    releases,
    reservations,
    checks,
    dependencies,
  }) {
    const age = (at) => {
      const seconds = Math.max(0, Math.floor((now - new Date(at).getTime()) / 1000));
      if (seconds >= 86400)
        return Math.floor(seconds / 86400) + " d " + Math.floor((seconds % 86400) / 3600) + " h";
      if (seconds >= 3600)
        return Math.floor(seconds / 3600) + " h " + Math.floor((seconds % 3600) / 60) + " min";
      return seconds < 60
        ? seconds + " s"
        : Math.floor(seconds / 60) + " min " + (seconds % 60) + " s";
    };
    const used = batches.filter((b) => !b.paused).length;
    const state = {
      active: "En línea",
      stale: "Sin ciclo reciente",
      paused: "Pausa global",
      unconfigured: "Sin configurar",
    }[worker.state];
    last = clock.format(now) + " ART";
    $("live-status").textContent = [
      state,
      used + "/" + limit + " lotes activos",
      worker.updated ? "Último ciclo hace " + age(worker.updated) : "Sin ciclos completados",
      last,
    ].join(" · ");
    const jobs = [];
    function add(label, description, detail) {
      jobs.push(
        div(
          "live-job",
          el("strong", "", label),
          span("", description),
          span("live-detail", detail),
        ),
      );
    }
    const status = (x) => (x.paused ? "En pausa · " : "") + (activityStages[x.state] || x.state);
    for (const t of running) add("Worker", t.description, age(t.at));
    for (const b of batches)
      add(
        b.repo + " · " + b.prs.map((n) => "#" + n).join(", "),
        status(b),
        "Lote iniciado hace " + age(b.started),
      );
    for (const t of loops)
      add(
        "Loop · " + t.repo,
        t.title,
        status(t) +
          (t.stale ? " · Sin sincronizar" : "") +
          (t.updated ? " · Actualizada hace " + age(t.updated) : ""),
      );
    for (const b of data.loopIntegrations ?? [])
      add(
        "Loop · " + b.repo + " · " + b.prs.map((n) => "#" + n).join(", "),
        b.detail,
        b.pc ? "CI en la PC" : "Mapa de lotes",
      );
    for (const r of releases)
      add(
        "Release · " + r.repo,
        r.version +
          " · " +
          (r.state === "merging"
            ? (r.paused ? "En pausa · " : "") + "Integración en main"
            : status(r)),
        "Inicio hace " + age(r.started),
      );
    for (const c of checks) {
      const tasks = c.jobs.length ? c.jobs : [c];
      for (const job of tasks)
        add(
          "CI · " + c.repo + " · " + c.branch,
          (job.runner ? job.runner + " · " : "") + job.name,
          (c.stale ? "Sin sincronizar · " : "") +
            (job.state === "running" ? "En ejecución" : "En cola") +
            " · Consultado hace " +
            age(c.at),
        );
    }
    for (const d of dependencies)
      add(
        "Dependabot · " + d.repo + " #" + d.pr,
        (d.paused ? "En pausa · " : "") + (dependabotStates[d.status]?.[0] ?? d.status),
        "Actualizado hace " + age(d.updated),
      );
    for (const b of reservations)
      add(
        b.repo + " · " + b.prs.map((n) => "#" + n).join(", "),
        stages[b.state]?.[0] ?? b.state,
        b.paused ? "Proyecto en pausa" : "Proyecto reservado · Sin ocupar turno",
      );
    for (const c of pc)
      add(
        "CI en PC · " + c.repo + (c.pr ? " #" + c.pr : ""),
        c.paused ? "En pausa" : "Esperando checks hasta " + clock.format(c.until) + " ART",
        "Sin ocupar turno",
      );
    $("live-heading").textContent =
      "Actividad en vivo · " + jobs.length + " " + (jobs.length === 1 ? "entrada" : "entradas");
    if (!jobs.length)
      add("Sin operaciones en curso", "No hay lotes, tareas de Loop ni releases activos.", state);
    $("live-jobs").replaceChildren(...jobs);
    const log = $("live-log");
    if (!log.scrollTop)
      log.replaceChildren(
        ...(events.length
          ? events.map((e) =>
              div("", span("live-detail", clock.format(e.at) + " ART"), e.description),
            )
          : ["Sin eventos desde el inicio del worker."]),
      );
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
      $("live-status").textContent =
        "Sin conexión al registro" + (last ? " · Última lectura " + last : "");
    } finally {
      pending = false;
    }
  }
  void pollActivity();
  setInterval(pollActivity, 5000);
  document.addEventListener("visibilitychange", pollActivity);
}
