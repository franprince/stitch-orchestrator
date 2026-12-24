import { expect, test } from "bun:test";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const biomeBin = join(repoRoot, "node_modules", ".bin", "biome");

test("targeted unit test files emit zero Biome info, warning, or error diagnostics", () => {
  const files = [
    "src/dashboard.test.ts",
    "src/loops.test.ts",
    "src/sqlite-queries.test.ts",
    "src/worker-concurrency.test.ts",
  ];
  const proc = Bun.spawnSync(
    [biomeBin, "check", "--error-on-warnings", "--reporter=json", ...files],
    {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(proc.exitCode).toBe(0);
  const report = JSON.parse(proc.stdout.toString()) as {
    summary: { errors: number; warnings: number; infos: number };
    diagnostics: unknown[];
  };
  expect(report.summary.errors).toBe(0);
  expect(report.summary.warnings).toBe(0);
  expect(report.summary.infos).toBe(0);
  expect(report.diagnostics).toEqual([]);
});
