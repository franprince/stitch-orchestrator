// Pilot only. No worker, database, provider tokens or review requests.
import { execFileSync } from "node:child_process";
import { inspectSource } from "../src/candidate";
import type { API } from "../src/github";
import { fullName, targets } from "../src/queue";
import { githubFeedback, githubPlan } from "../src/review/github-review";
import { defaults, inspectionOnly, primaryTier } from "../src/review/review-model";
import { fromGitHub } from "../src/review-patch";

export async function previewCloud(api: API, repo: string, pr: number, selector = defaults) {
  if (!Object.hasOwn(targets, repo) || !Number.isSafeInteger(pr) || pr < 1)
    throw Error("Proyecto o PR inválido");
  const read: API = (path, method = "GET") => {
    if (method !== "GET") throw Error("El piloto admite solo GET");
    return api(path, "GET");
  };
  const result = await inspectSource(read, repo, pr);
  if (!result.item) return { repo, pr, action: "skip", reason: result.reason };
  const { item } = result;
  const head_sha = item.head_sha;
  if (inspectionOnly(item)) return { repo, pr, head_sha, action: "inspection" };
  const base_sha = (await read("branches/develop")).commit.sha;
  const source = await fromGitHub(read, repo, base_sha, item);
  const feedback = await githubFeedback(read, item);
  const plan = githubPlan(source, feedback, 1, selector);
  return {
    repo,
    pr,
    head_sha,
    base_sha,
    sha256: plan.sha256,
    model: plan.reviewer,
    tier: primaryTier(plan.reasons),
    reasons: plan.reasons,
    codexReviews: feedback.ids.length,
    codexSummary: feedback.summary,
    action: plan.requestCodex
      ? "request-codex"
      : plan.reviewer === "codex"
        ? "reuse-codex"
        : plan.reviewer,
    codexVerdict: feedback.verdict,
  };
}

if (import.meta.main) {
  const [repo, ...ids] = Bun.argv.slice(2);
  if (!ids.length || !ids.every((s) => /^[1-9]\d*$/.test(s)))
    throw Error("review:cloud REPO PR [PR ...]");
  const api: API = async (path) =>
    JSON.parse(
      execFileSync(
        "gh",
        [
          "api",
          "--hostname",
          "github.com",
          "--method",
          "GET",
          "repos/" + fullName(repo) + "/" + path,
        ],
        {
          encoding: "utf8",
          maxBuffer: 18_000_000,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ),
    );
  for (const n of ids) {
    try {
      console.log(JSON.stringify(await previewCloud(api, repo, Number(n))));
    } catch {
      console.error("No se pudo verificar el PR #" + n);
      process.exitCode = 1;
    }
  }
}
