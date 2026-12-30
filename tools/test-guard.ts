import { afterAll, afterEach } from "bun:test";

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
