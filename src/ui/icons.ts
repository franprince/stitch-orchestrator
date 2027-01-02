import { reviewPaths, reviewSymbols } from "../review/ui/icons";
import { projects } from "./art";

// Reuse the same stroke icons in the HTML and in rows created on the client.
const paths = {
  tasks: "M9 5h11v16H4V5h4 M9 3h6v4H9z M8 14l3 3 5-6",
  gear: "m9 3 .8-1h4.4L15 5l2 1 3-1 2 4-2.5 2v2L22 15l-2 4-3-1-2 1-.8 3H9.8L9 19l-2-1-3 1-2-4 2.5-2v-2L2 9l2-4 3 1 2-1z M15.5 12a3.5 3.5 0 1 0-7 0 3.5 3.5 0 1 0 7 0",
  panel: "M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM9 4v16",
  menu: "M3 6h18M3 12h18M3 18h18",
  bell: "M5.5 9a6.5 6.5 0 1 1 13 0c0 5 1 6 2 8h-17c1-2 2-3 2-8M10 20q2 3 4 0",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2",
  moon: "M20.8 14A9 9 0 0 1 10 3a9 9 0 1 0 10.8 11Z",
  cpu: "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  spinner: "M12 2a10 10 0 0 1 0 20M8 21l-2-1M3 17l-.8-2M2 11l.5-2M4.5 6 6 4.5M9 2.5l.5-.2",

  loops:
    "M12 12C9 7 7.5 6 5.5 6a6 6 0 0 0 0 12C10 18 14 6 18.5 6a6 6 0 0 1 0 12C16.5 18 15 17 12 12Z",
  play: "M6 4l14 8-14 8z",
  warning: "M12 3 1.8 21h20.4L12 3Zm0 6v5m0 3h.01",
  dashboard: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  stitch: "M2 7h4c6 0 6 10 12 10h4M2 17h4c6 0 6-10 12-10h4",
  ...reviewPaths,
  workflow: "M3 3h5v5H3zm0 13h5v5H3zm13-7h5v6h-5zM8 5h1c5 0 1 7 7 7M8 19h1c5 0 1-7 7-7",
  info: "M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0ZM12 11v5m0-9h.01",
  pause: "M9 6v12m6-12v12",
  merge:
    "M6 8v8m0-8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5Zm0 8a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM18 16a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5Zm0 0C18 10 7 14 7 8",
  pull: "M5 8v8m0-8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5Zm0 8a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM19 16a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5Zm0 0v-6a4.5 4.5 0 0 0-4.5-4.5H12m3-3-3 3 3 3",
  rocket:
    "M5 14l5 5c5-2 11-8 11-16-8 0-14 6-16 11Zm0 0-3-1 3-5 5-1m0 12 1 3 5-3 1-5M5 17c-2 0-3 2-3 5 3 0 5-1 5-3m9.5-10a1.5 1.5 0 1 0-3 0 1.5 1.5 0 1 0 3 0Z",
  help: "M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0ZM9 9a3 3 0 1 1 4.5 2.6C12 12.5 12 13 12 14m0 3h.01",
  clock: "M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0ZM12 6.5V12l3.5 2",
  down: "m6 9 6 6 6-6",
  next: "m9 6 6 6-6 6",
  prev: "m15 6-6 6 6 6",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  external: "M6 18 18 6M7 6h11v11",
  refresh: "M20.5 4v6h-6m6 0A8.8 8.8 0 0 0 4 8M3.5 20v-6h6m-6 0A8.8 8.8 0 0 0 20 16",
  logout: "M9 4H4v16h5m-1-8h13m-5-5 5 5-5 5",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  plus: "M12 4v16M4 12h16",
  layers: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  check: "M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0Zm-14 0 3 3 5-6",
  reject: "M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0ZM9 9l6 6m0-6-6 6",
  edit: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M10 14l1-4 8-8 3 3-8 8zM17 4l3 3",
  search: "M18 10.5a7.5 7.5 0 1 0-15 0 7.5 7.5 0 1 0 15 0ZM16 16l5 5",
  filters:
    "M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 0-5 0 2.5 2.5 0 1 0 5 0Zm7 10a2.5 2.5 0 1 0-5 0 2.5 2.5 0 1 0 5 0Z",
  close: "M6 6l12 12M18 6 6 18",
  branch:
    "M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm0 0c0 7-9 3-9 9",
};
export const symbols = `<svg aria-hidden="true" width="0" height="0" class="icon-symbols"><defs>
  ${Object.entries(paths)
    .map(([id, d]) => `<symbol id="i-${id}" viewBox="0 0 24 24"><path d="${d}"/></symbol>`)
    .join("")}
  ${reviewSymbols}
  ${Object.entries(projects)
    .map(
      ([id, art]) =>
        `<symbol id="i-${id}" viewBox="0 0 20 20" stroke="none" shape-rendering="crispEdges">${art}</symbol>`,
    )
    .join("")}
</defs></svg>`;

export const icon = (name: keyof typeof paths) =>
  `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
