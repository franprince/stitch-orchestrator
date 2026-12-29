import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { Worker } from "./worker";

const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";

import { GitHubLogin } from "./oauth";

test("CI report requires a private session and escapes untrusted step names", async () => {
  const q = new Queue();
  const panel = new Dashboard(
    new Worker(q),
    new Releases(q.db),
    [repo],
    [],
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
  );
  const url = origin + "/dashboard/ci";
  expect((await panel.handle(new Request(url))).status).toBe(401);
  const sid = "a".repeat(64);
  panel.sessions.set(sid, { csrf: "ci", expires: Date.now() + 60000 });
  const res = await panel.handle(new Request(url, { headers: { cookie: "__Host-stitch=" + sid } }));
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("content-security-policy")).toContain("style-src 'nonce-");
  expect(await res.text()).toContain("Eventos del agente");
  const { ciPage } = await import("./ci-log");
  const html = ciPage(
    {
      updated: 1,
      events: [],
      jobs: [
        {
          repo: "o/r",
          target: "stitch-pc-42",
          runner: "r",
          started: new Date().toISOString(),
          host: "returned",
          steps: [{ name: "</td><script>bad()</script>" }],
        },
      ],
    },
    "nonce",
  );
  expect(html).not.toContain("<script>bad()");
  expect(html).toContain("https://github.com/o/r/actions/runs/42");
  expect(html).toContain("Datos desactualizados");
  q.db.close();
});
