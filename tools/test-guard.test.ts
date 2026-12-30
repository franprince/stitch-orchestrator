import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bunFetches } from "./bun-fetch";

const root = join(import.meta.dir, "..");
const scan = (pattern: string, cwd = root) =>
  [...new Bun.Glob(pattern).scanSync({ cwd })]
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !path.split("/").includes("node_modules"));
const extensions = "{js,jsx,ts,tsx,cjs,mjs,cts,mts}";
// The names that `bun test` picks up.
const findTestDirs = (cwd?: string) => [
  ...new Set(scan(`**/*{.,_}{test,spec}.${extensions}`, cwd).map((path) => dirname(path))),
];
const testDirs = [...new Set([".", ...findTestDirs()])].sort();

// Fixtures run in a copy of the guard and its configuration, away from the
// repository's .env. The .env here holds dummies only.
const dummies = [
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "SPOTY_STATS_OPUS_ROUTINE_ID",
  "SPOTY_STATS_OPUS_ROUTINE_TOKEN",
];
let sandbox: string;
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "test-guard-"));
  for (const path of [
    "tools/test-guard.ts",
    "tools/bun-fetch.ts",
    ...testDirs.map((dir) => join(dir, "bunfig.toml")),
  ]) {
    // The next test reports a missing configuration by name.
    if (!existsSync(join(root, path))) continue;
    mkdirSync(dirname(join(sandbox, path)), { recursive: true });
    cpSync(join(root, path), join(sandbox, path));
  }
  symlinkSync(join(root, "node_modules"), join(sandbox, "node_modules"), "junction");
  for (const dir of testDirs)
    writeFileSync(join(sandbox, dir, ".env"), dummies.map((name) => name + "=dummy\n").join(""));
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

function run(body: string, dir = ".", env: Record<string, string> = {}) {
  const file = join(sandbox, dir, "fixture.test.ts");
  writeFileSync(
    file,
    `import { afterAll, expect, test } from "bun:test";\ntest("fixture", async () => {${body}});\n`,
  );
  try {
    const proc = Bun.spawnSync([process.execPath, "test", file], {
      cwd: join(sandbox, dir),
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = Bun.stripANSI(proc.stdout.toString() + proc.stderr.toString());
    return { code: proc.exitCode, output };
  } finally {
    rmSync(file);
  }
}

// The .invalid domain never resolves, so a broken guard still reaches nobody.
const outside = "https://outside.invalid/private-path";

test("every directory with tests has a bunfig.toml", () => {
  expect(testDirs.filter((dir) => !existsSync(join(root, dir, "bunfig.toml")))).toEqual([]);
});

test("directory discovery covers every test name and location that Bun runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "test-dirs-"));
  try {
    const paths = ["src/a.spec.ts", "docs/deep/b_test.js", "e2e/c_spec.tsx", "d.test.mts"];
    for (const path of [...paths, "node_modules/x/e.test.ts", "lib/plain.ts"]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), "");
    }
    expect(findTestDirs(dir).sort()).toEqual([".", "docs/deep", "e2e", "src"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(testDirs)(
  "bun test started in %s blocks outside fetches and drops .env credentials",
  (dir) => {
    const failing = run(`await fetch("${outside}");`, dir);
    expect(failing.code).not.toBe(0);
    expect(failing.output).toContain(
      "Blocked outside request from a test: https://outside.invalid\n",
    );
    const passing = run(
      `expect(${JSON.stringify(dummies)}.filter((name) => name in process.env)).toEqual([]);`,
      dir,
    );
    expect(passing.output).toContain("1 pass");
    expect(passing.code).toBe(0);
  },
);

test("commands spawned without env do not get the .env credentials", () => {
  // The spawned Bun must not read the .env itself.
  const { code, output } = run(`
    const print = [process.execPath, "--no-env-file", "-e", "console.log(Object.keys(process.env).join())"];
    const outputs = [
      Bun.spawnSync(print).stdout.toString(),
      Bun.spawnSync({ cmd: print }).stdout.toString(),
      await new Response(Bun.spawn(print).stdout).text(),
    ];
    for (const names of outputs) {
      expect(names).toContain("PATH");
      expect(${JSON.stringify(dummies)}.filter((name) => names.trim().split(",").includes(name))).toEqual([]);
    }`);
  expect(output).toContain("1 pass");
  expect(code).toBe(0);
});

test("the error is readable when colors are forced", () => {
  const { code, output } = run(`await fetch("${outside}");`, ".", { FORCE_COLOR: "1" });
  expect(code).not.toBe(0);
  expect(output).toContain("Blocked outside request from a test: https://outside.invalid\n");
});

test("an outside fetch fails the test even when the caller swallows the error", () => {
  const { code, output } = run(`await fetch("${outside}").catch(() => {});`);
  expect(code).not.toBe(0);
  expect(output).toContain("Blocked: https://outside.invalid");
});

test("an outside fetch started after the test still fails the run", () => {
  const { code, output } = run(`afterAll(() => { fetch("${outside}").catch(() => {}); });`);
  expect(code).not.toBe(0);
  expect(output).toContain("Blocked: https://outside.invalid");
});

test("Bun.fetch is rejected before the file that uses it runs", () => {
  // The aborted signal keeps a broken guard from sending anything.
  const call = `Bun.fetch("${outside}", { signal: AbortSignal.abort() }).catch(() => {});`;
  const direct = run(`console.log("test ran"); await ${call}`);
  expect(direct.code).not.toBe(0);
  expect(direct.output).toContain("fixture.test.ts:2 uses Bun's own fetch");
  expect(direct.output).not.toContain("test ran");

  const helper = join(sandbox, "helper.ts");
  writeFileSync(helper, `console.log("helper ran");\n${call}\nexport {};\n`);
  try {
    const swallowed = run(`await import("./helper").catch(() => {});`);
    expect(swallowed.code).not.toBe(0);
    expect(swallowed.output).toContain("helper.ts:2");
    expect(swallowed.output).not.toContain("helper ran");
  } finally {
    rmSync(helper);
  }
});

test("Bun.fetch in a JavaScript file stops the run", () => {
  const helper = join(sandbox, "helper.js");
  writeFileSync(helper, `Bun.fetch("${outside}", { signal: AbortSignal.abort() });\n`);
  try {
    const { code, output } = run(`console.log("test ran");`);
    expect(code).not.toBe(0);
    expect(output).toContain("helper.js:1 uses Bun's own fetch");
    expect(output).not.toContain("test ran");
  } finally {
    rmSync(helper);
  }
});

test("local requests still work", () => {
  const { code, output } = run(`
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      expect(await (await fetch("http://127.0.0.1:" + server.port)).text()).toBe("ok");
    } finally {
      server.stop(true);
    }`);
  expect(output).toContain("1 pass");
  expect(code).toBe(0);
});

test.each([
  "Bun.fetch(url);",
  'Bun["fetch"](url);',
  "globalThis.Bun.fetch(url);",
  "(Bun as any).fetch(url);",
  "const { fetch: request } = Bun;",
  "const runtime = Bun; runtime.fetch(url);",
  'import { fetch } from "bun";',
  'import { fetch as request } from "bun";',
  'import * as bun from "bun"; bun.fetch(url);',
  'export { fetch } from "bun";',
  '(await import("bun")).fetch(url);',
  'const { fetch } = require("bun");',
])("the static check reports %s", (code) => {
  expect(bunFetches("sample.ts", code)).toEqual(["sample.ts:1"]);
});

test("the static check allows the global fetch and Bun.serve handlers", () => {
  const code = 'import { spawn } from "bun"; fetch(url); Bun.serve({ fetch: () => reply });';
  expect(bunFetches("sample.ts", code)).toEqual([]);
});

test("repository code uses only the global fetch", () => {
  const files = scan(`**/*.${extensions}`);
  expect(files.length).toBeGreaterThan(100);
  expect(files.flatMap((path) => bunFetches(path, readFileSync(join(root, path), "utf8")))).toEqual(
    [],
  );
});
