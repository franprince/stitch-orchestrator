import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// This module also ships with the standalone PC reviewer. Keep its imports self-contained.
export const executionRisk =
  "Evaluá qué ejecuta el cambio, también en scripts y pruebas. No apruebes si altera comandos de instalación, permisos, acceso a secretos, despliegues o controles de CI. Distinguí esos efectos de cambios descriptivos o datos sintéticos.";

const AUTH_CACHE_TTL_MS = 60_000;
const authCache = new Map<string, number>();
const authInFlight = new Map<string, Promise<void>>();

export function clearAuthCache() {
  authCache.clear();
  authInFlight.clear();
}

const codexModel = "gpt-6.3-astra";

const claudeModels = new Map([
  ["sonnet", "sonnet"],
  ["opus", "opus"],
  ["haiku", "haiku"],
  ["fable", "claude-fable-5-2"],
]);

export function reviewer(name: string, json = false) {
  if (name === "codex") {
    return {
      cli: "codex",
      status: ["login", "status"],
      args: [
        "exec",
        ...(json ? ["--json", "--model", codexModel] : []),
        "--ignore-user-config",
        "--no-subagents",
        "--ephemeral",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "-c",
        'forced_login_method="chatgpt"',
        "-c",
        'web_search="disabled"',
        "--disable",
        "apps",
        "--disable",
        "hooks",
        "--disable",
        "shell_tool",
        "-",
      ],
    };
  }
  const model = claudeModels.get(name);
  if (!model) throw Error("Modelo de revisión desconocido");
  return {
    cli: "claude",
    status: ["auth", "status", "--json"],
    args: [
      "-p",
      "--model",
      model,
      "--safe-mode",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "",
      "--permission-mode",
      "dontAsk",
      "--no-session-persistence",
      "--output-format",
      "json",
    ],
  };
}

export function subscription(cli: string, status: string) {
  if (cli === "codex") return status.trim() === "Logged in using ChatGPT";
  if (cli !== "claude") return false;
  try {
    const auth = JSON.parse(status);
    return (
      auth.loggedIn === true &&
      auth.authMethod === "claude.ai" &&
      auth.apiProvider === "firstParty" &&
      Boolean(auth.subscriptionType) &&
      !auth.apiKeySource
    );
  } catch {
    return false;
  }
}

export function claudeResult(name: string, output: string) {
  const report = JSON.parse(output);
  const models = Object.keys(report.modelUsage ?? {});
  const expected = name === "fable" ? claudeModels.get(name) : "claude-" + name + "-";
  if (
    !expected ||
    report.is_error ||
    typeof report.result !== "string" ||
    !report.result.trim() ||
    !models.length ||
    !models.every((m) => (name === "fable" ? m === expected : m.startsWith(expected)))
  )
    throw Error("Revisión sin confirmar para " + name);
  const usage = report.usage;
  return {
    model: models.join(", "),
    review: report.result,
    usage: usage && {
      input: usage.input_tokens,
      output: usage.output_tokens,
      read: usage.cache_read_input_tokens,
      write: usage.cache_creation_input_tokens,
      write5m: usage.cache_creation?.ephemeral_5m_input_tokens,
      write1h: usage.cache_creation?.ephemeral_1h_input_tokens,
    },
    cliEstimateUSD: report.total_cost_usd,
  };
}

export function codexResult(output: string) {
  const events = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const messages = events.filter(
    (e) => e.type === "item.completed" && e.item?.type === "agent_message",
  );
  const turns = events.filter((e) => e.type === "turn.completed");
  const review = messages.at(-1)?.item.text;
  if (turns.length !== 1 || !review?.trim() || events.some((e) => e.type === "turn.failed"))
    throw Error("Revisión sin confirmar para Codex");
  const usage = turns[0].usage;
  return {
    model: codexModel,
    review,
    usage: usage && {
      input: usage.input_tokens - usage.cached_input_tokens,
      read: usage.cached_input_tokens,
      output: usage.output_tokens,
      reasoning: usage.reasoning_output_tokens,
    },
  };
}

export async function runCLI(name: string, input: string, json = true) {
  const { cli, args, status } = reviewer(name, json);
  const cwd = await mkdtemp(join(tmpdir(), "review-local-"));
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: "C.UTF-8",
  };
  // Claude Code sometimes returns empty stdout through Bun's socketpair.
  // Capture it on a regular file in the private temporary directory.
  async function invoke(argv: string[], prompt?: string) {
    const file = join(cwd, "output");
    const handle = await open(file, "w", 0o600);
    try {
      const proc = Bun.spawn([cli, ...argv], {
        cwd,
        env,
        stdout: handle.fd,
        stderr: "pipe",
        stdin: prompt ? Buffer.from(prompt) : "ignore",
        timeout: 600_000,
      });
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return {
        success: code === 0,
        output: (await readFile(file, "utf8")).trim(),
        err,
      };
    } finally {
      await handle.close();
    }
  }
  async function ensureAuth() {
    const expiresAt = authCache.get(cli);
    if (expiresAt !== undefined && Date.now() < expiresAt) return;
    let pending = authInFlight.get(cli);
    if (!pending) {
      pending = (async () => {
        const auth = await invoke(status);
        if (!auth.success || !subscription(cli, auth.output || auth.err.trim())) {
          authCache.delete(cli);
          throw Error(
            "Se requiere iniciar sesión con la suscripción de " +
              (cli === "codex" ? "ChatGPT" : "Claude"),
          );
        }
        authCache.set(cli, Date.now() + AUTH_CACHE_TTL_MS);
      })().finally(() => {
        if (authInFlight.get(cli) === pending) authInFlight.delete(cli);
      });
      authInFlight.set(cli, pending);
    }
    await pending;
  }
  try {
    await ensureAuth();
    const start = Date.now();
    const { success, output, err } = await invoke(args, input);
    const durationMs = Date.now() - start;
    if (!success || /authentication_error/i.test(err + output)) {
      authCache.delete(cli);
    }
    if (!success || !output) {
      // Don't print command logs or account details on failure.
      const category = (err + output).match(
        /connection_failed|rate_limit_error|authentication_error|model_not_found|Read-only file system/i,
      );
      throw Error(cli + " falló" + (category ? " (" + category[0] + ")" : ""));
    }
    if (cli === "codex" && !json) {
      return {
        durationMs,
        model: err.match(/^model: (.+)$/m)?.[1] ?? "codex",
        review: output,
      };
    }
    const result = cli === "codex" ? codexResult(output) : claudeResult(name, output);
    return { durationMs, ...result };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
