import { describe, expect, test } from "bun:test";
import {
  hasCompleteJobList,
  hasCompleteRunList,
  isCompletedRunJob,
  isMatchingPRRun,
  prRunsPath,
  runJobsPath,
  type WorkflowRun,
} from "./ci-config";

const head = "a".repeat(40);
const base = "b".repeat(40);
const otherSha = "c".repeat(40);
const branch = "stitch/test-branch";
const repoFullName = "franprince/stitch-orchestrator";

const validRun = (): WorkflowRun => ({
  id: 42,
  event: "pull_request",
  head_repository: { full_name: repoFullName },
  head_sha: head,
  head_branch: branch,
  pull_requests: [{ number: 17, base: { ref: "develop", sha: base }, head: { sha: head } }],
});

const expectedRun = {
  repoFullName,
  pr: 17,
  base,
  head,
  branch,
};

describe("CI query path builders", () => {
  test("prRunsPath builds the pull_request workflow runs query path", () => {
    expect(prRunsPath(head)).toBe(
      "actions/runs?event=pull_request&head_sha=" + head + "&per_page=100",
    );
  });

  test("runJobsPath builds the run jobs query path", () => {
    expect(runJobsPath(42)).toBe("actions/runs/42/jobs?per_page=100");
  });
});

describe("CI list completeness validators", () => {
  test("hasCompleteRunList accepts matching arrays and rejects truncated or malformed payloads", () => {
    expect(hasCompleteRunList({ total_count: 0, workflow_runs: [] })).toBe(true);
    expect(hasCompleteRunList({ total_count: 2, workflow_runs: [{ id: 1 }, { id: 2 }] })).toBe(
      true,
    );

    expect(hasCompleteRunList({ total_count: 2, workflow_runs: [{ id: 1 }] })).toBe(false);
    expect(hasCompleteRunList({ total_count: 0, workflow_runs: [{ id: 1 }] })).toBe(false);
    expect(hasCompleteRunList({ total_count: "1", workflow_runs: [{ id: 1 }] })).toBe(false);
    expect(hasCompleteRunList({ total_count: 0, workflow_runs: null })).toBe(false);
    expect(hasCompleteRunList({ total_count: 0, workflow_runs: "not-an-array" })).toBe(false);
    expect(hasCompleteRunList({})).toBe(false);
    expect(hasCompleteRunList(null)).toBe(false);
    expect(hasCompleteRunList(undefined)).toBe(false);
  });

  test("hasCompleteJobList accepts matching arrays and rejects truncated or malformed payloads", () => {
    expect(hasCompleteJobList({ total_count: 0, jobs: [] })).toBe(true);
    expect(hasCompleteJobList({ total_count: 1, jobs: [{ run_id: 42 }] })).toBe(true);

    expect(hasCompleteJobList({ total_count: 3, jobs: [{ run_id: 42 }] })).toBe(false);
    expect(hasCompleteJobList({ total_count: 0, jobs: [{ run_id: 42 }] })).toBe(false);
    expect(hasCompleteJobList({ total_count: "1", jobs: [{ run_id: 42 }] })).toBe(false);
    expect(hasCompleteJobList({ total_count: 0, jobs: null })).toBe(false);
    expect(hasCompleteJobList({ total_count: 0, jobs: {} })).toBe(false);
    expect(hasCompleteJobList({})).toBe(false);
    expect(hasCompleteJobList(null)).toBe(false);
    expect(hasCompleteJobList(undefined)).toBe(false);
  });
});

describe("isMatchingPRRun", () => {
  test("accepts a workflow run matching all PR provenance fields", () => {
    expect(isMatchingPRRun(validRun(), expectedRun)).toBe(true);
  });

  test("rejects null, undefined, and invalid run IDs", () => {
    expect(isMatchingPRRun(null, expectedRun)).toBe(false);
    expect(isMatchingPRRun(undefined, expectedRun)).toBe(false);

    for (const badId of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "42",
      undefined,
      null,
    ]) {
      expect(isMatchingPRRun({ ...validRun(), id: badId }, expectedRun)).toBe(false);
    }
  });

  test("rejects wrong event, repository, head SHA, branch, or PR metadata", () => {
    expect(isMatchingPRRun({ ...validRun(), event: "push" }, expectedRun)).toBe(false);
    expect(
      isMatchingPRRun({ ...validRun(), head_repository: { full_name: "other/repo" } }, expectedRun),
    ).toBe(false);
    expect(isMatchingPRRun({ ...validRun(), head_repository: null }, expectedRun)).toBe(false);
    expect(isMatchingPRRun({ ...validRun(), head_sha: otherSha }, expectedRun)).toBe(false);
    expect(isMatchingPRRun({ ...validRun(), head_branch: "stitch/other" }, expectedRun)).toBe(
      false,
    );
    expect(
      isMatchingPRRun(
        {
          ...validRun(),
          pull_requests: [{ number: 18, base: { ref: "develop", sha: base }, head: { sha: head } }],
        },
        expectedRun,
      ),
    ).toBe(false);
    expect(
      isMatchingPRRun(
        {
          ...validRun(),
          pull_requests: [{ number: 17, base: { ref: "main", sha: base }, head: { sha: head } }],
        },
        expectedRun,
      ),
    ).toBe(false);
    expect(
      isMatchingPRRun(
        {
          ...validRun(),
          pull_requests: [
            { number: 17, base: { ref: "develop", sha: otherSha }, head: { sha: head } },
          ],
        },
        expectedRun,
      ),
    ).toBe(false);
    expect(
      isMatchingPRRun(
        {
          ...validRun(),
          pull_requests: [
            { number: 17, base: { ref: "develop", sha: base }, head: { sha: otherSha } },
          ],
        },
        expectedRun,
      ),
    ).toBe(false);
    expect(isMatchingPRRun({ ...validRun(), pull_requests: [] }, expectedRun)).toBe(false);
  });
});

describe("isCompletedRunJob", () => {
  test("accepts a completed job matching run_id and head_sha", () => {
    expect(isCompletedRunJob({ run_id: 42, head_sha: head, status: "completed" }, 42, head)).toBe(
      true,
    );
  });

  test("rejects null, undefined, mismatched run_id, mismatched head_sha, or non-completed status", () => {
    expect(isCompletedRunJob(null, 42, head)).toBe(false);
    expect(isCompletedRunJob(undefined, 42, head)).toBe(false);
    expect(isCompletedRunJob({ run_id: 43, head_sha: head, status: "completed" }, 42, head)).toBe(
      false,
    );
    expect(
      isCompletedRunJob({ run_id: 42, head_sha: otherSha, status: "completed" }, 42, head),
    ).toBe(false);
    expect(isCompletedRunJob({ run_id: 42, head_sha: head, status: "in_progress" }, 42, head)).toBe(
      false,
    );
    expect(isCompletedRunJob({ run_id: 42, head_sha: head, status: "queued" }, 42, head)).toBe(
      false,
    );
    expect(isCompletedRunJob({ run_id: 42, head_sha: head }, 42, head)).toBe(false);
  });
});
