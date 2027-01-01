import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciDashboard, ciPage, loadCiReport } from "./ci-log";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { Worker } from "./worker";

const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";

function createPanel(login = new GitHubLogin({ client: "c", key: "k", owner: "1" })) {
  const q = new Queue();
  const panel = new Dashboard(new Worker(q), new Releases(q.db), [repo], [], login);
  return { q, panel };
}

test("CI page renders login gate when unauthenticated and /dashboard/ci/data enforces 401", async () => {
  const { q, panel } = createPanel();
  try {
    const pageUrl = origin + "/dashboard/ci";
    const dataUrl = origin + "/dashboard/ci/data";

    const anonPage = await panel.handle(new Request(pageUrl));
    expect(anonPage.status).toBe(200);
    expect(anonPage.headers.get("cache-control")).toBe("private, no-store");
    const anonHtml = await anonPage.text();
    expect(anonHtml).toContain("Panel privado");
    expect(anonHtml).toContain("/dashboard/login?next=%2Fdashboard%2Fci");

    expect((await panel.handle(new Request(dataUrl))).status).toBe(401);

    const sid = "a".repeat(64);
    panel.sessions.set(sid, { csrf: "ci", expires: Date.now() + 60000 });
    const authHeaders = { cookie: "__Host-stitch=" + sid };

    const res = await panel.handle(new Request(pageUrl, { headers: authHeaders }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-security-policy")).toContain("style-src 'nonce-");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    const html = await res.text();
    expect(html).toContain("Eventos del agente");
    expect(html).toContain("Auto: activa (45 s)");
    expect(html).toContain("Actualizar");
    expect(html).toContain("/dashboard/ci/data");
    expect(html).toContain("/dashboard/login?next=%2Fdashboard%2Fci");

    const dataRes = await panel.handle(new Request(dataUrl, { headers: authHeaders }));
    expect(dataRes.status).toBe(200);
    expect(dataRes.headers.get("cache-control")).toBe("private, no-store");
    const payload = await dataRes.json();
    expect(typeof payload.updated).toBe("number");
    expect(Array.isArray(payload.jobs)).toBe(true);
    expect(Array.isArray(payload.events)).toBe(true);

    // Expired session must return 401 on /dashboard/ci/data and login gate on /dashboard/ci.
    panel.sessions.set(sid, { csrf: "ci", expires: Date.now() - 1000 });
    expect((await panel.handle(new Request(dataUrl, { headers: authHeaders }))).status).toBe(401);
    const expiredPage = await panel.handle(new Request(pageUrl, { headers: authHeaders }));
    expect(expiredPage.status).toBe(200);
    expect(await expiredPage.text()).toContain("Ingresar con GitHub");
  } finally {
    q.db.close();
  }
});

test("OAuth preserves /dashboard/ci return path and blocks open redirects", async () => {
  const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/login/oauth/access_token")) {
      return Response.json({ access_token: "tok-123" });
    }
    if (url.includes("api.github.com/user")) {
      return Response.json({ id: 1 });
    }
    throw Error("unexpected fetch: " + url);
  }) as typeof fetch;

  const { q, panel } = createPanel(
    new GitHubLogin({ client: "c", key: "k", owner: "1" }, fakeFetch),
  );
  try {
    const roundTrip = async (nextQuery: string) => {
      const loginRes = await panel.handle(
        new Request(
          origin + "/dashboard/login" + (nextQuery ? `?next=${encodeURIComponent(nextQuery)}` : ""),
        ),
      );
      expect(loginRes.status).toBe(303);
      const authUrl = new URL(loginRes.headers.get("location")!);
      const state = authUrl.searchParams.get("state")!;
      const oauthCookie = loginRes.headers.get("set-cookie")!.split(";")[0];

      const cbRes = await panel.handle(
        new Request(`${origin}/dashboard/callback?code=ok&state=${encodeURIComponent(state)}`, {
          headers: { cookie: oauthCookie },
        }),
      );
      expect(cbRes.status).toBe(303);
      return cbRes.headers.get("location");
    };

    expect(await roundTrip("/dashboard/ci")).toBe("/dashboard/ci");
    expect(await roundTrip("/dashboard")).toBe("/dashboard");
    expect(await roundTrip("https://evil.example/steal")).toBe("/dashboard");
    expect(await roundTrip("//evil.example/steal")).toBe("/dashboard");
    expect(await roundTrip("/dashboard/ci?evil=1")).toBe("/dashboard");
    expect(await roundTrip("")).toBe("/dashboard");
  } finally {
    q.db.close();
  }
});

test("malformed or truncated ci-log.json falls back cleanly with Spanish error banner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-ci-log-"));
  try {
    const missing = await loadCiReport(join(dir, "missing.json"));
    expect(missing).toEqual({ updated: 0, jobs: [], events: [], error: false });

    const truncatedPath = join(dir, "truncated.json");
    writeFileSync(truncatedPath, '{"updated": 123, "jobs": [{"repo": "o/r"');
    const truncated = await loadCiReport(truncatedPath);
    expect(truncated).toEqual({ updated: 0, jobs: [], events: [], error: true });

    const invalidShapePath = join(dir, "invalid-shape.json");
    writeFileSync(invalidShapePath, JSON.stringify({ updated: "bad", jobs: "nope", events: [] }));
    const invalidShape = await loadCiReport(invalidShapePath);
    expect(invalidShape).toEqual({ updated: 0, jobs: [], events: [], error: true });

    const html = await ciDashboard("nonce-1", truncatedPath);
    expect(html).toContain('id="report-error"');
    expect(html).not.toContain('id="report-error" class="banner bad" role="alert" hidden');
    expect(html).toContain("No se pudo leer el último informe de CI");
    expect(html).toContain("Actualizar");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-string job name, conclusion, and step result are rejected as invalid report without throwing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-ci-log-types-"));
  try {
    const baseJob = {
      repo: "o/r",
      target: "stitch-pc-1",
      runner: "pc-01",
      started: "2026-05-10T17:00:00Z",
      host: "returned",
    };

    const badConclusionPath = join(dir, "bad-conclusion.json");
    writeFileSync(
      badConclusionPath,
      JSON.stringify({
        updated: 1_700_000_000_000,
        jobs: [{ ...baseJob, conclusion: 123 }],
        events: [],
      }),
    );
    expect(await loadCiReport(badConclusionPath)).toEqual({
      updated: 0,
      jobs: [],
      events: [],
      error: true,
    });
    const badConclusionHtml = await ciDashboard("nonce-bad-conclusion", badConclusionPath);
    expect(badConclusionHtml).toContain('id="report-error"');
    expect(badConclusionHtml).not.toContain(
      'id="report-error" class="banner bad" role="alert" hidden',
    );
    expect(badConclusionHtml).toContain("No se pudo leer el último informe de CI");

    const badStepResultPath = join(dir, "bad-step-result.json");
    writeFileSync(
      badStepResultPath,
      JSON.stringify({
        updated: 1_700_000_000_000,
        jobs: [{ ...baseJob, steps: [{ name: "Build", result: 456 }] }],
        events: [],
      }),
    );
    expect(await loadCiReport(badStepResultPath)).toEqual({
      updated: 0,
      jobs: [],
      events: [],
      error: true,
    });
    const badStepHtml = await ciDashboard("nonce-bad-step", badStepResultPath);
    expect(badStepHtml).toContain('id="report-error"');
    expect(badStepHtml).not.toContain('id="report-error" class="banner bad" role="alert" hidden');
    expect(badStepHtml).toContain("No se pudo leer el último informe de CI");

    const badJobNamePath = join(dir, "bad-job-name.json");
    writeFileSync(
      badJobNamePath,
      JSON.stringify({
        updated: 1_700_000_000_000,
        jobs: [{ ...baseJob, job: { toString: null } }],
        events: [],
      }),
    );
    expect(await loadCiReport(badJobNamePath)).toEqual({
      updated: 0,
      jobs: [],
      events: [],
      error: true,
    });
    const badJobNameHtml = await ciDashboard("nonce-bad-job-name", badJobNamePath);
    expect(badJobNameHtml).toContain('id="report-error"');
    expect(badJobNameHtml).not.toContain(
      'id="report-error" class="banner bad" role="alert" hidden',
    );
    expect(badJobNameHtml).toContain("No se pudo leer el último informe de CI");

    // In-progress reports from pc-ci can serialize job/conclusion/result as null.
    const nullablePath = join(dir, "nullable.json");
    writeFileSync(
      nullablePath,
      JSON.stringify({
        updated: 1_700_000_000_000,
        jobs: [
          {
            ...baseJob,
            job: null,
            host: "running",
            conclusion: null,
            steps: [{ name: "Paso pendiente", result: null }],
          },
        ],
        events: [],
      }),
    );
    const nullableReport = await loadCiReport(nullablePath);
    expect(nullableReport.error).toBe(false);
    expect(nullableReport.jobs).toHaveLength(1);
    const nullableHtml = await ciDashboard("nonce-null", nullablePath);
    expect(nullableHtml).toContain('id="report-error" class="banner bad" role="alert" hidden');
    expect(nullableHtml).toContain("En curso");
    expect(nullableHtml).toContain("stitch-pc-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maps all GitHub conclusions, host states, and step results to Argentine Spanish", () => {
  const now = Date.UTC(2026, 4, 10, 17, 30, 0); // 14:30:00 Buenos Aires
  const html = ciPage(
    {
      updated: now - 10_000,
      events: [[now - 5_000, "Evento de prueba"]],
      jobs: [
        {
          repo: "o/r",
          target: "stitch-pc-1",
          runner: "pc-01",
          started: new Date(now - 60_000).toISOString(),
          host: "returned",
          job: "suite-1",
          conclusion: "success",
          steps: [
            { name: "Paso 1", result: "success", duration_s: 3 },
            { name: "Paso 2", result: "failure", duration_s: 4 },
            { name: "Paso 3", result: "cancelled", duration_s: 1 },
            { name: "Paso 4", result: "skipped" },
            { name: "Paso 5", result: "timed_out", duration_s: 90 },
            { name: "Paso 6", result: "action_required", duration_s: 2 },
            { name: "Paso 7", result: "neutral", duration_s: 1 },
          ],
        },
        {
          repo: "o/r",
          target: "stitch-pc-2",
          runner: "pc-01",
          started: new Date(now - 120_000).toISOString(),
          host: "running",
          job: "suite-2",
        },
        {
          repo: "o/r",
          target: "stitch-pc-3",
          runner: "pc-01",
          started: new Date(now - 180_000).toISOString(),
          host: "returned",
          job: "suite-3",
        },
        {
          repo: "o/r",
          target: "stitch-pc-4",
          runner: "pc-01",
          started: new Date(now - 240_000).toISOString(),
          host: "incomplete",
          job: "suite-4",
        },
      ],
    },
    "nonce",
    false,
    now,
  );

  // Strip script tag so we only inspect rendered HTML content.
  const renderedHtml = html.replace(/<script[\s\S]*?<\/script>/g, "");
  for (const label of [
    "Exitoso",
    "Fallido",
    "Cancelado",
    "Omitido",
    "Tiempo agotado",
    "Acción requerida",
    "Neutral",
    "En curso",
    "VM finalizada",
    "Sin cierre",
  ]) {
    expect(renderedHtml).toContain(label);
  }
  for (const rawEnglish of [
    ">success<",
    ">failure<",
    ">cancelled<",
    ">skipped<",
    ">timed_out<",
    ">action_required<",
    ">neutral<",
  ]) {
    expect(renderedHtml).not.toContain(rawEnglish);
  }
});

test("formats Buenos Aires timestamps with Hoy, Ayer, and dd/MM date context and escapes untrusted strings", () => {
  // 2026-05-10 17:32:10 UTC = 2026-05-10 14:32:10 ART (UTC-3)
  const now = Date.UTC(2026, 4, 10, 17, 32, 10);
  const todayTs = Date.UTC(2026, 4, 10, 17, 28, 15); // Hoy 14:28:15
  const yesterdayTs = Date.UTC(2026, 4, 10, 2, 41, 10); // 2026-05-09 23:41:10 ART -> Ayer 23:41:10
  const olderTs = Date.UTC(2026, 4, 8, 15, 5, 9); // 2026-05-08 12:05:09 ART -> 08/05 12:05:09

  const html = ciPage(
    {
      updated: 1,
      events: [
        [todayTs, "<b>evento</b><script>alert(1)</script>"],
        [yesterdayTs, "VM detenida"],
        [olderTs, "Evento anterior"],
      ],
      jobs: [
        {
          repo: "o/r",
          target: "stitch-pc-42",
          runner: "runner<img src=x>",
          started: new Date(todayTs).toISOString(),
          host: "returned",
          job: "<svg onload=bad()>",
          steps: [{ name: "</td><script>bad()</script>", result: "failure" }],
        },
        {
          repo: "o/r",
          target: "stitch-pc-41",
          runner: "pc-01",
          started: new Date(yesterdayTs).toISOString(),
          host: "returned",
        },
        {
          repo: "o/r",
          target: "stitch-pc-40",
          runner: "pc-01",
          started: new Date(olderTs).toISOString(),
          host: "returned",
        },
      ],
    },
    "nonce",
    false,
    now,
  );

  expect(html).not.toContain("<script>bad()");
  expect(html).not.toContain("<script>alert(1)");
  expect(html).not.toContain("<svg onload=bad()>");
  expect(html).not.toContain("<img src=x>");
  expect(html).toContain("https://github.com/o/r/actions/runs/42");
  expect(html).toContain("Datos desactualizados");
  expect(html).toContain("Hoy 14:28:15");
  expect(html).toContain("Ayer 23:41:10");
  expect(html).toContain("08/05 12:05:09");

  const localHtml = ciPage({ updated: todayTs, jobs: [], events: [] }, "local", true, now);
  expect(localHtml).toContain("STITCH");
  expect(localHtml).not.toContain("/dashboard/ci/data");
  expect(localHtml).toContain("Actualizado Hoy 14:28:15");
});

test("local CI view reloads periodically when visible and idle without calling /dashboard/ci/data", () => {
  const now = Date.now();
  const staleUpdated = now - 180_000;
  const localHtml = ciPage(
    {
      updated: staleUpdated,
      events: [[staleUpdated, "stitch-1234567890abcdef · end"]],
      jobs: [
        {
          repo: "o/r",
          target: "stitch-pc-1",
          runner: "pc-01",
          started: new Date(staleUpdated).toISOString(),
          host: "returned",
          conclusion: "success",
        },
        {
          repo: "o/r",
          target: "stitch-pc-2",
          runner: "pc-01",
          started: new Date(staleUpdated - 60_000).toISOString(),
          host: "returned",
          conclusion: "failure",
        },
      ],
    },
    "local",
    true,
    now,
  );
  expect(localHtml).not.toContain("/dashboard/ci/data");

  const match = /<script nonce="local">([\s\S]*?)<\/script>/.exec(localHtml);
  expect(match).not.toBeNull();
  const script = match![1];

  const refreshBtn: { onclick: null | (() => void) } = { onclick: null };
  const staleEl = { hidden: true };
  let hidden = false;
  let openExtraDetails = false;
  let scrollY = 0;
  let selection = "";
  let reloads = 0;
  const fetchCalls: unknown[][] = [];
  const intervals: (() => void)[] = [];

  const doc = {
    get hidden() {
      return hidden;
    },
    getElementById(id: string) {
      if (id === "refresh") return refreshBtn;
      if (id === "stale") return staleEl;
      return null;
    },
    querySelector(selector: string) {
      if (selector === "details:not(:first-of-type)[open]" && openExtraDetails) return {};
      return null;
    },
  };
  const win = {
    get scrollY() {
      return scrollY;
    },
  };
  const loc = {
    reload() {
      reloads += 1;
    },
  };
  const getSelection = () => selection;
  const fakeSetInterval = (fn: () => void) => {
    intervals.push(fn);
    return intervals.length;
  };
  const fakeFetch = (...args: unknown[]) => {
    fetchCalls.push(args);
    throw Error("local view must not call private endpoint");
  };

  new Function("document", "window", "location", "getSelection", "setInterval", "fetch", script)(
    doc,
    win,
    loc,
    getSelection,
    fakeSetInterval,
    fakeFetch,
  );

  expect(intervals.length).toBeGreaterThan(0);
  const tick = intervals[0];

  // Visible and idle: reloads locally and marks stale badge without calling fetch.
  tick();
  expect(staleEl.hidden).toBe(false);
  expect(reloads).toBe(1);
  expect(fetchCalls).toHaveLength(0);

  // Hidden tab: skips reload.
  hidden = true;
  tick();
  expect(reloads).toBe(1);
  hidden = false;

  // User opened another job card: skips reload.
  openExtraDetails = true;
  tick();
  expect(reloads).toBe(1);
  openExtraDetails = false;

  // User scrolled down: skips reload.
  scrollY = 120;
  tick();
  expect(reloads).toBe(1);
  scrollY = 0;

  // User selected text: skips reload.
  selection = "Fallido";
  tick();
  expect(reloads).toBe(1);
  selection = "";

  // Back to visible and idle: reloads again without touching private endpoints.
  tick();
  expect(reloads).toBe(2);
  expect(fetchCalls).toHaveLength(0);

  // Manual refresh button still triggers local reload without fetch.
  refreshBtn.onclick?.();
  expect(reloads).toBe(3);
  expect(fetchCalls).toHaveLength(0);
});
