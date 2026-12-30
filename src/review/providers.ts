import { remote } from "./claude";
import { local } from "./codex";

// Public choices are stable storage keys. No credential or session identifiers
// cross the settings boundary.
const providers = { claude: remote, codex: local };
export const options = Object.entries(providers).map(([key, { name, label, reviewer, local }]) => ({
  key,
  name,
  label: local ? label : name,
  reviewer,
}));
export type Provider = keyof typeof providers;
export const roles = ["reviewer", "selection", "opinion"] as const;
type Role = (typeof roles)[number];
export type Preferences = Partial<Record<Role, Provider>>;
export function provider(value: string): value is Provider {
  return Object.hasOwn(providers, value);
}
export function providerFor(settings: Preferences | null | undefined, role: Role) {
  return providers[receiptProvider(settings?.[role])];
}
export function sessionLabel(localReceipt: boolean) {
  return localReceipt ? local.label : remote.label;
}
export const defaults = { reviewer: "claude", selection: "claude", opinion: "claude" } as const;
export function receiptProvider(key?: string): Provider {
  return key && provider(key) ? key : defaults.reviewer;
}
