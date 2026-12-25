import { readFileSync } from "node:fs";
import { mark } from "./art";

export const dashboardCssFiles = [
  "common.css",
  "panel.css",
  "batch-map.css",
  "loops.css",
  "processing.css",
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
] as const;

export type UiFile = (typeof dashboardCssFiles)[number] | (typeof dashboardJsFiles)[number];

export const uiText = (file: UiFile, dir = import.meta.dir) =>
  readFileSync(dir + "/" + file, "utf8");

export type VersionedAsset = {
  path: string;
  content: string;
  contentType: string;
};

function assetHash(content: string) {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex").slice(0, 12);
}

export function createDashboardAssets(dir = import.meta.dir) {
  const commonContent = uiText("common.css", dir);
  const commonCss: VersionedAsset = {
    path: `/assets/common.${assetHash(commonContent)}.css`,
    content: commonContent,
    contentType: "text/css; charset=utf-8",
  };
  const dashboardCssContent = dashboardCssFiles.map((file) => uiText(file, dir)).join("");
  const dashboardCss: VersionedAsset = {
    path: `/assets/dashboard.${assetHash(dashboardCssContent)}.css`,
    content: dashboardCssContent,
    contentType: "text/css; charset=utf-8",
  };
  const dashboardJsContent =
    '"use strict";\n' +
    'let data = JSON.parse(document.getElementById("dashboard-data")?.textContent || "{}");\n' +
    dashboardJsFiles.map((file) => uiText(file, dir)).join("");
  const dashboardJs: VersionedAsset = {
    path: `/assets/dashboard.${assetHash(dashboardJsContent)}.js`,
    content: dashboardJsContent,
    contentType: "text/javascript; charset=utf-8",
  };
  const byPath = new Map<string, VersionedAsset>([
    [commonCss.path, commonCss],
    [dashboardCss.path, dashboardCss],
    [dashboardJs.path, dashboardJs],
  ]);
  return { commonCss, dashboardCss, dashboardJs, byPath };
}

export const dashboardAssets = createDashboardAssets();

export const assetPolicy = "style-src 'self'; img-src 'self'; font-src 'self';";

export function asset(path: string) {
  const versioned = dashboardAssets.byPath.get(path);
  if (versioned) {
    return new Response(versioned.content, {
      headers: {
        "Content-Type": versioned.contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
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

export function gatePage(title: string, content: string, footer: string, refresh = false) {
  const body = `<main class="gate">
    ${brand}
    <section class="card">
      <div class="landscape" aria-hidden="true"></div>
      <div class="gate-content">${content}</div>
    </section>
    <footer class="flex">${footer}</footer>
  </main>`;
  return frame(title, body, dashboardAssets.commonCss.path, refresh);
}
