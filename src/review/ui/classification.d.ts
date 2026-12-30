import type { BaseBatchSummary, BatchSummary, ClassifiedRow } from "../../dashboard-query";

export function openPR(r: ClassifiedRow): boolean;
export function matchesRevision(item: { sha: string; finalSha?: string }, sha: string): boolean;
export function discardedSource(batch: BaseBatchSummary | undefined, pr: number): boolean;
export function canUnblock(r: ClassifiedRow): boolean;
export function prStateCode(r: ClassifiedRow): "merged" | "closed" | "conflict" | "draft" | "open";
export function fixingCI(b: BaseBatchSummary | BatchSummary | undefined): boolean;
export function hasFeedback(
  item: { codexReview?: string; reviewAction?: { status?: string } } | undefined,
): boolean;
export function verdictKey(
  b: BaseBatchSummary | BatchSummary | undefined,
  item:
    | {
        repo?: string;
        codexReview?: string;
        primary?: { verdict?: string };
      }
    | undefined,
  enabledRepos?: ReadonlySet<string> | readonly string[],
  validKeys?: Readonly<Record<string, unknown>>,
): string;
