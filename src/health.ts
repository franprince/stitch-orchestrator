import { asset, assetPolicy, gatePage } from "./ui/frame";

export function publicStatus(lastTick: number, now = Date.now()) {
  const healthy = lastTick > 0 && now - lastTick < 5 * 60_000;
  const updated = lastTick ? new Date(lastTick).toISOString() : null;
  return { healthy, updated };
}

export function statusResponse(req: Request, lastTick: number) {
  const path = new URL(req.url).pathname;
  const file = asset(path);
  if (!file && path !== "/" && path !== "/health")
    return new Response(null, { status: 404 });
  if (!["GET", "HEAD"].includes(req.method))
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  if (file) return file;
  const { healthy, updated } = publicStatus(lastTick);
  const headers = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; ${assetPolicy} frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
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
    gatePage(
      "Estado",
      `<h1 class="flex ${healthy ? "" : "offline"}"><i class="dot beacon"></i>${state}</h1>
       <p>Estado del proceso que coordina las revisiones y las releases.</p>
       <div class="cycle">Último ciclo completado · Buenos Aires<time>${timestamp}</time></div>
       <a class="primary btn" href="/dashboard">Panel privado →</a>`,
      '<span>Actualización cada minuto</span><a href="/health">Estado en JSON ↗</a>',
      true,
    ),
    { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );
}
