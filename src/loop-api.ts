import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mapWithConcurrency } from "./concurrency";
import { repoAliases } from "./config";
import { controlProject } from "./project-profiles";
import { fullName } from "./queue";
import { apiQuotas } from "./review/api-quotas";
import {
  parseRetryAfterMs,
  recordStitchLimit,
  StitchLimitCollector,
  stitchBackoffUntil,
  stitchHeaders,
} from "./stitch";

export const ownRepo = controlProject;
type GoalProgressTone = "healthy" | "info" | "blocked" | "error";
export type Goal = {
  id: string;
  title: string;
  health?: number;
  blocked?: boolean;
  states?: string[];
  updated?: string;
  progress?: string;
  progressTone?: GoalProgressTone;
};
const runningGoal = (g: Goal) => !!g.states?.length;
export const accepting = (g: Goal) => g.health !== 3 && !g.blocked && !runningGoal(g);
export type Generation = {
  executionId: string;
  state: "PROCESSING" | "COMPLETED" | "FAILED" | "CANCELLED";
};
export type Solution = {
  id: string;
  key: string;
  title: string;
  summary: string;
  problem: string;
  goals: string[];
  insights: string[];
  rank?: number;
  risk?: string;
  size?: string;
  updated: number;
};
export type LoopTask = {
  id: string;
  automatic?: string;
  title: string;
  problem?: string;
  assessment?: string;
  state: string;
  goals: string[];
  insights: string[];
  updated: number;
  pr?: number;
  ambiguousPR?: boolean;
  // Secondary links count for both backlog and ambiguity, never for write authorization.
  otherPRs?: number[];
  remoteArchived?: boolean;
  progress?: string;
  outcome?: string;
};
export type WaitingInsight = Pick<LoopTask, "id" | "title" | "goals" | "updated">;
export const closed = new Set(["CLOSED", "CANCELED", "CANCELLED"]);
export const terminal = new Set(["FAILED", "COMPLETED", "REFUSED", "SKIPPED", ...closed]);
export type Board = {
  workspace: string;
  baseBranch?: string;
  readOnly?: boolean;
  etags?: Map<string, string>;
  activeInsights?: WaitingInsight[];
  goals: Goal[];
  waiting?: WaitingInsight[];
  solutions: Solution[];
  tasks: LoopTask[];
};
export function linkedPRs(task: LoopTask) {
  return task.pr ? [task.pr, ...(task.otherPRs ?? [])] : [];
}

export function linksPR(task: LoopTask, pr: number | undefined) {
  return pr !== undefined && (task.pr === pr || !!task.otherPRs?.includes(pr));
}

export function soleLoopTask(board: Board, t: LoopTask) {
  return !!(
    t.pr &&
    !board.readOnly &&
    !t.ambiguousPR &&
    !t.remoteArchived &&
    t.assessment &&
    t.insights.length &&
    t.insights.every((k) => board.activeInsights?.some((i) => i.id === k)) &&
    !board.tasks.some(
      (o) =>
        o.id !== t.id &&
        (linksPR(o, t.pr) || (!o.remoteArchived && o.insights.some((k) => t.insights.includes(k)))),
    )
  );
}

export const occupiesTurn = (t: LoopTask) =>
  !terminal.has(t.state) && !["BLOCKED", "AWAITING_USER_INPUT"].includes(t.state);

type CooldownScope = "shared" | "suggestion";
export interface LoopAPI {
  bindBackoff?(db: Database): void;
  read(repo: string): Promise<Board>;
  check(repo: string, board: Board, item: Solution): Promise<boolean>;
  start(repo: string, board: Board, item: Solution): Promise<LoopTask>;
  dismiss?(
    repo: string,
    board: Board,
    insight: string,
    reason: string,
    cooldown?: CooldownScope,
  ): Promise<void>;
}
export const ASSESSMENT_TITLE_CONCURRENCY = 4;
export const MAX_ASSESSMENT_TITLES = 2000;
const STITCH_MAX_PAGES = 200;
const MAX_ETAG_CACHE = 256;
const MAX_ETAG_BODY_BYTES = 512 * 1024;

export class StitchContractError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class Refused extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly receivedAt?: number,
  ) {
    super(message);
  }
}
export class WrongProject extends Error {}

const root = "https://jules.googleapis.com/v2alpha/";
const masks = {
  goals: "name,title,objective,health,blocked,states,updateTime",
  insights: "name,title,state,goals,updateTime,etag",
  assessments:
    "name,insights,title,spec(summary),taskCreated,solutionSetInfo(recommendedRank),comparisonData(axes(risk(level),scope(level))),updateTime",
  tasks:
    "name,title,assessment,goals,insights,state,archived,updateTime,artifacts(pullRequest(url),completedMessage(summary),userVisibleFailureInfo(summary))",
  workspaces: "name,repositories(url,config(baseBranch))",
};
const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
function records(items: unknown = []) {
  if (!Array.isArray(items) || !items.every(isRecord))
    throw new StitchContractError("invalid_collection", "Invalid Stitch collection");
  return items;
}

function parseEnvelope(raw: unknown): Record<string, any> {
  if (!isRecord(raw)) throw new StitchContractError("invalid_response", "Invalid Stitch response");
  return raw;
}
function parseJsonEnvelope(text: string): Record<string, any> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StitchContractError("invalid_json", "Invalid Stitch JSON");
  }
  return parseEnvelope(parsed);
}
const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const valid = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(s);
// Task associations are short IDs in v2alpha. The other collections use names.
function id(value: string, prefix: string): string {
  if (valid(value)) return value;
  const short =
    typeof value === "string" && value.startsWith(prefix + "/")
      ? value.slice(prefix.length + 1)
      : "";
  if (!valid(short)) throw new StitchContractError("invalid_reference", "Invalid Stitch reference");
  return short;
}
const refs = (values: string[] = [], prefix: string) => {
  if (!Array.isArray(values)) {
    throw new StitchContractError("invalid_reference", "Invalid Stitch reference");
  }
  return [...new Set(values.map((v) => id(v, prefix)))];
};
function matches(repo: string, ws: unknown) {
  if (!isRecord(ws) || !Array.isArray(ws.repositories) || ws.repositories.length !== 1)
    return false;
  const first = ws.repositories[0];
  if (!isRecord(first)) return false;
  const url = first.url;
  return url === fullName(repo) || url === "https://github.com/" + fullName(repo);
}

function taskOutcome(
  artifacts: {
    completedMessage?: { summary?: string };
    userVisibleFailureInfo?: { summary?: string };
  }[] = [],
) {
  for (const a of artifacts) {
    const text = a.completedMessage?.summary || a.userVisibleFailureInfo?.summary;
    if (typeof text === "string" && text) return { outcome: text.slice(0, 1000) };
  }
  return {};
}

function goal(
  base: string,
  g: {
    name?: unknown;
    title?: string;
    objective?: string;
    health?: number;
    blocked?: boolean;
    states?: string[];
    updateTime?: string;
  },
): Goal {
  if (typeof g.name !== "string") {
    throw new StitchContractError("invalid_reference", "Invalid Stitch reference");
  }
  if (g.health !== undefined && (!Number.isInteger(g.health) || g.health < -3 || g.health > 3))
    throw new StitchContractError("invalid_goal_health", "Invalid goal health");
  if (g.states !== undefined && !Array.isArray(g.states))
    throw new StitchContractError("invalid_goal_state", "Invalid goal state");
  return {
    id: id(g.name, base + "/goals"),
    title: g.title || g.objective || "Loop",
    ...(g.health !== undefined && { health: g.health }),
    ...(g.blocked && { blocked: true }),
    ...(g.states?.length && { states: g.states }),
    ...(g.updateTime && { updated: g.updateTime }),
  };
}

function task(repo: string, base: string, t: any, fallback?: string): LoopTask {
  const names = repoAliases(repo);
  let pr: number | undefined;
  let ambiguousPR = false;
  const otherPRs = new Set<number>();
  const artifacts = records(t.artifacts);
  for (const artifact of artifacts) {
    if (!artifact.pullRequest) continue;
    if (
      !isRecord(artifact.pullRequest) ||
      (artifact.pullRequest.url !== undefined && typeof artifact.pullRequest.url !== "string")
    )
      throw new StitchContractError("invalid_artifact", "Invalid Stitch pull request");
    const m = artifact.pullRequest.url?.match(
      /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/,
    );
    if (m && names.includes(m[1]) && Number.isSafeInteger(Number(m[2]))) {
      const num = Number(m[2]);
      if (pr && pr !== num) {
        otherPRs.add(num);
        ambiguousPR = true;
      } else pr = num;
    } else ambiguousPR = true;
  }
  return {
    id: id(t.name, base + "/tasks"),
    title: t.title || fallback || "Tarea de Stitch",
    state: t.state || "STATE_UNSPECIFIED",
    goals: refs(t.goals, base + "/goals"),
    insights: refs(t.insights, base + "/insights"),
    assessment: t.assessment ? id(t.assessment, base + "/assessments") : undefined,
    updated: Date.parse(t.updateTime) || 0,
    pr,
    ambiguousPR: ambiguousPR || undefined,
    ...(otherPRs.size && { otherPRs: [...otherPRs] }),
    ...(t.archived === true && { remoteArchived: true }),
    ...taskOutcome(artifacts),
  };
}

function solution(base: string, a: any, issues: Map<string, any>, goals: Goal[]) {
  const assessment = id(a.name, base + "/assessments");
  const insights = refs(a.insights, base + "/insights").sort();
  const rows = insights.map((k) => issues.get(k));
  if (a.taskCreated || !rows.length || rows.some((i) => i?.state !== "ACTIVE")) return;
  const links = refs(
    rows.flatMap((i) => i.goals ?? []),
    base + "/goals",
  ).sort();
  if (!links.length || !links.every((g) => goals.some((v) => v.id === g))) return;
  const axes = records(a.comparisonData?.axes);
  const level = (name: string) => axes.find((axis) => axis[name])?.[name].level;
  const item = {
    id: assessment,
    goals: links,
    insights,
    title: a.title || rows[0].title,
    summary: a.spec?.summary || "",
    problem: rows.map((i) => i.title).join(" · "),
    rank: a.solutionSetInfo?.recommendedRank,
    risk: level("risk"),
    size: level("scope"),
    updated: Date.parse(a.updateTime) || 0,
  };
  return { ...item, key: hash(base, item, a.updateTime) };
}

export class StitchLoops implements LoopAPI {
  private backoffDb?: Database;

  bindBackoff(db: Database) {
    this.backoffDb = db;
  }

  private ownWorkspace = "";
  private assessmentTitles = new Map<string, string>();
  private validators = new Map<string, { etag: string; body: string }>();

  constructor(
    private token: string,
    private workspace: (repo: string) => string,
    private stopped: (repo: string) => boolean,
    private request: typeof fetch = fetch,
    private imported: (repo: string) => string | undefined = () => undefined,
    private registration?: (repo: string) => { workspace: string; writable: boolean } | undefined,
  ) {}

  private rememberAssessmentTitle(key: string, title: string) {
    if (this.assessmentTitles.has(key)) this.assessmentTitles.delete(key);
    this.assessmentTitles.set(key, title);
    while (this.assessmentTitles.size > MAX_ASSESSMENT_TITLES) {
      const oldest = this.assessmentTitles.keys().next().value;
      if (oldest === undefined) break;
      this.assessmentTitles.delete(oldest);
    }
  }

  private getAssessmentTitle(key: string): string | undefined {
    const value = this.assessmentTitles.get(key);
    if (value === undefined) return undefined;
    this.assessmentTitles.delete(key);
    this.assessmentTitles.set(key, value);
    return value;
  }

  private rememberValidator(path: string, etag: string, body: string) {
    if (Buffer.byteLength(body) > MAX_ETAG_BODY_BYTES) return;
    if (this.validators.has(path)) this.validators.delete(path);
    this.validators.set(path, { etag, body });
    while (this.validators.size > MAX_ETAG_CACHE) {
      const oldest = this.validators.keys().next().value;
      if (oldest === undefined) break;
      this.validators.delete(oldest);
    }
  }

  private async call(
    repo: string,
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
    cooldown: CooldownScope = "shared",
  ) {
    if (this.stopped(repo)) throw Error("Paused");
    const now = Date.now();
    const until = this.backoffDb && stitchBackoffUntil(this.backoffDb, now);
    if (until) throw new Refused("Stitch 429", 429, until - now, now);
    const isGet = method === "GET" && !body;
    if (!isGet) {
      const access = this.registration?.(repo);
      if (access && (!access.writable || !path.startsWith("workspaces/" + access.workspace + "/")))
        throw new WrongProject();
    }
    const headers = stitchHeaders(this.token, { json: Boolean(body) });
    const cached = isGet ? this.validators.get(path) : undefined;
    if (cached) headers["If-None-Match"] = cached.etag;
    const res = await this.request(root + path, {
      headers,
      method,
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    apiQuotas.observe("Stitch", res);
    if (isGet && res.status === 304 && cached) {
      this.validators.delete(path);
      this.validators.set(path, cached);
      return parseJsonEnvelope(cached.body);
    }
    if (res.status === 429) {
      const receivedAt = Date.now();
      const err = new Refused(
        "Stitch 429",
        429,
        parseRetryAfterMs(res.headers.get("retry-after"), receivedAt),
        receivedAt,
      );
      if (this.backoffDb && cooldown === "shared") recordStitchLimit(this.backoffDb, err);
      throw err;
    }
    if (body && res.status >= 400 && res.status < 500 && res.status !== 408) {
      throw new Refused("Stitch " + res.status, res.status);
    }
    if (!res.ok) throw Error("Stitch " + res.status);
    const etag = isGet ? res.headers.get("etag") : null;
    if (etag) {
      const text = await res.text();
      const parsed = parseJsonEnvelope(text);
      this.rememberValidator(path, etag, text);
      return parsed;
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new StitchContractError("invalid_json", "Invalid Stitch JSON");
    }
    return parseEnvelope(parsed);
  }

  private async list(repo: string, base: string, key: keyof typeof masks, filter = "") {
    const rows: Record<string, any>[] = [];
    const query = new URLSearchParams({
      pageSize: "100",
      fields: "nextPageToken," + key + "(" + masks[key] + ")",
    });
    if (filter) query.set("filter", filter);
    for (let n = 0; n < STITCH_MAX_PAGES; n++) {
      const page = await this.call(repo, base + key + "?" + query);
      const items = records(page[key]);
      if (page.nextPageToken !== undefined && typeof page.nextPageToken !== "string") {
        throw new StitchContractError("invalid_page_token", "Invalid Stitch page token");
      }
      rows.push(...items);
      if (!page.nextPageToken) return rows;
      query.set("pageToken", page.nextPageToken);
    }
    throw new StitchContractError("incomplete_results", "Incomplete Stitch results");
  }

  async workspaces() {
    return this.list("*", "", "workspaces");
  }

  async workspaceBranch(repo: string, workspace: string, scope: "project" | "catalog" = "project") {
    if (!valid(workspace)) throw new WrongProject();
    const base = "workspaces/" + workspace;
    // A removed, paused import can only be restored from the catalog. Its
    // metadata read respects the global pause, like workspaces().
    const ws = await this.call(
      scope === "catalog" ? "*" : repo,
      base + "?fields=" + masks.workspaces,
    ).catch((error) => {
      if (repo === ownRepo) this.ownWorkspace = "";
      throw error;
    });
    if (ws.name !== base || !matches(repo, ws)) {
      if (repo === ownRepo) this.ownWorkspace = "";
      throw new WrongProject();
    }
    const branch = ws.repositories[0].config?.baseBranch;
    return typeof branch === "string" ? branch : "";
  }

  private async verify(repo: string, workspace: string, allowReadOnly = false) {
    const branch = await this.workspaceBranch(repo, workspace);
    if (branch === "develop" || allowReadOnly) return branch;
    if (repo === ownRepo) this.ownWorkspace = "";
    throw new WrongProject();
  }

  async read(repo: string): Promise<Board> {
    const access = this.registration?.(repo);
    if (access && !access.workspace) throw new WrongProject();
    const configured = this.workspace(repo);
    const imported = access?.workspace ?? (!configured && this.imported(repo));
    let workspace = configured || imported || "";
    // The orchestrator can have a Loop workspace without being a worker target.
    if (!workspace && repo === ownRepo) {
      if (this.ownWorkspace) {
        workspace = this.ownWorkspace;
      } else {
        const candidates = (await this.list(repo, "", "workspaces")).filter((w) =>
          matches(repo, w),
        );
        if (candidates.length !== 1) throw new WrongProject();
        workspace = id(candidates[0].name, "workspaces");
      }
    }
    if (!valid(workspace)) throw new WrongProject();
    const base = "workspaces/" + workspace;
    const [verifyRes, loopsRes, insightsRes, jobsRes] = await Promise.allSettled([
      this.verify(repo, workspace, !!imported),
      this.list(repo, base + "/", "goals"),
      (async () => {
        const insights = await this.list(repo, base + "/", "insights", 'state="ACTIVE"');
        const issues = new Map(insights.map((i) => [id(i.name, base + "/insights"), i]));
        // v2alpha accepts insight_ids on tasks but rejects it on assessments.
        // Page through the collection and let solution() check every linked insight.
        const options = insights.some((i) => i.state === "ACTIVE")
          ? await this.list(repo, base + "/", "assessments")
          : [];
        return { issues, options };
      })(),
      this.list(repo, base + "/", "tasks"),
    ]);
    if (verifyRes.status === "rejected") throw verifyRes.reason;
    if (!configured && repo === ownRepo) this.ownWorkspace = workspace;
    if (loopsRes.status === "rejected") throw loopsRes.reason;
    if (insightsRes.status === "rejected") throw insightsRes.reason;
    if (jobsRes.status === "rejected") throw jobsRes.reason;

    const loops = loopsRes.value;
    const { issues, options } = insightsRes.value;
    const jobs = jobsRes.value;
    const goals = loops.map((g) => goal(base, g));
    const assessments = new Map(options.map((a) => [id(a.name, base + "/assessments"), a]));
    for (const [aid, a] of assessments) {
      if (typeof a.title === "string") this.rememberAssessmentTitle(base + "/" + aid, a.title);
    }
    const extraAssessments = new Map<string, any>();
    const missingTitleIds = [
      ...new Set(
        jobs
          .filter((t) => !t.title && t.assessment)
          .map((t) => id(t.assessment, base + "/assessments"))
          .filter(
            (aid) =>
              !assessments.has(aid) && this.getAssessmentTitle(base + "/" + aid) === undefined,
          ),
      ),
    ];
    if (missingTitleIds.length) {
      await mapWithConcurrency(
        missingTitleIds,
        ASSESSMENT_TITLE_CONCURRENCY,
        async (aid) => {
          try {
            const a = await this.call(
              repo,
              base + "/assessments/" + aid + "?fields=name,title,insights",
            );
            extraAssessments.set(aid, a);
            this.rememberAssessmentTitle(
              base + "/" + aid,
              typeof a.title === "string" ? a.title : "",
            );
          } catch (err) {
            if (this.stopped(repo) || (err instanceof Refused && err.status === 429)) throw err;
          }
        },
        () => this.stopped(repo),
      );
    }
    const taken = new Set<string>();
    for (const a of assessments.values())
      if (a.taskCreated) for (const k of refs(a.insights, base + "/insights")) taken.add(k);
    const tasks = jobs.map((t) => {
      const row = task(repo, base, t);
      const a = row.assessment
        ? (assessments.get(row.assessment) ?? extraAssessments.get(row.assessment))
        : undefined;
      const fallbackTitle =
        a?.title ||
        (row.assessment ? this.getAssessmentTitle(base + "/" + row.assessment) : "") ||
        "";
      if (!t.title && fallbackTitle) row.title = fallbackTitle;
      row.insights = [...new Set([...row.insights, ...refs(a?.insights, base + "/insights")])];
      for (const k of row.insights) taken.add(k);
      const active = row.insights
        .map((k) => issues.get(k))
        .filter((i): i is Record<string, any> => i?.state === "ACTIVE");
      if (active.length) {
        row.problem = active
          .map((i) => i.title)
          .filter(Boolean)
          .join(" · ");
        if (!row.goals.length)
          row.goals = refs(
            active.flatMap((i) => i.goals ?? []),
            base + "/goals",
          );
      }
      return row;
    });
    const solutions: Solution[] = [];
    for (const a of assessments.values()) {
      const item = solution(base, a, issues, goals);
      if (item && !item.insights.some((k) => taken.has(k))) solutions.push(item);
    }
    // Stitch can publish an insight well before any assessment can be started.
    const covered = new Set([...taken, ...solutions.flatMap((s) => s.insights)]);
    const waiting: WaitingInsight[] = [];
    const activeInsights: WaitingInsight[] = [];
    const etags = new Map<string, string>();
    for (const [key, issue] of issues) {
      if (typeof issue.etag === "string" && issue.etag) etags.set(key, issue.etag);
      if (issue.state === "ACTIVE") {
        const entry = {
          id: key,
          title: issue.title || "Sugerencia de Stitch",
          goals: refs(issue.goals, base + "/goals"),
          updated: Date.parse(issue.updateTime) || 0,
        };
        activeInsights.push(entry);
        if (!covered.has(key)) waiting.push(entry);
      }
    }
    const baseBranch = verifyRes.value;
    return {
      workspace,
      goals,
      waiting,
      activeInsights,
      solutions,
      tasks,
      etags,
      ...(baseBranch && { baseBranch }),
      ...((baseBranch !== "develop" || access?.writable === false) && { readOnly: true }),
    };
  }

  async check(repo: string, board: Board, item: Solution) {
    const base = "workspaces/" + board.workspace;
    await this.verify(repo, board.workspace);
    const filter = item.insights.map((k) => 'insight_ids:"' + k + '"').join(" OR ");
    const [assessmentRes, tasksRes, ...insightRes] = await Promise.allSettled([
      this.call(repo, base + "/assessments/" + item.id + "?fields=" + masks.assessments),
      this.list(repo, base + "/", "tasks", filter),
      ...item.insights.map((k) =>
        this.call(repo, base + "/insights/" + k + "?fields=" + masks.insights),
      ),
    ]);
    const errors = new StitchLimitCollector();
    errors.addSettled([assessmentRes, tasksRes, ...insightRes]);
    errors.throwIfFailed();
    if (assessmentRes.status === "rejected") throw assessmentRes.reason;
    if (tasksRes.status === "rejected") throw tasksRes.reason;
    const issues: Record<string, any>[] = [];
    for (const res of insightRes) {
      if (res.status === "rejected") throw res.reason;
      issues.push(res.value);
    }
    const a = assessmentRes.value;
    const tasks = tasksRes.value;
    const map = new Map(issues.map((i) => [id(i.name, base + "/insights"), i]));
    if (item.insights.some((k) => board.etags?.has(k) && board.etags.get(k) !== map.get(k)?.etag))
      return false;
    if (solution(base, a, map, board.goals)?.key !== item.key) return false;
    return tasks.length === 0;
  }

  private resource(board: Board, kind: "tasks" | "insights" | "goals", key: string) {
    if (board.readOnly || !valid(board.workspace) || !valid(key)) throw new WrongProject();
    return "workspaces/" + board.workspace + "/" + kind + "/" + key;
  }

  async readGoal(repo: string, board: Board, key: string) {
    const path = this.resource(board, "goals", key);
    const g = goal(
      "workspaces/" + board.workspace,
      await this.call(repo, path + "?fields=" + masks.goals),
    );
    if (g.id !== key) throw new WrongProject();
    return g;
  }

  async generation(repo: string, board: Board, key: string): Promise<Generation | undefined> {
    const path = this.resource(board, "goals", key) + "/insightGeneration";
    try {
      const result = await this.call(repo, path);
      if (
        result.name !== path ||
        !result.executionId ||
        typeof result.executionId !== "string" ||
        (result.goalId && result.goalId !== key) ||
        !["PROCESSING", "COMPLETED", "FAILED", "CANCELLED"].includes(result.state)
      )
        throw new StitchContractError("invalid_generation", "Invalid generation");
      return { state: result.state, executionId: result.executionId };
    } catch (error) {
      if (error instanceof Error && error.message === "Stitch 404") return;
      throw error;
    }
  }

  async generate(repo: string, board: Board, key: string): Promise<string> {
    const name = this.resource(board, "goals", key);
    const result = await this.call(repo, "workspaces/" + board.workspace + "/insights/generate", {
      goals: [name],
    });
    if (typeof result.executionId !== "string" || !result.executionId)
      throw new StitchContractError("unconfirmed_generation", "Unconfirmed generation");
    return result.executionId;
  }

  async assess(repo: string, board: Board, key: string) {
    const name = this.resource(board, "insights", key);
    await this.call(repo, "workspaces/" + board.workspace + "/assessments:generate", {
      insights: [name],
      replaceExisting: false,
    });
  }

  async insight(
    repo: string,
    board: Board,
    key: string,
  ): Promise<{ state: string; etag?: string }> {
    const name = this.resource(board, "insights", key);
    const value = await this.call(repo, name + "?fields=" + masks.insights);
    if (
      id(value.name, "workspaces/" + board.workspace + "/insights") !== key ||
      !["ACTIVE", "RESOLVED", "DISMISSED"].includes(value.state)
    )
      throw new WrongProject();
    return { state: value.state, etag: value.etag };
  }

  async resolve(repo: string, board: Board, key: string, reason: string) {
    const name = this.resource(board, "insights", key);
    const value = await this.call(repo, name + ":resolve", { etag: board.etags?.get(key), reason });
    if (value.name !== name || value.state !== "RESOLVED")
      throw new StitchContractError("unconfirmed_resolution", "Unconfirmed resolution");
  }

  async readTask(repo: string, board: Board, key: string) {
    const path = this.resource(board, "tasks", key);
    const current = task(
      repo,
      "workspaces/" + board.workspace,
      await this.call(repo, path + "?fields=" + masks.tasks),
    );
    if (current.id !== key) throw new WrongProject();
    return current;
  }

  async message(repo: string, board: Board, key: string, text: string) {
    const path = this.resource(board, "tasks", key) + "/activities";
    const result = await this.call(repo, path, { userMessaged: { userMessage: text } });
    if (
      typeof result.name !== "string" ||
      !result.name.startsWith(path + "/") ||
      !valid(result.name.slice(path.length + 1)) ||
      result.state === "FAILED"
    )
      throw new StitchContractError("unconfirmed_activity", "Unconfirmed activity");
    return result.name;
  }

  async archiveTask(repo: string, board: Board, key: string) {
    const name = this.resource(board, "tasks", key);
    const result = await this.call(
      repo,
      name + "?updateMask=archived",
      { name, archived: true },
      "PATCH",
    );
    if (result.name !== name || result.archived !== true)
      throw new StitchContractError("unconfirmed_archive", "Unconfirmed archive");
  }

  async dismiss(
    repo: string,
    board: Board,
    insight: string,
    reason: string,
    cooldown: CooldownScope = "shared",
  ) {
    if (board.readOnly) throw new WrongProject();
    const etag = board.etags?.get(insight);
    if (!valid(insight) || !valid(board.workspace)) throw new WrongProject();
    const name = "workspaces/" + board.workspace + "/insights/" + insight;
    const result = await this.call(
      repo,
      name + ":dismiss",
      {
        ...(etag && { etag }),
        dismissReason: reason,
      },
      "POST",
      cooldown,
    );
    if (result.name !== name || result.state !== "DISMISSED")
      throw new StitchContractError("unconfirmed_dismissal", "Unconfirmed dismissal");
  }

  async start(repo: string, board: Board, item: Solution) {
    if (board.readOnly) throw new WrongProject();
    const base = "workspaces/" + board.workspace;
    // A resource name here returns HTTP 400. The API accepts the bare ID.
    const row = task(
      repo,
      base,
      await this.call(repo, base + "/tasks", {
        assessment: item.id,
      }),
      item.title,
    );
    if (
      row.assessment !== item.id ||
      !item.insights.every((k) => row.insights.includes(k)) ||
      !item.goals.every((k) => row.goals.includes(k))
    )
      throw new StitchContractError("unconfirmed_association", "Unconfirmed association");
    return row;
  }
}
