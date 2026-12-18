import { publicStatus } from "./health";
import { assetPolicy } from "./ui/frame";
import { randomBytes } from "node:crypto";
import { GitHubLogin } from "./oauth";
import { Metrics, classify, batchSummaries } from "./metrics";
import { dashboardPage, loginPage } from "./page";
import type { Releases } from "./releases";
import type { Worker } from "./worker";
import type { Repo } from "./queue";
import type { Loops } from "./loops";

const origin = "https://stitch.franprince.dev";
const random = () => randomBytes(32).toString("hex");
const cookie = "__Host-stitch";
export class Dashboard {
  sessions = new Map<string, { expires: number; csrf: string }>();
  lastTick = 0;
  configured = true;
  wake = () => {};
  onboarding: Record<string, string> = {};
  loops?: Loops;
  get scopes() {
    return [...new Set([...this.repos, ...(this.loops?.repos ?? [])])];
  }
  metrics: Metrics;
  constructor(
    public worker: Worker,
    public releases: Releases,
    public repos: Repo[],
    public publish: Repo[],
    public login: GitHubLogin,
    public batchRepos: Repo[] = repos,
  ) {
    this.metrics = new Metrics(worker.q.db);
  }
  snapshot(csrf: string) {
    const enabled = new Set<string>(this.repos);
    const recent = this.releases.list().filter((r) => enabled.has(r.repo));
    // A busy project should not hide another project's most recent release.
    const releases = this.repos
      .flatMap((repo) => recent.filter((r) => r.repo === repo).slice(0, 12))
      .sort((a, b) => b.start - a.start);
    const history = this.worker.all().filter((b) => enabled.has(b.repo));
    const stamps = this.metrics.stamps().filter((r) => enabled.has(r.repo));
    const recordedSync = new Map(
      this.metrics
        .syncStatuses()
        .filter((r) => enabled.has(r.repo))
        .map((r) => [r.repo, r]),
    );
    const sync = this.repos.map((repo) => {
      const rec = recordedSync.get(repo);
      const fetchedStamp = stamps.find((s) => s.repo === repo)?.stamp ?? null;
      if (this.worker.controls.stopped(repo)) {
        return {
          repo,
          state: "paused" as const,
          stamp: rec?.state === "paused" ? rec.stamp : fetchedStamp,
          error: null,
        };
      }
      if (rec && rec.state !== "paused") return rec;
      return {
        repo,
        state: "ok" as const,
        stamp: fetchedStamp,
        error: null,
      };
    });
    return {
      rows: classify(
        this.metrics.rows().filter((r) => enabled.has(r.repo)),
        history,
      ),
      batches: batchSummaries(history),
      batchRepos: this.batchRepos,
      quota: this.worker.budget(this.batchRepos),
      stopped: this.worker.controls
        .stops()
        .filter((s) => s === "*" || this.scopes.includes(s)),
      loopRepos: this.loops?.repos ?? [],
      onboarding: this.onboarding,
      stamps,
      sync,
      worker: publicStatus(this.lastTick, {
        configured: this.configured,
        paused: this.worker.controls.stopped("*"),
      }),
      repos: this.repos,
      publish: this.publish,
      releases,
      csrf,
    };
  }
  async handle(req: Request) {
    const u = new URL(req.url),
      path = u.pathname;
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": "text/html; charset=utf-8",
    });
    const nonce = random();
    headers.set(
      "Content-Security-Policy",
      `default-src 'none'; ${assetPolicy} connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    const respond = (body: string, status = 200) =>
      new Response(body, { headers, status });
    const redirect = (where: string) => {
      headers.set("Location", where);
      return respond("", 303);
    };
    if (!this.login.ready) return respond("No disponible", 503);
    const now = Date.now();
    for (const [k, v] of this.sessions)
      if (v.expires <= now) this.sessions.delete(k);
    const sid =
      req.headers
        .get("cookie")
        ?.match(/(?:^|;\s*)__Host-stitch=([a-f0-9]{64})(?:;|$)/)?.[1] || "";
    const session = this.sessions.get(sid);
    if (req.method === "GET" && path === "/dashboard/loops") {
      if (!session) return respond("", 401);
      if (!this.loops) return respond("", 503);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json(this.loops.view(), { headers });
    }
    if (req.method === "GET" && path === "/dashboard/release-notes") {
      if (!session) return respond("", 401);
      const repo = u.searchParams.get("repo") ?? "";
      const version = u.searchParams.get("version") ?? "";
      if (!this.repos.includes(repo)) return respond("", 404);
      const notes = this.releases.notes(repo, version);
      if (!notes) return respond("", 404);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json(notes, { headers });
    }
    if (
      req.method === "GET" &&
      (path === "/dashboard" || path === "/dashboard/data")
    ) {
      const refresh = path === "/dashboard/data";
      if (!session)
        return refresh ? respond("", 401) : respond(loginPage(false));
      const data = this.snapshot(session.csrf);
      if (refresh) {
        headers.set("Content-Type", "application/json; charset=utf-8");
        return Response.json(data, { headers });
      }
      // A no-referrer policy on a form navigation can turn its Origin into
      // "null". Keep same-origin form provenance and suppress external referrers.
      headers.set("Referrer-Policy", "same-origin");
      return respond(dashboardPage(data, nonce));
    }
    if (req.method === "GET" && path === "/dashboard/login") {
      try {
        return redirect(this.login.begin(headers));
      } catch {
        return respond(loginPage(true), 429);
      }
    }
    if (req.method === "GET" && path === "/dashboard/callback") {
      headers.set(
        "Set-Cookie",
        "__Host-stitch-oauth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
      );
      try {
        if (!(await this.login.finish(req)))
          return respond(loginPage(true), 403);
      } catch {
        return respond(loginPage(true), 502);
      }
      const id = random();
      this.sessions.set(id, { csrf: random(), expires: now + 43200000 });
      headers.append(
        "Set-Cookie",
        cookie +
          "=" +
          id +
          "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200",
      );
      return redirect("/dashboard");
    }
    if (req.method !== "POST") return respond("", 405);
    if (
      req.headers.get("origin") !== origin ||
      req.headers.get("content-type")?.split(";")[0] !==
        "application/x-www-form-urlencoded"
    )
      return respond("", 403);
    const form = new URLSearchParams(await req.text());
    if (!session || form.get("csrf") !== session.csrf) return respond("", 403);
    if (path === "/dashboard/loops") {
      if (!this.loops) return respond("", 503);
      const result = this.loops.change(form);
      if (result === "invalid") return respond("", 400);
      if (result === "stale") return respond("", 409);
      session.csrf = random();
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json({ result, csrf: session.csrf, board: this.loops.view() }, { headers });
    }
    if (path === "/dashboard/logout") {
      this.sessions.delete(sid);
      headers.set(
        "Set-Cookie",
        cookie + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
      );
      return redirect("/dashboard");
    }
    if (path === "/dashboard/worker") {
      const result = this.worker.controls.change(
        form,
        this.batchRepos,
        this.scopes,
      );
      if (result === "invalid") return respond("Límites inválidos", 400);
      if (result === "stale") return redirect("/dashboard?worker=stale");
      session.csrf = random();
      if (result === "resume" || result === "start") this.wake();
      if (result === "start") this.loops?.wake();
      return redirect("/dashboard?worker=" + result);
    }
    if (path !== "/dashboard/release") return respond("", 404);
    const repo = form.get("repo") as Repo;
    if (!this.publish.includes(repo) || form.get("confirm") !== repo)
      return respond("Proyecto no habilitado", 400);
    if (this.worker.controls.stopped(repo))
      return redirect("/dashboard?worker=blocked");
    const version =
      "manual-" + new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const ok = this.releases.enqueue(repo, version);
    session.csrf = random();
    return redirect("/dashboard?release=" + (ok ? "queued" : "busy"));
  }
}
