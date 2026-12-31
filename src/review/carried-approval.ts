import type { API } from "../github";
import { oid } from "../review-patch";

export type Revisions = { reviewed: string; head: string; base: string };

type Entry = { mode: string; type: string; sha: string };

async function readTree(api: API, commit: string) {
  const data = await api("git/trees/" + commit + "?recursive=1");
  if (data?.truncated !== false || !Array.isArray(data.tree)) return;
  const files = new Map<string, string>();
  for (const { path, mode, type, sha } of data.tree as (Entry & { path: string })[]) {
    if (type === "tree") continue;
    if (!path || !mode || !type || !oid.test(sha) || files.has(path)) return;
    files.set(path, [mode, type, sha].join(" "));
  }
  return files;
}

// Keep both sides of every changed file, including its mode. Equal changes
// then prove an identical diff and that develop left those files untouched.
function changes(before: Map<string, string>, after: Map<string, string>) {
  const result = new Map<string, string>();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(path);
    const to = after.get(path);
    if (from !== to) result.set(path, (from ?? "") + ">" + (to ?? ""));
  }
  return result;
}

// Compare immutable Git objects. A merge message, a branch name or a list of
// patches cannot prove that a synchronization left the reviewed change alone.
export async function sameChange(api: API, { reviewed, head, base }: Revisions) {
  if (![reviewed, head, base].every((sha) => oid.test(sha)) || reviewed === head) return false;
  const compare = (sha: string) => api("compare/" + base + "..." + sha + "?per_page=1");
  const [current, earlier] = await Promise.all([compare(head), compare(reviewed)]);
  const origin = earlier?.merge_base_commit?.sha;
  if (
    current?.base_commit?.sha !== base ||
    current.merge_base_commit?.sha !== base ||
    earlier.base_commit?.sha !== base ||
    // A same-tree amend on the original base is not a develop sync.
    origin === base ||
    !oid.test(origin)
  )
    return false;
  const [originTree, reviewedTree, baseTree, headTree] = await Promise.all(
    [origin, reviewed, base, head].map((commit) => readTree(api, commit)),
  );
  if (!originTree || !reviewedTree || !baseTree || !headTree) return false;
  const before = changes(originTree, reviewedTree);
  const after = changes(baseTree, headTree);
  return (
    before.size > 0 &&
    before.size === after.size &&
    [...before].every(([path, change]) => after.get(path) === change)
  );
}
