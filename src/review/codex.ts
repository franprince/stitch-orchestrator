import { sensitivePatch } from "../eligibility";
import type { Review } from "./sessions";

export const local = {
  name: "Codex",
  label: "Codex · PC",
  reviewer: "Codex · PC",
  local: true,
  ready: () => true,
  connect: () => undefined,
} as const;

export type CodexOffer = {
  createdAt?: string;
  identity?: string;
  provider: "codex";
  purpose: "scope" | "review" | "opinion";
  feedback?: string;
  pr: number;
  sha: string;
  base: string;
  refreshBase?: string;
  patch: string;
  context?: Review["context"];
  proof?: Review["proof"];
  autonomous: true;
};

export function reviewOffer({
  createdAt,
  identity,
  item,
  base,
  purpose,
  evidence,
  proof,
  context,
  refreshBase,
}: Omit<Review, "repo"> & { refreshBase?: string }) {
  let offer: string | undefined;
  const opinion = purpose === "opinion" && /^[a-f0-9]{128}$/.test(evidence);
  if (purpose === "scope" || opinion || (purpose === "review" && proof && context)) {
    const candidate: CodexOffer = {
      createdAt,
      identity,
      provider: "codex",
      purpose,
      pr: item.pr,
      sha: item.head_sha,
      base,
      refreshBase,
      patch: opinion ? evidence.slice(0, 64) : (proof?.patch ?? evidence),
      ...(opinion && { feedback: evidence.slice(64) }),
      context,
      proof: proof && { patch: proof.patch, hold: proof.hold },
      autonomous: true,
    };
    const encoded = JSON.stringify(candidate);
    if (!sensitivePatch(encoded.replaceAll('\\"', '"'))) offer = encoded;
  }
  return offer;
}

export const codexCommand = "@codex review";
