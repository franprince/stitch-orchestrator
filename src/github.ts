import { fullName, targets, type Repo } from "./queue";
import { ownRepo } from "./loop-api";
export type API = (
  path: string,
  method?: string,
  body?: object,
) => Promise<any>;
const repoPath = (repo: Repo, path: string) =>
  "repos/" + fullName(repo) + (path ? "/" + path : "");

export function github(repo: Repo): API {
  if (repo === ownRepo || !Object.hasOwn(targets, repo))
    throw Error("Unknown repo");
  return repository(repo);
}

export const codexCommand = "@codex review";

// Never register the worker's own repository as a general-purpose target.
// This client can read one PR and post only the fixed review command.
export function orchestratorReviewAPI(pr: number, request?: typeof fetch): API {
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

export class GitHubError extends Error {
  constructor(
    public status: number,
    method: string,
    path: string,
  ) {
    super(method + " " + path.split("?")[0] + " HTTP " + status);
  }
}

function repository(repo: Repo, request?: typeof fetch): API {
  return async (path, method = "GET", body) => {
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw Error("Missing GITHUB_TOKEN");
    const res = await (request ?? fetch)(
      "https://api.github.com/" + repoPath(repo, path),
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

export function githubCli(repo: Repo): API {
  if (repo === ownRepo || !Object.hasOwn(targets, repo))
    throw Error("Unknown repo");
  return async (path, method = "GET", body) => {
    const args = ["gh", "api", "--method", method, repoPath(repo, path)];
    if (body) args.push("--input", "-");
    const proc = Bun.spawn(args, {
      stdin: body ? new Blob([JSON.stringify(body)]) : "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = await new Response(proc.stdout).text();
    if (await proc.exited)
      throw Error(method + " " + path.split("?")[0] + " gh api failed");
    return output.trim() ? JSON.parse(output) : null;
  };
}
