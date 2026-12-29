import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Overlap = { throttled: number; paused: number };
type Job = {
  repo: string;
  target: string;
  runner: string;
  started: string;
  host: string;
  job?: string;
  job_id?: number;
  conclusion?: string;
  queue_s?: number;
  jit_s?: number;
  vm_to_job_s?: number;
  vm_s?: number;
  job_s?: number;
  cleanup_s?: number;
  vm_overlap_s?: Overlap;
  steps?: { name: string; duration_s?: number; result?: string; overlap_s?: Overlap }[];
};
type Report = { updated: number; jobs: Job[]; events: [number, string][] };
const path = join(process.env.DATA_DIR || "./data", "ci-log.json");
const esc = (s: unknown) => Bun.escapeHTML(String(s));
const duration = (n?: number) =>
  typeof n === "number"
    ? n >= 60
      ? Math.floor(n / 60) + "m " + Math.floor(n % 60) + "s"
      : Number(n.toFixed(1)) + "s"
    : "—";
const clock = (t: string | number) =>
  new Date(t).toLocaleTimeString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour12: false,
  });
function job(j: Job, first: boolean) {
  const run = /^stitch-(?:direct|pc)-(\d+)$/.exec(j.target)?.[1];
  const url =
    run && /^[\w.-]+\/[\w.-]+$/.test(j.repo)
      ? `https://github.com/${j.repo}/actions/runs/${run}${Number.isSafeInteger(j.job_id) ? "/job/" + j.job_id : ""}`
      : "";
  const status =
    j.conclusion ||
    (j.host === "running"
      ? "En curso"
      : j.host === "returned"
        ? "VM finalizada"
        : j.host === "incomplete"
          ? "Sin cierre"
          : j.host);
  const metrics = [
    ["Cola", j.queue_s],
    ["Registro", j.jit_s],
    ["VM → job", j.vm_to_job_s],
    ["Job", j.job_s],
    ["VM total", j.vm_s],
    ["Limitado", j.vm_overlap_s?.throttled],
    ["Pausa", j.vm_overlap_s?.paused],
    ["Limpieza", j.cleanup_s],
  ] as const;
  return `<details ${first ? "open" : ""}><summary><time>${clock(j.started)}</time> <b>${esc(j.repo.split("/").at(-1))}</b> · ${esc(j.job || j.target)} <strong class="${status === "success" ? "ok" : status === "failure" ? "bad" : ""}">${esc(status)}</strong></summary>
 <section><div class="metrics">${metrics.map(([name, n]) => `<div>${name}<b>${duration(n)}</b></div>`).join("")}</div>
 ${j.steps?.length ? `<div class="scroll"><table><thead><tr><th>Paso</th><th>Estado</th><th>Tiempo</th><th>Limitado</th><th>Pausa</th></tr></thead><tbody>${j.steps.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.result || "—")}</td><td>${duration(s.duration_s)}</td><td>${duration(s.overlap_s?.throttled)}</td><td>${duration(s.overlap_s?.paused)}</td></tr>`).join("")}</tbody></table></div>` : "<p>Pasos aún no disponibles.</p>"}
 <p>${esc(j.runner)} · ${esc(j.target)} ${url ? `<a target="_blank" rel="noreferrer" href="${url}">Logs completos en GitHub ↗</a>` : ""}</p></section></details>`;
}
export function ciPage(data: Report, nonce: string, local = false) {
  const stale = Date.now() - data.updated > 120000;
  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stitch · CI en la PC</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#10151e;color:#edf2fb;font:15px/1.55 system-ui}main{max-width:1080px;margin:auto;padding:32px 5%}header,summary,p{overflow-wrap:anywhere}a,.ok{color:#72dfc0}a{margin-right:16px}h1{margin:12px 0 0;letter-spacing:-1px}h2{font-size:18px;margin-top:32px}time,p,.metrics{color:#abbcd1}time{font:13px monospace;margin-right:10px}details,article{background:#192230;border:1px solid #303f53;border-radius:12px;margin:10px 0}summary,section,article{padding:15px}summary{cursor:pointer}summary:hover{background:#202e40}strong{color:#ffce81;margin-left:8px}.bad{color:#ff938f}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(95px,1fr));gap:12px;font-size:13px}.metrics b{display:block;color:white;font-size:19px}.scroll{overflow:auto}table{width:100%;text-align:left;border-collapse:collapse;margin-top:18px;font-size:13px}td,th{padding:8px;border-bottom:1px solid #344256}td:first-child{overflow-wrap:anywhere;min-width:140px}article{font:13px/1.9 monospace;overflow-wrap:anywhere;max-height:440px;overflow:auto}button{background:#25364c;border:1px solid #506682;color:white;padding:8px 14px;border-radius:8px;cursor:pointer}button:focus-visible,summary:focus-visible{outline:2px solid #72dfc0}
</style><main><header>${local ? "STITCH" : '<a href="/dashboard">← Stitch</a>'} · <a href="#events">Eventos del agente</a><button id="refresh">Actualizar</button>
<h1>CI en la PC</h1><p>Últimas 24 h · Hora de Buenos Aires · <span id="age">${data.updated ? "Actualizado " + clock(data.updated) : "Esperando el primer informe de la PC"}</span> <strong id="stale" ${stale && data.updated ? "" : "hidden"}>Datos desactualizados</strong></p></header>
<h2>Jobs recientes · ${data.jobs.length}</h2>
${data.jobs.map((j, i) => job(j, i === 0)).join("") || "<p>Sin jobs registrados en esta ventana.</p>"}
<p>La limitación permite ráfagas de CPU. Las pausas también pueden deberse a memoria o sensores. Estos tiempos ya están incluidos en el total de la VM.</p>
<h2 id="events">Eventos del agente</h2><article>${data.events.map(([t, m]) => `<div><time>${clock(t)}</time>${esc(m)}</div>`).join("") || "Sin eventos recientes."}</article></main>
<script nonce="${nonce}">document.getElementById("refresh").onclick=()=>location.reload();setInterval(()=>{if(${Number(data.updated)}&&Date.now()-${Number(data.updated)}>120000)document.getElementById("stale").hidden=false;if(!document.hidden&&!document.querySelector("details:not(:first-of-type)[open]")&&!window.scrollY&&!String(getSelection()))location.reload()},45000)</script></html>`;
}
export async function ciDashboard(nonce: string) {
  const file = Bun.file(path);
  return ciPage(
    (await file.exists()) ? await file.json() : { updated: 0, jobs: [], events: [] },
    nonce,
  );
}
if (import.meta.main) {
  const raw = await Bun.stdin.text();
  if (Buffer.byteLength(raw) > 500000) throw Error("Oversized report");
  const data = JSON.parse(raw);
  if (!Number.isSafeInteger(data.updated) || data.jobs.length > 30 || data.events.length > 150)
    throw Error("Invalid report");
  const html = ciPage(data, "local", true);
  if (process.argv[2] === "receive") {
    writeFileSync(path + ".tmp", raw, { mode: 0o600 });
    renameSync(path + ".tmp", path);
  } else console.log(html);
}
