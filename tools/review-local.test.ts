import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route } from "../src/review-patch";
import { gitDiff, git as hardenedGit } from "./git-diff";
import { estimate } from "./review-cost";
import { claudeResult, codexResult, reviewer, reviewInput, subscription } from "./review-local";
import { fromGit } from "./review-pr";

test("Codex requires ChatGPT and runs without write access or apps", () => {
  const { cli, args } = reviewer("codex");
  expect(cli).toBe("codex");
  expect(subscription(cli, "Logged in using ChatGPT")).toBe(true);
  expect(subscription(cli, "Logged in using an API key")).toBe(false);
  expect(subscription(cli, "Logged in using ChatGPT\nLogged in using an API key")).toBe(false);
  expect(args).toContain('forced_login_method="chatgpt"');
  expect(args).toContain("--no-subagents");
  expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
  expect(args.join(" ")).toContain("--disable apps");
  expect(args.join(" ")).toContain("--disable shell_tool");
});

test("Claude requires a signed-in subscription, without an API key", () => {
  const auth = {
    loggedIn: true,
    apiProvider: "firstParty",
    authMethod: "claude.ai",
    subscriptionType: "max",
  };
  expect(subscription("claude", JSON.stringify(auth))).toBe(true);
  expect(subscription("claude", JSON.stringify({ ...auth, apiKeySource: "env" }))).toBe(false);
  expect(subscription("claude", JSON.stringify({ ...auth, loggedIn: false }))).toBe(false);
  expect(subscription("claude", "")).toBe(false);
});

test("Fable is explicit and its result cannot be replaced with Sonnet", () => {
  const { cli, args } = reviewer("fable");
  expect(cli).toBe("claude");
  expect(args[args.indexOf("--model") + 1]).toBe("claude-fable-5-2");
  expect(args[args.indexOf("--tools") + 1]).toBe("");
  expect(args).toContain("--restricted");
  expect(args).not.toContain("--fallback-model");
  const result = (model: string) => JSON.stringify({ modelUsage: { [model]: {} }, result: "OK" });
  expect(claudeResult("fable", result("claude-fable-5-2")).review).toBe("OK");
  expect(() => claudeResult("fable", result("claude-sonnet-5-5"))).toThrow();
  expect(() => claudeResult("fable", '{"result":"OK"}')).toThrow();
  expect(() => reviewer("unknown")).toThrow();
});

test("structured Codex output separates reads and includes reasoning only once", () => {
  const { args } = reviewer("codex", true);
  expect(args).toContain("--json");
  expect(args[args.indexOf("--model") + 1]).toBe("gpt-6.3-astra");
  const message = JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "OK" },
  });
  const turn = JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 1500,
      cached_input_tokens: 500,
      output_tokens: 100,
      reasoning_output_tokens: 60,
    },
  });
  const parse = (...lines: string[]) => codexResult(lines.join("\n"));
  const result = parse('{"type":"thread.started","thread_id":"private"}', message, turn);
  expect(result).toEqual({
    model: "gpt-6.3-astra",
    review: "OK",
    usage: {
      input: 1000,
      read: 500,
      output: 100,
      reasoning: 60,
    },
  });
  expect(estimate(result)).toEqual({
    totalInput: 1500,
    output: 100,
    apiNoCacheUSD: 0.016,
    apiReportedCacheUSD: 0.0122,
    chatgptStandardCredits: 0.305,
  });
  expect(() => parse(message)).toThrow();
  expect(() => parse(message, turn, turn)).toThrow();
  expect(() => parse(message, turn, '{"type":"turn.failed"}')).toThrow();
});

test("Opus verifies its alias and its cached estimate matches Claude Code", () => {
  const { args } = reviewer("opus", true);
  expect(args[args.indexOf("--model") + 1]).toBe("opus");
  const raw = JSON.stringify({
    session_id: "private",
    result: "OK",
    modelUsage: { "claude-opus-5-5": {} },
    total_cost_usd: 0.2049778,
    usage: {
      input_tokens: 2,
      output_tokens: 3536,
      cache_read_input_tokens: 649,
      cache_creation_input_tokens: 16765,
      cache_creation: {
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: 16765,
      },
    },
  });
  const result = claudeResult("opus", raw);
  expect(JSON.stringify(result)).not.toContain("private");
  expect(() => claudeResult("sonnet", raw)).toThrow();
  expect(estimate(result).apiReportedCacheUSD).toBeCloseTo(result.cliEstimateUSD, 9);
  expect(estimate(result).totalInput).toBe(17416);
  expect(estimate(result).chatgptStandardCredits).toBeUndefined();
  expect(() => estimate({ ...result, usage: { ...result.usage, write5m: 1 } })).toThrow();
});

test("estimates refuse missing counts, unknown prices and unsupported context lengths", () => {
  const model = "gpt-6.3-astra";
  const usage = {
    input: 100,
    read: 20,
    output: 10,
    write: 10,
    write5m: 8,
    write1h: 2,
  };
  expect(
    estimate({
      model: "claude-haiku-5-5",
      usage: {
        input: 2,
        read: 649,
        write: 3643,
        write5m: 0,
        write1h: 3643,
        output: 429,
      },
    }).apiReportedCacheUSD,
  ).toBeCloseTo(0.00094979, 9);
  expect(() => estimate({ model })).toThrow();
  expect(() => estimate({ model: "future-model", usage })).toThrow();
  expect(() => estimate({ model, usage: { input: -10, read: 20, output: 10 } })).toThrow();
  expect(() => estimate({ model, usage: { input: 272000, read: 1, output: 10 } })).toThrow();
  expect(estimate({ model: "claude-sonnet-5-5", usage }).apiReportedCacheUSD).toBeCloseTo(
    330 / 1e6,
    9,
  );
  expect(estimate({ model: "claude-fable-5-2", usage }).apiNoCacheUSD).toBeCloseTo(1440 / 1e6, 9);
});

test("reviews pinned patches on a divergent base without checking out or exposing the verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-fixture-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  const commit = (name: string, content: string) => {
    writeFileSync(join(dir, "src", name), content + "\n");
    git("add", "src");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "private verdict",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    mkdirSync(join(dir, "src"));
    const fork = commit("a.ts", "original");
    const first = commit("a.ts", "proposal");
    git("switch", "-q", "--detach", fork);
    const second = commit("b.ts", "additional");
    git("switch", "-q", "--detach", fork);
    const base = commit("a.ts", "concurrent");
    mkdirSync(join(dir, "src/scripts"));
    const report = commit("scripts/report.ts", "const columns = 3");
    expect(route(fromGit("nihongo-renshuu", dir, base, 4, report)).reasons).toContain("code");
    expect(reviewInput(dir, base, ["4:" + report])).toContain("columns");
    const unsafe = commit("scripts/report.ts", "await fetch(url)");
    expect(() => fromGit("nihongo-renshuu", dir, base, 4, unsafe)).toThrow();
    expect(() => reviewInput(dir, base, ["4:" + unsafe])).toThrow();
    const sensitive = commit("credentials.ts", "excluded");
    writeFileSync(join(dir, "src/a.ts"), "uncommitted");
    const input = reviewInput(dir, base, ["1:" + first, "2:" + second]);
    const source = fromGit("nihongo-renshuu", dir, base, 1, first);
    expect(source.files[0].patch).toContain("+proposal");
    expect(source.concurrent[0].patch).toContain("+concurrent");
    expect(JSON.stringify(source)).not.toContain("uncommitted");
    expect(route(source).model).toBe("codex");
    expect(() => fromGit("nihongo-renshuu", dir, base, 3, sensitive)).toThrow();
    expect(() => fromGit("nihongo-renshuu", dir, base, 3, "HEAD")).toThrow();
    expect(input).toContain("+proposal");
    expect(input).toContain("+concurrent");
    expect(input).toContain("+additional");
    expect(input).not.toContain("private verdict");
    expect(input).not.toContain("uncommitted");
    expect(input).not.toContain("excluded");
    expect(() => reviewInput(dir, base, ["1:" + first, "2:" + first])).toThrow("compartida");
    expect(() => reviewInput(dir, base, ["238:" + sensitive])).toThrow("excluida");
    expect(() => reviewInput(dir, base, ["1:HEAD"])).toThrow();
    expect(() => reviewInput(dir, base, ["1:" + base])).toThrow("sin cambios");
    expect(git("rev-parse", "HEAD")).toBe(sensitive);
    expect(git("diff")).toContain("+uncommitted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("git and gitDiff isolate config, preserve --find-renames override order, and reject invalid refs", () => {
  const dir = mkdtempSync(join(tmpdir(), "git-diff-fixture-"));
  const globalConfig = join(dir, "global.gitconfig");
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const runGit = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  const commit = (message: string) => {
    runGit(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      message,
    );
    return runGit("rev-parse", "HEAD");
  };
  try {
    runGit("init", "-q");
    writeFileSync(
      globalConfig,
      "[color]\n\tdiff = always\n[diff]\n\texternal = false\n[test]\n\tleaked = yes\n",
    );
    process.env.GIT_CONFIG_GLOBAL = globalConfig;

    // Also set hostile local repo config that gitDiff hardening flags must override
    runGit("config", "color.diff", "always");
    runGit("config", "diff.external", "false");

    writeFileSync(join(dir, "file.txt"), "line one\nline two\nline three\n");
    runGit("add", "file.txt");
    const base = commit("initial");

    writeFileSync(join(dir, "file.txt"), "line one\nline two modified\nline three\n");
    runGit("add", "file.txt");
    const modified = commit("modify");

    runGit("mv", "file.txt", "renamed.txt");
    const renamed = commit("rename");

    // Global config is ignored by hardened git()
    expect(() => hardenedGit(dir, "config", "--get", "test.leaked")).toThrow();

    // gitDiff ignores color.diff=always and diff.external=false
    const patch = gitDiff(dir, base, modified, "--");
    expect(patch).toContain("+line two modified");
    expect(patch).not.toContain("\x1b[");

    // Default gitDiff disables renames (--no-renames)
    const noRenamesRaw = gitDiff(dir, "--raw", "-z", modified, renamed, "--");
    expect(noRenamesRaw).not.toMatch(/R\d{2,3}/);
    expect(noRenamesRaw).toContain(" D\0file.txt\0");
    expect(noRenamesRaw).toContain(" A\0renamed.txt\0");

    // Passing --find-renames overrides --no-renames because ...args comes after
    const withRenamesRaw = gitDiff(dir, "--find-renames", "--raw", "-z", modified, renamed, "--");
    expect(withRenamesRaw).toMatch(/R100\0file\.txt\0renamed\.txt\0/);

    // Invalid refs throw in both git() and gitDiff()
    expect(() =>
      hardenedGit(dir, "merge-base", "0000000000000000000000000000000000000000", modified),
    ).toThrow();
    expect(() =>
      gitDiff(dir, "0000000000000000000000000000000000000000", modified, "--"),
    ).toThrow();
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    rmSync(dir, { recursive: true, force: true });
  }
});
