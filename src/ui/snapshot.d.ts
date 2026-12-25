import type { Dashboard } from "../dashboard";

export type DashboardSnapshot = ReturnType<Dashboard["snapshot"]>;

declare global {
  // Server-injected snapshot shared by the concatenated classic browser scripts in src/ui/*.js.
  var data: DashboardSnapshot;
}
