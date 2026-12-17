export function publicStatus(lastTick: number, now = Date.now()) {
  const healthy = lastTick > 0 && now - lastTick < 5 * 60_000;
  const updated = lastTick ? new Date(lastTick).toISOString() : null;
  return { healthy, updated };
}

export function statusResponse(req: Request, lastTick: number) {
  const path = new URL(req.url).pathname;
  if (path !== "/" && path !== "/health")
    return new Response(null, { status: 404 });
  if (!["GET", "HEAD"].includes(req.method))
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const { healthy, updated } = publicStatus(lastTick);
  const headers = {
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
  };
  if (path === "/health")
    return Response.json(
      { healthy, updated },
      { status: healthy ? 200 : 503, headers },
    );
  const timestamp = updated
    ? new Intl.DateTimeFormat("es-AR", {
        timeZone: "America/Argentina/Buenos_Aires",
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date(updated))
    : "Sin registro";
  const state = healthy
    ? "En actividad"
    : updated
      ? "Sin actividad reciente"
      : "Esperando el primer ciclo";
  return new Response(
    `<!doctype html>
<html lang="es-AR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>Stitch Orchestrator · Estado</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0d1319;color:#eff4f8;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100svh;padding:24px}
main{width:min(100%,540px)}header,footer{display:flex;align-items:center;gap:12px;color:#a7b8c9}
header{font-weight:600;color:#e2ebf2}svg{color:#8ccaff}section{margin:32px 0 20px;padding:clamp(20px,5vw,38px);background:#141e28;border:1px solid #2b3a49;border-radius:20px}
h1{font-size:clamp(24px,5vw,36px);letter-spacing:-.04em;margin:0 0 12px;display:flex;align-items:center;gap:15px}
i{background:${healthy ? "#72e6ae" : "#ffc770"};width:12px;height:12px;flex:none;border-radius:100%;box-shadow:0 0 0 6px #ffffff09}
p{margin:0;color:#a7b8c9;line-height:1.6}hr{border:0;border-top:1px solid #2b3a49;margin:26px 0 20px}time{font:16px monospace}footer{font-size:13px;justify-content:space-between;flex-wrap:wrap}a{color:#8ccaff}
</style></head><body><main>
<header><svg width="30" height="30" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><path d="M7 10v12m18-12v1c0 10-18 0-18 10"/><circle cx="7" cy="6" r="4"/><circle cx="25" cy="6" r="4"/><circle cx="7" cy="26" r="4"/></svg>Stitch Orchestrator</header>
<section><h1><i></i>${state}</h1><p>Estado del proceso que coordina las revisiones y las releases.</p><hr>
<p>Último ciclo completado · Buenos Aires</p><time>${timestamp}</time></section>
<footer><span>Actualización cada minuto</span><a href="/dashboard">Panel privado</a><a href="/health">Estado en JSON</a></footer>
</main></body></html>`,
    { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );
}
