import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardJsFiles } from "./ui/frame";

const repoRoot = join(import.meta.dir, "..");
const biomeBin = join(repoRoot, "node_modules", ".bin", "biome");

type BiomeOverride = {
  includes?: string[];
  linter?: {
    rules?: {
      correctness?: {
        noUndeclaredVariables?: string;
      };
    };
  };
};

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

test("every bundled dashboard JS script has a single-file Biome noUndeclaredVariables override", () => {
  const config = JSON.parse(readFileSync(join(repoRoot, "biome.json"), "utf8")) as {
    overrides?: BiomeOverride[];
  };
  const overrides = config.overrides ?? [];
  const bundledPaths = dashboardJsFiles.map((file) => {
    const uiPath = `src/ui/${file}`;
    if (existsSync(join(repoRoot, uiPath))) return uiPath;
    const reviewUiPath = `src/review/ui/${file}`;
    expect(existsSync(join(repoRoot, reviewUiPath))).toBe(true);
    return reviewUiPath;
  });
  const classicUiPaths = ["src/ui", "src/review/ui"].flatMap((dir) =>
    readdirSync(join(repoRoot, dir))
      .filter((file) => file.endsWith(".js"))
      .map((file) => `${dir}/${file}`),
  );
  const expectedPaths = [...new Set([...bundledPaths, ...classicUiPaths])];

  for (const scriptPath of expectedPaths) {
    const matching = overrides.filter(
      (override) => override.includes?.length === 1 && override.includes[0] === scriptPath,
    );
    expect(matching.length).toBe(1);
    expect(matching[0].linter?.rules?.correctness?.noUndeclaredVariables).toBe("error");
  }
});
