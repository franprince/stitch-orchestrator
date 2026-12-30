import { expect } from "bun:test";
import { sampleSnapshot } from "./dashboard-snapshot";

export async function exercisePicker(
  harness: (
    snapshot: Record<string, any>,
    opts: {
      hash: string;
      manualTimers: boolean;
      fetchImpl: (url: string, init?: any) => Promise<Response>;
    },
  ) => { api: { refresh: () => Promise<unknown> }; elements: Map<string, any> },
) {
  const snapshot = sampleSnapshot({ canImportLoops: true, loopRepos: ["alpha"] });
  const sent: URLSearchParams[] = [];
  const h = harness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops/apps") {
        if (init?.method === "POST") {
          sent.push(new URLSearchParams(init.body));
          return Response.json({ result: "selected", csrf: "next" });
        }
        return Response.json({
          version: "v1",
          apps: [
            { repo: "alpha", branch: "develop", status: "added" },
            { repo: "beta", branch: "develop", status: "available", key: "candidate" },
            { repo: "other", branch: "main", status: "available", key: "invisible" },
            { repo: "stopped", status: "paused" },
          ],
        });
      }
      if (url === "/dashboard/loops")
        return Response.json({ active: 0, limit: 4, projects: [], revision: 0 });
      return Response.json(snapshot);
    },
  });
  await h.api.refresh();
  await h.elements.get("loop-import").onclick();
  const modal = h.elements.get("detail-content");
  const inputs = modal.querySelectorAll("input");
  const search = inputs.find((x: any) => x.type === "search");
  expect(search).toBeDefined();
  const alpha = inputs.find((x: any) => x.value === "alpha");
  expect(alpha.checked).toBe(true);
  expect(inputs.find((x: any) => x.value === "stopped")?.disabled).toBe(true);
  const action = (id: string) => modal.querySelectorAll("button").find((x: any) => x.id === id);
  expect(action("loop-picker-save").disabled).toBe(true);
  alpha.checked = false;
  alpha.onchange();
  search.value = "bet";
  search.oninput();
  action("loop-picker-all").onclick();
  expect(inputs.find((x: any) => x.value === "beta").checked).toBe(true);
  expect(inputs.find((x: any) => x.value === "other").checked).toBe(false);
  await action("loop-picker-save").onclick();
  expect(sent).toHaveLength(0);
  await action("loop-picker-save").onclick();
  expect(sent).toHaveLength(1);
  expect(sent[0].getAll("pick")).toEqual(["candidate"]);
  expect(sent[0].getAll("repo")).toEqual(["alpha"]);
  expect(sent[0].get("confirm")).toBe("select:1:1");
  expect(sent[0].get("version")).toBe("v1");
  expect(sent[0].get("csrf")).toBe(snapshot.csrf);
}
