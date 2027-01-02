// The same seeded pixel landscape at the actual width of the hero.
function paintLandscape() {
  const canvas = $("sky");
  if (!canvas) return;
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  if (w < 10) return;
  const tiny = w < 570,
    day = document.documentElement.dataset.theme === "light";
  const scale = tiny ? 1.6 : w > 1250 ? 2.55 : 2.15;
  const W = Math.round(w / scale),
    H = Math.round(h / scale);
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let seed = 247;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const rect = (x, y, a, b, c) => {
    ctx.fillStyle = c;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(a), Math.round(b));
  };
  const dot = (x, y, c) => rect(x, y, 1, 1, c);
  function line(x, y, X, Y, c) {
    const n = Math.max(1, Math.abs(X - x), Math.abs(Y - y));
    for (let j = 0; j <= n; j++) dot(x + (j / n) * (X - x), y + (j / n) * (Y - y), c);
  }
  function disk(x, y, r, c) {
    for (let j = -r; j <= r; j++) {
      const n = Math.round(Math.sqrt(r * r - j * j));
      rect(x - n, y + j, n * 2 + 1, 1, c);
    }
  }
  const bg = day ? "#f6f6fb" : "#0c0d12",
    pal = day
      ? [
          "#c6c4fc",
          "#dddaff",
          "#ffe5d2",
          "#b9b8fa",
          "#9994e4",
          "#7f7ac8",
          "#544f98",
          "#37316c",
          "#292755",
        ]
      : [
          "#11122b",
          "#312460",
          "#ad75c1",
          "#6d51a1",
          "#51378a",
          "#332368",
          "#241b49",
          "#16132f",
          "#0d0d1b",
        ];
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, pal[0]);
  grad.addColorStop(0.38, pal[1]);
  grad.addColorStop(0.77, pal[2]);
  grad.addColorStop(1, pal[2]);
  rect(0, 0, W, H, grad);
  const mx = Math.round(W * (tiny ? 0.684 : 0.705)),
    my = Math.round(H * (tiny ? 0.31 : 0.36)),
    r = tiny ? 10 : 12;
  const halo = ctx.createRadialGradient(mx, my, r, mx, my, 52);
  halo.addColorStop(0, "#ffb6f64d");
  halo.addColorStop(1, "#ddaeff00");
  rect(mx - 55, 0, 110, H, halo);
  const star = day ? "#ffffff" : "#f2dbff";
  for (let j = 0; j < W * 0.3; j++) {
    const x = rand() * W,
      y = rand() * H * 0.61;
    if (j % 17 === 0) {
      rect(x - 1, y, 3, 1, "#fbceff99");
      rect(x, y - 1, 1, 3, "#fbceff99");
    }
    dot(x, y, rand() > 0.54 ? star : "#beb1ff66");
  }
  for (let j = 0; j < 2; j++) {
    const x = mx - (j ? 87 : -50),
      y = j ? 19 : 11;
    for (let k = 0; k < 13; k++)
      dot(x + k, y - Math.floor(k / 3), `rgba(252,210,255,${0.93 - k / 14})`);
  }
  disk(mx, my, r, day ? "#fff7d4" : "#ffe1c6");
  disk(mx - 1, my - 1, r - 1, day ? "#fff9da" : "#fff0cf");
  for (let j = 0; j < 10; j++) {
    const a = rand() * Math.PI * 2,
      d = rand() * (r - 2);
    rect(mx + d * Math.cos(a) - 1, my + d * Math.sin(a), 2, 1, "#f7c7b566");
  }
  for (let j = 0; j < 32; j++) {
    const x = W * rand(),
      y = H * (0.28 + 0.34 * rand()),
      a = 8 + Math.round(rand() * 34);
    if (Math.abs(mx - x) < r + 8 && y < my + r * 0.5) continue;
    const col = day ? "#fffcff80" : rand() > 0.55 ? "#bf88df60" : "#ef9fda52";
    rect(x - a * 0.5, y, a, 1, col);
    rect(x - a * 0.2, y - 1, a * 0.5, 1, col);
    if (rand() < 0.5) rect(x - a * 0.1, y - 2, a * 0.23, 1, col);
  }
  const valley = [];
  for (let layer = 0; layer < 5; layer++) {
    let ridge = 0,
      amp = 1 - layer * 0.105,
      shift = rand() * 58;
    for (let x = 0; x < W; x++) {
      if (x % 2 === 0) ridge = ridge * 0.8 + (rand() - 0.5) * 2.3;
      let v =
        H * (0.6 + layer * 0.083) +
        amp *
          (6 * Math.sin((x + shift) / 14) +
            4 * Math.cos((x + shift) / 7) +
            5 * Math.sin(x / 29 + layer * 1.3)) +
        ridge;
      if (layer < 3) v += Math.max(0, 1 - Math.abs(x - mx) / 40) * 6;
      if (layer === 4) v = H * 0.93 + 3 * Math.cos(x / 17) + ridge * 0.35;
      const y = Math.floor(v);
      rect(x, y, 1, H - y, pal[3 + layer]);
      if (layer === 0 && rand() > 0.4) rect(x, y, 1, rand() * 3, "#ffc4d851");
      if (layer === 3) {
        valley.push(y);
        if (rand() < 0.28) rect(x, y - rand() * 4, 1, 6, pal[6]);
      }
      if (layer === 4 && rand() < 0.22) dot(x, y - 1, "#ffd18a");
    }
  }
  const base = Math.round(H * 0.805),
    bx = Math.round(W * (tiny ? 0.85 : 0.835)),
    ink = pal[8],
    rim = day ? "#7974b8" : "#72569e";
  function pine(x, y, n, c) {
    rect(x, y - n, 1, n + 1, c);
    for (let j = 2; j < n * 0.91; j++) {
      const a = Math.floor(j * 0.21 * (0.53 + rand() * 0.58));
      if (j % 4 < 3) rect(x - a, y - n + j, a * 2 + 1, 1, c);
    }
  }
  for (let x = 0; x < W; x += 2 + Math.round(rand() * 4)) {
    if (Math.abs(x - bx) > 21)
      pine(x, Math.min(H, valley[x] + 7), Math.floor(rand() * 18) + 4, pal[7]);
  }
  for (let x = 0; x < W; x++) {
    let d = Math.abs(x - bx),
      yy = Math.min(H - 2, base + Math.floor(Math.max(0, d - 23) * 0.27));
    if (d < 29) yy = base;
    rect(x, yy, 1, H - yy, ink);
    if (d < 24) dot(x, yy, rim);
  }
  for (let j = 0; j < 22; j++) {
    const x = bx + Math.round(rand() * 108 - 54);
    if (Math.abs(x - bx) > 23) pine(x, base + 10, 4 + Math.round(rand() * 17), ink);
  }
  for (let j = 0; j < 12; j++) pine(W - j * 3, H, Math.floor(10 + rand() * 25 - j * 0.8), ink);
  // Mountain receiver and maintenance hut
  rect(bx - 8, base - 3, 17, 3, ink);
  rect(bx - 6, base - 5, 12, 2, ink);
  const ax = bx + 1,
    ay = base - 10;
  line(ax - 6, base - 4, ax, ay - 3, ink);
  line(ax + 6, base - 4, ax, ay - 3, ink);
  line(ax - 4, base - 4, ax + 1, ay - 3, ink);
  line(ax + 4, base - 4, ax - 1, ay - 3, ink);
  rect(ax - 2, ay - 6, 5, 7, ink);
  const cx = ax - 1,
    cy = ay - 10;
  for (let y = -13; y < 14; y++)
    for (let x = -15; x < 15; x++) {
      const u = x * 0.81 - y * 0.59,
        v = x * 0.59 + y * 0.81;
      if (u * u + v * v < 184 && v > 1) dot(cx + x, cy + y, ink);
    }
  // Bowl points northwest
  for (let i = -14; i <= 14; i++) {
    const x = Math.round(i * 0.8),
      y = Math.round(-i * 0.59);
    dot(cx + x, cy + y, day ? "#aaa6fa" : "#bea2ed");
    dot(cx + x, cy + y + 1, ink);
  }
  line(cx + 7, cy - 5, cx - 8, cy - 11, ink);
  line(cx - 8, cy + 6, cx - 8, cy - 11, ink);
  rect(cx - 9, cy - 12, 3, 3, ink);
  dot(cx - 9, cy - 12, "#ffc594");
  for (const d of [6, 10])
    for (let a = 3.62; a < 4.56; a += 0.04)
      dot(cx - 8 + d * Math.cos(a), cy - 11 + d * Math.sin(a), day ? "#6448bf" : "#ffddbc");
  rect(bx + 10, base - 8, 13, 8, ink);
  rect(bx + 9, base - 8, 15, 1, rim);
  rect(bx + 12, base - 10, 5, 2, ink);
  for (let j = 0; j < 3; j++) rect(bx + 12 + 3 * j, base - 6, 2, 2, "#ffbd78");
  rect(bx + 19, base - 22, 1, 14, ink);
  rect(bx + 17, base - 16, 5, 1, ink);
  rect(bx + 18, base - 23, 2, 2, "#ff7c93");
  for (let i = 0; i < 24; i++) pine(bx - 40 - i * 4, H + 2, 8 + rand() * 17, ink);
  const shade = ctx.createLinearGradient(0, 0, W, 0);
  shade.addColorStop(0, bg);
  shade.addColorStop(tiny ? 0.18 : 0.23, bg + "fc");
  shade.addColorStop(tiny ? 0.44 : 0.43, bg + "af");
  shade.addColorStop(0.66, bg + "00");
  shade.addColorStop(1, bg + "10");
  rect(0, 0, W, H, shade);
  const floor = ctx.createLinearGradient(0, 0, 0, H);
  floor.addColorStop(tiny ? 0.5 : 0.69, bg + "00");
  floor.addColorStop(0.99, bg);
  rect(0, 0, W, H, floor);
}

// This classic script runs after the panel and activity readers are initialized.
if (document.querySelector?.("#dashboard-shell")) {
  const root = document.documentElement;
  const drawer = $("navigation-drawer");
  const menu = $("menu-button");
  const sidebar = $("sidebar");
  const compact = matchMedia("(max-width: 1120px)");
  const locationLink = (href, label, symbol, cls = "btn") =>
    Object.assign(el("a", cls, ...(symbol ? [icon(symbol)] : []), label), { href });
  const logo = (repo) => span("project-icon " + repo, icon(repo));
  const count = (n) => span("section-count", n ?? "—");
  const head = (title, ...actions) => div("panel-title flex", el("h2", "flex", title), ...actions);
  const scope = () => $("repo").value;
  const onSettings = () => location.hash === "#configuracion";
  let settingsTab = "Proyectos";

  function setTheme(day) {
    root.dataset.theme = day ? "light" : "dark";
    const label = day ? "Usar tema oscuro" : "Usar tema claro";
    for (const control of [$("theme"), $("account-theme")]) {
      control.replaceChildren(icon(day ? "moon" : "sun"));
      control.title = label;
      control.setAttribute("aria-label", label);
      if (control.id === "account-theme") control.append(label);
    }
    paintLandscape();
    if (onSettings()) renderSettings();
  }
  function switchTheme() {
    setTheme(root.dataset.theme !== "light");
    try {
      localStorage.setItem("stitch-theme", root.dataset.theme);
    } catch {}
  }
  $("theme").onclick = switchTheme;
  $("account-theme").onclick = () => {
    $("account").open = false;
    $("account").querySelector("summary").focus();
    switchTheme();
  };
  const landscape = new ResizeObserver(paintLandscape);
  landscape.observe($("sky"));

  function closeNav() {
    if (drawer.open) drawer.close();
    if (sidebar.parentNode === drawer) drawer.before(sidebar);
    menu.setAttribute(
      "aria-expanded",
      String(!compact.matches && !root.classList.contains("rail")),
    );
    menu.setAttribute(
      "aria-label",
      menu.getAttribute("aria-expanded") === "true" ? "Contraer navegación" : "Mostrar navegación",
    );
  }
  menu.onclick = () => {
    if (!compact.matches) {
      root.classList.toggle("rail");
      closeNav();
      return;
    }
    drawer.append(sidebar);
    drawer.showModal();
    menu.setAttribute("aria-expanded", "true");
    $("close-nav").focus();
  };
  $("close-nav").onclick = closeNav;
  drawer.onclose = closeNav;
  drawer.onclick = (e) => {
    if (e.target === drawer) closeNav();
  };
  compact.addEventListener("change", closeNav);
  closeNav();
  sidebar.addEventListener(
    "click",
    (event) => {
      if (event.target.closest("a,button") && drawer.open) closeNav();
    },
    true,
  );
  $("hero-worker").onclick = () => healthDetail();
  $("settings-link").onclick = () => {
    settingsTab = "Proyectos";
    if (onSettings()) renderSettings();
  };
  $("account").addEventListener(
    "click",
    (event) => {
      if (event.target.closest("a, #loop-settings")) {
        $("account").open = false;
        $("account").querySelector("summary").focus({ preventScroll: true });
      }
    },
    true,
  );
  function selectRepo(repo) {
    $("repo").value = repo;
    $("repo").dispatchEvent(new Event("change"));
  }

  function renderSidebar() {
    $("sidebar-count").textContent = data.summary?.[scope()]?.open ?? "";
    const projects = $("scope-links");
    const title = div("scope-heading flex", span("", "Proyectos"));
    if (data.canImportLoops)
      title.append(
        button("quiet", "Elegir repositorios", () => $("loop-import").click(), icon("plus")),
      );
    const controls = data.prRepos.map((repo) => {
      const item = button(
        "scope-link",
        repo,
        () => selectRepo(scope() === repo ? "" : repo),
        logo(repo),
        span("truncate", repo),
        el("small", "", data.summary?.[repo]?.open ?? "—"),
      );
      item.dataset.focusKey = "project:" + repo;
      item.title = repo;
      item.setAttribute("aria-pressed", String(scope() === repo));
      return item;
    });
    projects.replaceChildren(title, ...controls);
    for (const anchor of sidebar.querySelectorAll("a[href^='#']:not(.home)")) {
      anchor.setAttribute("aria-label", anchor.title);
      if (anchor.hash === (overview() ? "#resumen" : diagnostics() ? "#prs" : section()))
        anchor.setAttribute("aria-current", "page");
      else anchor.removeAttribute("aria-current");
    }
  }

  function renderWorkerStatus() {
    const state = $("worker-label").textContent;
    $("hero-worker").replaceChildren(span("dot"), state);
    $("hero-worker").title = $("worker").title;
    $("hero-worker").classList.toggle(
      "rollout-pink",
      $("worker").classList.contains("rollout-pink"),
    );
    $("hero-worker").classList.toggle(
      "attention",
      $("worker").matches(".offline,.limited,.rollout-orange,.rollout-pink"),
    );
    renderMeter();
  }
  function renderMeter(capacity) {
    const used = capacity?.used ?? data.quota?.usedTurns ?? data.quota?.activeRepos?.length;
    const limit = capacity?.limit ?? data.quota?.parallelBatches;
    const known = Number.isInteger(used) && Number.isInteger(limit) && limit > 0;
    $("worker-used").textContent = known ? used + " / " + limit : "";
    $("worker-used").title = "Turnos globales de integración";
    $("worker-meter").replaceChildren(
      ...(known ? Array.from({ length: limit }, (_, i) => el("i", i < used ? "used" : "")) : []),
    );
  }

  function search() {
    const field = el("input");
    field.type = "search";
    field.placeholder = "Sección, proyecto, título o #PR…";
    field.setAttribute("aria-label", "Buscar en el panel");
    const results = div("quick-results");
    const normalize = (value) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const repo = scope();
    const pages = [...sidebar.querySelectorAll("nav a, #settings-link")].map((a) => [
      a.title,
      a.hash,
    ]);
    pages.push(
      ["Diagnóstico de integraciones", "#procesamiento"],
      ["PRs integrados", "#prs-integrados"],
    );
    let rows;
    function render() {
      const term = normalize(field.value.trim());
      const matches = (name) => normalize(name).includes(term);
      const options = [];
      const option = (name, symbol, action, keepDialog = false) => {
        options.push(
          button(
            "quick-option flex",
            "",
            () => {
              if (!keepDialog) $("detail").close();
              action();
            },
            icon(symbol),
            name,
          ),
        );
      };
      for (const [label, hash] of pages)
        if (matches(label))
          option(label, "arrow", () => {
            location.hash = hash;
          });
      for (const name of visibleRepos())
        if (matches(name)) option(name, name, () => selectRepo(name));
      if (term) {
        for (const pr of rows ?? []) {
          const name = pr.repo + " #" + pr.num + " · " + pr.title;
          if (
            /^#?\d+$/.test(term)
              ? pr.num === Number(term.replace("#", ""))
              : matches(name + " " + pr.sha)
          ) {
            option(name, "pull", () => prDetail(pr), true);
            if (options.length >= 15) break;
          }
        }
      }
      results.replaceChildren(...options);
      if (term && !rows) results.append(div("quick-hint", "Buscando PRs abiertos…"));
      else if (!options.length) results.append(div("quick-hint", "Sin coincidencias."));
    }
    field.oninput = render;
    field.onkeydown = (event) => {
      if (event.key === "Enter") results.querySelector("button")?.click();
      if (event.key === "ArrowDown") {
        event.preventDefault();
        results.querySelector("button")?.focus();
      }
    };
    results.onkeydown = (event) => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const prev = event.target.previousElementSibling;
        (event.key === "ArrowUp" ? prev || field : event.target.nextElementSibling)?.focus();
      }
    };
    const status = div("quick-hint", "PRs abiertos · " + (repo || "Todos los proyectos"));
    showDetail("Buscar en el panel", div("search flex", icon("search"), field), status, results);
    render();
    field.focus();
    void tasksPanel.search(repo).then((items) => {
      if (!field.isConnected) return;
      if (!items)
        status.textContent = "No se pudieron consultar los PRs. Volvé a abrir la búsqueda.";
      rows = items ?? [];
      if (document.activeElement === field) render();
    });
  }
  $("quick-search").onclick = search;
  document.addEventListener("keydown", (e) => {
    if (
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === "k" &&
      !document.querySelector("dialog[open]")
    ) {
      e.preventDefault();
      search();
    }
  });

  function renderSettings() {
    const focus = captureFocusTarget(document.activeElement);
    const tabs = div("view-tabs flex");
    for (const name of ["Proyectos", "Worker", "Apariencia"]) {
      const tab = button(
        "",
        name,
        () => {
          settingsTab = name;
          renderSettings();
        },
        name,
      );
      tab.dataset.focusKey = "settings:" + name;
      tab.setAttribute("aria-pressed", String(name === settingsTab));
      tabs.append(tab);
    }
    const body = div("card preferences");
    const row = (symbol, name, info, label, callback) => {
      const control = button("btn", label + " · " + name, callback, label);
      control.dataset.focusKey = "preference:" + (settingsTab === "Apariencia" ? "theme" : name);
      body.append(
        div(
          "preference flex",
          logo(symbol),
          div("", el("h3", "", name), span("muted", info)),
          control,
        ),
      );
    };
    if (settingsTab === "Apariencia") {
      const day = root.dataset.theme === "light";
      body.append(head("Apariencia"));
      row(
        day ? "sun" : "moon",
        "Tema " + (day ? "claro" : "oscuro"),
        "Colores y paisaje del panel en este navegador.",
        day ? "Usar tema oscuro" : "Usar tema claro",
        switchTheme,
      );
    } else if (settingsTab === "Worker") {
      body.append(head("Worker"));
      row("cpu", "Estado del servicio", $("worker-label").textContent, "Ver estado", () =>
        healthDetail({ tab: "status" }),
      );
      row(
        "pulse",
        "Capacidad global",
        "Turnos, cuotas y límites de todos los proyectos.",
        "Ver límites",
        () => healthDetail({ tab: "limits" }),
      );
      if (data.stopped)
        row("pause", "Pausas", "Sincronización, revisiones, merges y releases.", "Gestionar", () =>
          healthDetail({ tab: "pause" }),
        );
    } else {
      body.append(head("Revisión por proyecto"));
      for (const p of data.projectSettings ?? []) {
        if (scope() && scope() !== p.repo) continue;
        if (!data.quota) continue;
        row(
          p.repo,
          p.repo,
          (stopped(p.repo) ? "En pausa · " : "") + providerSummary(p.routine),
          "Configurar",
          () => healthDetail({ tab: "projects", repo: p.repo }),
        );
      }
      if (body.children.length === 1)
        body.append(div("empty", "Sin ajustes de proyecto disponibles."));
      if (data.canImportLoops)
        body.append(
          button(
            "text-link",
            "",
            () => $("loop-import").click(),
            icon("plus"),
            "Elegir repositorios",
          ),
        );
    }
    $("settings-view").replaceChildren(tabs, body);
    restoreFocusIfUnfocused(focus);
  }

  const dayKey = new Intl.DateTimeFormat("sv-SE", { timeZone });
  const day = 86400000;
  function week() {
    const now = Date.now();
    return Array.from({ length: 7 }, (_, i) => dayKey.format(now - (6 - i) * day));
  }
  function histogram(rows, dates) {
    const counts = dates.map(() => 0);
    for (const stamp of rows) {
      const value = new Date(stamp).getTime();
      if (!stamp || !Number.isFinite(value)) continue;
      const bucket = dates.indexOf(dayKey.format(value));
      if (bucket >= 0) counts[bucket]++;
    }
    return counts;
  }
  function renderMetrics(rows) {
    const repo = scope();
    const summary = data.summary?.[repo];
    const counts = data.processingCounts?.[repo];
    const container = $("overview-metrics");
    const dates = week();
    // Counts come only from the server summary. Curves show the last update of
    // currently open PRs when the complete feed agrees with that snapshot.
    const ready = rows && rows.length === summary?.open;
    const series = (status) =>
      ready
        ? histogram(
            rows.filter((r) => !status || r.processing?.status === status).map((r) => r.updated),
            dates,
          )
        : [];
    const cards = [
      ["PRs abiertos", "pull", "purple", summary?.open, ""],
      ["En curso", "spinner", "blue", counts?.active, "active"],
      ["Bloqueados", "warning", "orange", counts?.blocked, "blocked"],
      ["Integrados", "merge", "green", summary?.integrated, "integrated"],
    ];
    container.replaceChildren(
      ...cards.map(([name, symbol, color, n, status]) => {
        const integrated = status === "integrated";
        const curve = integrated ? [] : series(status);
        const metric = button(
          "metric " + color,
          name + " · " + (n ?? "Sin datos"),
          () => {
            if (integrated) location.hash = integratedHash;
            else openQueue(repo, status);
          },
          span("metric-label flex", icon(symbol), name),
          el("strong", "", n ?? "—"),
        );
        metric.dataset.focusKey = "overview:" + symbol;
        metric.title = integrated
          ? "PRs de Stitch integrados en todo el historial"
          : "Abrir " + name.toLowerCase();
        if (curve.length) {
          metric.title +=
            " · Última actualización de los PRs actuales, últimos 7 días (ART) · " +
            curve.join(" · ");
          metric.append(sparkline(curve, "overview-" + symbol));
        } else metric.append(icon("arrow"));
        return metric;
      }),
    );
  }

  let committedMerges;
  function restoreMerges() {
    if (committedMerges?.repo === scope())
      renderMergesPanel(committedMerges.result, committedMerges.filtered);
  }
  function renderMergesPanel(result, filtered) {
    if (result) committedMerges = { repo: scope(), result, filtered };
    const chart = $("merge-chart");
    const title = head("Merges en GitHub", count(result?.unavailable ? null : result?.total));
    const content = div("merge-body");
    if (!result || result.unavailable) content.append("Historial no disponible.");
    else {
      const dates = week();
      const all = result.total === result.items.length;
      // Do not chart a partial day or invent counts from later pages.
      const coversWeek =
        all ||
        (result.page === 0 &&
          $("order").value !== "old" &&
          result.items.length &&
          dayKey.format(result.items.at(-1).merged) < dates[0]);
      if (result.pending?.length) content.append(span("orange", "Historial incompleto"));
      if (filtered) content.append(span("muted", "Con los filtros del historial"));
      if (coversWeek && !result.pending?.length && result.total) {
        const values = histogram(
          result.items.map((r) => r.merged),
          dates,
        );
        const bars = div("week-bars");
        for (const [i, n] of values.entries()) {
          const bar = svg("svg", { viewBox: "0 0 20 56", "aria-hidden": true });
          const height = (54 * n) / Math.max(1, ...values);
          bar.append(
            svg("rect", { x: 0, y: 56 - height, width: 20, height, rx: 3, fill: "currentColor" }),
          );
          const item = div("", el("strong", "", n), bar, span("", dates[i].slice(-2)));
          item.title = dates[i] + " · " + n;
          bars.append(item);
        }
        content.append("Últimos 7 días · ART", bars);
      } else if (result.items.length) {
        const row = result.items[0];
        content.append(
          span("muted", "Primero en la lista"),
          button(
            "recent-merge",
            "",
            () => mergeDetail(row),
            el("strong", "", row.title),
            span("muted", row.repo + " #" + row.num + " · " + ago(row.merged)),
          ),
        );
      } else content.append("Sin merges en esta vista.");
    }
    const go = button(
      "text-link",
      "",
      () => {
        $("heading").focus();
        $("workspace").scrollIntoView({ block: "start" });
      },
      "Ver historial",
      icon("arrow"),
    );
    go.dataset.focusKey = "merge-history";
    chart.replaceChildren(title, content, go);
  }
  function renderActivity(operations, capacity) {
    renderMeter(capacity);
    const box = $("recent-items");
    const recent = (activityBoard.last?.events ?? [])
      .filter((e) => !scope() || e.repo === scope())
      .slice()
      .sort((a, b) => b.at - a.at);
    const items = recent.slice(0, 5).map((e) => {
      const [label, ...rest] = e.description.split(" · ");
      const tone = label === "Error" ? "pink" : label === "Fin" ? "green" : "blue";
      return div(
        "event flex",
        span(
          "tile " + tone,
          icon(tone === "pink" ? "warning" : tone === "green" ? "check" : "pulse"),
        ),
        div("", el("strong", "", label), span("muted", rest.join(" · "))),
        taskActivity(e.at),
      );
    });
    if (!items.length) {
      for (const op of operations
        .filter((o) => !scope() || o.repo === scope())
        .sort((a, b) => b.at - a.at)
        .slice(0, 5)) {
        const item = div(
          "event flex",
          span("tile " + (op.kind === "wait" ? "orange" : "blue"), icon(op.symbol)),
          div(
            "",
            el("strong", "", op.title),
            span("muted", [op.repo, op.timing].filter(Boolean).join(" · ") || op.detail),
          ),
        );
        item.title = op.detail;
        items.push(item);
      }
    }
    if (activityBoard.offline)
      items.unshift(
        div(
          "quick-hint orange",
          activityBoard.last ? "Sin conexión · Última lectura" : "Actividad no disponible.",
        ),
      );
    box.replaceChildren(...(items.length ? items : [div("empty", "Sin actividad registrada.")]));
  }

  function renderQueue(tasks, rows, content) {
    renderMetrics(rows);
    const title = head("Cola de trabajo", locationLink("#tareas", "Ver tareas", null, "text-link"));
    title.firstChild.append(count(tasks?.length));
    title.lastChild.append(icon("arrow"));
    title.lastChild.onclick = tasksPanel.showAll;
    for (const task of tasks?.slice(0, 5) ?? []) {
      const pr = task.prs[0];
      const [color, symbol] = taskLanes[task.lane];
      const meta =
        pr.repo +
        (pr.num ? " #" + pr.num : "") +
        (task.prs.length > 1 ? " · +" + (task.prs.length - 1) : "");
      const info = span(
        "queue-info",
        el("strong", "truncate", pr.title || task.title),
        span("muted truncate", meta),
      );
      const status = span("queue-state flex " + color, icon(symbol), span("truncate", task.title));
      const children = [logo(pr.repo), info, status, taskActivity(task.updated), icon("next")];
      const item = pr.external
        ? link(pr.repo, pr.num, ...children)
        : button(
            "",
            "",
            () => {
              if (pr.num) prDetail(pr);
              else openProjectView(pr.repo, pr.release ? "releases" : "loops");
            },
            ...children,
          );
      item.className = "queue-item";
      item.dataset.focusKey = "preview:" + meta + ":" + (pr.sha ?? pr.title);
      item.title = task.title + " · " + task.how;
      content.push(item);
    }
    if (!content.length)
      content.push(div("empty", tasks ? "No hay tareas activas." : "Cargando tareas…"));
    $("queue-preview").replaceChildren(title, ...content);
  }

  function loopStatus(repo) {
    const progress = data.loopCapacity?.projects?.[repo];
    if (!data.loopRepos?.includes(repo)) return ["Sin Loops", "muted"];
    if (stopped(repo)) return ["En pausa", "orange"];
    if (progress?.failed) return ["Error de Stitch", "pink"];
    if (!progress?.at) return ["Sin sincronizar", "muted"];
    if (Date.now() - progress.at > 6 * 60000) return ["Sin actualizar", "orange"];
    if (progress.readOnly) return ["Solo lectura", "muted"];
    const policy = data.loopCapacity?.automation?.[repo];
    return policy?.enabled
      ? ["Activo", "green"]
      : policy
        ? ["Manual", "muted"]
        : ["Conectado", "blue"];
  }
  function projectTable(visible) {
    const labels = div(
      "board-columns",
      ...["Proyecto", "PRs", "Loop", "Release"].map((label) => span("", label)),
    );
    const strip = $("project-board").querySelector(".project-cards");
    if (strip && visible.length) strip.prepend(labels);
    for (const [repo, { head: control }] of activityBoard.rows) {
      const [label, tone] = loopStatus(repo);
      const release = data.releases.find((r) => r.repo === repo);
      const version = span("board-version truncate", release?.version ?? "—");
      if (release)
        version.title = release.version + " · " + releaseState(release.state, release.reason)[0];
      control.append(
        span("board-number", data.summary?.[repo]?.open ?? "—"),
        span("board-loop " + tone, span("dot"), label),
        version,
      );
    }
  }
  function renderLoops(visible) {
    const cards = $("loop-cards");
    const detail = button(
      "text-link",
      "",
      () => {
        $("loop-search").focus();
        $("loop-panel").scrollIntoView();
      },
      "Ver tareas",
      icon("arrow"),
    );
    const projects = visible.filter((repo) => data.loopRepos?.includes(repo));
    const entries = projects.map((repo) => {
      const summary = data.summary?.[repo];
      const processing = data.processingCounts?.[repo];
      const progress = data.loopCapacity?.projects?.[repo];
      const stats = div(
        "loop-stats",
        ...[
          [summary?.open, "PRs abiertos"],
          [processing?.active, "En curso"],
          [processing?.blocked, "Bloqueados"],
        ].map(([n, label]) => div("", el("strong", "", n ?? "—"), label)),
      );
      const open = button(
        "text-link",
        "Ver tareas de " + repo,
        () => {
          if (scope() !== repo) selectRepo(repo);
          $("loop-search").focus({ preventScroll: true });
          $("loop-panel").scrollIntoView({ block: "start" });
        },
        "Ver detalle",
        icon("arrow"),
      );
      open.dataset.focusKey = "loops:" + repo;
      const footer = div("flex", open);
      if (data.projectSettings?.some((p) => p.repo === repo) && data.quota) {
        footer.append(
          button(
            "btn",
            "Configurar " + repo,
            () => healthDetail({ tab: "projects", repo }),
            icon("gear"),
            "Configurar",
          ),
        );
      }
      return el(
        "article",
        "card loop-card",
        div("flex", logo(repo), el("h2", "", repo), badge(loopStatus(repo))),
        stats,
        div(
          "muted flex",
          icon("clock"),
          progress?.at ? "Actualizado " + ago(progress.at) : "Sin lectura de Stitch",
        ),
        el(
          "p",
          "",
          progress?.at
            ? progress.optimal +
                " de " +
                progress.goals +
                " objetivos óptimos · " +
                progress.blocked +
                plural(progress.blocked, " bloqueado", " bloqueados")
            : "Consultá las tareas para ver el estado de la conexión.",
        ),
        footer,
      );
    });
    cards.replaceChildren(...entries);
    cards.hidden = !entries.length;
    if (entries.length) $("view-actions").append(detail);
  }

  function display(visible) {
    const focus = captureFocusTarget(document.activeElement);
    renderSidebar();
    const hash = section();
    $("refresh").setAttribute(
      "aria-label",
      hash === "#loops" ? "Actualizar loops" : "Actualizar panel",
    );
    $("settings-view").hidden = !onSettings();
    $("loop-cards").hidden = true;
    const settings = $("loop-settings");
    if (hash === "#loops") $("hero").querySelector(".actions").append(settings);
    else $("account-service").before(settings);
    $("loop-import").hidden = hash !== "#loops" || !data.canImportLoops;
    const actions = $("view-actions");
    actions.replaceChildren();
    if (hash === "#prs")
      actions.append(locationLink("#procesamiento", "Mapa de lotes", "dashboard"));
    if (diagnostics()) actions.append(locationLink("#prs", "Ver pull requests", "pull"));
    if (hash === "#releases") {
      const historyLink = locationLink("#resumen", "Ver merges", "merge");
      historyLink.onclick = () =>
        window.addEventListener(
          "hashchange",
          () => {
            $("heading").focus();
            $("workspace").scrollIntoView();
          },
          { once: true },
        );
      actions.append(historyLink);
    }
    if (hash === "#tareas")
      actions.append(
        locationLink(integratedHash, "PRs integrados", "merge", "text-link"),
        button("btn", "Estado del worker", () => healthDetail(), icon("cpu"), "Worker"),
      );
    if (hash === "#loops") renderLoops(visible);
    if (onSettings()) renderSettings();
    if (overview()) {
      tasksPanel.display();
      if (!scope() && !location.search) renderMergesPanel(data.merges, false);
      else
        $("merge-chart").replaceChildren(
          head("Merges en GitHub"),
          div("quick-hint", "Consultando el historial…"),
        );
    }
    $("view-description").textContent =
      {
        "#prs": "Revisión y controles de integración de Stitch.",
        "#tareas": "Seguimiento de revisiones, controles y esperas por actividad reciente.",
        "#loops": "Automatización y capacidad de cada repositorio.",
        "#releases": "Historial de versiones y despliegues por proyecto.",
        "#configuracion": "Preferencias de este espacio de trabajo.",
      }[hash] ?? "";
    restoreFocusIfUnfocused(focus);
  }
  activityBoard.workspace = {
    display,
    renderQueue,
    renderWorkerStatus,
    renderActivity,
    renderMergesPanel,
    projectTable,
    restoreMerges,
  };
  let dayTheme = false;
  try {
    dayTheme = localStorage.getItem("stitch-theme") === "light";
  } catch {}
  setTheme(dayTheme);
  renderWorkerStatus();
  if (overview()) projectTable(visibleRepos());
  display(visibleRepos());
}
