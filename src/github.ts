import { fullName, targets, type Repo } from "./queue";
import { ownRepo } from "./loop-api";
export type API = (
  path: string,
  method?: string,
  body?: object,
) => Promise<any>;
export function github(repo: Repo): API {
  if (repo === ownRepo || !Object.hasOwn(targets, repo))
    throw Error("Unknown repo");
  return repository(repo, fetch);
}

export const codexCommand = "@codex review";

// Never register the worker's own repository as a general-purpose target.
// This client can read one PR and post only the fixed review command.
export function orchestratorReviewAPI(pr: number, request = fetch): API {
  if (!Number.isSafeInteger(pr) || pr < 1) throw Error("Invalid PR");
  const api = repository(ownRepo, request);
  const comments = "issues/" + pr + "/comments";
  const pull = "pulls/" + pr;
  const reads = [
    pull,
    comments + "?per_page=100",
    pull + "/reviews?per_page=100",
    pull + "/comments?per_page=100",
  ];
  return async (path, method = "GET", body) => {
    if (method === "GET" && reads.includes(path)) return api(path);
    if (
      method === "POST" &&
      path === comments &&
      (body as { body?: string })?.body === codexCommand
    )
      return api(comments, "POST", { body: codexCommand });
    throw Error("Invalid orchestrator review operation");
  };
}

// Separate from the review client. Only the owner's explicit confirmation
// can reach this operation, with GitHub enforcing the expected head atomically.
export async function mergeOrchestratorPR(
  pr: number,
  sha: string,
  request = fetch,
) {
  if (!Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/.test(sha))
    throw Error("Invalid merge target");
  return repository(ownRepo, request)("pulls/" + pr + "/merge", "PUT", {
    sha,
    merge_method: "merge",
  });
}

export class GitHubError extends Error {
  constructor(
    public status: number,
    method: string,
    path: string,
  ) {
    super(method + " " + path.split("?")[0] + " HTTP " + status);
  }
}

function repository(repo: Repo, request: typeof fetch): API {
  return async (path, method = "GET", body) => {
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw Error("Missing GITHUB_TOKEN");
    const res = await request(
      "https://api.github.com/repos/" +
        fullName(repo) +
        (path ? "/" + path : ""),
      {
        method,
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        redirect: "error",
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      },
    );
    if (!res.ok) throw new GitHubError(res.status, method, path);
    return res.status === 204 ? null : res.json();
  };
}
