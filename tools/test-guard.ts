import { afterAll, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bunFetches } from "./bun-fetch";

// Preloaded by bunfig.toml before every test file. Plain `bun test` still loads
// .env and inherits the shell, so drop credentials before any module reads them.
const credential =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|KEY|KEY_ID|CLIENT_ID|ROUTINE_ID)$|^STITCH_SSH$/i;
for (const name of Object.keys(process.env)) if (credential.test(name)) delete process.env[name];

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

// Bun.fetch cannot be wrapped, so refuse to run project code that uses it.
function refuseBunFetch(path: string, contents: string) {
  const found = bunFetches(path, contents);
  if (!found.length) return;
  const message = found.join(", ") + " uses Bun's own fetch. Use the global fetch.";
  blocked.push(message);
  throw new Error(message);
}

// Check each TypeScript file as it loads, so a run parses only what it uses.
Bun.plugin({
  name: "test-guard",
  setup(build) {
    build.onLoad({ filter: /^(?!.*[\\/]node_modules[\\/]).*\.[cm]?tsx?$/ }, ({ path }) => {
      const contents = readFileSync(path, "utf8");
      refuseBunFetch(path, contents);
      return { contents, loader: path.endsWith("x") ? "tsx" : "ts" };
    });
  },
});

// Bun plugins break CommonJS exports, so check the JavaScript files up front.
const root = join(import.meta.dir, "..");
for (const path of new Bun.Glob("**/*.{js,jsx,cjs,mjs}").scanSync({ cwd: root }))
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
