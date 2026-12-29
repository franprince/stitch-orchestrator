import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mapWithConcurrency } from "./concurrency";
import { ownRepo, StitchLoops, WrongProject } from "./loop-api";
import { projectName } from "./onboard";
import { type Integration, registrations, verifiedProjects } from "./project-registry";
import { fullName } from "./queue";

type Workspace = { repo: string; workspace: string; branch: string };

function project(url: unknown) {
  if (typeof url !== "string") return;
  const name = url.replace(/^https:\/\/github\.com\//, "");
  if (name === fullName(ownRepo)) return ownRepo;
  try {
    const repo = projectName(name);
    if (name === fullName(repo)) return repo;
  } catch {
    // Other owners and unsupported project names aren't import candidates.
  }
}

// The first migration pins identities. Configuration is never a second source of membership.
export class LoopApps {
  readonly repos: string[];
  readonly native: string[] = [];
  private managed = false;
  private revision = 0;
  onChange?: () => void;
  private reload() {
    const records = registrations(this.db)!;
    this.saved.clear();
    this.writers.clear();
    for (const record of verifiedProjects(this.db)!) this.writers.add(record.repo);
    for (const r of records)
      if (r.status === "ready" || r.status === "readonly") this.saved.set(r.repo, r.workspace);
    this.repos.splice(0, this.repos.length, ...this.saved.keys());
    this.native.splice(
      0,
      this.native.length,
      ...records.filter((r) => r.status === "ready" && r.mode === "batch").map((r) => r.repo),
    );
    this.onChange?.();
  }

  async migrate(native: string[]) {
    const db = this.db;
    if (!registrations(db)) {
      db.transaction(() => {
        db.run(`CREATE TABLE project_registry(
          repo TEXT PRIMARY KEY, workspace TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
          last_turn INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, flow TEXT,
          tasks INTEGER NOT NULL DEFAULT 0, task_pr INTEGER, observed INTEGER NOT NULL DEFAULT 0, removed_at INTEGER NOT NULL DEFAULT 0,ci_pr INTEGER,ci_at INTEGER,completed INTEGER NOT NULL DEFAULT 0)`);
        const seeds = new Set([...this.enabled].filter(this.configured));
        seeds.add(ownRepo);
        for (const { repo } of db
          .query<{ repo: string }, []>("SELECT repo FROM loop_imports")
          .all())
          seeds.add(repo);
        for (const repo of seeds) {
          const saved = db
            .query<{ workspace: string }, [string]>(
              "SELECT workspace FROM loop_imports WHERE repo=?",
            )
            .get(repo);
          const mode: Integration =
            repo === ownRepo
              ? "protected"
              : native.includes(repo)
                ? "batch"
                : repo === "bookmark-save"
                  ? "group"
                  : "individual";
          db.run(
            "INSERT INTO project_registry(repo,workspace,mode,status) VALUES(?,?,?,'pending')",
            [repo, this.configured(repo) || saved?.workspace || "", mode],
          );
        }
      }).immediate();
    }
    this.managed = true;
    const revision = ++this.revision;
    const records = registrations(db)!;
    const catalog = await this.candidates().catch(() => {
      console.warn("Stitch registry unavailable, deferring new work");
      return [];
    });
    const checks = await mapWithConcurrency(records, 4, async (r) => {
      const app = catalog.find((a) => a.repo === r.repo);
      if (!app || app.ambiguous || (r.workspace && app.workspace !== r.workspace)) return;
      if (this.stopped(r.repo)) return;
      try {
        if ((await this.api.workspaceBranch(r.repo, app.workspace)) === app.branch) return app;
      } catch {
        /* fail closed and retry discovery */
      }
    });
    if (revision !== this.revision) return;
    db.transaction(() => {
      for (const [i, r] of records.entries()) {
        const app = checks[i];
        if (!app && this.stopped(r.repo)) continue;
        if (app)
          db.run("INSERT OR IGNORE INTO loop_imports(repo,workspace) VALUES(?,?)", [
            r.repo,
            app.workspace,
          ]);
        const matched =
          app &&
          db
            .query("SELECT 1 FROM loop_imports WHERE repo=? AND workspace=?")
            .get(r.repo, app.workspace);
        db.run(
          "UPDATE project_registry SET workspace=?,status=? WHERE repo=? AND status!='removed'",
          [
            matched ? app!.workspace : r.workspace,
            matched ? (app!.branch === "develop" ? "ready" : "readonly") : "conflict",
            r.repo,
          ],
        );
      }
    }).immediate();
    this.reload();
  }
  get unified() {
    return this.managed;
  }
  writable(repo: string) {
    return !this.managed || this.writers.has(repo);
  }

  readonly api: StitchLoops;
  private saved = new Map<string, string>();
  private writers = new Set<string>();
  private enabled: Set<string>;

  constructor(
    private db: Database,
    enabled: string[],
    private configured: (repo: string) => string,
    private stopped: (repo: string) => boolean,
    token: string,
    request: typeof fetch = fetch,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS loop_imports (
      repo TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE
    )`);
    this.enabled = new Set(enabled);
    this.repos = [...new Set([...enabled.filter(configured), ownRepo])];
    const rows = db
      .query<{ repo: string; workspace: string }, []>(
        "SELECT repo,workspace FROM loop_imports ORDER BY rowid",
      )
      .all();
    for (const { repo, workspace } of rows) {
      if (this.repos.includes(repo) || configured(repo)) continue;
      this.saved.set(repo, workspace);
      this.repos.push(repo);
    }
    this.managed = !!registrations(db);
    if (this.managed) this.reload();
    this.api = new StitchLoops(
      token,
      (r) => (this.managed ? "" : configured(r)),
      stopped,
      request,
      (repo) => this.saved.get(repo),
    );
  }

  workspaceFor(repo: string): string {
    return (!this.managed && this.configured(repo)) || this.saved.get(repo) || "";
  }

  private async candidates() {
    const apps: Workspace[] = [];
    for (const ws of await this.api.workspaces()) {
      if (!Array.isArray(ws?.repositories) || ws.repositories.length !== 1) continue;
      const r = ws.repositories[0];
      const repo = project(r?.url);
      const workspace =
        typeof ws.name === "string" && /^workspaces\/([a-zA-Z0-9_-]{1,160})$/.exec(ws.name)?.[1];
      if (!repo || !workspace) continue;
      const branch = r.config?.baseBranch;
      apps.push({ repo, workspace, branch: typeof branch === "string" ? branch : "" });
    }
    const byId = Map.groupBy(apps, (a) => a.workspace);
    const records = registrations(this.db);
    return [...Map.groupBy(apps, (a) => a.repo)].map(([repo, matches]) => {
      const app = matches[0];
      const ambiguous = matches.length !== 1 || byId.get(app.workspace)?.length !== 1;
      const record = records?.find((r) => r.repo === repo);
      const status = records
        ? record
          ? record.status === "conflict" || ambiguous
            ? "ambiguous"
            : "added"
          : ambiguous
            ? "ambiguous"
            : this.stopped(repo)
              ? "paused"
              : "available"
        : this.saved.has(repo)
          ? "added"
          : repo === ownRepo || this.configured(repo)
            ? "configured"
            : matches.length !== 1 || byId.get(app.workspace)?.length !== 1
              ? "ambiguous"
              : this.repos.some(
                    (r) =>
                      this.configured(r) === app.workspace || this.saved.get(r) === app.workspace,
                  )
                ? "configured"
                : this.stopped(repo)
                  ? "paused"
                  : "available";
      const key = createHash("sha256").update(JSON.stringify(app)).digest("hex");
      return { ...app, key, status, ambiguous };
    });
  }

  async list() {
    const apps = await this.candidates();
    const seen = new Set(apps.map((a) => a.repo));
    const listed: Array<{ repo: string; branch: string; status: string; key?: string }> = apps.map(
      ({ repo, branch, key, status }) => ({
        repo,
        branch,
        status,
        ...(status === "available" && { key }),
      }),
    );
    for (const repo of this.saved.keys()) {
      if (!seen.has(repo)) listed.push({ repo, branch: "", status: "added" });
    }
    return listed.sort((a, b) => Number(!a.key) - Number(!b.key) || a.repo.localeCompare(b.repo));
  }

  removeSelected(repos: string[], authorized: () => boolean) {
    if (!repos.length || repos.length > 50 || new Set(repos).size !== repos.length) {
      return "invalid";
    }
    for (const repo of repos) {
      if (this.managed && repo === ownRepo) continue;
      if (repo === ownRepo) return "invalid";
      try {
        if (projectName(repo) !== repo) return "invalid";
      } catch {
        return "invalid";
      }
    }
    if (!authorized()) return "stale";
    if (
      repos.some(
        (r) => !this.saved.has(r) || (!this.managed && (this.configured(r) || r === ownRepo)),
      )
    ) {
      return "stale";
    }
    const now = Date.now();
    this.db
      .transaction(() => {
        const hasPauses = !!this.db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pauses'")
          .get();
        for (const repo of repos) {
          this.db.run("DELETE FROM loop_imports WHERE repo=?", [repo]);
          if (this.managed) {
            this.db.run("UPDATE project_registry SET status='removed',removed_at=? WHERE repo=?", [
              now,
              repo,
            ]);
            if (this.db.query("SELECT 1 FROM sqlite_master WHERE name='loop_orders'").get())
              this.db.run(
                "UPDATE loop_orders SET state='CANCELLED' WHERE repo=? AND state='PENDING'",
                [repo],
              );
          }
          if (!this.managed && hasPauses && !this.enabled.has(repo)) {
            this.db.run("UPDATE pauses SET ended=? WHERE scope=? AND ended IS NULL", [now, repo]);
          }
        }
      })
      .immediate();
    for (const repo of repos) {
      this.saved.delete(repo);
      const index = this.repos.indexOf(repo);
      if (index !== -1) this.repos.splice(index, 1);
    }
    if (this.managed) {
      this.revision++;
      this.reload();
    }
    return "removed";
  }

  async importSelected(picks: string[], authorized: () => boolean) {
    if (
      !picks.length ||
      picks.length > 50 ||
      new Set(picks).size !== picks.length ||
      picks.some((k) => !/^[0-9a-f]{64}$/.test(k))
    )
      return "invalid";
    if (!authorized() || this.stopped("*")) return "stale";
    // Re-discover and pin both the workspace and repository. A client never
    // supplies a repository, a branch or a path for the Google request.
    const wanted = new Set(picks);
    const selected = (await this.candidates()).filter(
      (a) => a.status === "available" && wanted.has(a.key),
    );
    if (selected.length !== wanted.size) return "stale";
    try {
      const matches = await mapWithConcurrency(
        selected,
        4,
        async (a) => (await this.api.workspaceBranch(a.repo, a.workspace)) === a.branch,
      );
      if (!matches.every(Boolean)) return "stale";
    } catch (error) {
      if (error instanceof WrongProject) return "stale";
      throw error;
    }
    if (
      !authorized() ||
      this.stopped("*") ||
      selected.some((a) => this.stopped(a.repo) || this.repos.includes(a.repo))
    )
      return "stale";
    this.db
      .transaction(() => {
        for (const { repo, workspace, branch } of selected) {
          this.db.run("INSERT INTO loop_imports(repo,workspace) VALUES(?,?)", [repo, workspace]);
          if (this.managed)
            this.db.run(
              `INSERT INTO project_registry(repo,workspace,mode,status) VALUES(?,?,?,?)
          ON CONFLICT(repo) DO UPDATE SET workspace=excluded.workspace,status=excluded.status`,
              [
                repo,
                workspace,
                repo === ownRepo ? "protected" : "individual",
                branch === "develop" ? "ready" : "readonly",
              ],
            );
        }
      })
      .immediate();
    for (const { repo, workspace } of selected) {
      this.saved.set(repo, workspace);
      this.repos.push(repo);
    }
    if (this.managed) {
      this.revision++;
      this.reload();
    }
    return "imported";
  }
}
