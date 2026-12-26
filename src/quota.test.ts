import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { ReviewControls } from "./quota";

test("ReviewControls rejects stale revisions across change, changeProject, and changeReviewers without mutating state", () => {
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  const repos = ["alpha", "beta"];

  expect(controls.change(new URLSearchParams({ action: "pause", revision: "1" }), repos)).toBe(
    "stale",
  );
  expect(
    controls.changeProject(
      new URLSearchParams({
        action: "project",
        revision: "1",
        repo: "alpha",
        ci: "github",
        batchLimit: "3",
      }),
      repos,
      repos,
      () => false,
    ),
  ).toBe("stale");
  expect(
    controls.changeReviewers(
      new URLSearchParams({
        action: "reviewers",
        revision: "1",
        repo: "*",
        targets: "alpha,beta",
        reviewer: "codex",
      }),
      repos,
    ),
  ).toBe("stale");

  const current = controls.read();
  expect(current.revision).toBe(0);
  expect(current.paused).toBe(false);
  expect(current.caps).toEqual({});
  expect(current.projects).toBeUndefined();
});

test("changeReviewers validates form keys before targets staleness and handles duplicate keys and optional csrf", () => {
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  const base = {
    action: "reviewers",
    revision: "0",
    repo: "*",
    targets: "alpha,beta",
    reviewer: "codex",
  };

  // Invalid form checks take precedence over stale targets.
  const dupWithStaleTargets = new URLSearchParams({ ...base, targets: "alpha" });
  dupWithStaleTargets.append("action", "reviewers");
  expect(controls.changeReviewers(dupWithStaleTargets, ["alpha", "beta"])).toBe("invalid");

  const extraKeyWithStaleTargets = new URLSearchParams({
    ...base,
    targets: "alpha",
    extra: "1",
  });
  expect(controls.changeReviewers(extraKeyWithStaleTargets, ["alpha", "beta"])).toBe("invalid");

  // Duplicate required keys are rejected.
  for (const key of ["action", "revision", "repo", "targets"]) {
    const dup = new URLSearchParams(base);
    dup.append(key, base[key as keyof typeof base]);
    expect(controls.changeReviewers(dup, ["alpha", "beta"])).toBe("invalid");
  }

  // Stale targets returns "stale" without incrementing revision.
  expect(
    controls.changeReviewers(new URLSearchParams({ ...base, targets: "alpha" }), ["alpha", "beta"]),
  ).toBe("stale");
  expect(controls.changeReviewers(new URLSearchParams(base), [])).toBe("stale");
  expect(controls.read().revision).toBe(0);

  // Optional csrf is permitted and targets order is normalized.
  expect(
    controls.changeReviewers(new URLSearchParams({ ...base, csrf: "tok" }), ["beta", "alpha"]),
  ).toBe("reviewers");
  const updated = controls.read();
  expect(updated.revision).toBe(1);
  expect(updated.projects).toEqual({
    beta: { ci: "auto", reviewer: "codex" },
    alpha: { ci: "auto", reviewer: "codex" },
  });
});

test("changeProject rejects duplicate or unexpected form keys while allowing optional csrf", () => {
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  const repos = ["alpha"];
  const base = {
    action: "project",
    revision: "0",
    repo: "alpha",
    ci: "github",
    batchLimit: "4",
    reviewer: "codex",
    claudeLimit: "10",
  };

  for (const key of ["action", "revision", "repo", "ci", "batchLimit", "reviewer", "claudeLimit"]) {
    const dup = new URLSearchParams(base);
    dup.append(key, base[key as keyof typeof base]);
    expect(controls.changeProject(dup, repos, repos, () => true)).toBe("invalid");
  }

  const dupSelection = new URLSearchParams({ ...base, selection: "codex" });
  dupSelection.append("selection", "claude");
  expect(controls.changeProject(dupSelection, repos, repos, () => true)).toBe("invalid");

  expect(
    controls.changeProject(new URLSearchParams({ ...base, extra: "1" }), repos, repos, () => true),
  ).toBe("invalid");
  expect(controls.read().revision).toBe(0);

  expect(
    controls.changeProject(new URLSearchParams({ ...base, csrf: "tok" }), repos, repos, () => true),
  ).toBe("project");
  expect(controls.read().revision).toBe(1);
  expect(controls.read().caps).toEqual({ alpha: 4 });
  expect(controls.read().projects?.alpha).toEqual({
    ci: "github",
    reviewer: "codex",
    claudeLimit: 10,
  });
});

test("four-digit limit validation and empty cap deletion work consistently in change and changeProject", () => {
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  const repos = ["alpha", "beta"];

  // Reject invalid four-digit limits for global limit, per-repo caps, batchLimit, and claudeLimit.
  for (const bad of ["01", "10000", "-1", "1.5", "abc"]) {
    expect(
      controls.change(new URLSearchParams({ action: "save", revision: "0", limit: bad }), repos),
    ).toBe("invalid");
    expect(
      controls.change(
        new URLSearchParams({ action: "save", revision: "0", limit: "6", "cap.alpha": bad }),
        repos,
      ),
    ).toBe("invalid");
    expect(
      controls.changeProject(
        new URLSearchParams({
          action: "project",
          revision: "0",
          repo: "alpha",
          ci: "auto",
          batchLimit: bad,
          reviewer: "claude",
          claudeLimit: "5",
        }),
        repos,
        repos,
        () => true,
      ),
    ).toBe("invalid");
    expect(
      controls.changeProject(
        new URLSearchParams({
          action: "project",
          revision: "0",
          repo: "alpha",
          ci: "auto",
          batchLimit: "2",
          reviewer: "claude",
          claudeLimit: bad,
        }),
        repos,
        repos,
        () => true,
      ),
    ).toBe("invalid");
  }
  expect(controls.read().revision).toBe(0);
  expect(controls.read().caps).toEqual({});

  // Accept boundary values 0 and 9999 via change.
  expect(
    controls.change(
      new URLSearchParams({
        action: "save",
        revision: "0",
        limit: "9999",
        "cap.alpha": "0",
        "cap.beta": "9999",
      }),
      repos,
    ),
  ).toBe("save");
  expect(controls.read().limit).toBe(9999);
  expect(controls.read().caps).toEqual({ alpha: 0, beta: 9999 });

  // Delete cap.alpha via empty string in change.
  expect(
    controls.change(
      new URLSearchParams({
        action: "save",
        revision: "1",
        limit: "0",
        "cap.alpha": "",
      }),
      repos,
    ),
  ).toBe("save");
  expect(controls.read().limit).toBe(0);
  expect(controls.read().caps).toEqual({ beta: 9999 });
  expect(Object.hasOwn(controls.read().caps, "alpha")).toBe(false);

  // Set claudeLimit and delete beta cap via empty batchLimit in changeProject.
  expect(
    controls.changeProject(
      new URLSearchParams({
        action: "project",
        revision: "2",
        repo: "beta",
        ci: "github",
        batchLimit: "",
        reviewer: "codex",
        claudeLimit: "9999",
      }),
      repos,
      repos,
      () => true,
    ),
  ).toBe("project");
  expect(controls.read().caps).toEqual({});
  expect(Object.hasOwn(controls.read().caps, "beta")).toBe(false);
  expect(controls.read().projects?.beta).toEqual({
    ci: "github",
    reviewer: "codex",
    claudeLimit: 9999,
  });

  // Clearing claudeLimit with empty string removes it from the project policy.
  expect(
    controls.changeProject(
      new URLSearchParams({
        action: "project",
        revision: "3",
        repo: "beta",
        ci: "auto",
        batchLimit: "0",
        reviewer: "claude",
        claudeLimit: "",
      }),
      repos,
      repos,
      () => true,
    ),
  ).toBe("project");
  expect(controls.read().caps).toEqual({ beta: 0 });
  expect(controls.read().projects?.beta?.claudeLimit).toBeUndefined();
});

test("change writes pauses only after scope and revision validation succeed and works inside nested immediate transactions", () => {
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  const repos = ["alpha"];

  // Invalid scope must not write to pauses or bump revision.
  expect(
    controls.change(
      new URLSearchParams({ action: "stop", revision: "0", scope: "unknown" }),
      repos,
      repos,
      1000,
    ),
  ).toBe("invalid");
  expect(controls.stops()).toEqual([]);
  expect(db.query("SELECT * FROM pauses").all()).toEqual([]);
  expect(controls.read().revision).toBe(0);

  // Stale revision must not write to pauses.
  expect(
    controls.change(
      new URLSearchParams({ action: "stop", revision: "9", scope: "alpha" }),
      repos,
      repos,
      1000,
    ),
  ).toBe("stale");
  expect(db.query("SELECT * FROM pauses").all()).toEqual([]);
  expect(controls.read().revision).toBe(0);

  // Valid stop writes to pauses and bumps revision inside a nested immediate transaction.
  const stopResult = db
    .transaction(() =>
      controls.change(
        new URLSearchParams({ action: "stop", revision: "0", scope: "alpha" }),
        repos,
        repos,
        1000,
      ),
    )
    .immediate();
  expect(stopResult).toBe("stop");
  expect(controls.stops()).toEqual(["alpha"]);
  expect(controls.read().revision).toBe(1);

  // Invalid scope on start must leave the active pause and revision intact.
  expect(
    controls.change(
      new URLSearchParams({ action: "start", revision: "1", scope: "unknown" }),
      repos,
      repos,
      2000,
    ),
  ).toBe("invalid");
  expect(controls.stops()).toEqual(["alpha"]);
  expect(controls.read().revision).toBe(1);

  // Valid start closes the active pause and bumps revision.
  expect(
    controls.change(
      new URLSearchParams({ action: "start", revision: "1", scope: "alpha" }),
      repos,
      repos,
      2500,
    ),
  ).toBe("start");
  expect(controls.stops()).toEqual([]);
  expect(controls.read().revision).toBe(2);
  expect(db.query("SELECT scope, started, ended FROM pauses").all()).toEqual([
    { scope: "alpha", started: 1000, ended: 2500 },
  ]);
});
