import type { Repo } from "./queue";

export const checks: Record<Repo, string[]> = {
  "nihongo-renshuu": ["Verify"],
  "spoty-stats": ["verify"],
  "asaichi-coffee": [
    "Verify",
    "Integration tests",
    "Security audit",
    "Container image",
  ],
  "brave-video-downloader": ["Koma tests"],
};
export const workflows: Partial<Record<Repo, string>> = {
  "nihongo-renshuu": "ci.yml",
  "brave-video-downloader": "ci.yml",
  "asaichi-coffee": "checks.yml",
  "spoty-stats": "deployment-persistence.yml",
};
