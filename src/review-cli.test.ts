import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAuthCache, runCLI } from "./review/review-cli";

const originalPath = process.env.PATH ?? "";
const tempDirs: string[] = [];

afterEach(async () => {
  process.env.PATH = originalPath;
  clearAuthCache();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createFakeBinDir() {
  const dir = await mkdtemp(join(tmpdir(), "fake-cli-bin-"));
  tempDirs.push(dir);
  const authLog = join(dir, "auth.log");
  const modeFile = join(dir, "mode.txt");
  await writeFile(authLog, "");
  await writeFile(modeFile, "ok");

  const codexScript = `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  echo "codex-auth" >> "${authLog}"
  echo "Logged in using ChatGPT"
  exit 0
fi
MODE=$(cat "${modeFile}")
if [ "$MODE" = "auth_error" ]; then
  echo "authentication_error" >&2
  exit 1
fi
if [ "$MODE" = "fail" ]; then
  echo "rate_limit_error" >&2
  exit 1
fi
cat >/dev/null
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"verdict\\":\\"ok\\",\\"path\\":\\"\\",\\"reason\\":\\"ok\\"}"}}'
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}'
`;
  const codexPath = join(dir, "codex");
  await writeFile(codexPath, codexScript);
  await chmod(codexPath, 0o755);

  process.env.PATH = `${dir}:${originalPath}`;
  return { dir, authLog, modeFile };
}

test("15 runCLI invocations within 60s spawn only 1 auth check with in-flight deduplication", async () => {
  const { authLog } = await createFakeBinDir();

  // Launch 3 concurrent calls first to exercise in-flight deduplication, then 12 more.
  const firstWave = await Promise.all([
    runCLI("codex", "prompt-1"),
    runCLI("codex", "prompt-2"),
    runCLI("codex", "prompt-3"),
  ]);
  expect(firstWave).toHaveLength(3);
  for (const res of firstWave) {
    expect(res.model).toBe("gpt-6.3-astra");
  }

  for (let i = 0; i < 12; i++) {
    const res = await runCLI("codex", `prompt-${i + 4}`);
    expect(res.model).toBe("gpt-6.3-astra");
  }

  const authLines = (await readFile(authLog, "utf8")).trim().split("\n").filter(Boolean);
  expect(authLines).toHaveLength(1);
});

test("non-zero exit and authentication_error invalidate the cached auth entry immediately", async () => {
  const { authLog, modeFile } = await createFakeBinDir();

  await runCLI("codex", "ok-1");
  expect((await readFile(authLog, "utf8")).trim().split("\n").filter(Boolean)).toHaveLength(1);

  // Non-zero exit invalidates cache.
  await writeFile(modeFile, "fail");
  await expect(runCLI("codex", "fail-1")).rejects.toThrow("codex falló (rate_limit_error)");

  await writeFile(modeFile, "ok");
  await runCLI("codex", "ok-2");
  expect((await readFile(authLog, "utf8")).trim().split("\n").filter(Boolean)).toHaveLength(2);

  // authentication_error invalidates cache.
  await writeFile(modeFile, "auth_error");
  await expect(runCLI("codex", "auth-err")).rejects.toThrow("codex falló (authentication_error)");

  await writeFile(modeFile, "ok");
  await runCLI("codex", "ok-3");
  expect((await readFile(authLog, "utf8")).trim().split("\n").filter(Boolean)).toHaveLength(3);
});

test("review-cli.ts uses zero synchronous filesystem calls", async () => {
  const source = await readFile(join(import.meta.dir, "review", "review-cli.ts"), "utf8");
  expect(source).not.toMatch(/from\s+["']node:fs["']/);
  expect(source).not.toMatch(/\b(mkdtempSync|openSync|readFileSync|closeSync|rmSync)\b/);
});
