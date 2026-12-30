import type { Dashboard } from "../dashboard";
export const previewCredentials = { OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" };
export const previewReviewer = "haiku";

export const previewModels = {
  haiku: "claude-haiku-5-5",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  astra: "gpt-6.3-astra",
  luna: "gpt-6-luna",
  terra: "gpt-6.1-terra",
  fable: "claude-fable-5-2",
};
export const previewRoutines = ["", "OPUS_", "HAIKU_REVIEW_", "OPUS_VALIDATION_"];
export function configurePreview(panel: Dashboard, sha: (key: string) => string, ownRepo: string) {
  panel.protectedReviews.mergePull = async () => ({ merged: true, sha: sha("demo-merge") });
  panel.protectedReviews.client =
    (num) =>
    async (path, method = "GET") => {
      if (method === "POST") return { id: 1, body: "@codex review" };
      if (num === 206 && path === "issues/206/comments?per_page=100") {
        const code_review = {
          status: "completed",
          commit_sha: sha(ownRepo + num),
          has_any_findings: false,
          has_unresolved_findings: false,
        };
        return [
          {
            id: 2,
            user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
            body:
              "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
              JSON.stringify({ code_review }) +
              " -->",
          },
        ];
      }
      if (path !== "pulls/" + num) return [];
      return {
        number: num,
        state: "open",
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: "clean",
        labels: [],
        base: { ref: "develop" },
        head: {
          ref: "stitch/demo",
          sha: sha(ownRepo + num),
          repo: { full_name: "franprince/" + ownRepo },
        },
      };
    };
}
