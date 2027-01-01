import type { Dashboard } from "../dashboard";

// The page injects this as a lexical binding, not a property of window.
type Snapshot = ReturnType<Dashboard["snapshot"]>;
export type DashboardSnapshot = Snapshot & {
  // Compatibility with a dashboard opened before batch pagination was introduced.
  batches?: Snapshot["batchResults"]["items"];
  batchesTotal?: number;
};
