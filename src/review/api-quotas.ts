// Observe ordinary requests only. Never probe a paid endpoint for its headers,
// store credentials or pass through arbitrary provider strings to the dashboard.
const providers = [
  "GitHub REST",
  "GitHub GraphQL",
  "OpenAI",
  "Anthropic",
  "Stitch",
  "Claude Code Routines",
  "Codex",
] as const;
type Provider = (typeof providers)[number];
type Counter = { unit: string; remaining: number; limit: number; reset: number | null };
type Reading = {
  provider: Provider;
  at: number;
  limits: Counter[];
  limited: boolean;
  status?: number;
};
const count = (raw: string | null) => (raw && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined);

function resetTime(value: string | null, now: number) {
  if (!value) return null;
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  if (/^\d{4}-\d\d-\d\dT/.test(value)) return Date.parse(value) || null;
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  if (!/^(?:\d+(?:\.\d+)?(?:ms|[smhd]))+$/.test(value) || value.length > 40) return null;
  let offset = 0;
  for (const part of value.matchAll(/(\d+(?:\.\d+)?)(ms|[smhd])/g))
    offset += Number(part[1]) * units[part[2]];
  return offset <= 31 * 86400000 ? now + offset : null;
}

export class ApiQuotas {
  revision = 0;
  private readings = new Map<Provider, Reading>();
  observe(provider: Provider, response: Response, at = Date.now()) {
    const headers = response.headers;
    if (!headers?.get) return;
    const limits: Counter[] = [];
    const add = (prefix: string, suffix: string, unit: string) => {
      const read = (name: string) => headers.get(prefix + name + suffix);
      const limit = count(read("limit"));
      const remaining = count(read("remaining"));
      if (limit === undefined || remaining === undefined || remaining > limit) return;
      limits.push({ unit, limit, remaining, reset: resetTime(read("reset"), at) });
    };
    if (provider === "Anthropic" || provider === "Claude Code Routines") {
      for (const [tag, name] of [
        ["requests", "pedidos"],
        ["tokens", "tokens"],
        ["input-tokens", "tokens de entrada"],
        ["output-tokens", "tokens de salida"],
      ])
        add("anthropic-ratelimit-" + tag + "-", "", name);
    } else if (provider === "OpenAI") {
      add("x-ratelimit-", "-requests", "pedidos");
      add("x-ratelimit-", "-tokens", "tokens");
      add("x-ratelimit-", "-project-tokens", "tokens del proyecto");
    } else add("x-ratelimit-", "", provider === "GitHub GraphQL" ? "puntos" : "pedidos");
    const limited = response.status === 429;
    const model = provider === "OpenAI" || provider === "Anthropic";
    if (limits.length || limited || model) {
      this.readings.set(provider, {
        provider,
        at,
        limits,
        limited,
        ...(model && { status: response.status }),
      });
      this.revision++;
    }
  }
  snapshot() {
    return providers.map(
      (provider) => this.readings.get(provider) ?? { provider, at: 0, limits: [], limited: false },
    );
  }
}
export const apiQuotas = new ApiQuotas();
