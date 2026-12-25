import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mapWithConcurrency } from "./concurrency";
import { ownRepo, StitchLoops, WrongProject } from "./loop-api";
import { projectName } from "./onboard";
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

// Import only the Loop association. The worker and release allowlists stay
// independent, and a deployment's explicit workspace always takes precedence.
export class LoopApps {
  readonly repos: string[];
  readonly api: StitchLoops;
  private saved = new Map<string, string>();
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
    this.api = new StitchLoops(token, configured, stopped, request, (repo) => this.saved.get(repo));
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
    return [...Map.groupBy(apps, (a) => a.repo)].map(([repo, matches]) => {
      const app = matches[0];
      const status = this.saved.has(repo)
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
      return { ...app, key, status };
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
      if (repo === ownRepo) return "invalid";
      try {
        if (projectName(repo) !== repo) return "invalid";
      } catch {
        return "invalid";
      }
    }
    if (!authorized()) return "stale";
    if (repos.some((r) => !this.saved.has(r) || this.configured(r) || r === ownRepo)) {
      return "stale";
    }
    const now = Date.now();
    this.db
      .transaction(() => {
        const hasPauses = !!this.db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pauses'")
          .get();
        const hasDependencyPrs = !!this.db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dependency_prs'")
          .get();
        for (const repo of repos) {
          this.db.run("DELETE FROM loop_imports WHERE repo=?", [repo]);
          if (hasPauses && !this.enabled.has(repo)) {
            this.db.run("UPDATE pauses SET ended=? WHERE scope=? AND ended IS NULL", [now, repo]);
          }
          if (hasDependencyPrs && !this.enabled.has(repo)) {
            this.db.run("DELETE FROM dependency_prs WHERE repo=?", [repo]);
          }
        }
      })
      .immediate();
    for (const repo of repos) {
      this.saved.delete(repo);
      const index = this.repos.indexOf(repo);
      if (index !== -1) this.repos.splice(index, 1);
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
        for (const { repo, workspace } of selected)
          this.db.run("INSERT INTO loop_imports(repo,workspace) VALUES(?,?)", [repo, workspace]);
      })
      .immediate();
    for (const { repo, workspace } of selected) {
      this.saved.set(repo, workspace);
      this.repos.push(repo);
    }
    return "imported";
  }
}
