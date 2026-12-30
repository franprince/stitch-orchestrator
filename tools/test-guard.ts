import { afterAll, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bunFetches } from "./bun-fetch";

// Preloaded by bunfig.toml before every test file. Plain `bun test` still loads
// .env and inherits the shell, so drop credentials before any module reads them.
const credential =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|KEY|KEY_ID|CLIENT_ID|ROUTINE_ID)$|^STITCH_SSH$/i;
for (const name of Object.keys(process.env)) if (credential.test(name)) delete process.env[name];

// Bun starts a command with the launch environment unless env is passed, so
// default env to process.env, which no longer holds the credentials.
type SpawnEnv = { env?: Record<string, string | undefined> };
const reduced = <T extends SpawnEnv>(options: T) => ({
  ...options,
  env: options.env ?? process.env,
});
const { spawn, spawnSync } = Bun;
Bun.spawn = ((first: string[] | (SpawnEnv & { cmd: string[] }), options: SpawnEnv = {}) =>
  Array.isArray(first) ? spawn(first, reduced(options)) : spawn(reduced(first))) as typeof spawn;
Bun.spawnSync = ((first: string[] | (SpawnEnv & { cmd: string[] }), options: SpawnEnv = {}) =>
  Array.isArray(first)
    ? spawnSync(first, reduced(options))
    : spawnSync(reduced(first))) as typeof spawnSync;

const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);
const localSchemes = new Set(["data:", "blob:", "file:"]);
const realFetch = globalThis.fetch;
let blocked: string[] = [];

function check(input: string | URL | Request) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (localSchemes.has(url.protocol)) return;
  if (/^https?:$/.test(url.protocol) && localHosts.has(url.hostname)) return;
  // Leave out the path and query, which can hold identifiers.
  const target = url.protocol + "//" + url.host;
  blocked.push(target);
  throw new Error("Blocked outside request from a test: " + target);
}

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    check(input);
    return realFetch(input, init);
  },
  {
    preconnect: (...args: Parameters<typeof fetch.preconnect>) => {
      check(args[0]);
      realFetch.preconnect(...args);
    },
  },
);

// Bun.fetch cannot be wrapped, so refuse to run while project code uses it.
function refuseBunFetch(path: string, contents: string) {
  const found = bunFetches(path, contents);
  if (!found.length) return;
  throw new Error(found.join(", ") + " uses Bun's own fetch. Use the global fetch.");
}

// Check every project file up front. A loader plugin could check only the files
// a run uses, but Bun stops watching files a plugin loads, which breaks --watch.
const root = join(import.meta.dir, "..");
for (const path of new Bun.Glob("**/*.{js,jsx,ts,tsx,cjs,mjs,cts,mts}").scanSync({ cwd: root }))
  if (!/(?:^|[\\/])node_modules[\\/]/.test(path))
    refuseBunFetch(path, readFileSync(join(root, path), "utf8"));

// Production code often catches request errors, so the rejection alone could go
// unnoticed. Fail the test, or the file when the request outlives its test.
function report() {
  const targets = blocked;
  blocked = [];
  if (targets.length)
    throw new Error(
      "Tests must not reach outside services. Inject a fake request. Blocked: " +
        targets.join(", "),
    );
}
afterEach(report);
afterAll(report);
