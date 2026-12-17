import { createHash, randomBytes } from "node:crypto";
const callback = "https://stitch.franprince.dev/dashboard/callback";
const flowCookie = "__Host-stitch-oauth";
const secret = () => randomBytes(32).toString("base64url");
type Config = { client: string; key: string; owner: string };

export class GitHubLogin {
  private pending = new Map<
    string,
    { state: string; verifier: string; expires: number }
  >();
  constructor(
    private config: Config,
    private request: typeof fetch = fetch,
  ) {}
  get ready() {
    return (
      !!this.config.client &&
      !!this.config.key &&
      /^\d+$/.test(this.config.owner)
    );
  }
  begin(headers: Headers) {
    const now = Date.now();
    for (const [id, p] of this.pending)
      if (p.expires <= now) this.pending.delete(id);
    if (this.pending.size >= 1000) throw Error("Too many sign-in attempts");
    const id = secret(),
      state = secret(),
      verifier = secret();
    this.pending.set(id, { state, verifier, expires: now + 600000 });
    headers.set(
      "Set-Cookie",
      flowCookie +
        "=" +
        id +
        "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600",
    );
    const params = new URLSearchParams({
      client_id: this.config.client,
      redirect_uri: callback,
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    return "https://github.com/login/oauth/authorize?" + params;
  }
  async finish(req: Request) {
    const u = new URL(req.url);
    const id =
      req.headers
        .get("cookie")
        ?.match(/(?:^|;\s*)__Host-stitch-oauth=([\w-]+)(?:;|$)/)?.[1] || "";
    const flow = this.pending.get(id),
      code = u.searchParams.get("code");
    if (
      !flow ||
      flow.expires <= Date.now() ||
      flow.state !== u.searchParams.get("state") ||
      !code ||
      u.searchParams.has("error")
    )
      return false;
    this.pending.delete(id);
    const result = await this.request(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        redirect: "error",
        headers: { Accept: "application/json" },
        body: new URLSearchParams({
          client_id: this.config.client,
          client_secret: this.config.key,
          code,
          redirect_uri: callback,
          code_verifier: flow.verifier,
        }),
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!result.ok) return false;
    const token = (await result.json()).access_token;
    if (!token || typeof token !== "string") return false;
    const user = await this.request("https://api.github.com/user", {
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "User-Agent": "Stitch-Orchestrator",
      },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    return user.ok && String((await user.json()).id) === this.config.owner;
  }
}
