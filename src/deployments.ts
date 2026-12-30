import { deploymentProjects } from "./project-profiles";

const projects = deploymentProjects;
const states = new Set([
  "done",
  "running",
  "queued",
  "pending",
  "building",
  "error",
  "failed",
  "cancelled",
  "canceled",
]);

// Only return display fields. Never forward arbitrary Dokploy data to the browser.
function deployment(raw: unknown, repo: string, now: number) {
  if (!raw || typeof raw !== "object" || !("apps" in raw) || !Array.isArray(raw.apps)) return null;
  if (!("observedAt" in raw)) return null;
  const stamp = raw.observedAt;
  if (
    typeof stamp !== "number" ||
    !Number.isSafeInteger(stamp) ||
    stamp <= 0 ||
    stamp > now + 30_000
  )
    return null;
  // The collector returns both records for a tie in the latest timestamp.
  const matches = raw.apps.filter((app) => app?.repo === repo);
  if (matches.length !== 1) return null;
  const { automatic, branch, status, createdAt } = matches[0];
  if (
    typeof automatic !== "boolean" ||
    typeof branch !== "string" ||
    !/^[\w./-]{1,128}$/.test(branch)
  )
    return null;
  const at = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  const empty = status === null && createdAt === null;
  const validTime = Number.isFinite(at) && at > 0 && at <= stamp + 30_000;
  return {
    automatic,
    branch,
    status: empty ? "empty" : validTime && states.has(status) ? status : "unknown",
    at: validTime ? at : null,
    staleSince: now - stamp >= 180_000 ? stamp : null,
  };
}

export function directDeployments(scopes: string[], read?: () => string, now = Date.now()) {
  const visible = projects.filter((repo) => scopes.includes(repo));
  if (!visible.length) return;
  let raw: unknown;
  try {
    const text = read?.();
    if (text && text.length <= 4096) raw = JSON.parse(text);
  } catch {
    // A missing or interrupted feed must never take down the private dashboard.
  }
  return Object.fromEntries(visible.map((repo) => [repo, deployment(raw, repo, now)] as const));
}
