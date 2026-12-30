import { changesRequested, writablePR } from "./candidate";
import type { API } from "./github";
import { singlePRWorkflow } from "./onboard";
import { createVerifiedCommit, mergeTree } from "./original-pr";
import { combinedTree, compatible } from "./project-batch";
import { fullName } from "./queue";
import type { Batch } from "./worker";

// Projects with an existing CI writer keep its workflow, runner, and label
// protocol. It can only publish the exact approved GitHub test merges.
export async function publishSelection(api: API, b: Batch, branch: string, current: () => boolean) {
  const base = b.base_sha;
  const sources = b.items.map((item) => ({
    item,
    base,
    check: async () => {
      const p = await api("pulls/" + item.pr);
      if (
        !writablePR(p, b.repo, item.pr, item.head_sha) ||
        p.head.ref !== item.branch ||
        p.base.sha !== base ||
        p.mergeable !== true ||
        p.requested_reviewers?.length ||
        p.requested_teams?.length ||
        (await changesRequested(api, item.pr))
      )
        return;
      return p;
    },
  }));
  const live = async () =>
    current() && (await api("branches/develop")).commit.sha === base && current();
  if (
    !sources.length ||
    compatible(sources, sources.length).length !== sources.length ||
    !(await live())
  )
    return;
  if (sources.length === 1) {
    const workflow = await singlePRWorkflow(api, b.repo, base);
    if (workflow === "invalid") return;
    if (workflow === "direct") {
      const p = await sources[0].check();
      if (!p) return;
      const tree = await mergeTree(api, p, base);
      if (tree === "waiting" || tree === "conflict" || !(await live())) return;
      return {
        pr: sources[0].item.pr,
        head: sources[0].item.head_sha,
        direct: { branch: sources[0].item.branch!, tree, result: sources[0].item.head_sha },
      };
    }
  }
  const tree = await combinedTree(api, sources);
  if (typeof tree !== "string" || !(await live())) return;
  const title = "Stitch · " + sources.map(({ item }) => "#" + item.pr).join(", ");
  const head = await createVerifiedCommit(api, title, tree, [
    base,
    ...sources.map(({ item }) => item.head_sha),
  ]);
  if (
    !head ||
    !(await Promise.all(sources.map((s) => s.check()))).every(Boolean) ||
    !(await live())
  )
    return;
  const ref = "refs/heads/" + branch;
  const tip = await api("git/refs", "POST", { ref, sha: head });
  if (tip.ref !== ref || tip.object.sha !== head || !(await live())) return;
  const p = await api("pulls", "POST", {
    head: branch,
    base: "develop",
    title,
    body: "CI sobre los cambios aprobados en el lote.",
  });
  if (
    !Number.isSafeInteger(p.number) ||
    p.number < 1 ||
    p.head.sha !== head ||
    p.head.ref !== branch ||
    p.head.repo?.full_name !== fullName(b.repo) ||
    p.base.ref !== "develop" ||
    p.base.sha !== base
  )
    return;
  return { pr: p.number as number, head };
}
