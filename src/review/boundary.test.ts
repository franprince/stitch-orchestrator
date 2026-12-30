import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
// Backend, browser and workstation must consume the review contract. Tests
// also exercise real wire identifiers and legacy persisted input.
const vendor =
  /claude|codex|sonnet|opus|haiku|astra(?!l-sh)|openai|anthropic|fable|luna|terra|gpt-|gemini|chatgpt/i;
test("only the review module knows provider identities in application and workstation code", () => {
  const leaks: string[] = vendor.test(readFileSync(resolve(root, "preview.ts"), "utf8"))
    ? ["preview.ts"]
    : [];
  for (const dir of ["src", "tools", ".github/workflows"]) {
    for (const file of readdirSync(resolve(root, dir), { withFileTypes: true, recursive: true })) {
      if (
        !file.isFile() ||
        !/[.](?:ts|js|css|py|sh|service|yml|yaml|json)$/.test(file.name) ||
        file.name.endsWith(".test.ts") ||
        file.name.startsWith("test_")
      )
        continue;
      const path = resolve(file.parentPath, file.name);
      const name = relative(root, path);
      if (name.startsWith("src/review/")) continue;
      if (vendor.test(readFileSync(path, "utf8"))) leaks.push(name);
    }
  }
  expect(leaks.sort()).toEqual([]);
});
