import { describe, expect, test } from "bun:test";
import { attemptJobsPath, prRunsPath, runJobsPath } from "./ci-config";

const head = "a".repeat(40);
const otherHead = "0123456789abcdef0123456789abcdef01234567";

describe("CI query path builders", () => {
  test("prRunsPath builds the pull_request workflow runs query path", () => {
    expect(prRunsPath(head)).toBe(
      "actions/runs?event=pull_request&head_sha=" + head + "&per_page=100",
    );
    expect(prRunsPath(otherHead)).toBe(
      "actions/runs?event=pull_request&head_sha=" + otherHead + "&per_page=100",
    );
  });

  test("runJobsPath builds the run jobs query path", () => {
    expect(runJobsPath(42)).toBe("actions/runs/42/jobs?per_page=100");
    expect(runJobsPath(987654321)).toBe("actions/runs/987654321/jobs?per_page=100");
  });

  test("attemptJobsPath builds the run attempt jobs query path", () => {
    expect(attemptJobsPath(42, 1)).toBe("actions/runs/42/attempts/1/jobs?per_page=100");
    expect(attemptJobsPath(987654321, 3)).toBe(
      "actions/runs/987654321/attempts/3/jobs?per_page=100",
    );
  });
});
