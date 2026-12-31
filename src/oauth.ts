import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { OAUTH_CALLBACK_URL } from "./config";

const callback = OAUTH_CALLBACK_URL;
const flowCookie = "__Host-stitch-oauth";
const flowKeyDomain = "stitch-oauth-flow-v1\0";
const secret = () => randomBytes(32).toString("base64url");
type Config = { client: string; key: string; owner: string };
export type ReturnPath = "/dashboard" | "/dashboard/ci";
type Flow = { state: string; verifier: string; expires: number; next: ReturnPath };

function sanitizeReturnPath(next?: string | null): ReturnPath {
  return next === "/dashboard/ci" ? "/dashboard/ci" : "/dashboard";
}

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class GitHubLogin {
  constructor(
    private config: Config,
    private request: typeof fetch = fetch,
  ) {}
  get ready() {
    return !!this.config.client && !!this.config.key && /^\d+$/.test(this.config.owner);
  }
  private cookieKey() {
    return createHash("sha256").update(flowKeyDomain).update(this.config.key).digest();
  }
  private seal(flow: Flow) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.cookieKey(), iv);
    cipher.setAAD(Buffer.from(flowCookie));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(flow), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64url")}.${ciphertext.toString("base64url")}.${tag.toString("base64url")}`;
  }
  private open(token: string): Flow | null {
    if (!this.config.key || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
      return null;
    const [ivB64, ctB64, tagB64] = token.split(".");
    const iv = Buffer.from(ivB64, "base64url");
    const ciphertext = Buffer.from(ctB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.cookieKey(), iv, {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(flowCookie));
      decipher.setAuthTag(tag);
      const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.state !== "string" ||
        typeof parsed.verifier !== "string" ||
        typeof parsed.expires !== "number" ||
        !Number.isFinite(parsed.expires)
      )
        return null;
      return {
        state: parsed.state,
        verifier: parsed.verifier,
        expires: parsed.expires,
        next: sanitizeReturnPath(typeof parsed.next === "string" ? parsed.next : null),
      };
    } catch {
      return null;
    }
  }
  begin(headers: Headers, next?: string | null) {
    const state = secret(),
      verifier = secret();
    const token = this.seal({
      state,
      verifier,
      expires: Date.now() + 600000,
      next: sanitizeReturnPath(next),
    });
    headers.set(
      "Set-Cookie",
      flowCookie + "=" + token + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600",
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
  async finish(req: Request): Promise<ReturnPath | null> {
    const u = new URL(req.url);
    const cookieToken =
      req.headers
        .get("cookie")
        ?.match(
          /(?:^|;\s*)__Host-stitch-oauth=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:;|$)/,
        )?.[1] || "";
    const flow = this.open(cookieToken),
      code = u.searchParams.get("code"),
      state = u.searchParams.get("state");
    if (
      !flow ||
      flow.expires <= Date.now() ||
      !state ||
      !safeEqual(flow.state, state) ||
      !code ||
      u.searchParams.has("error")
    )
      return null;
    const result = await this.request("https://github.com/login/oauth/access_token", {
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
    });
    if (!result.ok) return null;
    const token = (await result.json()).access_token;
    if (!token || typeof token !== "string") return null;
    const user = await this.request("https://api.github.com/user", {
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "User-Agent": "Stitch-Orchestrator",
      },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    return user.ok && String((await user.json()).id) === this.config.owner ? flow.next : null;
  }
}
