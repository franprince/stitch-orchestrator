import { fullName, targets, type Repo } from "./queue";
export type API = (
  path: string,
  method?: string,
  body?: object,
) => Promise<any>;
export function github(repo: Repo): API {
  if (!Object.hasOwn(targets, repo)) throw Error("Unknown repo");
  return async (path, method = "GET", body) => {
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw Error("Missing GITHUB_TOKEN");
    const res = await fetch(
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
    if (!res.ok)
      throw Error(method + " " + path.split("?")[0] + " HTTP " + res.status);
    return res.status === 204 ? null : res.json();
  };
}
