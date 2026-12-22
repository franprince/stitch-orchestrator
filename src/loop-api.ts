import { createHash } from "node:crypto";
import { fullName } from "./queue";
import { stitchHeaders } from "./stitch";

export const ownRepo = "stitch-orchestrator";
type Goal = { id: string; title: string };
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
};
export type WaitingInsight = Pick<LoopTask, "id" | "title" | "goals" | "updated">;
export const closed = new Set(["CLOSED", "CANCELED", "CANCELLED"]);
export const terminal = new Set(["FAILED", "COMPLETED", "REFUSED", "SKIPPED", ...closed]);
export type Board = {
  workspace: string;
  readOnly?: boolean;
  etags?: Map<string, string>;
  goals: Goal[];
  waiting?: WaitingInsight[];
  solutions: Solution[];
  tasks: LoopTask[];
};
export interface LoopAPI {
  read(repo: string): Promise<Board>;
  check(repo: string, board: Board, item: Solution): Promise<boolean>;
  start(repo: string, board: Board, item: Solution): Promise<LoopTask>;
  dismiss?(repo: string, board: Board, insight: string, reason: string): Promise<void>;
}
export class Refused extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
export class WrongProject extends Error {}

const root = "https://jules.googleapis.com/v2alpha/";
const masks = {
  goals: "name,title,objective",
  insights: "name,title,state,goals,updateTime,etag",
  assessments:
    "name,insights,title,spec(summary),taskCreated,solutionSetInfo(recommendedRank),comparisonData(axes(risk(level),scope(level))),updateTime",
  tasks: "name,title,assessment,goals,insights,state,updateTime,artifacts(pullRequest(url))",
  workspaces: "name,repositories(url,config(baseBranch))",
};
const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const valid = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(s);
// Task associations are short IDs in v2alpha. The other collections use names.
function id(value: string, prefix: string): string {
  if (valid(value)) return value;
  const short = value?.startsWith(prefix + "/") ? value.slice(prefix.length + 1) : "";
  if (!valid(short)) throw Error("Invalid Stitch reference");
  return short;
}
const refs = (values: string[] = [], prefix: string) => [
  ...new Set(values.map((v) => id(v, prefix))),
];
function matches(repo: string, ws: any) {
  const url = ws.repositories?.[0]?.url;
  return (
    ws.repositories?.length === 1 &&
    (url === fullName(repo) || url === "https://github.com/" + fullName(repo))
  );
}

function task(repo: string, base: string, t: any, fallback?: string): LoopTask {
  const names = [fullName(repo), "franprince/" + repo];
  if (repo === "nihongo-renshuu") names.push("franprince/japanese-practice");
  let pr: number | undefined;
  let ambiguousPR = false;
  for (const artifact of t.artifacts ?? []) {
    if (!artifact.pullRequest) continue;
    const m = artifact.pullRequest?.url?.match(
      /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/,
    );
    if (
      m &&
      names.includes(m[1]) &&
      Number.isSafeInteger(Number(m[2])) &&
      (!pr || pr === Number(m[2]))
    )
      pr = Number(m[2]);
    else ambiguousPR = true;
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
  const axes = a.comparisonData?.axes ?? [];
  const level = (name: string) => axes.find((axis: any) => axis[name])?.[name].level;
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
  private ownWorkspace = "";
  private assessmentTitles = new Map<string, string>();

  constructor(
    private token: string,
    private workspace: (repo: string) => string,
    private stopped: (repo: string) => boolean,
    private request: typeof fetch = fetch,
    private imported: (repo: string) => string | undefined = () => undefined,
  ) {}

  private async call(repo: string, path: string, body?: Record<string, string>) {
    if (this.stopped(repo)) throw Error("Paused");
    const res = await this.request(root + path, {
      headers: stitchHeaders(this.token),
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (body && [400, 401, 403, 404, 422, 429].includes(res.status))
      throw new Refused("Stitch " + res.status, res.status);
    if (!res.ok) throw Error("Stitch " + res.status);
    return res.json();
  }

  private async list(repo: string, base: string, key: keyof typeof masks, filter = "") {
    const rows: any[] = [];
    const query = new URLSearchParams({
      pageSize: "100",
      fields: "nextPageToken," + key + "(" + masks[key] + ")",
    });
    if (filter) query.set("filter", filter);
    for (let n = 0; n < 100; n++) {
      const page = await this.call(repo, base + key + "?" + query);
      rows.push(...(page[key] ?? []));
      if (!page.nextPageToken) return rows;
      query.set("pageToken", page.nextPageToken);
    }
    throw Error("Incomplete Stitch results");
  }

  async workspaces() {
    return this.list("*", "", "workspaces");
  }

  async workspaceBranch(repo: string, workspace: string) {
    if (!valid(workspace)) throw new WrongProject();
    const base = "workspaces/" + workspace;
    const ws = await this.call(repo, base + "?fields=" + masks.workspaces).catch((error) => {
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
    if ((await this.workspaceBranch(repo, workspace)) === "develop") return true;
    if (allowReadOnly) return false;
    if (repo === ownRepo) this.ownWorkspace = "";
    throw new WrongProject();
  }

  async read(repo: string): Promise<Board> {
    const configured = this.workspace(repo);
    const imported = !configured && this.imported(repo);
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
    const goals = loops.map((g) => ({
      id: id(g.name, base + "/goals"),
      title: g.title || g.objective,
    }));
    const assessments = new Map(options.map((a) => [id(a.name, base + "/assessments"), a]));
    for (const [aid, a] of assessments) {
      if (typeof a.title === "string") this.assessmentTitles.set(base + "/" + aid, a.title);
    }
    const extraAssessments = new Map<string, any>();
    const missingTitleIds = [
      ...new Set(
        jobs
          .filter((t) => !t.title && t.assessment)
          .map((t) => id(t.assessment, base + "/assessments"))
          .filter((aid) => !assessments.has(aid) && !this.assessmentTitles.has(base + "/" + aid)),
      ),
    ];
    if (missingTitleIds.length) {
      await Promise.all(
        missingTitleIds.map(async (aid) => {
          try {
            const a = await this.call(
              repo,
              base + "/assessments/" + aid + "?fields=name,title,insights",
            );
            extraAssessments.set(aid, a);
            this.assessmentTitles.set(base + "/" + aid, a.title || "");
          } catch (err) {
            if (this.stopped(repo)) throw err;
          }
        }),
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
        a?.title || (row.assessment ? this.assessmentTitles.get(base + "/" + row.assessment) : "");
      if (!t.title && fallbackTitle) row.title = fallbackTitle;
      row.insights = [...new Set([...row.insights, ...refs(a?.insights, base + "/insights")])];
      for (const k of row.insights) taken.add(k);
      const active = row.insights.map((k) => issues.get(k)).filter((i) => i?.state === "ACTIVE");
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
    const etags = new Map<string, string>();
    for (const [key, issue] of issues) {
      if (typeof issue.etag === "string" && issue.etag) etags.set(key, issue.etag);
      if (issue.state === "ACTIVE" && !covered.has(key)) {
        waiting.push({
          id: key,
          title: issue.title || "Sugerencia de Stitch",
          goals: refs(issue.goals, base + "/goals"),
          updated: Date.parse(issue.updateTime) || 0,
        });
      }
    }
    return {
      workspace,
      goals,
      waiting,
      solutions,
      tasks,
      etags,
      ...(!verifyRes.value && { readOnly: true }),
    };
  }

  async check(repo: string, board: Board, item: Solution) {
    const base = "workspaces/" + board.workspace;
    await this.verify(repo, board.workspace);
    const [a, ...issues] = await Promise.all([
      this.call(repo, base + "/assessments/" + item.id + "?fields=" + masks.assessments),
      ...item.insights.map((k) =>
        this.call(repo, base + "/insights/" + k + "?fields=" + masks.insights),
      ),
    ]);
    const map = new Map(issues.map((i) => [id(i.name, base + "/insights"), i]));
    if (item.insights.some((k) => board.etags?.has(k) && board.etags.get(k) !== map.get(k)?.etag))
      return false;
    if (solution(base, a, map, board.goals)?.key !== item.key) return false;
    const filter = item.insights.map((k) => 'insight_ids:"' + k + '"').join(" OR ");
    return (await this.list(repo, base + "/", "tasks", filter)).length === 0;
  }

  async dismiss(repo: string, board: Board, insight: string, reason: string) {
    if (board.readOnly) throw new WrongProject();
    const etag = board.etags?.get(insight);
    if (!valid(insight) || !valid(board.workspace)) throw new WrongProject();
    const name = "workspaces/" + board.workspace + "/insights/" + insight;
    const result = await this.call(repo, name + ":dismiss", {
      ...(etag && { etag }),
      dismissReason: reason,
    });
    if (result.name !== name || result.state !== "DISMISSED") throw Error("Unconfirmed dismissal");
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
      throw Error("Unconfirmed association");
    return row;
  }
}
