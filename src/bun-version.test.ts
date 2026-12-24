import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

test("Bun version is pinned consistently across .bun-version, package.json, and Dockerfile", () => {
  const bunVersion = readFileSync(resolve(root, ".bun-version"), "utf8").trim();
  expect(bunVersion).toMatch(/^\d+\.\d+\.\d+$/);

  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    packageManager?: string;
    engines?: { bun?: string };
  };

  expect(pkg.packageManager).toBe(`bun@${bunVersion}`);
  expect(pkg.engines?.bun).toBe(`>=${bunVersion}`);

  const dockerfileFirstLine = readFileSync(resolve(root, "Dockerfile"), "utf8")
    .split(/\r?\n/, 1)[0]
    ?.trim();

  expect(readFileSync(resolve(root, "Dockerfile.ui"), "utf8").split(/\r?\n/, 1)[0].trim()).toBe(
    dockerfileFirstLine,
  );
  const [image, ...pins] = dockerfileFirstLine.split("@");
  expect(image).toBe(`FROM oven/bun:${bunVersion}`);
  if (pins.length) {
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatch(/^sha256:[a-f0-9]{64}$/);
  }
});
