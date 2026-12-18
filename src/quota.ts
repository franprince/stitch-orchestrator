import type { Repo } from "./queue";
const limit = 6,
  windowMs = 86_400_000;

export function quota(
  history: { repo: Repo; started: number }[],
  participants: Repo[],
  now = Date.now(),
) {
  const repos = [...new Set(participants)];
  const recent = history
    .filter((b) => b.started > now - windowMs)
    .sort((a, b) => a.started - b.started);
  const remaining = Math.max(0, limit - recent.length);
  const nextAt = remaining
    ? null
    : recent[recent.length - limit].started + windowMs;
  const counts = Object.fromEntries(
    repos.map((r) => [r, recent.filter((b) => b.repo === r).length]),
  );
  const last = (r: Repo) =>
    history.reduce((t, b) => (b.repo === r ? Math.max(t, b.started) : t), 0);
  // A repo can use a flex slot only if everyone still waiting keeps a first turn.
  const waiting = repos.filter((r) => counts[r] === 0).length;
  const order = repos
    .filter((r) => remaining > 0 && (!counts[r] || remaining > waiting))
    .sort((a, b) => counts[a] - counts[b] || last(a) - last(b));
  return { limit, used: recent.length, remaining, nextAt, counts, order };
}
