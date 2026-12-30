import { changesRequested, eligible, type Item } from "./candidate";
import { actionsGate, runCursor } from "./ci";
import { type API, GitHubError, type ReviewCheckOptions } from "./github";
import { singleLabel } from "./onboard";
import { rejectionLabel } from "./review/review-report";
import { oid } from "./review-patch";
import type { Batch } from "./worker";

export type OriginalPR = {
  branch: string;
  result: string;
  tree: string;
  ci?: { after: number; start: number; pending?: boolean };
};

// PR identity is independent of whether GitHub has refreshed its base SHA.
// CI and merge must additionally require the exact reviewed base.
export function originalSource(b: Batch, p: any, sha: string) {
  return (
    b.items.length === 1 &&
    b.items[0].pr === p.number &&
    eligible(p, b.repo, sha) &&
    (!b.items[0].branch || b.items[0].branch === p.head.ref) &&
    oid.test(p.base.sha) &&
    p.merged === false &&
    !p.auto_merge &&
    !p.labels?.some(rejectionLabel) &&
    (!b.direct || (b.pr === p.number && b.direct.branch === p.head.ref))
  );
}

export function originalOpen(b: Batch, p: any, sha: string) {
  return originalSource(b, p, sha) && p.base.sha === b.base_sha;
}

// A conflict is a separate input to a repair. Unknown or contradictory
// mergeability must never turn an ordinary correction into a resolution.
export function repairSnapshot(item: Item, p: any) {
  return (
    p.number === item.pr &&
    p.head.ref === item.branch &&
    oid.test(p.base.sha) &&
    (item.conflict
      ? p.mergeable === false && p.mergeable_state === "dirty"
      : p.mergeable === true && p.mergeable_state !== "dirty")
  );
}

// Compare the actual trees, including modes and deletions. Comparing the
// source tip to the routine's commit would misclassify changes in develop.
export async function testMerge(api: API, p: any) {
  if (p.mergeable === false && p.mergeable_state === "dirty") return "conflict";
  if (p.mergeable !== true || !oid.test(p.merge_commit_sha)) return "waiting";
  const m = await api("git/commits/" + p.merge_commit_sha);
  if (
    m.sha !== p.merge_commit_sha ||
    m.parents?.length !== 2 ||
    !oid.test(m.parents[0].sha) ||
    m.parents[1].sha !== p.head.sha ||
    !oid.test(m.tree?.sha)
  )
    return "waiting";
  return { base: m.parents[0].sha as string, tree: m.tree.sha as string };
}

export async function mergeTree(api: API, p: any, base: string) {
  const merge = await testMerge(api, p);
  if (typeof merge === "string") return merge;
  return merge.base === base ? merge.tree : "waiting";
}

async function ancestor(api: API, older: string, newer: string) {
  if (older === newer) return true;
  const history = await api("compare/" + older + "..." + newer + "?per_page=1");
  return (
    history.status === "ahead" &&
    history.base_commit?.sha === older &&
    history.merge_base_commit?.sha === older
  );
}

export async function createVerifiedCommit(
  api: API,
  message: string,
  tree: string,
  parents: string[],
) {
  const commit = await api("git/commits", "POST", { message, tree, parents });
  if (
    !oid.test(commit.sha) ||
    commit.tree?.sha !== tree ||
    commit.parents?.length !== parents.length ||
    parents.some((sha, index) => commit.parents[index]?.sha !== sha)
  )
    return;
  return commit.sha as string;
}

export async function prepareOriginal(api: API, b: Batch, result: any) {
  const item = b.items[0];
  const p = await api("pulls/" + item.pr);
  const tree = result.commit.tree?.sha;
  if (p.auto_merge || p.labels?.some(rejectionLabel)) return "Review required";
  if (
    !originalSource(b, p, item.head_sha) ||
    (b.scopeRepair && !repairSnapshot(item, p)) ||
    ![tree, item.head_sha, b.base_sha, result.sha].every((sha) => oid.test(sha))
  )
    return "Inputs changed";
  if (await changesRequested(api, item.pr)) return "Review required";
  // GitHub sometimes keeps the PR and its test merge on the previous
  // develop tip. Give it a cycle to refresh before synchronizing the PR.
  const lagging = p.base.sha !== b.base_sha;
  if (lagging) {
    if ((await api("branches/develop")).commit.sha !== b.base_sha) return "Inputs changed";
    if (b.pendingBase !== p.base.sha) return { waitingForBase: p.base.sha as string };
    if (!(await ancestor(api, p.base.sha, b.base_sha))) return "Inputs changed";
  }
  // A stale test merge can establish which inputs GitHub saw, never
  // which tree to publish. Only the already reviewed result supplies that.
  const current = await testMerge(api, p);
  // Only an isolated resolution reviewed on the live base can replace a
  // dirty, lagging PR. Its original diff included the concurrent edits.
  const resolution = b.scopeRepair && item.conflict;
  if (current === "waiting" || (lagging && current === "conflict" && !resolution)) return "waiting";
  // GitHub may refresh the test merge before refreshing the PR's base. Only
  // accept an intermediate parent proven to be on the same path to develop.
  if (
    current !== "conflict" &&
    current.base !== p.base.sha &&
    (!lagging ||
      !(await ancestor(api, p.base.sha, current.base)) ||
      !(await ancestor(api, current.base, b.base_sha)))
  )
    return "waiting";
  const direct: OriginalPR = { branch: p.head.ref, tree, result: result.sha };
  if (!lagging && current !== "conflict" && current.tree === tree) {
    if (b.sourceFailures?.length || b.previous_pr === item.pr)
      return "La corrección de CI no modificó el resultado del PR.";
    return { direct, head: item.head_sha, observedBase: b.base_sha };
  }

  // Put exactly the reviewed tree on the PR. When the branch has diverged,
  // include develop as a second parent so its changes aren't replayed as
  // edits by the PR and a resolved conflict stays resolved.
  const diff = await api("compare/" + b.base_sha + "..." + item.head_sha + "?per_page=1");
  if (
    diff.base_commit?.sha !== b.base_sha ||
    !oid.test(diff.merge_base_commit?.sha) ||
    ((lagging || resolution) && diff.merge_base_commit.sha === b.base_sha)
  )
    return "No se pudo verificar la base del PR.";
  const parents = [item.head_sha];
  if (diff.merge_base_commit.sha !== b.base_sha) parents.push(b.base_sha);
  const head = await createVerifiedCommit(
    api,
    (lagging
      ? "chore: sync reviewed develop into Stitch PR #"
      : "fix: apply reviewed Stitch adjustments for #") +
      item.pr +
      "\n\nStitch batch " +
      b.id,
    tree,
    parents,
  );
  if (!head) return "No se pudo confirmar el commit de corrección.";
  return {
    direct,
    head,
    observedBase: p.base.sha as string,
  };
}

export async function publishCorrection(api: API, branch: string, sha: string) {
  const ref = "heads/" + branch.split("/").map(encodeURIComponent).join("/");
  const updated = await api("git/refs/" + ref, "PATCH", { sha, force: false });
  return updated.ref === "refs/heads/" + branch && updated.object?.sha === sha;
}

const labelPath = (pr: number) => "issues/" + pr + "/labels";
const labeled = (labels: any[]) =>
  Array.isArray(labels) && labels.some((l) => l.name === singleLabel);

// Only the label event starts the expensive jobs. Reusing a PR after a CI
// failure requires a fresh event, even when the previous label is still set.
async function prepareCI(api: API, b: Batch, p: any) {
  const after = await runCursor(
    {
      repo: b.repo,
      branch: p.head.ref,
      sha: b.head,
      pr: p.number,
    },
    api,
    b.previousPC,
  );
  if (typeof after !== "number") return after;
  await prepareLabel(api, p);
  return { after, start: Date.now(), pending: true };
}

export async function prepareLabel(api: API, p: any) {
  if (labeled(p.labels)) {
    await api(labelPath(p.number) + "/" + singleLabel, "DELETE");
  } else {
    try {
      await api("labels/" + singleLabel);
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404)) throw e;
      await api("labels", "POST", {
        name: singleLabel,
        color: "2451A4",
        description: "Validar el PR individual revisado por Stitch",
      });
    }
  }
}

export async function requestCI(api: API, pr: number) {
  return labeled(await api(labelPath(pr), "POST", { labels: [singleLabel] }));
}

export async function checkOriginal(
  api: API,
  b: Batch,
  p: any,
  checkpoint: () => void,
  reviewOptions?: ReviewCheckOptions,
) {
  if (await changesRequested(api, p.number, reviewOptions)) return "review";
  const direct = b.direct!;
  const tree = await mergeTree(api, p, b.base_sha);
  if (tree === "waiting") return "waiting";
  if (tree !== direct.tree) return "stale";
  const firstRequest = !direct.ci;
  if (!direct.ci) {
    const ci = await prepareCI(api, b, p);
    if (typeof ci === "string") return ci;
    direct.ci = ci;
    checkpoint();
  }
  if (direct.ci.pending) {
    // A lost POST response is reconciled by reading the label. Never
    // delete and re-add it on restart, which would start a second run.
    const current = await api("pulls/" + p.number);
    if (!originalOpen(b, current, b.head!)) return "stale";
    if (firstRequest || !labeled(current.labels)) {
      if (!(await requestCI(api, p.number))) return "blocked";
    }
    delete direct.ci.pending;
    checkpoint();
    return "waiting";
  }
  return originalGate(api, b);
}

export function originalGate(api: API, b: Batch) {
  const { branch, ci } = b.direct!;
  return actionsGate(
    {
      repo: b.repo,
      branch,
      sha: b.head,
      start: ci!.start,
      original: { pr: b.pr!, base: b.base_sha, after: ci!.after, retry: !!b.retryAfter },
    },
    api,
  );
}
