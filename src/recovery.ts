import type { API } from "./github";
import type { Batch } from "./worker";

// An operator may attest a single reviewed pair of test blobs. Never infer
// equivalence from the reviewer's message, filenames, or the fact that CI passed.
export type TestProof = {
  path: string;
  source: string;
  base: string;
  kind?: "identical" | "reset-rename";
};
export async function verifyTest(b: Batch, proof: TestProof, api: API) {
  const { path, source, base } = proof;
  const owners = b.items.filter((i) => i.paths.includes(path));
  if (
    owners.length !== 1 ||
    owners[0].paths.length < 2 ||
    !/^[\w./-]+\.test\.tsx?$/.test(path) ||
    path.includes("..") ||
    ![source, base].every((s) => /^[a-f0-9]{40}$/.test(s))
  )
    return false;
  for (const [ref, expected] of [
    [owners[0].head_sha, source],
    [b.base_sha, base],
  ]) {
    const file = await api("contents/" + path + "?ref=" + ref);
    if (file.type !== "file" || file.sha !== expected) return false;
  }
  return true;
}
