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
      const status = this.repos.includes(repo)
        ? "added"
        : matches.length !== 1 || byId.get(app.workspace)?.length !== 1
          ? "ambiguous"
          : this.configured(repo) ||
              this.repos.some(
                (r) => this.configured(r) === app.workspace || this.saved.get(r) === app.workspace,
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
    return apps
      .map(({ repo, branch, key, status }) => ({
        repo,
        branch,
        status,
        ...(status === "available" && { key }),
      }))
      .sort((a, b) => Number(!a.key) - Number(!b.key) || a.repo.localeCompare(b.repo));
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
