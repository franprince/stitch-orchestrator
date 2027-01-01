import type { Database } from "bun:sqlite";
import { selectedCIFailure } from "./auto-recovery";
import { inspectConcurrency, maxBatchSize } from "./batch-limits";
import { changesRequested, writablePR } from "./candidate";
import { mapWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import { type API, publicationAccess } from "./github";
import { confirmedSelectionCI, type IntegrationGate } from "./integration-ci";
import { singlePRWorkflow } from "./onboard";
import { createVerifiedCommit, mergeTree } from "./original-pr";
import { approvedBatch, batchBranch } from "./pc-ci";
import { checkBatchSources, combinedTree, compatible } from "./project-batch";
import { currentProject, projectMap } from "./project-registry";
import { fullName, targets } from "./queue";
import { LoopEffects, nextRetryAt } from "./review/receipts";
import { holdLabel } from "./review/review-report";
import { oid } from "./review-patch";
import type { Batch } from "./worker";

function selectionSources(api: API, b: Batch) {
  const base = b.base_sha;
  return b.items.map((item) => ({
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
}

// Projects with an existing CI writer keep its workflow, runner, and label
// protocol. It can only publish the exact approved GitHub test merges.
export async function publishSelection(
  api: API,
  b: Batch,
  branch: string,
  current: () => boolean,
  beforeRef: () => void = () => {},
) {
  const base = b.base_sha;
  const sources = selectionSources(api, b);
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
  if (!head || !(await checkBatchSources(sources)) || !(await live())) return;
  const ref = "refs/heads/" + branch;
  beforeRef();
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

export const unconfirmedSelection = "No se pudo confirmar la publicación del lote.";

// Older selections used the same message for a failed preflight and
// an ambiguous publication. Require independent evidence from both
// endpoints, including any closed PR whose branch was later removed.
export async function absentSelection(api: API, b: Batch, branch: string) {
  if (
    b.selected !== true ||
    b.publication ||
    b.message !== unconfirmedSelection ||
    !["waiting", "hold"].includes(b.state) ||
    b.attempt !== 1 ||
    b.manual ||
    b.pr ||
    b.head ||
    b.previous_pr ||
    b.pc ||
    b.direct ||
    b.selectionProof ||
    b.reviewVerdict ||
    b.session ||
    b.cloud ||
    b.localDispatchPending ||
    b.publishingSince ||
    b.scopeRepair ||
    b.reason ||
    !/^[a-f0-9]{32}$/.test(b.id) ||
    !oid.test(b.base_sha) ||
    !Number.isSafeInteger(b.started) ||
    Date.now() - b.started < 300000 ||
    !b.items.length ||
    b.items.length > maxBatchSize ||
    b.items.some((i) => i.queuedReview || !i.branch?.startsWith("stitch/") || !oid.test(i.head_sha))
  )
    return false;
  const [refs, prs] = await Promise.all([
    api("git/matching-refs/heads/" + branch),
    api("pulls?state=all&head=" + GITHUB_OWNER + ":" + branch),
  ]);
  if (!Array.isArray(refs) || refs.length || !Array.isArray(prs) || prs.length) return false;
  const pulls = await mapWithConcurrency(b.items, inspectConcurrency, (i) => api("pulls/" + i.pr));
  return (
    pulls.every((p, index) => {
      const item = b.items[index];
      return (
        writablePR(p, b.repo, item.pr, item.head_sha) &&
        p.head.ref === item.branch &&
        oid.test(p.base.sha)
      );
    }) && pulls.some((p) => p.base.sha !== b.base_sha)
  );
}

// Only the worker already authorized to publish this selection may
// synchronize an approved source. Never accept its old test merge as CI.
export async function refreshSelection(db: Database, api: API, b: Batch, current: () => boolean) {
  const wait = "Esperando que GitHub confirme la base actual del PR.";
  const projects = projectMap(db);
  if (!projects) return;
  const project = projects.get(b.repo);
  if (!project || !current()) return wait;
  const access = publicationAccess(
    b.repo,
    (repo) => Object.hasOwn(targets, repo),
    project.workflow_sha,
  );
  if (!access.externalWriter) return wait;
  const valid = () => current() && currentProject(db, project);
  if (
    !oid.test(b.base_sha) ||
    !b.selected ||
    b.publication !== "preparing" ||
    !b.items.length ||
    compatible(selectionSources(api, b), b.items.length).length !== b.items.length
  )
    return wait;
  for (const item of b.items) {
    const path = "pulls/" + item.pr;
    const p = await api(path);
    const previous = p.base?.sha;
    if (previous === b.base_sha) continue;
    const safe = (pull: typeof p) =>
      writablePR(pull, b.repo, item.pr, item.head_sha) &&
      pull.head.ref === item.branch &&
      item.branch?.startsWith("stitch/") &&
      !item.branch.startsWith("stitch/integration-") &&
      pull.base.repo?.full_name === fullName(b.repo) &&
      pull.base.sha === previous &&
      pull.mergeable === true &&
      pull.mergeable_state !== "dirty" &&
      pull.requested_reviewers?.length === 0 &&
      pull.requested_teams?.length === 0;
    if (!oid.test(previous) || !safe(p) || !valid()) return wait;
    const history = await api("compare/" + previous + "..." + b.base_sha + "?per_page=1");
    if (
      history?.status !== "ahead" ||
      history.base_commit?.sha !== previous ||
      history.merge_base_commit?.sha !== previous ||
      history.behind_by !== 0 ||
      !Number.isSafeInteger(history.ahead_by) ||
      history.ahead_by < 1 ||
      (await changesRequested(api, item.pr)) ||
      !safe(await api(path)) ||
      (await api("branches/develop")).commit.sha !== b.base_sha ||
      !valid()
    )
      return wait;
    const effects = new LoopEffects(db);
    const result = await effects.once(
      b.repo,
      "loop-update-branch",
      project.workspace + "/pr/" + item.pr,
      item.head_sha,
      async () => {
        await api(path + "/update-branch", "PUT", { expected_head_sha: item.head_sha });
        return item.head_sha;
      },
    );
    return result.state === "sent"
      ? "Se pidió actualizar el PR #" +
          item.pr +
          " con develop. El nuevo commit requiere revisión y CI."
      : "Falta confirmar la actualización del PR #" + item.pr + " con develop.";
  }
}

// Apply operator holds to the sources as well as to the generated pull.
export function unopposedSelectionPull(p: any) {
  return (
    !p.auto_merge &&
    p.requested_reviewers?.length === 0 &&
    p.requested_teams?.length === 0 &&
    Array.isArray(p.labels) &&
    !p.labels.some(holdLabel)
  );
}

async function canSplitSources(api: API, b: Batch) {
  const unopposed = await mapWithConcurrency(b.items, inspectConcurrency, async ({ pr }) => {
    const source = await api("pulls/" + pr);
    return (
      source?.number === pr &&
      source.head?.repo?.full_name === fullName(b.repo) &&
      unopposedSelectionPull(source) &&
      !(await changesRequested(api, pr, { blockPending: true }))
    );
  });
  return unopposed.every(Boolean);
}

function ownedSelection(b: Batch, p: any) {
  return (
    p?.number === b.pr &&
    p.merged === false &&
    p.draft === false &&
    p.user?.login === GITHUB_OWNER &&
    p.head?.repo?.full_name === fullName(b.repo) &&
    p.head.ref === batchBranch(b) &&
    p.head.sha === b.head &&
    p.base?.repo?.full_name === fullName(b.repo) &&
    p.base.ref === "develop" &&
    p.base.sha === b.base_sha &&
    unopposedSelectionPull(p)
  );
}

export async function recheckSelection(api: API, b: Batch) {
  if (!approvedBatch(b) || !(await confirmedSelectionCI(api, b, "green"))) return false;
  const p = await api("pulls/" + b.pr);
  return (
    ownedSelection(b, p) &&
    p.state === "open" &&
    p.mergeable === true &&
    p.mergeable_state === "clean" &&
    !(await changesRequested(api, b.pr, { blockPending: true })) &&
    (await api("branches/develop")).commit.sha === b.base_sha
  );
}

// Only the worker that published this exact multi-source integration may
// retire it. A lost PATCH can be reconciled by reading the closed PR, never
// by sending the request a second time.
export async function reconcileFailedSelection(
  db: Database,
  api: API,
  batch: Batch,
  verify: IntegrationGate,
  current: () => boolean,
) {
  const b = structuredClone(batch);
  const project = projectMap(db)?.get(b.repo);
  if (
    !project ||
    project.workflow_sha ||
    !Object.hasOwn(targets, b.repo) ||
    !b.selected ||
    !approvedBatch(b) ||
    b.reason ||
    b.message !== selectedCIFailure ||
    !["hold", "waiting"].includes(b.state) ||
    b.items.length < 2 ||
    b.attempt !== 1 ||
    !oid.test(b.head) ||
    !oid.test(b.base_sha) ||
    b.manual ||
    b.publication ||
    b.direct ||
    b.previous_pr ||
    b.recoveredFrom ||
    b.isolatedFrom ||
    b.session ||
    b.cloud ||
    b.localDispatchPending ||
    b.publishingSince ||
    b.scopeRepair ||
    b.items.some((i) => i.pr === b.pr || i.queuedReview) ||
    b.recovery?.some((r) => r.status !== "waiting" || r.next)
  )
    return false;
  const valid = () => current() && currentProject(db, project);
  if (!valid()) return false;
  const path = "pulls/" + b.pr;
  const owned = (p: any) => ownedSelection(b, p);
  const p = await api(path);
  if (!owned(p) || !valid()) return false;
  const effects = new LoopEffects(db);
  const key = [b.repo, "failed-selection-close", b.id, b.selectionProof!] as const;
  const receipt = effects.receipt(...key);
  if (receipt && receipt.state !== "retry")
    return ["unknown", "sent"].includes(receipt.state) && p.state === "closed" ? "closed" : false;
  if (receipt && Date.now() < nextRetryAt(receipt)) return false;
  const opposed = () => changesRequested(api, b.pr, { blockPending: true });
  if (p.state !== "open" || (await opposed()) || !valid()) return false;
  const gate = await verify({
    batch: b,
    pull: p,
    api,
    needsFix: false,
    checkpoint: () => {
      throw Error("Unexpected CI write");
    },
  });
  if (
    (gate.state !== "failed" && gate.state !== "green") ||
    !valid() ||
    !(await confirmedSelectionCI(api, b, gate.state)) ||
    (gate.state === "failed" && !(await canSplitSources(api, b))) ||
    (await api("branches/develop")).commit.sha !== b.base_sha
  )
    return false;
  const latest = await api(path);
  if (!owned(latest) || latest.state !== "open" || (await opposed()) || !valid()) return false;
  if (gate.state === "green")
    return latest.mergeable === true && latest.mergeable_state === "clean" ? "recheck" : false;
  const result = await effects.once(...key, async () => {
    const closed = await api(path, "PATCH", { state: "closed" });
    if (!owned(closed) || closed.state !== "closed") throw Error("Unconfirmed integration close");
    return "closed";
  });
  return result.state === "sent" && result.result === "closed" && valid() ? "closed" : false;
}
