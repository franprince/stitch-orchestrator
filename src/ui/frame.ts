import { readFileSync } from "node:fs";
import { mark } from "./art";

export const uiText = (
  file:
    | "common.css"
    | "panel.css"
    | "panel.js"
    | "classification.js"
    | "batch-map.css"
    | "batch-map.js"
    | "loops.css"
    | "loops.js"
    | "selector.js"
    | "processing.js"
    | "processing.css"
    | "resolution.js"
    | "conflicts.js"
    | "unblock.js"
    | "reasons.js",
) => readFileSync(import.meta.dir + "/" + file, "utf8");
const common = uiText("common.css");

export const assetPolicy = "style-src 'unsafe-inline'; img-src 'self'; font-src 'self';";

export function asset(path: string) {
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

export function frame(title: string, body: string, styles = "", refresh = false) {
  return `<!doctype html>
<html lang="es-AR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
${refresh ? '<meta http-equiv="refresh" content="60">' : ""}
<title>${title} · Stitch Orchestrator</title>
<style>${common}${styles}</style>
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
  return frame(title, body, "", refresh);
}
