import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checks, workflows } from "./ci-config";
import { register } from "./onboard";
import { projectProfile } from "./project-profiles";
import config from "./project-profiles.json";

test("CI strategy and requirements follow configured capabilities on any repository", () => {
  for (const name of ["unknown-alpha", "unknown-beta"]) {
    const key = name.toUpperCase().replaceAll("-", "_");
    register(name, {
      [key + "_CI_JOBS"]: "Unit, Build",
      [key + "_CI_WORKFLOW"]: "suite.yml",
      [key + "_CI_GATE"]: "checks",
    });
    expect(projectProfile(name).gate).toBe("checks");
    expect(checks[name]).toEqual(["Unit", "Build"]);
    expect(workflows[name]).toBe("suite.yml");
    expect(projectProfile(name).release).toBeUndefined();
    register(name, {});
    expect(projectProfile(name).gate).toBe("actions");
    expect(checks[name]).toEqual(["Verify"]);
    expect(() => register(name, { [key + "_CI_GATE"]: "skip" })).toThrow();
  }
});

test("orchestration rules cannot select a workflow by a deployment's repository name", () => {
  const names = [...Object.keys(config.projects), ...config.deployments].map(
    (name) => '"' + name + '"',
  );
  const leaks: string[] = [];
  for (const entry of readdirSync(import.meta.dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/[.](ts|js)$/.test(entry.name) || entry.name.endsWith(".test.ts"))
      continue;
    const file = join(entry.parentPath, entry.name);
    if (file.endsWith("/ui/art.ts") || file.includes("/fixtures/")) continue;
    const source = readFileSync(file, "utf8");
    if (names.some((name) => source.includes(name))) leaks.push(file);
  }
  expect(leaks).toEqual([]);
});
