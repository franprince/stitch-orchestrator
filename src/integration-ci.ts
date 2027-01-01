import { actionsGate, checks, interruptedCI, latestRun } from "./ci";
import { dependencyCI } from "./dependency-ci";
import type { API } from "./github";
import { checkOriginal } from "./original-pr";
import { batchBranch, type PCRequest, pcTarget, pcWait, unstarted } from "./pc-ci";
import { projectProfile } from "./project-profiles";
import { fullName as name, type Repo } from "./queue";
import type { BatchReason } from "./reasons";
import { rejectionLabel } from "./review/review-report";
import type { Batch } from "./worker";

export function status(repo: Repo, runs: any[]) {
  const required = checks[repo];
  if (!required.length) return "hold";
  if (
    runs.some((x) =>
      ["failure", "timed_out", "action_required", "startup_failure"].includes(x.conclusion),
    )
  )
    return "failed";
  if (
    runs.some(
      (x) => x.status !== "completed" || !["success", "skipped", "neutral"].includes(x.conclusion),
    )
  )
    return "waiting";
  return required.every((key) =>
    runs.some((x) => x.app?.id === 15368 && x.name === key && x.conclusion === "success"),
  )
    ? "green"
    : "waiting";
}

// The integration gate can inspect evidence and checkpoint the original PR.
// Scheduling, persisted holds, repair admission and merging stay in Worker.
type Input = {
  batch: Batch;
  pull: Awaited<ReturnType<API>>;
  api: API;
  needsFix: boolean;
  ownerId?: string;
  checkpoint: () => void;
};
type Decision =
  | { state: "pause" }
  | { state: "pc"; request?: PCRequest }
  | { state: "blocked"; message: string; reason: BatchReason; interrupted?: boolean }
  | { state: "green" | "waiting" | "failed" | "hold"; detail?: string };
export type IntegrationGate = (input: Input) => Promise<Decision>;

const hold = (message: string, reason: BatchReason, interrupted = false): Decision => ({
  state: "blocked",
  message,
  reason,
  interrupted,
});
export const verifyIntegration: IntegrationGate = async ({
  batch: b,
  pull: p,
  api,
  needsFix,
  ownerId,
  checkpoint,
}) => {
  if (!b.pr || !b.head)
    return hold("Candidate or inputs stale", { code: "candidate_or_inputs_stale" });
  const profile = projectProfile(b.repo);
  let verdict: ReturnType<typeof status> | "blocked" | undefined;
  let ciDetail: string | undefined;
  let interrupted = false;
  if (b.direct) {
    const res = await checkOriginal(api, b, p, checkpoint, {
      ownerId,
    });
    if (typeof res === "string") {
      if (res === "review")
        return hold("Review required", {
          code: "review_required",
        });
      if (res === "stale")
        return hold("Candidate or inputs stale", {
          code: "candidate_or_inputs_stale",
        });
      verdict = res;
    } else {
      if (res.runUrl) b.ciUrl = res.runUrl;
      verdict = res.state;
      ciDetail = res.detail;
      interrupted = !!res.interrupted;
    }
  } else if (needsFix) {
    verdict = "failed";
  } else if (profile.gate !== "checks" || b.retryAfter) {
    const gateTarget = {
      repo: b.repo,
      sha: b.head,
      start: b.started,
      branch: batchBranch(b),
    };
    const gate = await actionsGate(
      b.retryAfter
        ? {
            ...gateTarget,
            original: { pr: b.pr, base: b.base_sha, after: b.retryAfter, retry: true },
          }
        : { ...gateTarget, pr: b.pr, base: "develop" },
      api,
    );
    if (gate.runUrl) b.ciUrl = gate.runUrl;
    verdict = gate.state;
    ciDetail = gate.detail;
    interrupted = !!gate.interrupted;
  }
  // Additional registered batch projects can have several native PR workflows.
  // Keep the ordinary batch gate and also verify every member of a PC retry.
  if (
    p.base.repo?.private === true &&
    profile.fallback === "discover" &&
    !needsFix &&
    (b.pc?.custom || verdict === "failed") &&
    b.pr &&
    b.head
  ) {
    const gate = await dependencyCI(
      api,
      { repo: b.repo, pr: b.pr, branch: p.head.ref, head: b.head, base: b.base_sha },
      b.pc,
    );
    if (gate.state === "waiting" && gate.pc?.custom) {
      return { state: "pc", request: gate.pc };
    }
    if (gate.state === "blocked" || gate.state === "waiting") verdict = "blocked";
    else if (gate.state === "failed") verdict = "failed";
  }
  if (verdict === "blocked") {
    return hold(
      ciDetail ? "Required CI unavailable · " + ciDetail : "Required CI unavailable",
      { code: "required_ci_unavailable", ...(ciDetail ? { params: { detail: ciDetail } } : {}) },
      interrupted,
    );
  }
  if (
    p.base.repo?.private === true &&
    profile.fallback === "pinned" &&
    !needsFix &&
    (verdict === "failed" ||
      (!verdict && profile.gate === "checks") ||
      (verdict === "waiting" && b.pc && b.message !== pcWait))
  ) {
    const run = await latestRun(
      {
        repo: b.repo,
        sha: b.head,
        branch: p.head.ref,
        pr: b.pr,
        start: b.started,
      },
      api,
    );
    // Actions can switch from a failed hosted run to its queued retry
    // between the two reads. Never send that race to a code repair.
    if (pcTarget(b, p, run) && run.status !== "completed") {
      if (
        b.pc &&
        run.id > b.pc.run &&
        run.run_attempt === 1 &&
        run.actor?.login === name(b.repo).split("/")[0] &&
        run.head_repository?.full_name === name(b.repo) &&
        run.head_repository.private === true &&
        p.labels?.some((l: { name: string }) => l.name === "stitch-ci-pc") &&
        !p.auto_merge &&
        !p.labels.some(rejectionLabel)
      ) {
        if (b.message !== pcWait) return { state: "pc" };
      }
      if (verdict === "failed") return { state: "pause" };
    }
    if (pcTarget(b, p, run) && run.conclusion === "failure") {
      if (b.pc && b.pc.run === run.id && b.pc.attempt === run.run_attempt) {
        if (b.message !== pcWait) return { state: "pc" };
        return { state: "pause" };
      }
      const request = await unstarted(api, b.repo, b.head!, run);
      if (request) {
        return { state: "pc", request };
      }
    }
  }
  if (
    profile.gate === "checks" &&
    (!verdict || verdict === "green" || ((b.direct?.ci || b.retryAfter) && verdict === "failed"))
  ) {
    const runs = await api("commits/" + b.head + "/check-runs?per_page=100");
    if (runs.total_count > 100)
      return hold("Too many checks", {
        code: "too_many_checks",
      });
    // This gate uses the Checks API. Confirm an
    // interrupted required job against Actions before requesting a retry.
    if (
      !verdict &&
      runs.check_runs.some(
        (x: any) =>
          x.app?.id === 15368 && checks[b.repo].includes(x.name) && interruptedCI(x.conclusion),
      ) &&
      runs.check_runs.every(
        (x: any) =>
          x.status === "completed" &&
          (interruptedCI(x.conclusion) || ["success", "skipped", "neutral"].includes(x.conclusion)),
      )
    ) {
      return hold("External or infrastructure failure", { code: "external_ci_failure" }, true);
    }
    const checksStatus = status(b.repo, runs.check_runs);
    if (verdict === "failed" && checksStatus !== "failed")
      return hold("External or infrastructure failure", {
        code: "external_ci_failure",
      });
    verdict = checksStatus;
    const failedRuns = runs.check_runs.filter((x: any) =>
      ["failure", "timed_out", "action_required", "startup_failure"].includes(x.conclusion),
    );
    const urlPrefix = "https://github.com/" + name(b.repo) + "/";
    const linkRun = failedRuns.find(
      (x: any) =>
        typeof x.html_url === "string" &&
        x.html_url.startsWith(urlPrefix) &&
        /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:actions\/runs|runs)\/\d+(?:\/job\/\d+)?$/.test(
          x.html_url,
        ),
    );
    if (linkRun) b.ciUrl = linkRun.html_url;
    if (
      verdict === "failed" &&
      !runs.check_runs.some(
        (x: any) =>
          x.app?.id === 15368 && checks[b.repo].includes(x.name) && x.conclusion === "failure",
      )
    )
      return hold("External or infrastructure failure", {
        code: "external_ci_failure",
      });
    if (verdict === "failed") {
      const names = failedRuns
        .map((x: any) => x.name)
        .filter((n: any) => typeof n === "string" && n);
      if (names.length) ciDetail = names.join(", ");
    }
  }

  return { state: verdict ?? "waiting", detail: ciDetail };
};

// A recovery needs the latest executed jobs on this exact PR and base.
// An old billing request is only history once a replacement has actually run.
export async function confirmedSelectionCI(
  api: API,
  b: Batch & { pr: number; head: string },
  expected: "green" | "failed",
) {
  const { repo, pr, head, base_sha: base, pc } = b;
  if (pc?.direct || pc?.thermal) return false;
  const profile = projectProfile(repo);
  const verified = new Map<number, { name: string; conclusion: string }>();
  if (profile.gate === "checks") {
    const payload = await api("commits/" + head + "/check-runs?per_page=100");
    const runs = payload?.check_runs;
    if (!Array.isArray(runs) || payload.total_count !== runs.length || runs.length > 100)
      return false;
    const seen = new Set<number>();
    for (const r of runs) {
      if (
        !Number.isSafeInteger(r?.id) ||
        r.id < 1 ||
        seen.has(r.id) ||
        r.head_sha !== head ||
        r.status !== "completed" ||
        !["success", "failure", "neutral", "skipped"].includes(r.conclusion)
      )
        return false;
      seen.add(r.id);
      if (r.app?.id === 15368) verified.set(r.id, r);
    }
    if (status(repo, runs) !== expected) return false;
  }
  const evidence = await dependencyCI(
    api,
    { repo, pr, head, base, branch: batchBranch(b) },
    pc,
    [],
    profile,
    (workflow, run, job) => {
      const previous = pc?.custom?.find((r) => r.workflow === workflow) ?? pc;
      if (previous && (run <= previous.run || previous.checkIds.includes(job.id))) return false;
      if (!Number.isSafeInteger(job.id) || job.id < 1) return false;
      const check = verified.get(job.id);
      return (
        profile.gate !== "checks" ||
        (check?.name === job.name && check.conclusion === job.conclusion)
      );
    },
  );
  if (expected === "green") return evidence.state === "passed";
  return (
    evidence.state === "failed" &&
    !evidence.thermal &&
    evidence.failures.some(
      (f) =>
        f.workflow === ".github/workflows/" + profile.workflow && profile.jobs.includes(f.name),
    )
  );
}
