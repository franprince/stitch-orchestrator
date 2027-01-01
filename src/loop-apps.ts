import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mapWithConcurrency } from "./concurrency";
import type { API } from "./github";
import { ownRepo, StitchLoops, WrongProject } from "./loop-api";
import { managedProject, type WorkflowBlobCache } from "./managed-ci";
import { projectName } from "./onboard";
import {
  addProjects,
  bindings,
  initializeRegistry,
  type ProjectImport,
  projectMap,
  refreshProjects,
  registrations,
  removeProjects,
} from "./project-registry";
import { fullName } from "./queue";
import { owns, storedRole } from "./worker-role";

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
  private directory = new Map<string, { workspace: string; workflow_sha?: string | null }>();
  get projects(): ReadonlyMap<string, { workspace: string; workflow_sha?: string | null }> {
    return this.directory;
  }
  private managed = false;
  private readonly role;
  private revision = 0;
  private readonly workflowBlobs: WorkflowBlobCache = new Map();
  onChange?: () => void;
  private reload() {
    const records = registrations(this.db)!;
    this.saved.clear();
    this.directory = projectMap(this.db)!;
    for (const r of records)
      if (r.status === "ready" || r.status === "readonly") this.saved.set(r.repo, r.workspace);
    this.repos.splice(0, this.repos.length, ...this.saved.keys());
    this.onChange?.();
  }

  private async resolve(app: Workspace, restoring = false): Promise<ProjectImport | undefined> {
    const { repo, workspace, branch } = app;
    const branchPromise = this.api.workspaceBranch(
      repo,
      workspace,
      restoring ? "catalog" : "project",
    );
    const workflowPromise =
      branch === "develop" && this.github
        ? (() => {
            try {
              return managedProject(this.github(repo), repo, this.workflowBlobs);
            } catch (error) {
              return Promise.reject(error);
            }
          })()
        : undefined;
    const [branchResult, workflowResult] = workflowPromise
      ? await Promise.allSettled([branchPromise, workflowPromise])
      : [(await Promise.allSettled([branchPromise]))[0], undefined];
    if (branchResult.status === "rejected") throw branchResult.reason;
    if (branchResult.value !== branch) return;
    const readonly = {
      repo,
      workspace,
      direct: false,
      status: "readonly",
    } as const;
    if (branch !== "develop") return readonly;
    if (!workflowResult) {
      return {
        repo,
        workspace,
        workflow_sha: undefined,
        direct: false,
        status: "ready",
      } as const;
    }
    if (workflowResult.status === "rejected") return readonly;
    const workflow = workflowResult.value;
    return {
      repo,
      workspace,
      workflow_sha: workflow?.sha,
      direct: !!workflow?.direct,
      status: "ready",
    } as const;
  }

  async migrate() {
    const db = this.db;
    initializeRegistry(
      db,
      [...this.enabled, ownRepo].filter((r) => owns(this.role, r)),
      this.configured,
    );
    this.managed = true;
    const revision = ++this.revision;
    if (this.stopped("*")) return this.reload();
    // Resolve a pending or conflicting import from catalog metadata even when
    // paused. It must be visible to the operator before it can be resumed.
    const records = registrations(db)!.filter(
      (r) => !this.stopped(r.repo) || r.status === "pending" || r.status === "conflict",
    );
    const catalog = await this.candidates().catch(() => {
      console.warn("Stitch registry unavailable, deferring new work");
      return [];
    });
    const checks = await mapWithConcurrency(records, 4, async (r) => {
      const app = catalog.find((a) => a.repo === r.repo);
      if (!app || app.ambiguous || (r.workspace && app.workspace !== r.workspace)) return;
      try {
        return await this.resolve(app, this.stopped(r.repo));
      } catch {
        // Retry this association at the next refresh. Peers remain eligible.
      }
    });
    if (revision !== this.revision || this.stopped("*")) return;
    refreshProjects(
      db,
      records.map((record, i) => ({ record, project: checks[i] })),
    );
    this.reload();
  }
  get unified() {
    return this.managed;
  }
  writable(repo: string) {
    return !this.managed || this.projects.has(repo);
  }

  async verifyWritable(repo: string, workspace: string) {
    const current = () =>
      this.writable(repo) && !this.stopped(repo) && this.workspaceFor(repo) === workspace;
    if (!current()) return false;
    try {
      return (await this.api.workspaceBranch(repo, workspace)) === "develop" && current();
    } catch (error) {
      if (error instanceof WrongProject) return false;
      throw error;
    }
  }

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
    private github?: (repo: string) => API,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS loop_imports (
      repo TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE
    )`);
    this.role = storedRole(db);
    this.enabled = new Set(enabled);
    this.managed = !!registrations(db);
    this.repos = [];
    if (this.managed) this.reload();
    else {
      this.repos.push(
        ...new Set([...enabled.filter(configured), ownRepo].filter((r) => owns(this.role, r))),
      );
      for (const { repo, workspace } of bindings(db)) {
        if (this.repos.includes(repo) || configured(repo)) continue;
        this.saved.set(repo, workspace);
        this.repos.push(repo);
      }
    }
    this.api = new StitchLoops(
      token,
      (r) => (this.managed ? "" : configured(r)),
      stopped,
      request,
      (repo) => this.saved.get(repo),
      (repo) =>
        this.managed
          ? { workspace: this.workspaceFor(repo), writable: this.writable(repo) }
          : undefined,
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
    const registry = registrations(this.db, true);
    const records = new Map(registry?.map((r) => [r.repo, r]));
    const owners = new Map(bindings(this.db).map((r) => [r.workspace, r.repo]));
    return [...Map.groupBy(apps, (a) => a.repo)]
      .filter(([repo]) => owns(this.role, repo))
      .map(([repo, matches]) => {
        const app = matches[0];
        const owner = owners.get(app.workspace);
        const ambiguous =
          matches.length !== 1 ||
          byId.get(app.workspace)?.length !== 1 ||
          (owner !== undefined && owner !== repo);
        const record = records.get(repo);
        const restoring = record?.status === "removed" && this.stopped(repo);
        const status = () => {
          if (registry) {
            if (record && record.status !== "removed") return "added";
          } else {
            if (this.saved.has(repo)) return "added";
            if (
              repo === ownRepo ||
              this.configured(repo) ||
              this.repos.some((r) => this.configured(r) === app.workspace)
            )
              return "configured";
          }
          if (ambiguous) return "ambiguous";
          return this.stopped(repo) && !restoring ? "paused" : "available";
        };
        const key = createHash("sha256").update(JSON.stringify(app)).digest("hex");
        return { ...app, key, status: status(), ambiguous, restoring, record };
      });
  }

  async list() {
    const apps = await this.candidates();
    const seen = new Set(apps.map((a) => a.repo));
    const listed: Array<{
      repo: string;
      branch: string;
      status: string;
      key?: string;
      conflict?: boolean;
      readOnly?: boolean;
    }> = apps.map(({ repo, branch, key, status, record, ambiguous, workspace }) => {
      if (
        status === "added" &&
        record &&
        (record.status === "conflict" ||
          ambiguous ||
          (record.workspace && record.workspace !== workspace))
      )
        return { repo, branch: "", status, conflict: true };
      return {
        repo,
        branch,
        status,
        ...(status === "added" && record?.status === "readonly" && { readOnly: true }),
        ...(status === "available" && { key }),
      };
    });
    for (const repo of registrations(this.db)?.map((r) => r.repo) ?? this.saved.keys()) {
      if (!seen.has(repo))
        listed.push({ repo, branch: "", status: "added", ...(this.managed && { conflict: true }) });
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
    if (!this.managed && repos.some((r) => !this.saved.has(r) || this.configured(r)))
      return "stale";
    if (!removeProjects(this.db, repos, this.enabled)) return "stale";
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

  // A membership token deliberately ignores planner turns and job progress.
  // Never accept a stale edit after a workspace was rebound or re-imported.
  selectionVersion() {
    if (!this.managed) return;
    const rows = registrations(this.db, true)!.map(({ repo, workspace, status, removed_at }) => [
      repo,
      workspace,
      status,
      removed_at,
    ]);
    return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  }

  async selectRepositories(
    { picks, remove, version }: { picks: string[]; remove: string[]; version: string },
    authorized: () => boolean,
  ) {
    const count = picks.length + remove.length;
    if (!this.managed || !count || count > 50 || !version || new Set(remove).size !== remove.length)
      return "invalid";
    const current = () => authorized() && !this.stopped("*") && this.selectionVersion() === version;
    if (!current()) return "stale";
    const added = picks.length ? await this.prepareImports(picks, current) : [];
    if (typeof added === "string") return added;
    // No network calls inside the transaction. Publish a single directory only
    // after the full edit succeeds, including all queue and pause updates.
    const stale = new Error("Project selection changed");
    try {
      this.db
        .transaction(() => {
          if (!current()) throw stale;
          const members = new Set(registrations(this.db)!.map((r) => r.repo));
          if (remove.some((r) => !members.has(r))) throw stale;
          if (added.length && !addProjects(this.db, added)) throw stale;
          if (remove.length && !removeProjects(this.db, remove, this.enabled)) throw stale;
        })
        .immediate();
    } catch (error) {
      if (error === stale) return "stale";
      throw error;
    }
    this.revision++;
    this.reload();
    return "selected";
  }

  private async prepareImports(
    picks: string[],
    authorized: () => boolean,
  ): Promise<ProjectImport[] | "invalid" | "stale"> {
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
    let matches: (ProjectImport | undefined)[];
    try {
      matches = await mapWithConcurrency(selected, 4, (app) => this.resolve(app, app.restoring));
      if (!matches.every((app) => app !== undefined)) return "stale";
    } catch (error) {
      if (error instanceof WrongProject) return "stale";
      throw error;
    }
    if (
      !authorized() ||
      this.stopped("*") ||
      selected.some((a) => this.stopped(a.repo) !== a.restoring || this.repos.includes(a.repo))
    )
      return "stale";
    return matches;
  }

  async importSelected(picks: string[], authorized: () => boolean) {
    const matches = await this.prepareImports(picks, authorized);
    if (typeof matches === "string") return matches;
    if (!authorized() || this.stopped("*") || !addProjects(this.db, matches)) return "stale";
    for (const { repo, workspace } of matches) {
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
