import { expect, test } from "bun:test";
import { directDeployments } from "./deployments";

const repo = "bookmark-save";
const now = Date.parse("2026-12-23T20:00:00Z");
const app = {
  repo,
  automatic: true,
  branch: "develop",
  status: "done",
  createdAt: new Date(now - 3600000).toISOString(),
};
const view = (apps: unknown[], at = now) =>
  directDeployments([repo], () => JSON.stringify({ observedAt: now, apps }), at)?.[repo];

test("deployment scope, source freshness and last rollout time are independent", () => {
  expect(directDeployments(["asaichi-coffee"])).toBeUndefined();
  expect(view([app])).toEqual({
    automatic: true,
    branch: "develop",
    status: "done",
    at: now - 3600000,
    staleSince: null,
  });
  expect(view([app], now + 180000)?.staleSince).toBe(now);
  expect(view([app], now - 31000)).toBeNull();
  expect(view([{ ...app, status: null, createdAt: null }])?.status).toBe("empty");
  for (const status of ["running", "error", "cancelled", "failed", "queued"]) {
    expect(view([{ ...app, status }])?.status).toBe(status);
  }
});

test("missing, ambiguous or malformed deployment data cannot claim success", () => {
  for (const read of [
    () => "{",
    () => {
      throw Error("offline");
    },
    () => " ".repeat(4100),
  ]) {
    expect(directDeployments([repo], read)?.[repo]).toBeNull();
  }
  expect(view([])).toBeNull();
  expect(view([app, { ...app, status: "error" }])).toBeNull();
  expect(view([{ ...app, automatic: "false" }])).toBeNull();
  expect(view([{ ...app, branch: "<html>" }])).toBeNull();
  expect(view([{ ...app, repo: "other" }])).toBeNull();
  expect(view([{ ...app, createdAt: "broken" }])?.status).toBe("unknown");
  expect(view([{ ...app, status: "unexpected" }])?.status).toBe("unknown");
});
