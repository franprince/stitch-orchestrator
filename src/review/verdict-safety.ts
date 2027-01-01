import { sensitivePatch } from "../eligibility";

export function isSafeVerdictReason(reason: string): boolean {
  return (
    typeof reason === "string" &&
    reason.length > 0 &&
    reason.length <= 500 &&
    !sensitivePatch(reason) &&
    !/[<>\x60\p{Cc}]|https?:/iu.test(reason)
  );
}
