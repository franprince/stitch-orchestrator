import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run a throwaway test from the repository root, so bunfig.toml has to load the guard.
function run(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "test-guard-"));
  try {
    const file = join(dir, "fixture.test.ts");
    writeFileSync(
      file,
      `import { afterAll, expect, test } from "bun:test";\ntest("fixture", async () => {${body}});\n`,
    );
    const proc = Bun.spawnSync([process.execPath, "test", file], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        GITHUB_TOKEN: "dummy",
        OPENAI_API_KEY: "dummy",
        SPOTY_STATS_OPUS_ROUTINE_ID: "dummy",
        SPOTY_STATS_OPUS_ROUTINE_TOKEN: "dummy",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: proc.exitCode, output: proc.stdout.toString() + proc.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The .invalid domain never resolves, so a broken guard still reaches nobody.
const outside = "https://outside.invalid/private-path";

test("an outside fetch fails the test and names only the host", () => {
  const { code, output } = run(`await fetch("${outside}");`);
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

test("local requests work and credentials from the environment are removed", () => {
  const { code, output } = run(`
    const names = ["GITHUB_TOKEN", "OPENAI_API_KEY", "SPOTY_STATS_OPUS_ROUTINE_ID", "SPOTY_STATS_OPUS_ROUTINE_TOKEN"];
    expect(names.filter((name) => name in process.env)).toEqual([]);
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      expect(await (await fetch("http://127.0.0.1:" + server.port)).text()).toBe("ok");
    } finally {
      server.stop(true);
    }`);
  expect(output).toContain("1 pass");
  expect(code).toBe(0);
});
