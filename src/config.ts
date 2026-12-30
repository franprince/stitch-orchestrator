import { presets } from "./project-profiles";
export const DEFAULT_GITHUB_OWNER = "franprince";
export const DEFAULT_DASHBOARD_ORIGIN = "https://stitch.franprince.dev";

const OWNER_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

export function githubOwner(env: Record<string, string | undefined> = process.env): string {
  const value = env.GITHUB_OWNER?.trim() || DEFAULT_GITHUB_OWNER;
  if (!OWNER_PATTERN.test(value)) {
    throw Error("Invalid GITHUB_OWNER");
  }
  return value;
}

export function dashboardOrigin(env: Record<string, string | undefined> = process.env): string {
  const raw = env.DASHBOARD_ORIGIN?.trim() || DEFAULT_DASHBOARD_ORIGIN;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error("Invalid DASHBOARD_ORIGIN");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw Error("Invalid DASHBOARD_ORIGIN");
  }
  return url.origin;
}

export function oauthCallbackUrl(env?: Record<string, string | undefined>): string {
  return dashboardOrigin(env) + "/dashboard/callback";
}

export const GITHUB_OWNER = githubOwner();
export const DASHBOARD_ORIGIN = dashboardOrigin();
export const OAUTH_CALLBACK_URL = oauthCallbackUrl();

// Keep stable internal keys for SQLite, Dokploy, and routine credentials after a GitHub rename.
export const REPO_SLUGS: Readonly<Record<string, string>> = Object.fromEntries(
  [...presets].filter(([, p]) => p.slug).map(([r, p]) => [r, p.slug!]),
);
const LEGACY_REPO_ALIASES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  [...presets].map(([r, p]) => [r, p.aliases ?? []]),
);
export function slug(repo: string): string {
  return Object.hasOwn(REPO_SLUGS, repo) ? REPO_SLUGS[repo] : repo;
}

export function fullName(repo: string, owner = GITHUB_OWNER): string {
  return `${owner}/${slug(repo)}`;
}

export function githubPrUrl(repo: string, pr: number, owner = GITHUB_OWNER): string {
  return `https://github.com/${owner}/${repo}/pull/${pr}`;
}

export function repoAliases(repo: string, owner = GITHUB_OWNER): string[] {
  const legacy = Object.hasOwn(LEGACY_REPO_ALIASES, repo) ? LEGACY_REPO_ALIASES[repo] : [];
  return [
    ...new Set([fullName(repo, owner), `${owner}/${repo}`, ...legacy.map((a) => `${owner}/${a}`)]),
  ];
}
