import type { Dependency } from "./dependency-review";
import { type API, githubRetryAt } from "./github";
import { fullName } from "./queue";
import { apiQuotas } from "./review/api-quotas";
import { oid } from "./review-patch";

// Match whole records in the pinned develop...head diff. The only
// permitted edit restores the previous libc key, even when a newer Bun
// would now resolve other packages differently. Never run package scripts.
export function restorePlatforms(patch: string, contents: string) {
  const edits = patch.split("\n");
  const added = new Set(edits.filter((l) => l.startsWith("+")).map((l) => l.slice(1)));
  const restore = new Map<string, string>();
  for (const line of edits) {
    if (
      !/^- {4}"[^"]+": \["[^"]+", "", \{ .*"os": "linux", "cpu": "[\w-]+", "libc": "(glibc|musl)" \}, "sha512-[a-zA-Z0-9+/=]+"\],$/.test(
        line,
      )
    )
      continue;
    const original = line.slice(1);
    const stripped = original.replace(/, "libc": "(glibc|musl)"(?= \}, "sha512-)/, "");
    if (!added.has(stripped)) continue;
    if (restore.has(stripped)) return;
    restore.set(stripped, original);
  }
  if (!restore.size) return;
  const found = new Set<string>();
  const lines = contents.split("\n");
  for (const [i, line] of lines.entries()) {
    const prior = restore.get(line);
    if (!prior) continue;
    if (found.has(line)) return;
    found.add(line);
    lines[i] = prior;
  }
  if (found.size === restore.size) return lines.join("\n");
}

export async function lockRepair(api: API, x: Dependency, file: { patch: string; sha?: string }) {
  const blob = await api("contents/bun.lock?ref=" + x.head);
  if (
    blob?.type !== "file" ||
    !oid.test(blob.sha) ||
    blob.sha !== file.sha ||
    blob.encoding !== "base64" ||
    !blob.content ||
    blob.content.length > 1500000
  )
    return;
  const bytes = Buffer.from(blob.content, "base64");
  const text = bytes.toString();
  if (!Buffer.from(text).equals(bytes) || text.includes("\0")) return;
  return restorePlatforms(file.patch, text);
}

// GitHub rejects a concurrent push atomically. No branch, commit text,
// package versions or replacement bytes are supplied by the reviewer.
export async function commitDependency(x: Dependency, contents: string, path = "bun.lock") {
  const token = process.env.GITHUB_TOKEN;
  if (
    !token ||
    githubRetryAt() ||
    !oid.test(x.head) ||
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(x.repo) ||
    !x.branch.startsWith("dependabot/") ||
    (path !== "bun.lock" &&
      (!/^(?:[\w@+-][\w.@+-]*\/)*Dockerfile(?:\.[\w-]+)?$/.test(path) || path.includes("..")))
  )
    throw Error("Invalid dependency branch");
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      query:
        "mutation RepairDependency($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}",
      variables: {
        input: {
          branch: { repositoryNameWithOwner: fullName(x.repo), branchName: x.branch },
          expectedHeadOid: x.head,
          message: {
            headline:
              path === "bun.lock"
                ? "fix(deps): preserve native library constraints in bun.lock"
                : "fix(deps): align the Alpine package pin with the updated image",
          },
          fileChanges: {
            additions: [{ path, contents: Buffer.from(contents).toString("base64") }],
          },
        },
      },
    }),
  });
  apiQuotas.observe("GitHub GraphQL", res);
  if (!res.ok) throw Error("Lockfile repair unavailable");
  const json = await res.json();
  const sha = json?.data?.createCommitOnBranch?.commit?.oid;
  if (json?.errors?.length || typeof sha !== "string" || !oid.test(sha) || sha === x.head)
    throw Error("Unconfirmed lockfile repair");
  return sha;
}
