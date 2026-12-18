// Only fetch the Loop inventory while its private tab is open.
function createLoopPanel() {
  const labels = {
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
  const risk = {
    LOW: ["Riesgo bajo", "green"],
    MEDIUM: ["Riesgo medio", "orange"],
    HIGH: ["Riesgo alto", "pink"],
    CRITICAL: ["Riesgo crítico", "pink"],
  };
  const tabs = ["Pendientes", "En curso", "Historial"];
  const size = 8;
  let board,
    loading,
    error,
    timer,
    saving = false;
  let loop = "",
    tab,
    page = 0,
    archive = false;
  const picks = new Map();
  const goals = (p, s) => p.goals.filter((g) => s.goals.includes(g.id));
  const description = (p, s) =>
    goals(p, s)
      .map((g) => g.title)
      .join(" · ") || "Sin loop asociado";
  const state = (t) => labels[t.state] || ["Estado pendiente", "muted"];
  const terminal = (t) =>
    ["COMPLETED", "FAILED", "REFUSED", "SKIPPED", "CANCELLED", "CANCELED", "CLOSED"].includes(
      t.state,
    );
  const status = (message) => $("loop-list").replaceChildren(div("empty", icon("loops"), message));

  function reset() {
    page = 0;
    loop = "";
    tab = undefined;
    archive = false;
    picks.clear();
    $("loop-search").value = "";
  }

  async function load() {
    if (loading) return loading;
    if (saving || !data.loopRepos.length) return;
    clearTimeout(timer);
    loading = (async () => {
      try {
        const res = await fetch("/dashboard/loops", {
          cache: "no-store",
          signal: AbortSignal.timeout(15000),
        });
        if (res.status === 401) return location.replace("/dashboard");
        if (!res.ok) throw Error();
        board = await res.json();
        error = "";
      } catch {
        error = "No se pudieron actualizar los loops. Volvé a intentar con Actualizar.";
      } finally {
        loading = undefined;
      }
    })();
    return loading;
  }

  function submitForm(action, confirm, fields, label) {
    const form = el("form", "loop-form");
    const cancel = button("btn", "Cancelar", () => $("detail").close(), "Cancelar");
    cancel.type = "button";
    const send = el("button", "btn primary", label);
    const feedback = el("p", "loop-error");
    feedback.setAttribute("role", "alert");
    const rev = board.revision;
    form.append(...fields, feedback, div("dialog-actions flex", cancel, send));
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (saving || loading) return;
      saving = send.disabled = true;
      const body = new URLSearchParams(new FormData(form));
      body.set("action", action);
      body.set("csrf", data.csrf);
      body.set("revision", rev);
      body.set("confirm", confirm);
      try {
        const r = await fetch("/dashboard/loops", {
          method: "POST",
          body,
          signal: AbortSignal.timeout(15000),
        });
        if (r.status === 403) return location.reload();
        if (r.status === 409 || r.status === 400) {
          feedback.textContent =
            "Cambió la selección o la configuración. Cerrá esta ventana y actualizá el panel.";
          return;
        }
        if (!r.ok) throw Error();
        const result = await r.json();
        data.csrf = result.csrf;
        for (const input of document.querySelectorAll('input[name="csrf"]'))
          input.value = data.csrf;
        board = result.board;
        picks.clear();
        if (form.isConnected) $("detail").close();
        if (action === "start") {
          tab = 1;
          page = 0;
        }
        notice(
          {
            queued: "Solicitud en cola. Se validará de nuevo antes de enviarla a Stitch.",
            saved: "Configuración de Loops guardada.",
            cancelled: "Se quitó la tarea de la cola local.",
            archived: "Tareas archivadas. Podés restaurarlas desde el historial.",
            restored: "Tareas restauradas en el historial.",
          }[result.result],
        );
        if (location.hash === "#loops") display();
      } catch {
        feedback.textContent =
          "Sin confirmación. Actualizá el panel para comprobar el resultado antes de volver a enviar.";
        notice(feedback.textContent, true);
      } finally {
        saving = false;
      }
    };
    return form;
  }

  function settings() {
    const limit = Object.assign(el("input"), {
      type: "number",
      name: "limit",
      min: 1,
      max: 20,
      required: true,
      value: board.limit,
    });
    const fields = [
      el("label", "loop-limit flex", "Tareas simultáneas en total", limit),
      el(
        "p",
        "",
        "El límite se comparte entre los proyectos. Incluye las tareas activas, bloqueadas, en cola de Stitch y sin confirmar. Si lo bajás, las tareas iniciadas continúan.",
      ),
      el(
        "p",
        "",
        "Solo se inician las soluciones que confirmes en el panel. La programación propia de Google se mantiene.",
      ),
    ];
    showDetail(
      "Configuración de Loops",
      submitForm("settings", "settings", fields, "Guardar cambios"),
    );
  }

  function confirm(rows) {
    const fields = [
      el(
        "p",
        "",
        "Stitch implementará cada solución y podrá abrir un PR hacia develop. Las tareas consumen cupo y esperarán en la cola si se alcanza el límite.",
      ),
    ];
    for (const { p, options, selected } of rows) {
      const select = el("select");
      select.name = "pick";
      const summary = el("p", "");
      const meta = div("flex");
      for (const s of options) select.add(new Option(s.title, s.key));
      select.value = selected.key;
      select.onchange = () => {
        const s = options[select.selectedIndex];
        summary.textContent = s.summary;
        meta.replaceChildren(
          badge(risk[s.risk] || ["Riesgo sin evaluar", "muted"]),
          span("muted", "Opción " + (select.selectedIndex + 1) + " de " + options.length),
        );
      };
      select.onchange();
      const label = el(
        "label",
        "",
        p.repo + " · " + description(p, selected),
        el("strong", "", selected.problem),
        select,
      );
      fields.push(div("loop-choice", label, meta, summary));
    }
    const title = rows.length === 1 ? "Iniciar tarea" : "Iniciar " + rows.length + " tareas";
    showDetail(title, submitForm("start", String(rows.length), fields, title));
  }

  function taskDetail(p, t) {
    const body = [
      badge(state(t)),
      fields(
        ["Proyecto", p.repo],
        ["Loop", description(p, t)],
        ["Actualización", date(t.updated)],
        [
          "Pull request",
          t.pr ? link(p.repo, t.pr, "#" + t.pr, icon("external")) : "Sin PR asociado",
        ],
      ),
    ];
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
    if (t.insights[0] && t.goals[0]) {
      const a = el("a", "text-link related", "Ver sugerencia en Stitch", icon("external"));
      a.href =
        "https://stitch.google.com/loop/franprince/" +
        githubRepo(p.repo) +
        "/loops/" +
        t.goals[0] +
        "/insights/" +
        t.insights[0];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      body.push(a);
    }
    showDetail(t.title, ...body);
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

  function selection() {
    const target = $("loop-selection");
    target.hidden = !picks.size;
    const start = "Iniciar selección (" + picks.size + ")";
    target.replaceChildren(
      button(
        "text-link",
        "Limpiar selección",
        () => {
          picks.clear();
          display();
        },
        "Limpiar selección",
      ),
      button("btn primary", start, () => confirm([...picks.values()]), icon("play"), start),
    );
  }

  function row({ p, t, options }) {
    const line = div("loop-row");
    const pending = !!options;
    const name = pending ? t.problem : t.title;
    const show = () => (pending ? confirm([{ p, options, selected: t }]) : taskDetail(p, t));
    const title = button("loop-name", name, show, name);
    if (pending) {
      const pick = Object.assign(el("input"), { type: "checkbox", checked: picks.has(t.key) });
      pick.setAttribute("aria-label", "Seleccionar " + name);
      pick.disabled = title.disabled = !p.ready || !!error;
      pick.onchange = () => {
        if (pick.checked && picks.size >= 50) {
          pick.checked = false;
          return notice("Seleccioná hasta 50 tareas por vez.", true);
        }
        if (pick.checked) picks.set(t.key, { p, options, selected: t });
        else picks.delete(t.key);
        if (picks.size) selection();
        else display();
      };
      line.append(pick);
      line.classList.add("can-pick");
    } else
      line.append(
        span("project-icon " + p.repo, icon(p.repo === "stitch-orchestrator" ? "loops" : p.repo)),
      );
    const meta = div("loop-meta flex", span("", p.repo), span("", description(p, t)));
    const info = div("loop-copy", title, meta);
    if (pending) {
      info.append(
        span(
          "loop-solution",
          t.title,
          options.length > 1 ? " · " + options.length + " soluciones" : "",
        ),
      );
      const start = button("btn", "Iniciar " + name, show, icon("play"), "Iniciar");
      start.disabled = title.disabled;
      line.append(info, badge(risk[t.risk] || ["Sin evaluar", "muted"]), start);
    } else {
      const more = button("quiet", "Detalles de " + name, show, icon("next"));
      line.append(
        info,
        badge(state(t)),
        div(
          "loop-result flex",
          t.pr ? link(p.repo, t.pr, "#" + t.pr, icon("external")) : time(t.updated),
          more,
        ),
      );
    }
    return line;
  }

  function choose(key) {
    reset();
    loop = key;
    display();
  }

  function catalog(projects) {
    const select = $("loop-select");
    const nav = $("loop-groups");
    const all = "Todos los loops";
    const entry = (key, name, caption) => {
      const b = button("loop-option flex", name, () => choose(key), span("", name), caption);
      b.setAttribute("aria-pressed", String(key === loop));
      return b;
    };
    select.replaceChildren(new Option(all, ""));
    nav.replaceChildren(
      entry(
        "",
        all,
        span(
          "",
          projects.reduce((n, p) => n + p.goals.length, 0),
        ),
      ),
    );
    for (const p of projects) {
      const group = el("details", "loop-group");
      const opt = Object.assign(el("optgroup"), { label: p.repo });
      const key = p.repo;
      const active = p.goals.some((g) => loop === p.repo + "/" + g.id);
      const header = el(
        "summary",
        "flex",
        span("project-icon " + p.repo, icon(p.repo === "stitch-orchestrator" ? "loops" : p.repo)),
        span("", p.repo),
        icon("down"),
      );
      group.append(header);
      group.open = active || projects.length === 1 || expanded.has(key);
      group.ontoggle = () => {
        if (group.isConnected && projects.length > 1) {
          if (group.open) expanded.add(key);
          else expanded.delete(key);
        }
      };
      for (const g of p.goals) {
        group.append(
          entry(
            p.repo + "/" + g.id,
            g.title,
            span("muted", p.tasks.filter((t) => t.goals.includes(g.id)).length),
          ),
        );
        opt.append(new Option(g.title, p.repo + "/" + g.id));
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
    $("loop-settings").disabled = !board || !!error;
    $("refresh").title = "Actualizar loops";
    $("stamp").textContent = "Consultando Stitch…";
    if (!data.loopRepos.length || (!board && error)) {
      $("stamp").textContent = "Actualizar";
      return status(error || "No hay una conexión a Stitch configurada.");
    }
    if (!board) {
      status("Cargando los loops…");
      void load().then(display);
      return;
    }
    const projects = board.projects.filter(selectedRepo);
    const at = Math.min(...projects.map((p) => p.at));
    $("stamp").textContent =
      at && projects.length ? "Stitch actualizado " + ago(at) : "Esperando sincronización";
    $("refresh").classList.toggle("stale-sync", !!error || projects.some((p) => p.error));
    $("loop-capacity").textContent = "En curso " + board.active + " · Límite global " + board.limit;
    catalog(projects);
    const alerts = projects
      .filter((p) => p.paused || p.error)
      .map((p) => p.repo + " · " + (p.paused ? "En pausa" : p.error));
    if (error) alerts.unshift(error);
    $("loop-alerts").replaceChildren(...alerts.map((s) => el("p", "", s)));
    const groups = new Map();
    const lists = [[], [], []],
      archived = [];
    const matchesLoop = (p, x) => !loop || goals(p, x).some((g) => p.repo + "/" + g.id === loop);
    for (const p of projects) {
      for (const s of p.solutions) {
        if (!matchesLoop(p, s)) continue;
        const id = p.repo + "/" + s.insights.join("/");
        if (!groups.has(id)) groups.set(id, { p, options: [] });
        groups.get(id).options.push(s);
      }
      for (const t of p.tasks)
        if (matchesLoop(p, t)) (t.archived ? archived : lists[terminal(t) ? 2 : 1]).push({ p, t });
    }
    for (const group of groups.values()) {
      group.options.sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));
      group.t = group.options[0];
      lists[0].push(group);
    }
    for (const k of picks.keys()) {
      const group = lists[0].find((x) => x.t.key === k && x.p.ready);
      if (!group || error) picks.delete(k);
      else picks.set(k, { ...group, selected: group.t });
    }
    const pending = projects.some((p) => !p.at && !p.error && !p.paused);
    if (pending) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (location.hash === "#loops" && !document.hidden) void refresh();
      }, 4000);
    }
    if (tab === undefined && !pending) tab = lists[0].length ? 0 : lists[1].length ? 1 : 2;
    const index = tab ?? 0;
    $("loop-tabs").replaceChildren(
      ...tabs.map((name, i) => {
        const b = button(
          "",
          name,
          () => {
            tab = i;
            page = 0;
            archive = false;
            picks.clear();
            display();
          },
          name,
          span("", lists[i].length),
        );
        b.setAttribute("aria-pressed", String(index === i));
        return b;
      }),
    );
    const query = $("loop-search").value.trim().toLowerCase();
    const items = (index === 2 && archive ? archived : lists[index]).filter(
      ({ p, t, options }) =>
        !query ||
        [
          p.repo,
          description(p, t),
          t.problem,
          t.title,
          t.pr && "#" + t.pr,
          ...(options?.map((s) => s.title) || [state(t)[0]]),
        ]
          .join(" ")
          .toLowerCase()
          .includes(query),
    );
    items.sort((a, b) => b.t.updated - a.t.updated);
    const history = $("loop-history");
    history.hidden = index !== 2;
    if (index === 2) {
      const toggle = archive ? "Volver al historial" : "Archivadas (" + archived.length + ")";
      const eligible = items.filter((x) => x.t.archiveKey).slice(0, 50);
      const action = (archive ? "Restaurar" : "Archivar") + " (" + eligible.length + ")";
      const act = button("text-link", action, () => clean(eligible, archive), action);
      act.disabled = !eligible.length || !!error;
      history.replaceChildren(
        button(
          "text-link",
          toggle,
          () => {
            archive = !archive;
            page = 0;
            display();
          },
          toggle,
        ),
        act,
      );
    }
    selection();
    const selectable = items.filter((r) => r.p.ready && r.options && !error);
    if (!picks.size && selectable.length > 1) {
      $("loop-selection").hidden = false;
      const label = selectable.length > 50 ? "Seleccionar 50" : "Seleccionar todas";
      $("loop-selection").replaceChildren(
        span("", "Una solución por sugerencia"),
        button(
          "text-link",
          label,
          () => {
            for (const entry of selectable.slice(0, 50))
              picks.set(entry.t.key, { ...entry, selected: entry.t });
            display();
          },
          label,
        ),
      );
    }
    const pages = Math.max(1, Math.ceil(items.length / size));
    page = Math.min(page, pages - 1);
    $("loop-count").textContent =
      items.length +
      (index === 0
        ? items.length === 1
          ? " sugerencia"
          : " sugerencias"
        : items.length === 1
          ? " tarea"
          : " tareas");
    $("loop-page").textContent = page + 1 + " de " + pages;
    $("loop-prev").disabled = page === 0;
    $("loop-next").disabled = page + 1 >= pages;
    if (!items.length)
      return status(
        pending
          ? "Sincronizando los proyectos…"
          : query
            ? "No hay resultados para esta búsqueda."
            : archive && index === 2
              ? "No hay tareas archivadas."
              : [
                  "No hay sugerencias con soluciones pendientes.",
                  "No hay tareas en curso.",
                  "Todavía no hay tareas finalizadas.",
                ][index],
      );
    $("loop-list").replaceChildren(...items.slice(page * size, page * size + size).map(row));
  }
  $("loop-select").onchange = (e) => choose(e.target.value);
  $("loop-search").oninput = () => {
    page = 0;
    display();
  };
  $("loop-settings").onclick = settings;
  $("loop-prev").onclick = () => {
    page--;
    display();
  };
  $("loop-next").onclick = () => {
    page++;
    display();
  };
  return { display, load, reset };
}
globalThis.createLoopPanel = createLoopPanel;
