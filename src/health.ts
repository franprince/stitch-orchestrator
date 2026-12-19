import { asset, assetPolicy, gatePage } from "./ui/frame";

export type ServiceState = "active" | "paused" | "unconfigured" | "stale";
export type ServiceStatusOptions = {
  configured?: boolean;
  paused?: boolean;
  now?: number;
};

const stateLabels: Record<ServiceState, string> = {
  active: "En actividad",
  paused: "En pausa global",
  unconfigured: "Sin configuración",
  stale: "Sin actividad reciente",
};

export function publicStatus(
  lastTick: number,
  options: number | ServiceStatusOptions = {},
) {
  const {
    configured = true,
    paused = false,
    now = Date.now(),
  } = typeof options === "number" ? { now: options } : options;
  const fresh = lastTick > 0 && now - lastTick < 5 * 60_000;
  const updated = lastTick ? new Date(lastTick).toISOString() : null;
  const state: ServiceState = !configured
    ? "unconfigured"
    : paused
      ? "paused"
      : fresh
        ? "active"
        : "stale";
  const healthy = state === "active" || state === "paused";
  return { healthy, state, updated };
}

export function statusResponse(
  req: Request,
  lastTick: number,
  options?: ServiceStatusOptions,
) {
  const path = new URL(req.url).pathname;
  const file = asset(path);
  if (!file && path !== "/" && path !== "/health")
    return new Response(null, { status: 404 });
  if (!["GET", "HEAD"].includes(req.method))
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  if (file) return file;
  const { healthy, state, updated } = publicStatus(lastTick, options);
  const headers = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; ${assetPolicy} frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
  };
  if (path === "/health")
    return Response.json(
      { healthy, state, updated },
      { status: healthy ? 200 : 503, headers },
    );
  const timestamp = updated
    ? new Intl.DateTimeFormat("es-AR", {
        timeZone: "America/Argentina/Buenos_Aires",
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date(updated))
    : "Sin registro";
  const headingClass =
    state === "active" ? "" : state === "paused" ? "paused" : "offline";
  return new Response(
    gatePage(
      "Estado",
      `<h1 class="flex ${headingClass}"><i class="dot beacon"></i>${stateLabels[state]}</h1>
       <p>Estado del proceso que coordina las revisiones y las releases.</p>
       <div class="cycle">Último ciclo completado · Buenos Aires<time>${timestamp}</time></div>
       <a class="primary btn" href="/dashboard">Panel privado →</a>`,
      '<span>Actualización cada minuto</span><a href="/health">Estado en JSON ↗</a>',
      true,
    ),
    { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );
}
