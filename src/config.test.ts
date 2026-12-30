import { expect, test } from "bun:test";
import {
  DASHBOARD_ORIGIN,
  DEFAULT_DASHBOARD_ORIGIN,
  DEFAULT_GITHUB_OWNER,
  dashboardOrigin,
  fullName,
  GITHUB_OWNER,
  githubOwner,
  githubPrUrl,
  OAUTH_CALLBACK_URL,
  oauthCallbackUrl,
  repoAliases,
  slug,
} from "./config";

test("config exports expected default tenant values", () => {
  expect(GITHUB_OWNER).toBe(githubOwner());
  expect(DEFAULT_GITHUB_OWNER).toBe("franprince");
  expect(DASHBOARD_ORIGIN).toBe(dashboardOrigin());
  expect(DEFAULT_DASHBOARD_ORIGIN).toBe("https://stitch.franprince.dev");
  expect(OAUTH_CALLBACK_URL).toBe(oauthCallbackUrl());
  expect(githubOwner({})).toBe("franprince");
  expect(dashboardOrigin({})).toBe("https://stitch.franprince.dev");
  expect(oauthCallbackUrl({})).toBe("https://stitch.franprince.dev/dashboard/callback");
});

test("config accepts valid overrides and rejects malformed owner or origin", () => {
  expect(githubOwner({ GITHUB_OWNER: "acme-org" })).toBe("acme-org");
  expect(githubOwner({ GITHUB_OWNER: "a" })).toBe("a");
  expect(() => githubOwner({ GITHUB_OWNER: "bad owner" })).toThrow("Invalid GITHUB_OWNER");
  expect(() => githubOwner({ GITHUB_OWNER: "acme/repo" })).toThrow("Invalid GITHUB_OWNER");
  expect(() => githubOwner({ GITHUB_OWNER: "-leading" })).toThrow("Invalid GITHUB_OWNER");

  expect(dashboardOrigin({ DASHBOARD_ORIGIN: "https://orch.example.com" })).toBe(
    "https://orch.example.com",
  );
  expect(oauthCallbackUrl({ DASHBOARD_ORIGIN: "https://orch.example.com" })).toBe(
    "https://orch.example.com/dashboard/callback",
  );
  expect(() => dashboardOrigin({ DASHBOARD_ORIGIN: "http://orch.example.com" })).toThrow(
    "Invalid DASHBOARD_ORIGIN",
  );
  expect(() => dashboardOrigin({ DASHBOARD_ORIGIN: "https://orch.example.com/sub" })).toThrow(
    "Invalid DASHBOARD_ORIGIN",
  );
  expect(() => dashboardOrigin({ DASHBOARD_ORIGIN: "https://orch.example.com?a=1" })).toThrow(
    "Invalid DASHBOARD_ORIGIN",
  );
  expect(() => dashboardOrigin({ DASHBOARD_ORIGIN: "https://user:pass@orch.example.com" })).toThrow(
    "Invalid DASHBOARD_ORIGIN",
  );
  expect(() => dashboardOrigin({ DASHBOARD_ORIGIN: "not-a-url" })).toThrow(
    "Invalid DASHBOARD_ORIGIN",
  );
});

test("slug, fullName, githubPrUrl, and repoAliases handle renames and legacy aliases", () => {
  expect(slug("brave-video-downloader")).toBe("video-downloader-plugin");
  expect(slug("nihongo-renshuu")).toBe("nihongo-renshuu");
  expect(fullName("brave-video-downloader", DEFAULT_GITHUB_OWNER)).toBe(
    "franprince/video-downloader-plugin",
  );
  expect(fullName("brave-video-downloader", "acme")).toBe("acme/video-downloader-plugin");
  expect(githubPrUrl("spoty-stats", 42, DEFAULT_GITHUB_OWNER)).toBe(
    "https://github.com/franprince/spoty-stats/pull/42",
  );
  expect(githubPrUrl("spoty-stats", 42, "acme")).toBe(
    "https://github.com/acme/spoty-stats/pull/42",
  );

  expect(repoAliases("brave-video-downloader", DEFAULT_GITHUB_OWNER)).toEqual([
    "franprince/video-downloader-plugin",
    "franprince/brave-video-downloader",
  ]);
  expect(repoAliases("nihongo-renshuu", DEFAULT_GITHUB_OWNER)).toEqual([
    "franprince/nihongo-renshuu",
    "franprince/japanese-practice",
  ]);
  expect(repoAliases("spoty-stats", "acme")).toEqual(["acme/spoty-stats"]);
});
