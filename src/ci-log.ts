import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Overlap = { throttled?: number; paused?: number };
type Step = { name: string; duration_s?: number; result?: string | null; overlap_s?: Overlap };
type Job = {
  repo: string;
  target: string;
  runner: string;
  started: string;
  host: string;
  job?: string | null;
  job_id?: number;
  conclusion?: string | null;
  queue_s?: number;
  jit_s?: number;
  vm_to_job_s?: number;
  vm_s?: number;
  job_s?: number;
  cleanup_s?: number;
  vm_overlap_s?: Overlap;
  steps?: Step[];
};
type Report = {
  updated: number;
  jobs: Job[];
  events: [number, string][];
  error?: boolean;
};

type StatusTone = "ok" | "bad" | "warn" | "muted";
type StatusDisplay = { label: string; tone: StatusTone };

const TIME_ZONE = "America/Argentina/Buenos_Aires";
const STALE_MS = 120000;
const REFRESH_MS = 45000;
const REPORT_ERROR_TEXT =
  "No se pudo leer el último informe de CI porque el archivo está dañado o incompleto. Reintentá en unos segundos con Actualizar.";

const CONCLUSION_STATUS: Record<string, StatusDisplay> = {
  success: { label: "Exitoso", tone: "ok" },
  failure: { label: "Fallido", tone: "bad" },
  startup_failure: { label: "Fallido", tone: "bad" },
  cancelled: { label: "Cancelado", tone: "muted" },
  canceled: { label: "Cancelado", tone: "muted" },
  stale: { label: "Cancelado", tone: "muted" },
  skipped: { label: "Omitido", tone: "muted" },
  timed_out: { label: "Tiempo agotado", tone: "bad" },
  action_required: { label: "Acción requerida", tone: "warn" },
  neutral: { label: "Neutral", tone: "muted" },
  in_progress: { label: "En curso", tone: "warn" },
  running: { label: "En curso", tone: "warn" },
  queued: { label: "En curso", tone: "warn" },
};

const HOST_STATUS: Record<string, StatusDisplay> = {
  running: { label: "En curso", tone: "warn" },
  returned: { label: "VM finalizada", tone: "muted" },
  incomplete: { label: "Sin cierre", tone: "warn" },
};

const datePartsFormatter = new Intl.DateTimeFormat("es-AR", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function defaultReportPath() {
  return join(process.env.DATA_DIR || "./data", "ci-log.json");
}

const esc = (s: unknown) => Bun.escapeHTML(String(s));

const duration = (n?: number) =>
  typeof n === "number" && Number.isFinite(n)
    ? n >= 60
      ? Math.floor(n / 60) + "m " + Math.floor(n % 60) + "s"
      : Number(n.toFixed(1)) + "s"
    : "—";

function extractBaParts(date: Date) {
  const parts = datePartsFormatter.formatToParts(date);
  let year = "";
  let month = "";
  let day = "";
  let hour = "";
  let minute = "";
  let second = "";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = part.value === "24" ? "00" : part.value;
    else if (part.type === "minute") minute = part.value;
    else if (part.type === "second") second = part.value;
  }
  return { year, month, day, hour, minute, second };
}

function formatBuenosAiresTime(t: string | number, now = Date.now()) {
  const date = new Date(t);
  if (Number.isNaN(date.getTime())) return "—";
  const target = extractBaParts(date);
  const current = extractBaParts(new Date(now));
  const todayKey = `${current.year}-${current.month}-${current.day}`;
  const prev = new Date(
    Date.UTC(Number(current.year), Number(current.month) - 1, Number(current.day) - 1),
  );
  const yesterdayKey = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}-${String(prev.getUTCDate()).padStart(2, "0")}`;
  const targetKey = `${target.year}-${target.month}-${target.day}`;
  const time = `${target.hour}:${target.minute}:${target.second}`;
  if (targetKey === todayKey) return `Hoy ${time}`;
  if (targetKey === yesterdayKey) return `Ayer ${time}`;
  return `${target.day}/${target.month} ${time}`;
}

function jobStatus(conclusion?: string | null, host?: string): StatusDisplay {
  const key = typeof conclusion === "string" ? conclusion.trim().toLowerCase() : "";
  if (key) return CONCLUSION_STATUS[key] ?? { label: "Neutral", tone: "muted" };
  const hostKey = typeof host === "string" ? host.trim().toLowerCase() : "";
  return HOST_STATUS[hostKey] ?? { label: "Sin cierre", tone: "muted" };
}

function stepStatus(result?: string | null): StatusDisplay {
  const key = typeof result === "string" ? result.trim().toLowerCase() : "";
  if (!key) return { label: "—", tone: "muted" };
  return CONCLUSION_STATUS[key] ?? { label: "Neutral", tone: "muted" };
}

function jobKey(j: Job) {
  return `${j.target}|${j.runner}|${j.started}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function isValidJob(value: unknown): value is Job {
  if (!isPlainObject(value)) return false;
  if (
    typeof value.repo !== "string" ||
    typeof value.target !== "string" ||
    typeof value.runner !== "string" ||
    typeof value.started !== "string" ||
    typeof value.host !== "string" ||
    !isOptionalString(value.job) ||
    !isOptionalString(value.conclusion)
  )
    return false;
  if (value.steps !== undefined) {
    if (!Array.isArray(value.steps)) return false;
    for (const step of value.steps) {
      if (!isPlainObject(step) || typeof step.name !== "string" || !isOptionalString(step.result))
        return false;
    }
  }
  return true;
}

function isValidEvent(value: unknown): value is [number, string] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    typeof value[1] === "string"
  );
}

function parseReport(value: unknown): Report | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.updated !== "number" || !Number.isFinite(value.updated) || value.updated < 0)
    return null;
  if (!Array.isArray(value.jobs) || !Array.isArray(value.events)) return null;
  if (!value.jobs.every(isValidJob) || !value.events.every(isValidEvent)) return null;
  return {
    updated: value.updated,
    jobs: value.jobs,
    events: value.events,
    error: false,
  };
}

export async function loadCiReport(filePath = defaultReportPath()): Promise<Report> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) return { updated: 0, jobs: [], events: [], error: false };
  try {
    const raw = await file.text();
    const parsed = parseReport(JSON.parse(raw));
    if (parsed) return parsed;
  } catch {
    // Fall through to structured error payload.
  }
  return { updated: 0, jobs: [], events: [], error: true };
}

const chevronIcon =
  '<svg class="chevron" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8l5 5 5-5"/></svg>';
const pauseIcon =
  '<svg viewBox="0 0 20 20" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="5" y="4" width="3.5" height="12" rx="1"/><rect x="11.5" y="4" width="3.5" height="12" rx="1"/></svg>';
const refreshIcon =
  '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 10a6 6 0 1 1-1.76-4.24L16 7.5"/><path d="M16 3.5v4h-4"/></svg>';

function renderJob(j: Job, first: boolean, now: number) {
  const run = /^stitch-(?:direct|pc)-(\d+)$/.exec(j.target)?.[1];
  const url =
    run && /^[\w.-]+\/[\w.-]+$/.test(j.repo)
      ? `https://github.com/${j.repo}/actions/runs/${run}${Number.isSafeInteger(j.job_id) ? "/job/" + j.job_id : ""}`
      : "";
  const status = jobStatus(j.conclusion, j.host);
  const metrics = [
    ["Cola", j.queue_s, false],
    ["Registro", j.jit_s, false],
    ["VM → job", j.vm_to_job_s, false],
    ["Job", j.job_s, false],
    ["VM total", j.vm_s, false],
    ["Limitado", j.vm_overlap_s?.throttled, true],
    ["Pausa", j.vm_overlap_s?.paused, false],
    ["Limpieza", j.cleanup_s, false],
  ] as const;
  return `<details class="job-card" data-job-key="${esc(jobKey(j))}"${first ? " open" : ""}><summary><span class="job-title"><b>${esc(j.repo.split("/").at(-1))}</b><span class="sep">·</span><span>${esc(j.job || j.target)}</span><time>${esc(formatBuenosAiresTime(j.started, now))}</time></span><span class="job-status"><span class="badge ${status.tone}">${esc(status.label)}</span>${chevronIcon}</span></summary>
<section class="job-body"><div class="metrics">${metrics.map(([name, n, warnPositive]) => `<div class="metric"><span>${name}</span><b${warnPositive && typeof n === "number" && n > 0 ? ' class="warn-val"' : ""}>${duration(n)}</b></div>`).join("")}</div>
${
  j.steps?.length
    ? `<div class="table-wrap"><table><thead><tr><th>Paso</th><th>Estado</th><th class="num">Tiempo</th><th class="num">Limitado</th><th class="num">Pausa</th></tr></thead><tbody>${j.steps
        .map((s) => {
          const st = stepStatus(s.result);
          const throttled = s.overlap_s?.throttled;
          return `<tr><td>${esc(s.name)}</td><td><span class="badge ${st.tone}">${esc(st.label)}</span></td><td class="num">${duration(s.duration_s)}</td><td class="num${typeof throttled === "number" && throttled > 0 ? " warn-val" : " muted-val"}">${duration(throttled)}</td><td class="num muted-val">${duration(s.overlap_s?.paused)}</td></tr>`;
        })
        .join("")}</tbody></table></div>`
    : '<p class="empty-steps">Pasos aún no disponibles.</p>'
}
<div class="job-foot"><span>Runner: ${esc(j.runner)} · ${esc(j.target)}</span>${url ? `<a target="_blank" rel="noreferrer" href="${url}">Logs completos en GitHub ↗</a>` : ""}</div></section></details>`;
}

function renderEvents(events: [number, string][], now: number) {
  if (!events.length) return '<div class="empty-events">Sin eventos recientes.</div>';
  return events
    .map(
      ([t, m]) =>
        `<div class="event-row"><time>${esc(formatBuenosAiresTime(t, now))}</time><span>${esc(m)}</span></div>`,
    )
    .join("");
}

function clientScript(updated: number, local: boolean) {
  const safeUpdated = Number.isFinite(updated) ? updated : 0;
  if (local) {
    return `const updated=${safeUpdated};document.getElementById("refresh").onclick=()=>location.reload();setInterval(()=>{if(updated&&Date.now()-updated>${STALE_MS})document.getElementById("stale").hidden=false;if(!document.hidden&&!document.querySelector("details:not(:first-of-type)[open]")&&!window.scrollY&&!String(getSelection()||""))location.reload();},${REFRESH_MS});`;
  }
  return `(() => {
  const TIME_ZONE = ${JSON.stringify(TIME_ZONE)};
  const STALE_MS = ${STALE_MS};
  const REFRESH_MS = ${REFRESH_MS};
  const REPORT_ERROR_TEXT = ${JSON.stringify(REPORT_ERROR_TEXT)};
  const CONCLUSION_STATUS = ${JSON.stringify(CONCLUSION_STATUS)};
  const HOST_STATUS = ${JSON.stringify(HOST_STATUS)};
  const CHEVRON_SVG = ${JSON.stringify(chevronIcon)};
  const PAUSE_SVG = ${JSON.stringify(pauseIcon)};
  const PLAY_SVG = '<svg viewBox="0 0 20 20" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M6 4.5v11l9-5.5-9-5.5Z"/></svg>';
  const dtf = new Intl.DateTimeFormat("es-AR", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const duration = (n) => typeof n === "number" && Number.isFinite(n) ? (n >= 60 ? Math.floor(n / 60) + "m " + Math.floor(n % 60) + "s" : Number(n.toFixed(1)) + "s") : "—";
  const partsOf = (d) => {
    const out = { year: "", month: "", day: "", hour: "", minute: "", second: "" };
    for (const p of dtf.formatToParts(d)) {
      if (p.type in out) out[p.type] = p.type === "hour" && p.value === "24" ? "00" : p.value;
    }
    return out;
  };
  const fmtTime = (t, now) => {
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return "—";
    const tg = partsOf(d);
    const cur = partsOf(new Date(now));
    const todayKey = cur.year + "-" + cur.month + "-" + cur.day;
    const prev = new Date(Date.UTC(Number(cur.year), Number(cur.month) - 1, Number(cur.day) - 1));
    const yKey = prev.getUTCFullYear() + "-" + String(prev.getUTCMonth() + 1).padStart(2, "0") + "-" + String(prev.getUTCDate()).padStart(2, "0");
    const tKey = tg.year + "-" + tg.month + "-" + tg.day;
    const clock = tg.hour + ":" + tg.minute + ":" + tg.second;
    if (tKey === todayKey) return "Hoy " + clock;
    if (tKey === yKey) return "Ayer " + clock;
    return tg.day + "/" + tg.month + " " + clock;
  };
  const jobSt = (c, h) => {
    const ck = typeof c === "string" ? c.trim().toLowerCase() : "";
    if (ck) return CONCLUSION_STATUS[ck] || { label: "Neutral", tone: "muted" };
    const hk = typeof h === "string" ? h.trim().toLowerCase() : "";
    return HOST_STATUS[hk] || { label: "Sin cierre", tone: "muted" };
  };
  const stepSt = (r) => {
    const rk = typeof r === "string" ? r.trim().toLowerCase() : "";
    if (!rk) return { label: "—", tone: "muted" };
    return CONCLUSION_STATUS[rk] || { label: "Neutral", tone: "muted" };
  };
  const keyOf = (j) => j.target + "|" + j.runner + "|" + j.started;
  const renderJob = (j, open, now) => {
    const run = /^stitch-(?:direct|pc)-(\\d+)$/.exec(j.target)?.[1];
    const url = run && /^[\\w.-]+\\/[\\w.-]+$/.test(j.repo)
      ? "https://github.com/" + j.repo + "/actions/runs/" + run + (Number.isSafeInteger(j.job_id) ? "/job/" + j.job_id : "")
      : "";
    const st = jobSt(j.conclusion, j.host);
    const metrics = [
      ["Cola", j.queue_s, false],
      ["Registro", j.jit_s, false],
      ["VM → job", j.vm_to_job_s, false],
      ["Job", j.job_s, false],
      ["VM total", j.vm_s, false],
      ["Limitado", j.vm_overlap_s?.throttled, true],
      ["Pausa", j.vm_overlap_s?.paused, false],
      ["Limpieza", j.cleanup_s, false],
    ];
    const repoShort = String(j.repo).split("/").at(-1) || j.repo;
    const stepsHtml = Array.isArray(j.steps) && j.steps.length
      ? '<div class="table-wrap"><table><thead><tr><th>Paso</th><th>Estado</th><th class="num">Tiempo</th><th class="num">Limitado</th><th class="num">Pausa</th></tr></thead><tbody>' +
        j.steps.map((s) => {
          const sst = stepSt(s.result);
          const th = s.overlap_s?.throttled;
          return "<tr><td>" + esc(s.name) + '</td><td><span class="badge ' + sst.tone + '">' + esc(sst.label) + '</span></td><td class="num">' + duration(s.duration_s) + '</td><td class="num' + (typeof th === "number" && th > 0 ? " warn-val" : " muted-val") + '">' + duration(th) + '</td><td class="num muted-val">' + duration(s.overlap_s?.paused) + "</td></tr>";
        }).join("") + "</tbody></table></div>"
      : '<p class="empty-steps">Pasos aún no disponibles.</p>';
    return '<details class="job-card" data-job-key="' + esc(keyOf(j)) + '"' + (open ? " open" : "") + '><summary><span class="job-title"><b>' + esc(repoShort) + '</b><span class="sep">·</span><span>' + esc(j.job || j.target) + "</span><time>" + esc(fmtTime(j.started, now)) + '</time></span><span class="job-status"><span class="badge ' + st.tone + '">' + esc(st.label) + "</span>" + CHEVRON_SVG + '</span></summary><section class="job-body"><div class="metrics">' +
      metrics.map(([name, n, warnPos]) => '<div class="metric"><span>' + name + "</span><b" + (warnPos && typeof n === "number" && n > 0 ? ' class="warn-val"' : "") + ">" + duration(n) + "</b></div>").join("") +
      "</div>" + stepsHtml + '<div class="job-foot"><span>Runner: ' + esc(j.runner) + " · " + esc(j.target) + "</span>" + (url ? '<a target="_blank" rel="noreferrer" href="' + url + '">Logs completos en GitHub ↗</a>' : "") + "</div></section></details>";
  };

  let lastUpdated = ${safeUpdated};
  let autoActive = true;
  let loading = false;
  const autoToggle = document.getElementById("auto-toggle");
  const autoDot = document.getElementById("auto-dot");
  const autoLabel = document.getElementById("auto-label");
  const autoIcon = document.getElementById("auto-icon");
  const refreshBtn = document.getElementById("refresh");
  const ageEl = document.getElementById("age");
  const staleEl = document.getElementById("stale");
  const jobsCountEl = document.getElementById("jobs-count");
  const jobsListEl = document.getElementById("jobs-list");
  const eventsListEl = document.getElementById("events-list");
  const authBannerEl = document.getElementById("auth-banner");
  const reportErrorEl = document.getElementById("report-error");
  const reportErrorTextEl = document.getElementById("report-error-text");

  const setAuto = (active) => {
    autoActive = active;
    if (!autoToggle) return;
    autoToggle.setAttribute("aria-pressed", String(active));
    autoDot.classList.toggle("paused", !active);
    autoLabel.textContent = active ? "Auto: activa (45 s)" : "Auto: en pausa";
    autoIcon.innerHTML = active ? PAUSE_SVG : PLAY_SVG;
  };
  const updateStale = () => {
    if (!staleEl) return;
    staleEl.hidden = !(lastUpdated > 0 && Date.now() - lastUpdated > STALE_MS);
  };
  const applyReport = (data) => {
    const now = Date.now();
    const prevScrollX = window.scrollX;
    const prevScrollY = window.scrollY;
    const existingDetails = jobsListEl.querySelectorAll("details[data-job-key]");
    const hadJobs = existingDetails.length > 0;
    const openKeys = new Set();
    for (const el of existingDetails) {
      if (el.open) openKeys.add(el.getAttribute("data-job-key"));
    }
    lastUpdated = typeof data.updated === "number" && Number.isFinite(data.updated) ? data.updated : 0;
    ageEl.textContent = lastUpdated ? "Actualizado " + fmtTime(lastUpdated, now) : "Esperando el primer informe de la PC";
    updateStale();
    authBannerEl.hidden = true;
    if (data.error) {
      reportErrorTextEl.textContent = REPORT_ERROR_TEXT;
      reportErrorEl.hidden = false;
    } else {
      reportErrorEl.hidden = true;
    }
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    const events = Array.isArray(data.events) ? data.events : [];
    jobsCountEl.textContent = String(jobs.length);
    jobsListEl.innerHTML = jobs.length
      ? jobs.map((j, i) => renderJob(j, hadJobs ? openKeys.has(keyOf(j)) : i === 0, now)).join("")
      : '<p class="empty-jobs">Sin jobs registrados en esta ventana.</p>';
    eventsListEl.innerHTML = events.length
      ? events.map(([t, m]) => '<div class="event-row"><time>' + esc(fmtTime(t, now)) + "</time><span>" + esc(m) + "</span></div>").join("")
      : '<div class="empty-events">Sin eventos recientes.</div>';
    window.scrollTo(prevScrollX, prevScrollY);
  };
  const refreshData = async () => {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    try {
      const res = await fetch("/dashboard/ci/data", { headers: { Accept: "application/json" } });
      if (res.status === 401) {
        authBannerEl.hidden = false;
        setAuto(false);
        return;
      }
      if (!res.ok) throw Error("HTTP " + res.status);
      const data = await res.json();
      applyReport(data);
    } catch {
      reportErrorTextEl.textContent = "No se pudieron actualizar los datos de CI. Reintentá en unos segundos con Actualizar.";
      reportErrorEl.hidden = false;
    } finally {
      loading = false;
      refreshBtn.disabled = false;
    }
  };
  if (autoToggle) autoToggle.onclick = () => setAuto(!autoActive);
  refreshBtn.onclick = () => void refreshData();
  setInterval(() => {
    updateStale();
    if (autoActive && !document.hidden) void refreshData();
  }, REFRESH_MS);
})();`;
}

export function ciPage(data: Report, nonce: string, local = false, now = Date.now()) {
  const stale = data.updated > 0 && now - data.updated > STALE_MS;
  const ageText = data.updated
    ? "Actualizado " + formatBuenosAiresTime(data.updated, now)
    : "Esperando el primer informe de la PC";
  return `<!doctype html><html lang="es-AR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stitch · CI en la PC</title>
<style nonce="${nonce}">
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:#0f131c;color:#dfe2ee;font:14px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.topbar{position:sticky;top:0;z-index:20;background:rgba(28,32,40,.95);backdrop-filter:blur(8px);border-bottom:1px solid #2b3544}
.topbar-inner{max-width:960px;margin:0 auto;padding:12px 24px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
.nav-links,.controls{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.nav-links{gap:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.nav-links a{color:#bbcabf;text-decoration:none}
.nav-links a:hover{color:#dfe2ee}
.nav-links a.primary-link{color:#4edea3}
.nav-links a.primary-link:hover{color:#6ffbbe}
.brand-text{color:#dfe2ee;font-weight:600;letter-spacing:.04em}
.btn{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:8px;background:#181c24;border:1px solid #3c4a42;color:#dfe2ee;font:500 12px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer;transition:background .15s,border-color .15s}
.btn:hover:not(:disabled){background:#262a33;border-color:#566860}
.btn:disabled{opacity:.6;cursor:wait}
.btn:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid #4edea3;outline-offset:2px}
.dot{width:8px;height:8px;border-radius:999px;background:#4edea3;flex-shrink:0}
.dot.paused{background:#86948a}
main{max-width:960px;margin:0 auto;padding:32px 24px 56px}
.hero{margin-bottom:24px}
h1{margin:0 0 6px;font-size:24px;line-height:32px;letter-spacing:-.015em;font-weight:600;color:#dfe2ee}
.subtitle{margin:0;color:#bbcabf;font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
h2{margin:28px 0 12px;font-size:16px;line-height:24px;font-weight:600;color:#dfe2ee}
.banner{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-radius:10px;margin:0 0 16px;font-size:13px;line-height:1.5}
.banner[hidden]{display:none}
.banner.warn{background:rgba(227,170,0,.14);border:1px solid rgba(255,198,64,.4);color:#ffdf9f}
.banner.bad{background:rgba(255,121,121,.14);border:1px solid rgba(255,179,176,.4);color:#ffdad8}
.banner-link{color:#4edea3;font-weight:600;text-decoration:none;white-space:nowrap}
.banner-link:hover{text-decoration:underline}
.job-card{background:#1c2028;border:1px solid #303b48;border-radius:12px;margin:12px 0;overflow:hidden}
.job-card summary{list-style:none;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:14px 16px;cursor:pointer;transition:background .15s}
.job-card summary::-webkit-details-marker{display:none}
.job-card summary:hover{background:#232833}
.job-title{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 10px;min-width:0;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
.job-title b{color:#dfe2ee;font-weight:600}
.job-title .sep{color:#86948a}
.job-title time{color:#bbcabf;font-size:11px;font-variant-numeric:tabular-nums}
.job-status{display:inline-flex;align-items:center;gap:10px;flex-shrink:0}
.chevron{color:#bbcabf;transition:transform .15s}
.job-card[open] .chevron{transform:rotate(180deg)}
.badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:6px;font:500 11px/16px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap}
.badge.ok{background:rgba(16,185,129,.16);color:#4edea3}
.badge.bad{background:rgba(255,121,121,.16);color:#ffb3b0}
.badge.warn{background:rgba(227,170,0,.16);color:#ffc640}
.badge.muted{background:#31353e;color:#bbcabf}
.job-body{border-top:1px solid #303b48;padding:16px;background:rgba(24,28,36,.55)}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.metric{padding:10px 12px;border-radius:8px;background:#0a0e16;border:1px solid rgba(60,74,66,.65)}
.metric span{display:block;color:#bbcabf;font:500 11px/16px ui-monospace,SFMono-Regular,Menlo,monospace}
.metric b{display:block;margin-top:2px;color:#dfe2ee;font:500 13px/18px ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
.warn-val{color:#ffc640!important}
.muted-val{color:#bbcabf}
.table-wrap{margin-top:14px;overflow-x:auto;border:1px solid #303b48;border-radius:8px}
table{width:100%;border-collapse:collapse;text-align:left;background:#1c2028}
thead tr{background:#0a0e16;border-bottom:1px solid #303b48}
th,td{padding:8px 12px;font-size:12px}
th{color:#bbcabf;font:500 11px/16px ui-monospace,SFMono-Regular,Menlo,monospace}
tbody tr{border-top:1px solid rgba(48,59,72,.75)}
tbody tr:first-child{border-top:0}
tbody tr:hover{background:rgba(38,42,51,.55)}
td:first-child{min-width:140px;overflow-wrap:anywhere;color:#dfe2ee}
th.num,td.num{text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.empty-steps,.empty-jobs,.footnote{color:#bbcabf;font-size:12px;margin:14px 0 0}
.job-foot{margin-top:14px;padding-top:2px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font:11px/16px ui-monospace,SFMono-Regular,Menlo,monospace;color:#bbcabf;overflow-wrap:anywhere}
.job-foot a{color:#4edea3;text-decoration:none;font-size:12px;white-space:nowrap}
.job-foot a:hover{color:#6ffbbe;text-decoration:underline}
.events-card{background:#0a0e16;border:1px solid #303b48;border-radius:12px;padding:16px;font:12px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:440px;overflow:auto;display:flex;flex-direction:column;gap:8px}
.event-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;overflow-wrap:anywhere}
.event-row time{color:#bbcabf;font-variant-numeric:tabular-nums;flex-shrink:0}
.event-row span{color:#dfe2ee}
.empty-events{color:#bbcabf}
@media (max-width:640px){
  .topbar-inner,main{padding-left:16px;padding-right:16px}
  .metrics{grid-template-columns:repeat(2,minmax(0,1fr))}
}
</style>
<header class="topbar"><div class="topbar-inner"><div class="nav-links">${local ? '<span class="brand-text">STITCH</span>' : '<a href="/dashboard">← Stitch</a>'}<a class="primary-link" href="#events">Eventos del agente</a></div><div class="controls">${local ? "" : `<button id="auto-toggle" class="btn" type="button" aria-pressed="true"><span id="auto-dot" class="dot"></span><span id="auto-label">Auto: activa (45 s)</span><span id="auto-icon">${pauseIcon}</span></button>`}<button id="refresh" class="btn" type="button">${refreshIcon}<span>Actualizar</span></button></div></div></header>
<main>
<section class="hero"><h1>CI en la PC</h1><p class="subtitle"><span>Últimas 24 h · Hora de Buenos Aires ·</span><span id="age">${esc(ageText)}</span><span id="stale" class="badge warn"${stale ? "" : " hidden"}>Datos desactualizados</span></p></section>
<div id="auth-banner" class="banner warn" role="alert" hidden><span>Tu sesión venció. Iniciá sesión de nuevo para seguir viendo las actualizaciones de CI.</span><a class="banner-link" href="/dashboard/login?next=%2Fdashboard%2Fci">Ingresar con GitHub →</a></div>
<div id="report-error" class="banner bad" role="alert"${data.error ? "" : " hidden"}><span id="report-error-text">${REPORT_ERROR_TEXT}</span></div>
<section><h2>Jobs recientes · <span id="jobs-count">${data.jobs.length}</span></h2>
<div id="jobs-list">${data.jobs.map((j, i) => renderJob(j, i === 0, now)).join("") || '<p class="empty-jobs">Sin jobs registrados en esta ventana.</p>'}</div>
<p class="footnote">La limitación permite ráfagas de CPU. Las pausas también pueden deberse a memoria o sensores. Estos tiempos ya están incluidos en el total de la VM.</p></section>
<section id="events"><h2>Eventos del agente</h2><article id="events-list" class="events-card">${renderEvents(data.events, now)}</article></section>
</main>
<script nonce="${nonce}">${clientScript(data.updated, local)}</script></html>`;
}

export async function ciDashboard(nonce: string, filePath = defaultReportPath()) {
  return ciPage(await loadCiReport(filePath), nonce);
}

if (import.meta.main) {
  const raw = await Bun.stdin.text();
  if (Buffer.byteLength(raw) > 500000) throw Error("Oversized report");
  const data = parseReport(JSON.parse(raw));
  if (
    !data ||
    !Number.isSafeInteger(data.updated) ||
    data.jobs.length > 30 ||
    data.events.length > 150
  )
    throw Error("Invalid report");
  const html = ciPage(data, "local", true);
  if (process.argv[2] === "receive") {
    const targetPath = defaultReportPath();
    writeFileSync(targetPath + ".tmp", raw, { mode: 0o600 });
    renameSync(targetPath + ".tmp", targetPath);
  } else console.log(html);
}
