// Standalone read-only entry point. No queue, service, GitHub client or routine.
import { allowed } from "../src/candidate";
import { reviewPR } from "../src/primary-review";
import { oid, route, type Patch, type Source } from "../src/review-patch";
import { git, gitDiff } from "./git-diff";

export function fromGit(
  repo: string,
  dir: string,
  base_sha: string,
  pr: number,
  head_sha: string,
): Source {
  if (
    !/^[\w.-]+$/.test(repo) ||
    !oid.test(base_sha) ||
    !oid.test(head_sha) ||
    !Number.isSafeInteger(pr) ||
    pr < 1
  )
    throw Error("Repositorio, PR o SHA inválido");
  const fork = git(dir, "merge-base", base_sha, head_sha).trim();
  function read(to: string, filter: string[] = []): Patch[] {
    const raw = gitDiff(
      dir,
      "--find-renames",
      "--raw",
      "-z",
      fork,
      to,
      "--",
      ...filter,
    ).split("\0");
    const files: Patch[] = [];
    for (let i = 0; i < raw.length - 1; i += 2) {
      const filename = raw[i + 1];
      const status = raw[i].split(" ").at(-1);
      if (
        !allowed(filename, repo) ||
        !/^:(100644|100755|000000) (100644|100755|000000) /.test(raw[i]) ||
        !["A", "D", "M"].includes(status!) ||
        files.length >= 30
      )
        throw Error("Archivo no admitido para revisión");
      const full = gitDiff(dir, "-U12", fork, to, "--", filename);
      const pos = full.indexOf("\n@@ ");
      if (pos === -1) throw Error("Archivo binario o sin parche");
      const patch = full.slice(pos + 1).replace(/\n$/, "");
      files.push({
        filename,
        patch,
        status:
          status === "A" ? "added" : status === "D" ? "removed" : "modified",
        additions: patch.match(/^\+/gm)?.length ?? 0,
        deletions: patch.match(/^-/gm)?.length ?? 0,
      });
    }
    return files;
  }
  const files = read(head_sha);
  const paths = files.map((f) => f.filename);
  if (!paths.length) throw Error("PR sin archivos");
  const item = {
    pr,
    head_sha,
    paths,
    lines: files.reduce((s, f) => s + f.additions + f.deletions, 0),
  };
  return { repo, base_sha, item, files, concurrent: read(base_sha, paths) };
}
if (import.meta.main) {
  const [action, repo, dir, base, pair, ...extra] = Bun.argv.slice(2);
  const parts = /^([1-9]\d*):([a-f0-9]{40})$/.exec(pair);
  if (!["plan", "review"].includes(action) || !parts || extra.length)
    throw Error("plan|review REPO DIR BASE_SHA PR:HEAD_SHA");
  const source = fromGit(repo, dir, base, Number(parts[1]), parts[2]);
  const result = action === "plan" ? route(source) : await reviewPR(source);
  console.log(
    JSON.stringify(
      {
        repo,
        base_sha: base,
        pr: source.item.pr,
        head_sha: source.item.head_sha,
        ...result,
      },
      null,
      2,
    ),
  );
  if ("verdict" in result && result.verdict !== "ok")
    process.exitCode = result.verdict === "blocked" ? 2 : 3;
}
