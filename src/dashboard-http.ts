import { randomBytes } from "node:crypto";
import { assetPolicy } from "./ui/frame";

export const dashboardCookie = "__Host-stitch";

export function dashboardSession(req: Request) {
  return (
    req.headers.get("cookie")?.match(/(?:^|;\s*)__Host-stitch=([a-f0-9]{64})(?:;|$)/)?.[1] || ""
  );
}

export function dashboardHeaders() {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "text/html; charset=utf-8",
  });
  const nonce = randomBytes(32).toString("hex");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; ${assetPolicy} connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  );
  return { headers, nonce };
}
