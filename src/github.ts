import { targets, type Repo } from "./queue";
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
      "https://api.github.com/repos/franprince/" + repo + "/" + path,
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

// Only create a release candidate. No production merge is performed here.
export async function release(repo: Repo, name: string, api = github(repo)) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)*$/.test(name))
    throw Error("Invalid release name");
  const branch = "release/" + name;
  const sha = (await api("branches/develop")).commit.sha;
  const diff = await api("compare/main..." + sha);
  if (!diff.ahead_by || diff.behind_by)
    throw Error("Sync main into develop first or no changes");
  const ref = await api("git/refs", "POST", {
    ref: "refs/heads/" + branch,
    sha,
  });
  if (ref.object.sha !== sha) throw Error("Wrong release commit");
  return (
    await api("pulls", "POST", {
      title: "Release " + name,
      head: branch,
      base: "main",
      body: "Release from develop at " + sha,
    })
  ).html_url;
}
