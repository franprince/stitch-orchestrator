import { expect, test } from "bun:test";
import { verifyIntegration } from "./integration-ci";
import { register } from "./onboard";

test("identical projects use the same integration gate, with successful required jobs only", async () => {
  for (const repo of ["suite-one", "suite-two"]) {
    const key = repo.toUpperCase().replaceAll("-", "_");
    register(repo, { [key + "_CI_GATE"]: "checks", [key + "_CI_JOBS"]: "test" });
    for (const conclusion of ["skipped", "success"]) {
      const calls: string[] = [];
      const head = "f".repeat(40);
      const result = await verifyIntegration({
        batch: {
          repo,
          head,
          id: "e".repeat(32),
          base_sha: "b".repeat(40),
          items: [],
          pr: 7,
          attempt: 1,
          started: 1,
          state: "checking",
        },
        pull: { base: { repo: { private: false } }, head: { ref: "topic" } },
        api: async (path) => {
          calls.push(path);
          return {
            total_count: 1,
            check_runs: [{ app: { id: 15368 }, name: "test", status: "completed", conclusion }],
          };
        },
        needsFix: false,
        checkpoint: () => {
          throw Error("unexpected write");
        },
      });
      expect(calls).toEqual(["commits/" + head + "/check-runs?per_page=100"]);
      expect(result.state).toBe(conclusion === "success" ? "green" : "waiting");
    }
  }
});
