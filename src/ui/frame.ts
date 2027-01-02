import { readFileSync } from "node:fs";
import { mark } from "./art";
import { symbols } from "./icons";

export const dashboardCssFiles = [
  "common.css",
  "panel.css",
  "batch-map.css",
  "loops.css",
  "processing.css",
  "workspace.css",
] as const;

export const dashboardJsFiles = [
  "classification.js",
  "batch-map.js",
  "loops.js",
  "selector.js",
  "processing.js",
  "resolution.js",
  "conflicts.js",
  "unblock.js",
  "reasons.js",
  "panel.js",
  "activity.js",
  "workspace.js",
] as const;

type UiFile = (typeof dashboardCssFiles)[number] | (typeof dashboardJsFiles)[number];

// Classic scripts share one global scope. Keep each review adapter beside its
// consumer in the versioned bundle so the UI container needs no worker code.
const reviewScripts = new Set([
  "resolution.js",
  "selector.js",
  "unblock.js",
  "classification.js",
  "reasons.js",
]);
const adapters: Partial<Record<UiFile, string[]>> = {
  "panel.js": ["display.js", "models.js", "scope.js", "actions.js"],
  "panel.css": ["models.css"],
  "batch-map.js": ["map-reason.js"],
  "activity.js": ["activity-stages.js"],
  "loops.js": ["loop-labels.js"],
};
function reviewAsset(file: string) {
  return readFileSync(import.meta.dir + "/../review/ui/" + file, "utf8");
}
export function uiText(file: UiFile, dir = import.meta.dir) {
  if (reviewScripts.has(file)) return reviewAsset(file);
  return [...(adapters[file] ?? []).map(reviewAsset), readFileSync(dir + "/" + file, "utf8")].join(
    "\n",
  );
}

type VersionedAsset = {
  name: string;
  path: string;
  queryPath: string;
  content: string;
  contentType: string;
};

function assetHash(content: string) {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex").slice(0, 12);
}

function versionedAsset(name: string, content: string, contentType: string): VersionedAsset {
  return {
    name,
    path: `/assets/${name}`,
    queryPath: `/dashboard?asset=${name}`,
    content,
    contentType,
  };
}

export function createDashboardAssets(dir = import.meta.dir) {
  const commonContent = uiText("common.css", dir);
  const commonCss = versionedAsset(
    `common.${assetHash(commonContent)}.css`,
    commonContent,
    "text/css; charset=utf-8",
  );
  const dashboardCssContent = dashboardCssFiles.map((file) => uiText(file, dir)).join("");
  const dashboardCss = versionedAsset(
    `dashboard.${assetHash(dashboardCssContent)}.css`,
    dashboardCssContent,
    "text/css; charset=utf-8",
  );
  const dashboardJsContent =
    '"use strict";\n' +
    'let data = JSON.parse(document.getElementById("dashboard-data")?.textContent || "{}");\n' +
    // Only the static SVG sprite goes into the shared, immutable asset.
    `document.body?.insertAdjacentHTML?.("afterbegin", ${JSON.stringify(symbols)});\n` +
    dashboardJsFiles.map((file) => uiText(file, dir)).join("");
  const dashboardJs = versionedAsset(
    `dashboard.${assetHash(dashboardJsContent)}.js`,
    dashboardJsContent,
    "text/javascript; charset=utf-8",
  );
  const byPath = new Map<string, VersionedAsset>([
    [commonCss.path, commonCss],
    [dashboardCss.path, dashboardCss],
    [dashboardJs.path, dashboardJs],
  ]);
  const byName = new Map<string, VersionedAsset>([
    [commonCss.name, commonCss],
    [dashboardCss.name, dashboardCss],
    [dashboardJs.name, dashboardJs],
  ]);
  return { commonCss, dashboardCss, dashboardJs, byPath, byName };
}

export type DashboardAssets = ReturnType<typeof createDashboardAssets>;

export const dashboardAssets = createDashboardAssets();

export const assetPolicy = "style-src 'self'; img-src 'self'; font-src 'self';";

function versionedAssetResponse(versioned: VersionedAsset) {
  return new Response(versioned.content, {
    headers: {
      "Content-Type": versioned.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function dashboardAsset(name: string, assets: DashboardAssets = dashboardAssets) {
  const versioned = assets.byName.get(name);
  if (versioned) return versionedAssetResponse(versioned);
}

export function asset(path: string, assets: DashboardAssets = dashboardAssets) {
  const versioned = assets.byPath.get(path);
  if (versioned) return versionedAssetResponse(versioned);
  const file =
    path === "/assets/observatory.png"
      ? "observatory.png"
      : path === "/assets/inter.woff2"
        ? "inter.woff2"
        : null;
  if (!file) return;
  return new Response(Bun.file(import.meta.dir + "/" + file), {
    headers: {
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export const brand = `<span class="brand">${mark}Stitch <span>Orchestrator</span></span>`;

export function frame(
  title: string,
  body: string,
  stylesheet = dashboardAssets.commonCss.path,
  refresh = false,
) {
  return `<!doctype html>
<html lang="es-AR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
${refresh ? '<meta http-equiv="refresh" content="60">' : ""}
<title>${title} · Stitch Orchestrator</title>
<link rel="stylesheet" href="${stylesheet}">
</head>
<body>${body}</body>
</html>`;
}

export function gatePage(
  title: string,
  content: string,
  footer: string,
  refresh = false,
  stylesheet = dashboardAssets.commonCss.path,
) {
  const body = `<main class="gate">
    ${brand}
    <section class="card">
      <div class="landscape" aria-hidden="true"></div>
      <div class="gate-content">${content}</div>
    </section>
    <footer class="flex">${footer}</footer>
  </main>`;
  return frame(title, body, stylesheet, refresh);
}
