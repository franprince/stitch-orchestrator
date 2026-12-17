import { randomBytes } from "node:crypto";
import { GitHubLogin } from "./oauth";
import { Metrics, classify } from "./metrics";
import { dashboardPage, loginPage } from "./page";
import type { Releases } from "./releases";
import type { Worker } from "./worker";
import type { Repo } from "./queue";

const origin = "https://stitch.franprince.dev";
const random = () => randomBytes(32).toString("hex");
const cookie = "__Host-stitch";
export class Dashboard {
  sessions = new Map<string, { expires: number; csrf: string }>();
  metrics: Metrics;
  constructor(
    public worker: Worker,
    public releases: Releases,
    public repos: Repo[],
    public publish: Repo[],
    public login: GitHubLogin,
  ) {
    this.metrics = new Metrics(worker.q.db);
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
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce +
        "'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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
    if (req.method === "GET" && path === "/dashboard") {
      if (!session) return respond(loginPage(false));
      const data = {
        rows: classify(this.metrics.rows(), this.worker.all()),
        stamps: this.metrics.stamps(),
        repos: this.repos,
        publish: this.publish,
        releases: this.releases.list().slice(0, 12),
        csrf: session.csrf,
      };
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
    if (path === "/dashboard/logout") {
      this.sessions.delete(sid);
      headers.set(
        "Set-Cookie",
        cookie + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
      );
      return redirect("/dashboard");
    }
    if (path !== "/dashboard/release") return respond("", 404);
    const repo = form.get("repo") as Repo;
    if (!this.publish.includes(repo) || form.get("confirm") !== repo)
      return respond("Proyecto no habilitado", 400);
    const version =
      "manual-" + new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const ok = this.releases.enqueue(repo, version);
    session.csrf = random();
    return redirect("/dashboard?release=" + (ok ? "queued" : "busy"));
  }
}
