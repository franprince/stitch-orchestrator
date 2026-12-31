import { dashboardCookie, dashboardHeaders, dashboardSession } from "./dashboard-http";
import { dashboardPage, errorPage, loginPage } from "./page";
import { asset, type DashboardAssets, dashboardAsset, dashboardAssets } from "./ui/frame";

type Snapshot = Parameters<typeof dashboardPage>[0];
type ReadSnapshot = (url: URL, options: RequestInit) => Promise<Response>;

// The worker owns sessions. Only its snapshot endpoint receives the dashboard cookie.
export function dashboardUI(
  origin: string,
  read: ReadSnapshot = fetch,
  assets: DashboardAssets = dashboardAssets,
) {
  const backend = new URL(origin);
  if (
    !["http:", "https:"].includes(backend.protocol) ||
    backend.username ||
    backend.password ||
    backend.pathname !== "/" ||
    backend.search ||
    backend.hash
  )
    throw Error("STITCH_WORKER_ORIGIN must be a bare HTTP(S) origin");
  const endpoint = new URL("/dashboard/data", backend);
  const pageAssets = {
    css: assets.dashboardCss.queryPath,
    js: assets.dashboardJs.queryPath,
  };
  return async (req: Request) => {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method !== "GET" && req.method !== "HEAD")
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    if (path === "/health") {
      // A configured worker rejects the anonymous snapshot probe before accessing SQLite.
      const healthy = await read(endpoint, { redirect: "error", signal: AbortSignal.timeout(2500) })
        .then((response) => response.status === 401)
        .catch(() => false);
      return Response.json({ service: "stitch-ui", healthy }, { status: healthy ? 200 : 503 });
    }
    if (path !== "/dashboard") return asset(path, assets) ?? new Response(null, { status: 404 });
    // Traefik routes Path(`/dashboard`) to stitch-ui, so versioned UI bundles are served
    // under /dashboard?asset=<name> to stay decoupled from stitch-worker's /assets/* version.
    if (url.searchParams.has("asset")) {
      return (
        dashboardAsset(url.searchParams.get("asset") ?? "", assets) ??
        new Response(null, { status: 404 })
      );
    }

    const { headers, nonce } = dashboardHeaders();
    headers.set("X-Stitch-UI", "standalone");
    const page = (html: string, status = 200) => new Response(html, { status, headers });
    const sid = dashboardSession(req);
    if (!sid) return page(loginPage(false, assets.commonCss.queryPath));
    try {
      const response = await read(endpoint, {
        headers: {
          cookie: dashboardCookie + "=" + sid,
          accept: "application/json",
          "x-stitch-snapshot": "2",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) return page(loginPage(false, assets.commonCss.queryPath));
      if (
        response.status === 200 &&
        response.headers.get("content-type")?.split(";")[0] === "application/json"
      ) {
        const data = (await response.json()) as Snapshot;
        // The token also goes into a quoted form field, outside the JSON script.
        if (
          typeof data?.csrf === "string" &&
          /^[a-f0-9]{64}$/.test(data.csrf) &&
          Array.isArray(data.prRepos) &&
          Array.isArray(data.batchResults?.items) &&
          Array.isArray(data.rows) &&
          data.quota &&
          data.worker
        ) {
          headers.set("Referrer-Policy", "same-origin");
          return page(dashboardPage(data, nonce, false, pageAssets));
        }
      }
    } catch {
      // Never log session data or render an upstream error as HTML.
    }
    return page(
      errorPage(
        "Panel",
        "Panel no disponible",
        "No se pudo cargar el estado del worker. Volvé a intentarlo.",
        assets.commonCss.queryPath,
      ),
      503,
    );
  };
}

if (import.meta.main) {
  const origin = process.env.STITCH_WORKER_ORIGIN;
  if (!origin) throw Error("Missing STITCH_WORKER_ORIGIN");
  Bun.serve({
    port: 3181,
    hostname: "0.0.0.0",
    maxRequestBodySize: 4096,
    fetch: dashboardUI(origin),
  });
}
