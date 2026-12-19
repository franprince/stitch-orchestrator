import type { Database } from "bun:sqlite";
import { actionsGate, actionsRunUrl, type GateResult, missingJobs, workflows } from "./ci";
import { type API, changesRequested, github } from "./github";
import { builtins, fullName, type Repo } from "./queue";
import { ReviewControls } from "./quota";
import { formatReleaseReason, type ReleaseReason } from "./reasons";
import { buildNotes, comparison, type Notes, renderNotes } from "./release-notes";

const zone = "America/Argentina/Buenos_Aires";
export function nightly(now: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return parts.hour === "23" ? "nightly-" + parts.year + "-" + parts.month + "-" + parts.day : null;
}
type Release = {
  repo: Repo;
  version: string;
  state: string;
  start: number;
  dev?: string;
  main?: string;
  sha?: string;
  pr?: number;
  merge?: string;
  resumeCreation?: "sync" | "pull";
  message?: string;
  ciUrl?: string;
  reason?: ReleaseReason;
};
export type MonitorResult = {
  state: "monitoring" | "done" | "failed" | "blocked";
  detail?: string;
  technicalDetail?: string;
  reason?: ReleaseReason;
  runUrl?: string;
};
export const publishing = (release: Release) =>
  ["creating", "checking", "merging"].includes(release.state);
function findSuccessfulRun(runs: any[], file: string | undefined) {
  return runs.find(
    (r: any) => r.path === ".github/workflows/" + file && r.conclusion === "success",
  );
}
async function branchesMoved(
  api: API,
  expected: ReadonlyArray<readonly [string, string | undefined]>,
) {
  for (const [name, sha] of expected) {
    if ((await api("branches/" + name)).commit.sha !== sha) return true;
  }
  return false;
}
const defaultConcurrency = 4;

async function runBounded<T>(items: T[], limit: number, task: (item: T) => Promise<void>) {
  if (!items.length) return [];
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let cursor = 0;
  const results: PromiseSettledResult<void>[] = new Array(items.length);
  const workers = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        await task(items[index]);
        results[index] = { status: "fulfilled", value: undefined };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.allSettled(workers);
  return results;
}

export async function gate(x: Release, api: API): Promise<GateResult> {
  if (!x.pr) return { state: "blocked" };
  return actionsGate({ ...x, pr: x.pr, base: "main", branch: "release/" + x.version }, api);
}
export async function monitor(x: Release, api: API): Promise<MonitorResult> {
  const merged = x.merge!;
  const list = await api("actions/runs?event=push&head_sha=" + merged + "&per_page=100");
  const runs = list.workflow_runs.filter(
    (r: any) => r.head_sha === merged && r.event === "push" && r.head_branch === "main",
  );
  const failedRun = runs.find((r: any) =>
    ["failure", "cancelled", "timed_out"].includes(r.conclusion),
  );
  if (failedRun) {
    const wf = failedRun.path?.replace(/^\.github\/workflows\//, "") || "Actions";
    const runUrl = actionsRunUrl(x.repo, failedRun);
    let failing: string[] = [];
    if (failedRun.id) {
      try {
        const jobs = await api("actions/runs/" + failedRun.id + "/jobs?per_page=100");
        failing = (jobs?.jobs ?? [])
          .filter((j: any) => ["failure", "cancelled", "timed_out"].includes(j.conclusion))
          .map((j: any) => j.name)
          .filter((n: any) => typeof n === "string" && n);
      } catch {}
    }
    const reason: ReleaseReason = {
      code: "production_workflow_failed",
      params: {
        workflow: wf,
        ...(failing.length ? { jobs: failing } : {}),
        conclusion: failedRun.conclusion,
      },
    };
    const detail = formatReleaseReason({ state: "failed", reason });
    return { state: "failed", detail, reason, runUrl };
  }
  if (x.repo === "asaichi-coffee") {
    const smoke = runs.find(
      (r: any) =>
        r.path === ".github/workflows/post-deploy-smoke.yml" && r.conclusion === "success",
    );
    return ["checks.yml", "post-deploy-smoke.yml"].every((file) => findSuccessfulRun(runs, file))
      ? { state: "done", runUrl: actionsRunUrl(x.repo, smoke) }
      : { state: "monitoring" };
  }
  if (x.repo === "brave-video-downloader" || x.repo === "spoty-stats") {
    const file = workflows[x.repo];
    const run = findSuccessfulRun(runs, file);
    if (!run) return { state: "monitoring" };
    const runUrl = actionsRunUrl(x.repo, run);
    const expected =
      x.repo === "brave-video-downloader"
        ? ["Koma tests", "Publish Koma"]
        : ["verify", "Production health"];
    const missing = await missingJobs(api, run.id, merged, expected);
    if (missing.length) {
      const reason: ReleaseReason = {
        code: "production_missing_jobs",
        params: { workflow: file, jobs: missing },
      };
      return {
        state: "blocked",
        detail: formatReleaseReason({ state: "blocked", reason }),
        reason,
        runUrl,
      };
    }
    return { state: "done", runUrl };
  }
  if (x.repo !== "nihongo-renshuu") return { state: "monitoring" };
  const tip = await api("commits/main");
  if (
    tip.sha !== merged &&
    !(
      tip.parents.length === 1 &&
      tip.parents[0].sha === merged &&
      tip.commit.message.startsWith("chore(release):")
    )
  ) {
    const reason: ReleaseReason = {
      code: "production_unexpected_commit",
      params: { sha: String(tip.sha).slice(0, 7) },
    };
    return {
      state: "blocked",
      detail: formatReleaseReason({ state: "blocked", reason }),
      reason,
    };
  }
  const statuses = await api("commits/" + tip.sha + "/status");
  const vercel = statuses.statuses.find((s: any) => s.context === "Vercel");
  if (["failure", "error"].includes(vercel?.state)) {
    const technicalDetail =
      typeof vercel.description === "string" && vercel.description.trim()
        ? vercel.description.trim()
        : undefined;
    const reason: ReleaseReason = {
      code: "production_vercel_failed",
      params: {
        target: "status",
        vercelState: vercel.state,
        ...(technicalDetail ? { technicalDetail } : {}),
      },
    };
    return {
      state: "failed",
      detail: formatReleaseReason({ state: "failed", reason }),
      ...(technicalDetail ? { technicalDetail } : {}),
      reason,
    };
  }
  const releaseRun = runs.find(
    (r: any) => r.path === ".github/workflows/release.yml" && r.conclusion === "success",
  );
  if (!["ci.yml", "release.yml"].every((file) => findSuccessfulRun(runs, file)))
    return { state: "monitoring" };
  const runUrl = actionsRunUrl(x.repo, releaseRun);
  const deployments = await api("deployments?environment=Production&sha=" + tip.sha);
  const prod = deployments.find((d: any) => d.sha === tip.sha && d.environment === "Production");
  if (!prod) return { state: "monitoring", runUrl };
  const [latest] = await api("deployments/" + prod.id + "/statuses");
  if (["error", "failure"].includes(latest?.state)) {
    const technicalDetail =
      typeof latest.description === "string" && latest.description.trim()
        ? latest.description.trim()
        : undefined;
    const reason: ReleaseReason = {
      code: "production_vercel_failed",
      params: {
        target: "production",
        vercelState: latest.state,
        ...(technicalDetail ? { technicalDetail } : {}),
      },
    };
    return {
      state: "failed",
      detail: formatReleaseReason({ state: "failed", reason }),
      ...(technicalDetail ? { technicalDetail } : {}),
      reason,
    };
  }
  return latest?.state === "success" && latest.creator?.login === "vercel[bot]"
    ? { state: "done", runUrl }
    : { state: "monitoring", runUrl };
}
export class Releases {
  readonly controls: ReviewControls;
  constructor(
    public db: Database,
    public client: (r: Repo) => API = github,
    public concurrency = defaultConcurrency,
  ) {
    this.controls = new ReviewControls(db);
    this.client = (r) => this.controls.guard(r, client(r));
    db.run(`
      CREATE TABLE IF NOT EXISTS releases(repo TEXT,version TEXT,data TEXT,PRIMARY KEY(repo,version));
      CREATE INDEX IF NOT EXISTS idx_releases_active
        ON releases(repo)
        WHERE json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked');
      CREATE INDEX IF NOT EXISTS idx_releases_repo
        ON releases(repo);
      CREATE TABLE IF NOT EXISTS release_notes(repo TEXT,version TEXT,base TEXT,head TEXT,notes TEXT NOT NULL,PRIMARY KEY(repo,version));
    `);
  }
  notes(repo: Repo, version: string) {
    const row = this.db
      .query<{ notes: string }, [string, string]>(
        "SELECT n.notes FROM release_notes n JOIN releases r USING(repo,version) WHERE n.repo=? AND n.version=? AND n.base=json_extract(r.data,'$.main') AND n.head=json_extract(r.data,'$.sha')",
      )
      .get(repo, version);
    return row ? (JSON.parse(row.notes) as Notes) : null;
  }
  private async describe(x: Release, api: API, first?: any) {
    const { repo, version, dev, main, sha } = x;
    if (!dev || !main || !sha) throw Error("Missing release references");
    const cached = this.notes(repo, version);
    if (cached) return cached;
    const notes = await buildNotes({ repo, version, main, dev, sha }, api, first);
    this.db.run("INSERT OR REPLACE INTO release_notes VALUES(?,?,?,?,?)", [
      repo,
      version,
      main,
      sha,
      JSON.stringify(notes),
    ]);
    console.log("Release notes", repo, version, notes.stats);
    return notes;
  }
  // Older releases retain all three pinned SHAs. Rebuild only the local
  // dashboard cache, without making edits to historical PRs on GitHub.
  async loadHistory(repos: Repo[], concurrency = this.concurrency) {
    const query = this.db.prepare<{ data: string }, [string, number]>(
      `SELECT data FROM releases
       WHERE repo = ?
         AND json_extract(data, '$.pr') IS NOT NULL
         AND json_extract(data, '$.pr') != 0
         AND coalesce(json_extract(data, '$.main'), '') != ''
         AND coalesce(json_extract(data, '$.dev'), '') != ''
         AND coalesce(json_extract(data, '$.sha'), '') != ''
       ORDER BY rowid DESC
       LIMIT ?`,
    );
    const uniqueRepos = [...new Set(repos)];
    await runBounded(uniqueRepos, concurrency, async (repo) => {
      for (const row of query.all(repo, 12)) {
        if (this.controls.stopped(repo)) break;
        const x = JSON.parse(row.data) as Release;
        try {
          await this.describe(x, this.client(repo));
        } catch {
          console.warn("Release history unavailable", repo, x.version);
        }
      }
    });
  }
  list() {
    return this.db
      .query<{ data: string }, []>("SELECT data FROM releases ORDER BY rowid DESC")
      .all()
      .map((row) => JSON.parse(row.data) as Release);
  }
  listActive(repos?: Repo[]) {
    if (repos) {
      const unique = [...new Set(repos)];
      if (!unique.length) return [];
      const qs = unique.map(() => "?").join(",");
      return this.db
        .query<{ data: string }, string[]>(
          `SELECT data FROM releases INDEXED BY idx_releases_active
           WHERE repo IN (${qs})
             AND json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
           ORDER BY rowid DESC`,
        )
        .all(...unique)
        .map((row) => JSON.parse(row.data) as Release);
    }
    return this.db
      .query<{ data: string }, []>(
        `SELECT data FROM releases INDEXED BY idx_releases_active
         WHERE json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
         ORDER BY rowid DESC`,
      )
      .all()
      .map((row) => JSON.parse(row.data) as Release);
  }
  listRecentPerRepo(repos: Repo[], limit = 12) {
    if (!repos.length || limit <= 0) return [];
    const query = this.db.prepare<{ data: string }, [string, number]>(
      "SELECT data FROM releases WHERE repo = ? ORDER BY rowid DESC LIMIT ?",
    );
    const out: Release[] = [];
    for (const repo of repos) {
      for (const row of query.all(repo, limit)) out.push(JSON.parse(row.data) as Release);
    }
    return out;
  }
  enqueue(repo: Repo, version: string, now = new Date()) {
    if (
      !Object.hasOwn(builtins, repo) ||
      !Object.hasOwn(workflows, repo) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)*$/.test(version) ||
      version.length > 80
    )
      throw Error("Invalid release or repository without CI");
    if (this.controls.stopped(repo)) return false;
    const x = { repo, version, state: "queued", start: now.getTime() };
    const r = this.db.run(
      "INSERT OR IGNORE INTO releases SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM releases INDEXED BY idx_releases_active WHERE repo=? AND json_extract(data,'$.state') NOT IN ('done','skipped','failed','blocked'))",
      [repo, version, JSON.stringify(x), repo],
    );
    return r.changes === 1;
  }
  save(x: Release, state: string, message = "", reason?: ReleaseReason) {
    x.state = state;
    x.message = message;
    if (reason) x.reason = reason;
    else delete x.reason;
    this.db.run("UPDATE releases SET data=? WHERE repo=? AND version=?", [
      JSON.stringify(x),
      x.repo,
      x.version,
    ]);
    console.log("Release", x.repo, x.version, state, x.pr || "", x.merge || "", message);
  }
  async step(x: Release, now: number) {
    if (this.controls.stopped(x.repo)) return;
    const api = this.client(x.repo),
      branch = "release/" + x.version,
      repo = fullName(x.repo);
    if (this.controls.elapsed(x.repo, x.start, now) > 3 * 3600000)
      return this.save(x, "blocked", "Timeout in " + x.state, {
        code: "timeout",
        params: { state: x.state },
      });
    let first: unknown;
    if (x.state === "queued") {
      const dev = (await api("branches/develop")).commit.sha,
        main = (await api("branches/main")).commit.sha;
      const diff = await api(comparison(main, dev));
      if (!Number.isSafeInteger(diff.ahead_by) || diff.ahead_by < 0)
        throw Error("Invalid release comparison");
      if (!diff.behind_by) first = diff;
      if (diff.ahead_by === 0) return this.save(x, "skipped", "No changes", { code: "no_changes" });
      for (let page = 1; ; page++) {
        const open = await api("pulls?base=main&state=open&per_page=100&page=" + page);
        if (!Array.isArray(open)) throw Error("Invalid GitHub response");
        if (
          open.some(
            (p: any) => p.head.repo?.full_name === repo && p.head.ref.startsWith("release/"),
          )
        )
          return this.save(x, "blocked", "Open release", {
            code: "open_release",
          });
        if (open.length < 100) break;
      }
      if ((await api("actions/workflows/" + workflows[x.repo])).state !== "active")
        return this.save(x, "blocked", "CI disabled", { code: "ci_disabled" });
      if (
        (await api("git/matching-refs/heads/" + branch)).some(
          (r: any) => r.ref === "refs/heads/" + branch,
        )
      )
        return this.save(x, "blocked", "Existing branch", {
          code: "existing_branch",
        });
      x.dev = dev;
      x.main = main;
      if (this.controls.stopped(x.repo)) return;
      this.save(x, "creating");
      const ref = await api("git/refs", "POST", {
        ref: "refs/heads/" + branch,
        sha: dev,
      });
      if (ref.object.sha !== dev)
        return this.save(x, "blocked", "Unexpected branch", {
          code: "unexpected_branch",
        });
      x.sha = dev;
      x.resumeCreation = diff.behind_by ? "sync" : "pull";
    } else if (x.state === "creating" && x.resumeCreation) {
      if (
        await branchesMoved(api, [
          ["develop", x.dev],
          ["main", x.main],
          [branch, x.sha],
        ])
      )
        return this.save(x, "blocked", "Branches moved during pause", {
          code: "branches_moved_during_pause",
        });
    }
    if (x.state === "creating" && x.resumeCreation) {
      const { dev, main } = x;
      if (this.controls.stopped(x.repo)) return this.save(x, "creating");
      if (x.resumeCreation === "sync") {
        delete x.resumeCreation;
        this.save(x, "creating");
        const synced = await api("merges", "POST", {
          base: branch,
          head: main,
          commit_message: "Merge main into " + branch,
        });
        if (
          synced?.parents?.length !== 2 ||
          synced.parents[0].sha !== dev ||
          synced.parents[1].sha !== main
        )
          return this.save(x, "blocked", "Cannot reconcile main", {
            code: "cannot_reconcile_main",
          });
        x.sha = synced.sha;
        x.resumeCreation = "pull";
        if (this.controls.stopped(x.repo)) return this.save(x, "creating");
      }
      // A read failure is retryable. The branch already exists, so resume
      // here after a pause, restart or paginated comparison failure.
      this.save(x, "creating");
      const notes = await this.describe(x, api, first);
      if (this.controls.stopped(x.repo)) return;
      const body = renderNotes(
        {
          repo: x.repo,
          version: x.version,
          main: main!,
          dev: dev!,
          sha: x.sha!,
        },
        notes,
      );
      // Do not publish a description for a branch that moved during collection.
      if (
        await branchesMoved(api, [
          ["main", main],
          ["develop", dev],
          [branch, x.sha],
        ])
      )
        return this.save(x, "blocked", "Branches moved while preparing notes", {
          code: "branches_moved_preparing_notes",
        });
      if (this.controls.stopped(x.repo)) return;
      // Persist an ambiguous in-flight write as non-retryable.
      delete x.resumeCreation;
      this.save(x, "creating");
      const p = await api("pulls", "POST", {
        base: "main",
        head: branch,
        title: "Release " + x.version,
        body,
      });
      x.pr = p.number;
      return this.save(x, "checking");
    }
    if (x.state === "creating")
      return this.save(x, "blocked", "Creation interrupted. Inspect branch before retrying.", {
        code: "creation_interrupted",
      });
    if (x.state === "monitoring") {
      const res = await monitor(x, api);
      if (res.runUrl) x.ciUrl = res.runUrl;
      if (res.state !== "monitoring") {
        const reason: ReleaseReason = res.reason ?? {
          code: "production_deployment",
          params: {
            state: res.state,
            ...(res.detail ? { detail: res.detail } : {}),
            ...(res.technicalDetail ? { technicalDetail: res.technicalDetail } : {}),
          },
        };
        this.save(
          x,
          res.state,
          res.detail || formatReleaseReason({ state: res.state, reason }),
          reason,
        );
      }
      return;
    }
    if (!x.pr)
      return this.save(x, "blocked", "Release CI", {
        code: "release_ci",
        params: { state: "blocked" },
      });
    const p = await api("pulls/" + x.pr);
    if (
      p.head.repo?.full_name !== repo ||
      p.head.ref !== branch ||
      p.head.sha !== x.sha ||
      p.base.ref !== "main"
    )
      return this.save(x, "blocked", "Candidate changed", {
        code: "candidate_changed",
      });
    if (p.merged) {
      x.merge = p.merge_commit_sha;
      return this.save(x, "monitoring");
    }
    if (p.state !== "open" || p.draft || p.base.sha !== x.main)
      return this.save(x, "blocked", "Base or PR changed", {
        code: "base_or_pr_changed",
      });
    const verdict = await gate(x, api);
    if (verdict.runUrl) x.ciUrl = verdict.runUrl;
    if (verdict.state === "failed" || verdict.state === "blocked")
      return this.save(x, verdict.state, verdict.detail || "Release CI", {
        code: "release_ci",
        params: {
          state: verdict.state,
          ...(verdict.detail ? { detail: verdict.detail } : {}),
        },
      });
    if (verdict.state !== "green" || p.mergeable !== true || p.mergeable_state !== "clean") return;
    if (await changesRequested(api, x.pr!))
      return this.save(x, "blocked", "Review requested", {
        code: "review_requested",
      });
    if (
      await branchesMoved(api, [
        ["main", x.main],
        ["develop", x.dev],
      ])
    )
      return this.save(x, "blocked", "Branches moved", {
        code: "branches_moved",
      });
    if (this.controls.stopped(x.repo)) return;
    this.save(x, "merging");
    const result = await api("pulls/" + x.pr + "/merge", "PUT", {
      sha: x.sha,
      merge_method: "merge",
    });
    if (!result.merged || !result.sha)
      return this.save(x, "blocked", "Merge rejected", {
        code: "merge_rejected",
      });
    x.merge = result.sha;
    this.save(x, "monitoring");
  }
  async tick(repos: Repo[], now = new Date(), concurrency = this.concurrency) {
    const uniqueRepos = [...new Set(repos)];
    const v = nightly(now);
    if (v) for (const r of uniqueRepos) if (Object.hasOwn(workflows, r)) this.enqueue(r, v, now);
    const byRepo = new Map<Repo, Release[]>();
    for (const x of this.listActive(uniqueRepos)) {
      const items = byRepo.get(x.repo);
      if (items) items.push(x);
      else byRepo.set(x.repo, [x]);
    }
    await runBounded([...byRepo.values()], concurrency, async (items) => {
      for (const x of items) {
        try {
          await this.step(x, now.getTime());
        } catch (e) {
          console.error("Release", x.repo, x.version, e instanceof Error ? e.message : "failure");
        }
      }
    });
  }
}
