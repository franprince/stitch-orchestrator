import { expect } from "bun:test";
import { queryBatches, queryPRs } from "../dashboard-query";
import { sampleSnapshot } from "./dashboard-snapshot";

export async function exerciseMergeOverview(
  harness: (
    snapshot: Record<string, unknown>,
    opts: { hash: string; fetchImpl: (url: string) => Promise<Response> },
  ) => {
    api: { displayList: () => Promise<unknown> };
    elements: Map<string, any>;
    location: { hash: string; search: string };
    window: { onhashchange: () => void };
  },
) {
  const readme = await Bun.file(new URL("../../README.md", import.meta.url)).text();
  expect(readme).not.toContain("/dashboard/list");
  const line = readme.split("\n").find((l) => l.includes("No se pudo actualizar la lista."));
  const documentedRoutes = [...new Set(line?.match(/GET\s+\/dashboard\/[a-z-]+/g))].sort();
  const merged = {
    repo: "spoty-stats",
    num: 22,
    title: "Ajuste de audio",
    author: "external",
    base: "release",
    branch: "fix/audio",
    merged: Date.now(),
    sha: "a".repeat(40),
  };
  const first = { items: [merged], total: 1, pending: [], page: 0, pages: 1, pageSize: 10 };
  const initial = sampleSnapshot({ merges: first });
  const pending = harness(sampleSnapshot({ merges: { ...first, pending: ["nihongo-renshuu"] } }), {
    hash: "#resumen",
    fetchImpl: async () => {
      throw Error("The initial page must use the snapshot");
    },
  });
  expect(pending.elements.get("merge-notice").textContent).toContain(
    "Falta sincronizar nihongo-renshuu",
  );
  expect(pending.elements.get("list").children).toHaveLength(1);
  const legacy = harness(sampleSnapshot({ merges: undefined }), {
    hash: "#resumen",
    fetchImpl: async () => {
      throw Error("A legacy worker has no merge endpoint");
    },
  });
  expect(legacy.elements.get("merge-notice").textContent).toContain("Actualizá el worker");
  expect(legacy.elements.get("merge-count").textContent).toBe("—");
  const seenPaths = new Set<string>();
  const h = harness(initial, {
    hash: "#resumen",
    fetchImpl: async (url) => {
      const u = new URL(url, "https://stitch.example");
      seenPaths.add("GET " + u.pathname);
      if (u.pathname === "/dashboard/merges") {
        expect(u.searchParams.get("q")).toBe("@external");
        return Response.json(first);
      }
      if (u.pathname === "/dashboard/batches")
        return Response.json(queryBatches(initial._allBatches, initial._allRows, u.searchParams));
      if (u.pathname === "/dashboard/prs")
        return Response.json(queryPRs(initial._allRows, initial._allBatches, u.searchParams));
      throw Error(url);
    },
  });
  const get = (id: string) => h.elements.get(id);
  expect(seenPaths.size).toBe(0);
  expect(get("heading").textContent).toBe("Merges en GitHub");
  expect(get("modes").hidden).toBeTrue();
  expect(get("unblock").hidden).toBeTrue();
  expect(get("review-filters").hidden).toBeTrue();
  expect(get("count").textContent).toBe("1–1 de 1 merge");
  const row = get("list").children[0];
  expect(row.className).toBe("merge-row");
  expect(row.children[1].children[0].href).toEndWith("/spoty-stats/pull/22");
  row.lastElementChild.click();
  expect(get("detail-content").children[0].children[0].children[0]).toBe("spoty-stats #22");
  get("detail").close();
  get("search").value = "@external";
  await h.api.displayList();
  expect(h.location.search).toContain("q=%40external");
  h.location.hash = "#procesamiento";
  h.window.onhashchange();
  get("search").value = "kanji";
  await h.api.displayList();
  get("loose").click();
  await Bun.sleep(0);
  h.location.hash = "#prs";
  h.window.onhashchange();
  await Bun.sleep(0);
  const routes = [...seenPaths].sort();
  expect(routes).toEqual(["GET /dashboard/batches", "GET /dashboard/merges", "GET /dashboard/prs"]);
  expect(documentedRoutes).toEqual(routes);
}
