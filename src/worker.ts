import { quota, ReviewControls } from "./quota";
import {
  ReviewRequests,
  reviewTarget,
  type ReviewRequest,
} from "./review-requests";
import { maxBatchFiles, maxBatchLines, maxBatchSize } from "./batch-limits";
import {
  checks,
  actionsGate,
  changedSinceFailure,
  repairRequest,
  sourceCI,
  type SourceFailure,
} from "./ci";
import { blockedReview, classifyPR, rejectionLabel } from "./review-report";
import { proveTest } from "./equivalence";
import { verifyTest, type TestProof } from "./recovery";
import {
  backendPath,
  inspectionOnly,
  classifyReview,
  reviewCredentials,
} from "./review-model";
import { Queue, fullName as name, targets, type Repo, collect } from "./queue";
import { github, type API } from "./github";
import { randomBytes } from "node:crypto";
import { correctedSource, fromGitHub, type Patch } from "./review-patch";
import {
  reviewMode,
  reviewPR,
  type PrimaryReview,
  type ReviewCall,
} from "./primary-review";
import { runCLI } from "./review-cli";
import {
  advanceCloud,
  reviewsUnchanged,
  type CloudState,
  type CloudBatch,
} from "./cloud-review";

import {
  eligible,
  reviewable,
  allowed,
  inspectSource,
  changesRequested,
  type Item,
} from "./candidate";
import {
  held,
  integrationReady,
  resolveBatch,
  recoveryState,
  recheckExisting,
  sourceCIWaiting,
  unchangedOpusBlock,
  type Resolution,
} from "./auto-recovery";
export { allowed, eligible } from "./candidate";
export type Batch = {
  id: string;
  repo: Repo;
  base_sha: string;
  items: Item[];
  review?: ReturnType<typeof classifyReview>;
  primaryReviews?: PrimaryReview[];
  cloud?: CloudState;
  reviewFix?: boolean;
  reviewVerdict?: "ok" | "blocked";
  sourceFailures?: SourceFailure[];
  attempt: number;
  started: number;
  state: string;
  session?: string;
  pr?: number;
  head?: string;
  previous_pr?: number;
  message?: string;
  proof?: TestProof;
  recoveredFrom?: string;
  isolatedFrom?: string;
  manual?: boolean;
  recovery?: Resolution[];
  recoveryChecked?: number;
};
type Plan = Pick<
  Batch,
  | "repo"
  | "base_sha"
  | "items"
  | "sourceFailures"
  | "proof"
  | "recoveredFrom"
  | "isolatedFrom"
  | "manual"
>;
const active = ["awaiting", "checking", "merging", "closing"];
const activeSql = "'awaiting','checking','merging','closing'";
const pendingSql = "'retryQueued','requeued'";
const activePendingSql = `${activeSql},${pendingSql}`;
const heldSql = "'hold','recovering','waiting'";
const branch = (b: Batch) => "claude/stitch-" + b.id;
export function resultError(b: Batch, c: any, verifiedPath?: string) {
  if (
    b.items.some((i) => i.paths.some(backendPath)) &&
    b.review?.model !== "opus"
  )
    return "El backend requiere revisión con Opus.";
  const paths = new Set(b.items.flatMap((i) => i.paths));
  const lines = c.commit.message.split("\n");
  if (
    b.session &&
    !lines.includes(
      "Claude-Session: https://claude.ai/code/" +
        b.session.replace(/^cse_/, "session_"),
    )
  )
    return "La sesión de Claude no coincide.";
  if (c.parents?.length !== 1 || c.parents[0].sha !== b.base_sha)
    return "El commit no parte de la base esperada.";
  if (lines[0] === "Stitch-Result: " + b.id + " blocked") return blockedReview;
  if (lines[0] !== "Stitch-Result: " + b.id + " ok")
    return "El identificador o el resultado del lote no coincide.";
  if (!c.files?.length) return "El resultado no incluye cambios.";
  for (const f of c.files) {
    if (
      !paths.delete(f.filename) ||
      !reviewable(f.filename, b.repo) ||
      f.previous_filename
    )
      return "Archivo inesperado o renombrado en el resultado.";
    if (typeof f.patch !== "string")
      return "Parche incompleto en " + f.filename;
  }
  if (verifiedPath) paths.delete(verifiedPath);
  if (paths.size) return "Faltan archivos del lote · " + [...paths].join(", ");
  if (!(c.stats?.total <= maxBatchLines))
    return `Tamaño del cambio inválido o superior a ${maxBatchLines} líneas.`;
}
export function validResult(b: Batch, c: any) {
  return !resultError(b, c);
}
export function status(repo: Repo, runs: any[]) {
  const required = checks[repo];
  if (!required.length) return "hold";
  if (
    runs.some((x) =>
      ["failure", "timed_out", "action_required", "startup_failure"].includes(
        x.conclusion,
      ),
    )
  )
    return "failed";
  if (
    runs.some(
      (x) =>
        x.status !== "completed" ||
        !["success", "skipped", "neutral"].includes(x.conclusion),
    )
  )
    return "waiting";
  return required.every((key) =>
    runs.some(
      (x) =>
        x.app?.id === 15368 && x.name === key && x.conclusion === "success",
    ),
  )
    ? "green"
    : "waiting";
}
export class Worker {
  readonly controls: ReviewControls;
  readonly requests: ReviewRequests;
  budget(repos: Repo[]) {
    const now = Date.now();
    return quota(
      this.quotaInputs(now - 86_400_000, repos),
      repos,
      now,
      this.controls.read(),
      this.controls.stops(),
    );
  }
  constructor(
    public q: Queue,
    public client: (r: Repo) => API = github,
    public request: typeof fetch = fetch,
    private env: Record<string, string | undefined> = process.env,
    private cli: ReviewCall = runCLI,
  ) {
    this.controls = new ReviewControls(q.db);
    this.requests = new ReviewRequests(q.db);
    this.client = (r) => this.controls.guard(r, client(r));
    q.db.exec(`
      CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_batches_repo_state
        ON batches(json_extract(data, '$.repo'), json_extract(data, '$.state'));
      CREATE INDEX IF NOT EXISTS idx_batches_started
        ON batches(json_extract(data, '$.started'), json_extract(data, '$.repo'));
      CREATE INDEX IF NOT EXISTS idx_batches_repo_started
        ON batches(json_extract(data, '$.repo'), json_extract(data, '$.started') DESC);
      CREATE INDEX IF NOT EXISTS idx_batches_active_pending
        ON batches(json_extract(data, '$.state'), json_extract(data, '$.repo'))
        WHERE json_extract(data, '$.state') IN (${activePendingSql});
    `);
  }
  all() {
    return this.q.db
      .query<{ data: string }, []>(
        "SELECT data FROM batches ORDER BY rowid DESC",
      )
      .all()
      .map((x) => JSON.parse(x.data) as Batch);
  }
  listForRepos(repos: Repo[]) {
    const unique = [...new Set(repos)];
    if (!unique.length) return [];
    const qs = unique.map(() => "?").join(",");
    return this.q.db
      .query<{ data: string }, string[]>(
        `SELECT data FROM batches WHERE json_extract(data, '$.repo') IN (${qs}) ORDER BY rowid DESC`,
      )
      .all(...unique)
      .map((x) => JSON.parse(x.data) as Batch);
  }
  findActive() {
    return this.q.db
      .query<{ data: string }, []>(
        `SELECT data FROM batches INDEXED BY idx_batches_active_pending
         WHERE json_extract(data, '$.state') IN (${activePendingSql})
           AND json_extract(data, '$.state') IN (${activeSql})
         ORDER BY rowid DESC`,
      )
      .all()
      .map((x) => JSON.parse(x.data) as Batch);
  }
  findById(id: string) {
    const row = this.q.db
      .query<{ data: string }, [string]>(
        "SELECT data FROM batches WHERE id = ?",
      )
      .get(id);
    return row ? (JSON.parse(row.data) as Batch) : undefined;
  }
  findByPR(repo: Repo, pr: number) {
    const row = this.q.db
      .query<{ data: string }, [string, number]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND json_extract(data, '$.pr') = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(repo, pr);
    return row ? (JSON.parse(row.data) as Batch) : undefined;
  }
  findPending(repo: Repo) {
    const row = this.q.db
      .query<{ data: string }, [string]>(
        `SELECT data FROM batches INDEXED BY idx_batches_active_pending
         WHERE json_extract(data, '$.state') IN (${activePendingSql})
           AND json_extract(data, '$.state') IN (${pendingSql})
           AND json_extract(data, '$.repo') = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(repo);
    return row ? (JSON.parse(row.data) as Batch) : undefined;
  }
  supersededPRs(repo: Repo) {
    const rows = this.q.db
      .query<{ pr: number }, [string]>(
        `SELECT json_extract(data, '$.pr') AS pr FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND json_extract(data, '$.state') = 'superseded'
           AND json_extract(data, '$.pr') IS NOT NULL`,
      )
      .all(repo);
    return new Set(rows.map((x) => x.pr));
  }
  quotaInputs(windowStart: number, repos?: Repo[]) {
    const recent = this.q.db
      .query<{ repo: Repo; started: number }, [number]>(
        `SELECT json_extract(data, '$.repo') AS repo, json_extract(data, '$.started') AS started
         FROM batches
         WHERE json_extract(data, '$.started') > ?`,
      )
      .all(windowStart);
    const seen = new Set(recent.map((x) => x.repo));
    if (repos) {
      const latest = this.q.db.prepare<{ started: number | null }, [string]>(
        `SELECT json_extract(data, '$.started') AS started
         FROM batches
         WHERE json_extract(data, '$.repo') = ?
         ORDER BY json_extract(data, '$.started') DESC
         LIMIT 1`,
      );
      for (const r of new Set(repos)) {
        if (seen.has(r)) continue;
        const row = latest.get(r);
        if (row && typeof row.started === "number" && row.started <= windowStart)
          recent.push({ repo: r, started: row.started });
      }
    } else {
      const older = this.q.db
        .query<{ repo: Repo; started: number | null }, []>(
          `SELECT json_extract(data, '$.repo') AS repo, MAX(json_extract(data, '$.started')) AS started
           FROM batches
           GROUP BY json_extract(data, '$.repo')`,
        )
        .all();
      for (const row of older) {
        if (
          !seen.has(row.repo) &&
          typeof row.started === "number" &&
          row.started <= windowStart
        )
          recent.push({ repo: row.repo, started: row.started });
      }
    }
    return recent;
  }
  findHeld(repos: Repo[]) {
    const unique = [...new Set(repos)];
    if (!unique.length) return [];
    const qs = unique.map(() => "?").join(",");
    return this.q.db
      .query<{ data: string }, string[]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') IN (${qs})
           AND json_extract(data, '$.state') IN (${heldSql})
         ORDER BY rowid DESC`,
      )
      .all(...unique)
      .map((x) => JSON.parse(x.data) as Batch);
  }
  findRecovering(repo: Repo) {
    return this.q.db
      .query<{ data: string }, [string]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND json_extract(data, '$.state') = 'recovering'
         ORDER BY rowid DESC`,
      )
      .all(repo)
      .map((x) => JSON.parse(x.data) as Batch);
  }
  findWaiting(repos: Repo[]) {
    const unique = [...new Set(repos)];
    if (!unique.length) return [];
    const qs = unique.map(() => "?").join(",");
    return this.q.db
      .query<{ data: string }, string[]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') IN (${qs})
           AND json_extract(data, '$.state') = 'waiting'
         ORDER BY rowid DESC`,
      )
      .all(...unique)
      .map((x) => JSON.parse(x.data) as Batch);
  }
  findPendingFeedback(repos: Repo[]) {
    const unique = [...new Set(repos)];
    if (!unique.length) return [];
    this.q.db.exec(
      "CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY,state TEXT)",
    );
    const qs = unique.map(() => "?").join(",");
    return this.q.db
      .query<{ data: string }, string[]>(
        `SELECT b.data FROM batches b
         WHERE json_extract(b.data, '$.repo') IN (${qs})
           AND json_extract(b.data, '$.state') = 'done'
           AND json_extract(b.data, '$.pr') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.id = b.id)
         ORDER BY b.rowid DESC`,
      )
      .all(...unique)
      .map((x) => JSON.parse(x.data) as Batch);
  }
  private hasNewerBatchForPRs(b: Batch) {
    const prs = new Set(b.items.map((i) => i.pr));
    if (!prs.size) return false;
    const rows = this.q.db
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND rowid > (SELECT rowid FROM batches WHERE id = ?)
         ORDER BY rowid DESC`,
      )
      .all(b.repo, b.id);
    return rows.some((row) => {
      const other = JSON.parse(row.data) as Batch;
      return other.items.some((i) => prs.has(i.pr));
    });
  }
  private hasIsolatedRevision(repo: Repo, pr: number, sha: string) {
    return this.q.db
      .query<{ data: string }, [string]>(
        `SELECT data FROM batches
         WHERE json_extract(data, '$.repo') = ?
           AND json_extract(data, '$.isolatedFrom') IS NOT NULL`,
      )
      .all(repo)
      .some((row) => {
        const x = JSON.parse(row.data) as Batch;
        return x.items.some((i) => i.pr === pr && i.head_sha === sha);
      });
  }
  save(b: Batch, state: string, msg = "") {
    if (b.state === "waiting" && state !== "waiting") {
      delete b.recovery;
      delete b.recoveryChecked;
    }
    b.state = state;
    b.message = msg;
    this.q.db.transaction(() => {
      this.q.db.run(
        "INSERT INTO batches VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        [b.id, JSON.stringify(b)],
      );
      for (const i of b.items)
        this.q.db.run(
          "UPDATE jobs SET state=?,session=? WHERE repo=? AND num=? AND sha=?",
          [state, b.session || null, b.repo, i.pr, i.head_sha],
        );
    })();
    console.log(b.repo, b.id, state, b.pr || "", msg);
  }
  // Only update the historical record. Saving old job states here would
  // overwrite a sibling's newer session, particularly after a restart.
  private recordRecovery(b: Batch, rows: Resolution[]) {
    const original = JSON.stringify(b);
    const state = recoveryState(rows);
    const next = { ...b, state, recovery: rows, recoveryChecked: Date.now() };
    const result = this.q.db.run(
      "UPDATE batches SET data=? WHERE id=? AND data=?",
      [JSON.stringify(next), b.id, original],
    );
    if (!result.changes) throw Error("Recovery already claimed");
    if (JSON.stringify(b.recovery) !== JSON.stringify(rows))
      console.log(
        "Recovery",
        b.repo,
        b.id,
        state,
        rows
          .map(
            (i) =>
              "#" +
              i.pr +
              " " +
              i.status +
              (i.sha ? " " + i.sha.slice(0, 7) : ""),
          )
          .join(", "),
      );
  }

  private async reconcileHolds(enabled: Repo[]) {
    const holds = this.findHeld(enabled);
    const repoHistory = new Map<Repo, Batch[]>();
    const historyFor = (repo: Repo) => {
      let rows = repoHistory.get(repo);
      if (!rows) {
        rows = this.listForRepos([repo]);
        repoHistory.set(repo, rows);
      }
      return rows;
    };
    for (const b of holds) {
      if (!b.items.length || this.controls.stopped(b.repo)) continue;
      if (b.recoveryChecked && Date.now() - b.recoveryChecked < 5 * 60000)
        continue;
      try {
        const history = historyFor(b.repo);
        if (recheckExisting(b)) {
          // A historical check must never write over a later attempt.
          const idx = history.findIndex((x) => x.id === b.id);
          const newer = idx >= 0 ? history.slice(0, idx) : [];
          if (
            newer.some(
              (x) =>
                x.repo === b.repo &&
                x.items.some((i) => b.items.some((j) => i.pr === j.pr)),
            )
          ) {
            const rows = await resolveBatch(this.client(b.repo), b, history);
            if (!this.controls.stopped(b.repo)) this.recordRecovery(b, rows);
            continue;
          }
          // Wait on the original candidate, with a fresh check before any merge.
          // Do not manufacture another PR to get past a missing check or review.
          if (b.state !== "waiting") {
            this.recordRecovery(
              b,
              b.items.map((i) => ({
                pr: i.pr,
                status: "waiting",
                reason: b.pr
                  ? "Se volverán a comprobar los controles del PR de integración."
                  : "Se espera el resultado de la sesión original.",
              })),
            );
          }
          continue;
        }
        const rows = await resolveBatch(this.client(b.repo), b, history);
        if (!this.controls.stopped(b.repo)) this.recordRecovery(b, rows);
      } catch (error) {
        console.warn(
          "Recovery pending",
          b.repo,
          b.id,
          error instanceof Error ? error.message : "read error",
        );
      }
    }
  }

  private async openPRs(r: Repo, api: API, ignore?: number) {
    const replaced = this.supersededPRs(r);
    let integrating = false;
    const rows = await collect(r, async (n) => {
      const page = await api(
        "pulls?state=open&base=develop&per_page=100&page=" + n,
      );
      if (
        page.some(
          (p: any) =>
            p.head.ref.startsWith("claude/stitch-") &&
            p.number !== ignore &&
            !replaced.has(p.number),
        )
      )
        integrating = true;
      return page;
    });
    return { rows, integrating };
  }
  private offset = new Map<Repo, number>();
  async plan(r: Repo) {
    const api = this.client(r),
      items: Item[] = [];
    const { rows, integrating } = await this.openPRs(r, api);
    this.q.replace(r, rows);
    if (integrating) return;
    // A new SHA normally creates a queued job. Keep it out of ordinary
    // batches while its prior batch is being recovered or awaiting a guard.
    const reserved = new Set(
      this.findHeld([r]).flatMap((b) =>
        b.items
          .filter(
            (i) =>
              !b.recovery?.some(
                (x) =>
                  x.pr === i.pr && ["skipped", "sent"].includes(x.status),
              ),
          )
          .map((i) => i.pr),
      ),
    );
    const jobs = this.q
      .list()
      .filter(
        (j) =>
          j.repo === r &&
          j.state === "queued" &&
          !j.draft &&
          !reserved.has(j.num),
      );
    const { batchSize } = this.controls.read();
    const seen = new Set<string>();
    let lines = 0;
    // A run of ineligible early PRs must not starve the rest of a large backlog.
    const start = (this.offset.get(r) ?? 0) % Math.max(jobs.length, 1);
    const end = start + maxBatchSize;
    this.offset.set(r, end < jobs.length ? end : 0);
    for (const j of jobs.slice(start, end)) {
      const { item } = await inspectSource(api, r, j.num, j.sha);
      if (!item) continue;
      const branch = rows.find((p) => p.number === j.num)!.head.ref;
      const failure = await sourceCI(api, r, item, branch);
      if (failure === "waiting") continue;
      // A failing PR has its own repair session. Its siblings stay queued.
      if (failure)
        return {
          repo: r,
          base_sha: (await api("branches/develop")).commit.sha,
          items: [item],
          sourceFailures: [failure],
        };
      if (
        lines + item.lines > maxBatchLines ||
        seen.size + item.paths.length > maxBatchFiles ||
        item.paths.some((path) => seen.has(path))
      )
        continue;
      const individual = inspectionOnly(item);
      if (individual && items.length) continue;
      item.paths.forEach((path) => seen.add(path));
      lines += item.lines;
      items.push(item);
      if (items.length >= batchSize || individual) break;
    }
    if (
      !items.length ||
      (items.length === 1 &&
        Date.now() -
          Date.parse(rows.find((p) => p.number === items[0].pr)!.created_at) <
          3600000)
    )
      return;
    this.offset.set(r, 0);
    return {
      repo: r,
      base_sha: (await api("branches/develop")).commit.sha,
      items,
    };
  }
  private async individualPlan(
    request: ReviewRequest,
    parent: Batch | undefined,
    manual: boolean,
  ) {
    const { repo, num, sha } = request;
    const api = this.client(repo);
    const reject = (message: string) => {
      if (manual) this.requests.reject(request, message);
    };
    if (parent && !(await integrationReady(api, parent)))
      return reject("La integración original no se puede reemplazar.");
    const { rows, integrating } = await this.openPRs(repo, api, parent?.pr);
    this.q.replace(repo, rows);
    if (integrating) return;
    const stale = "El PR cambió o ya no está disponible para develop.";
    if (!rows.some((p) => p.number === num && p.head.sha === sha && !p.draft))
      return reject(stale);
    const source = await inspectSource(api, repo, num, sha);
    if ("reason" in source) return reject(source.reason);
    const { item } = source;
    if (parent && inspectionOnly(item))
      return reject("Este cambio requiere inspección manual.");
    if (await changesRequested(api, num))
      return reject("GitHub registra cambios solicitados.");
    const base_sha = (await api("branches/develop")).commit.sha;
    // The recovery may have been queued before a restart or a base change.
    if (parent && !manual) {
      const blocked = await unchangedOpusBlock(api, parent, sha, base_sha);
      if (blocked) return this.recordRecovery(parent, [blocked]);
    }
    const latest = await api("pulls/" + num);
    if (!eligible(latest, repo, sha)) return reject(stale);
    if (manual && latest.labels?.some(rejectionLabel))
      return reject("GitHub registra una etiqueta de rechazo.");
    if (latest.mergeable === false || latest.mergeable_state === "dirty")
      item.conflict = true;
    const failure = await sourceCI(api, repo, item, latest.head.ref);
    if (failure === "waiting") return;
    return {
      repo,
      base_sha,
      items: [item],
      isolatedFrom: parent?.id,
      manual,
      sourceFailures: failure ? [failure] : undefined,
    };
  }

  private async nextPlan(r: Repo): Promise<Plan | undefined> {
    const requests = this.requests.pending(r);
    if (requests.length) {
      const history = this.listForRepos([r]);
      for (const request of requests) {
        const target = reviewTarget(history, request);
        if (!target) {
          this.requests.reject(
            request,
            "El PR ya no admite una nueva revisión.",
          );
          continue;
        }
        // Reconciliation records all siblings before we link a new attempt.
        if (target.parent && !target.parent.recovery) continue;
        const plan = await this.individualPlan(request, target.parent, true);
        if (plan) return plan;
      }
    }
    // An integration blocking a manual request may itself need recovery.
    // Prefer the unaffected sibling of a mixed batch, then the oldest recovery.
    const queue = this.findRecovering(r)
      .flatMap((b) =>
        (b.recovery ?? [])
          .filter((row) => row.status === "queued")
          .map((row) => ({
            b,
            row,
            changed: b.items.find((i) => i.pr === row.pr)?.head_sha !== row.sha,
          })),
      )
      .sort(
        (a, b) =>
          Number(a.changed) - Number(b.changed) || a.b.started - b.b.started,
      );
    for (const { b, row } of queue) {
      if (!row.sha || requests.some((x) => x.num === row.pr)) continue;
      const plan = await this.individualPlan(
        { repo: r, num: row.pr, sha: row.sha },
        b,
        false,
      );
      if (plan) return plan;
    }
    if (!requests.length) return this.plan(r);
  }

  // Called inside the same write transaction that reserves the session.
  private claimIndividual(b: Batch, request?: ReviewRequest) {
    if (
      b.items.length !== 1 ||
      this.findActive().some((x) => !this.controls.stopped(x.repo))
    )
      throw Error("Review already claimed");

    if (request) {
      const target = reviewTarget(this.listForRepos([b.repo]), request);
      if (!target || target.parent?.id !== b.isolatedFrom)
        throw Error("Review target changed");
      this.requests.claim(request);
    }
    if (!b.isolatedFrom) return;

    const parent = this.findById(b.isolatedFrom);
    const item = b.items[0];
    const row = parent?.recovery?.find((x) => x.pr === item.pr);
    if (!parent || parent.repo !== b.repo || !row)
      throw Error("Recovery already claimed");
    if (!request) {
      const repeated = this.hasIsolatedRevision(
        b.repo,
        item.pr,
        item.head_sha,
      );
      if (
        parent.state !== "recovering" ||
        row.status !== "queued" ||
        row.sha !== item.head_sha ||
        repeated
      )
        throw Error("Recovery already claimed");
    }
    this.recordRecovery(
      parent,
      parent.recovery!.map((x) =>
        x === row
          ? {
              ...x,
              sha: item.head_sha,
              status: "sent",
              next: b.id,
              reason: "Revisión individual iniciada.",
            }
          : x,
      ),
    );
  }

  // Primary decisions apply to individual immutable PRs. A positive review is
  // never a substitute for the integrator's correlated commit or the CI gate.
  private async reviewSources(b: Batch, fix?: { sha: string; files: Patch[] }) {
    const api = this.client(b.repo);
    const reviews = b.primaryReviews!;
    // A second poll may have resumed the same persisted request. Only the
    // holder of the current snapshot can reserve the next external action.
    const superseded = Symbol();
    let snapshot = JSON.stringify(b);
    const checkpoint = (state: string, message = "") => {
      if (!b.cloud) return this.save(b, state, message);
      this.q.db
        .transaction(() => {
          const row = this.q.db
            .query<{ data: string }, [string]>(
              "SELECT data FROM batches WHERE id=?",
            )
            .get(b.id);
          if (row?.data !== snapshot) throw superseded;
          this.save(b, state, message);
          snapshot = JSON.stringify(b);
        })
        .immediate();
    };
    const stopped = () =>
      this.controls.stopped(b.repo) || this.controls.read().paused;
    try {
      if (b.cloud) {
        if (stopped()) return false;
        if (this.controls.elapsed(b.repo, b.started) > 3600000) {
          checkpoint(
            "hold",
            "Sin veredicto remoto verificable después de una hora. Revisar manualmente.",
          );
          return false;
        }
        const beforeSend = async () => {
          const inputs = await this.inputs(b, api);
          if (
            reviewMode(b.repo, this.env) !== "github" ||
            inputs === "stale" ||
            stopped()
          )
            throw Error("Revisión interrumpida");
          if (inputs === "waiting") throw superseded;
          if (this.needsFix(b, inputs)) {
            this.queueSourceFix(b, checkpoint);
            throw superseded;
          }
        };
        await beforeSend();
        if (
          !(await advanceCloud(b as CloudBatch, {
            api,
            request: this.request,
            env: this.env,
            beforeSend,
            save: () => checkpoint("awaiting"),
          }))
        )
          return false;
      } else {
        for (const item of b.items) {
          const previous = reviews.find((r) => r.pr === item.pr);
          if (previous) {
            if (previous.head_sha !== fix?.sha) throw Error("Changed repair");
            continue;
          }
          const source = fix
            ? correctedSource(b.repo, b.base_sha, item, fix)
            : await fromGitHub(api, b.repo, b.base_sha, item);
          const review = await reviewPR(
            source,
            (model, input) => {
              if (stopped()) throw Error("paused");
              return this.cli(model, input);
            },
            fix ? 2 : b.attempt,
          );
          reviews.push(review);
          this.save(b, "awaiting");
        }
      }
      const blocked = reviews.filter((r) => r.verdict === "blocked");
      if (blocked.length) {
        b.reviewVerdict = "blocked";
        checkpoint(
          "hold",
          "Opus confirmó el bloqueo de " +
            blocked.map((r) => "#" + r.pr).join(", ") +
            ".",
        );
        return false;
      }
      if (reviews.some((r) => r.verdict !== "ok")) {
        checkpoint("hold", "Revisión pendiente de comprobación manual.");
        return false;
      }
      if (!(await reviewsUnchanged(b, api))) throw Error("Cambió la revisión");
      const inputs = await this.inputs(b, api);
      if (inputs === "stale") {
        checkpoint("hold", "Inputs changed");
        return false;
      }
      if (inputs === "waiting" && (fix || b.cloud)) {
        if (fix) checkpoint("hold", sourceCIWaiting);
        return false;
      }
      if (inputs !== "waiting" && this.needsFix(b, inputs)) {
        this.queueSourceFix(b, checkpoint);
        return false;
      }
      if (stopped()) throw Error("paused");
      if (b.cloud) {
        b.cloud.phase = fix ? "integration" : "sending";
        checkpoint("awaiting");
      }
      return true;
    } catch (error) {
      if (error === superseded) return false;
      // Don't leak CLI output, tokens, or patch contents to logs/dashboard.
      checkpoint(
        "hold",
        stopped()
          ? "Revisión interrumpida por una pausa."
          : b.cloud
            ? "No se pudo verificar la revisión remota. Revisar manualmente."
            : "No se pudo verificar el diff o la revisión por CLI. Requiere inspección.",
      );
      return false;
    }
  }

  async launch(plan: Plan, previous_pr?: number) {
    if (this.controls.stopped(plan.repo)) return;
    const b: Batch = {
      ...plan,
      items: plan.items.map((item) => ({
        ...item,
        classification: classifyPR(item),
      })),
      attempt: previous_pr ? 2 : 1,
      previous_pr,
      id: randomBytes(16).toString("hex"),
      started: Date.now(),
      state: "awaiting",
    };
    b.review = classifyReview(b.items, b.attempt);
    const fix = b.sourceFailures?.length || previous_pr;
    if (b.sourceFailures?.length) {
      b.review.model = "opus";
      b.review.reasons.push("source-ci-failure");
    }
    if (b.isolatedFrom) {
      b.review.model = "opus";
      b.review.reasons.push("isolated-recovery");
    }
    const request =
      b.manual && !previous_pr && !b.recoveredFrom
        ? { repo: b.repo, num: b.items[0].pr, sha: b.items[0].head_sha }
        : undefined;
    const mode = reviewMode(b.repo, this.env);
    try {
      reviewCredentials(b.repo, b.review.model, this.env);
    } catch (error) {
      if (request)
        this.requests.reject(request, "Falta configurar la rutina de Claude.");
      throw error;
    }
    if (mode !== "routine" && !b.items.some(inspectionOnly)) {
      if (fix) b.reviewFix = true;
      if (!fix || mode === "github") b.primaryReviews = [];
      if (mode === "github")
        b.cloud = { phase: fix ? "sending" : "review", jobs: [] };
    }
    console.log(
      b.primaryReviews ? mode + " review · integration routine" : "Review",
      b.repo,
      b.id,
      b.review.model,
      b.review.lines,
      b.review.files,
      b.review.reasons.join(",") || "standard",
    );
    this.q.db
      .transaction(() => {
        if ((request || b.isolatedFrom) && !previous_pr && !b.recoveredFrom)
          this.claimIndividual(b, request);
        if (b.recoveredFrom && !previous_pr) {
          const prior = this.findById(b.recoveredFrom);
          const repair = prior?.state === "retryQueued" && !prior.pr;
          if (!prior || (!repair && prior.state !== "requeued"))
            throw Error("Recovery already claimed");
          this.save(
            prior,
            "superseded",
            repair
              ? "Falló el CI de origen. Corrección en el lote " +
                  b.id.slice(0, 7) +
                  "."
              : "Test equivalente verificado. Nuevo lote " +
                  b.id.slice(0, 7) +
                  " sobre develop actualizado.",
          );
        }
        this.save(b, "awaiting");
      })
      .immediate();
    await this.continueReview(b);
  }

  private async continueReview(b: Batch) {
    if (!b.reviewFix && b.primaryReviews && !(await this.reviewSources(b)))
      return;
    const { id, token } = reviewCredentials(b.repo, b.review!.model, this.env);
    const text = JSON.stringify({
      mode: "batch",
      repository: name(b.repo),
      base: "develop",
      base_sha: b.base_sha,
      id: b.id,
      items: b.items.map(({ pr, head_sha }) => ({ pr, head_sha })),
      attempt: b.attempt,
      previous_pr: b.previous_pr,
      ci_fix: repairRequest(b.repo, b.sourceFailures, b.previous_pr),
      ...(b.primaryReviews && !b.reviewFix
        ? {
            primary_review: b.primaryReviews.map((r) => ({
              pr: r.pr,
              reviewer: r.reviewer,
              validated_by_opus: !!r.validation,
              verdict: r.verdict,
            })),
            integration:
              "Revisión primaria completada. Preparar el commit de integración con las verificaciones habituales. Mantener el protocolo de resultado y bloquear si la integración no es segura.",
          }
        : {}),
      ...(b.isolatedFrom || b.manual
        ? {
            recovery:
              "Revisar este PR por separado sobre el base_sha indicado. Resolver conflictos dentro de los archivos del PR. No agregar archivos ni reutilizar resultados anteriores. Si no es posible, devolver blocked.",
          }
        : {}),
    });
    const res = await this.request(
      "https://api.anthropic.com/v1/claude_code/routines/" + id + "/fire",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "experimental-cc-routine-2026-04-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text }),
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      },
    );
    if (!res.ok) throw Error("Claude HTTP " + res.status);
    const session = (await res.json()).claude_code_session_id;
    if (typeof session === "string" && /^(cse|session)_[\w-]+$/.test(session)) {
      b.session = session;
      if (b.cloud) b.cloud.phase = b.reviewFix ? "review" : "integration";
      this.save(b, "awaiting");
    } else if (b.cloud) {
      this.save(b, "hold", "Claude no confirmó el ID de sesión.");
    }
  }
  async fresh(b: Batch, api: API) {
    return (await this.inputs(b, api, false)) !== "stale";
  }
  private async inputs(
    b: Batch,
    api: API,
    checkCI = true,
  ): Promise<"stale" | "waiting" | SourceFailure[]> {
    if ((await api("branches/develop")).commit.sha !== b.base_sha)
      return "stale";
    if (b.isolatedFrom) {
      const parent = this.findById(b.isolatedFrom);
      if (
        !parent ||
        parent.repo !== b.repo ||
        !(await integrationReady(api, parent))
      )
        return "stale";
    }
    const failures: SourceFailure[] = [];
    for (const i of b.items) {
      const source = await api("pulls/" + i.pr);
      if (!eligible(source, b.repo, i.head_sha)) return "stale";
      if ((b.cloud || b.manual) && source.labels?.some(rejectionLabel))
        return "stale";
      if ((b.isolatedFrom || b.manual) && (await changesRequested(api, i.pr)))
        return "stale";
      if (!checkCI) continue;
      const ci = await sourceCI(api, b.repo, i, source.head.ref);
      if (ci === "waiting") return "waiting";
      if (ci) failures.push(ci);
    }
    if (b.cloud?.phase === "integration" && !(await reviewsUnchanged(b, api)))
      return "stale";
    return failures;
  }
  // A repair is tested on the candidate. The source branch still points to
  // the failing SHA. Only the particular run attempt sent to Opus is covered.
  private needsFix(b: Batch, failures: SourceFailure[]) {
    return failures.some(
      (f) =>
        !b.sourceFailures?.some(
          (known) =>
            known.pr === f.pr &&
            known.head_sha === f.head_sha &&
            known.run_id === f.run_id &&
            known.run_attempt === f.run_attempt,
        ),
    );
  }
  private queueSourceFix(
    b: Batch,
    save = (state: string, message: string) => this.save(b, state, message),
  ) {
    if (b.attempt >= 2 || b.sourceFailures?.length)
      return save("hold", "CI failed twice");
    save("retryQueued", "Falló el CI de origen. Corrección con Opus en cola.");
  }
  private async hasCorrection(b: Batch, api: API, files: Patch[]) {
    const changed = (sha: string, paths: string[]) =>
      changedSinceFailure(api, b.base_sha, sha, paths, files);
    for (const failure of b.sourceFailures ?? []) {
      const item = b.items.find(
        (i) => i.pr === failure.pr && i.head_sha === failure.head_sha,
      );
      if (!item || !(await changed(item.head_sha, item.paths))) return false;
    }
    if (!b.previous_pr) return true;
    const prior = this.findByPR(b.repo, b.previous_pr);
    return (
      !!prior?.head &&
      changed(
        prior.head,
        b.items.flatMap((i) => i.paths),
      )
    );
  }
  async step(b: Batch, allowRetry = true, participants = [b.repo]) {
    if (this.controls.stopped(b.repo)) return;
    const api = this.client(b.repo);
    if (b.state === "awaiting") {
      if (b.cloud && b.cloud.phase !== "integration") {
        if (b.cloud.phase === "sending")
          return this.save(
            b,
            "hold",
            "Envío remoto sin confirmar. Revisar antes de repetir.",
          );
        // A repair already has an Opus session. Confirm the corrected commit
        // before resuming the mandatory GitHub reviews on the pinned PRs.
        if (!b.reviewFix) return this.continueReview(b);
      }
      const refs = await api("git/matching-refs/heads/" + branch(b));
      const ref = refs.find((x: any) => x.ref === "refs/heads/" + branch(b));
      if (!ref) {
        if (this.controls.elapsed(b.repo, b.started) > 3600000)
          this.save(b, "hold", "No result after 1h");
        return;
      }
      const c = await api("commits/" + ref.object.sha);
      if (!b.session)
        return this.save(b, "hold", "Claude no confirmó el ID de sesión.");
      const error = resultError(b, c, b.proof?.path);
      if (error === blockedReview) {
        b.reviewVerdict = "blocked";
        return this.save(b, "hold", error);
      }
      if (error) {
        const returned = new Set(c.files?.map((f: any) => f.filename));
        const missing = b.items
          .flatMap((i) => i.paths)
          .filter((path) => !returned.has(path));
        if (
          b.proof ||
          missing.length !== 1 ||
          !allowed(missing[0], b.repo) ||
          resultError(b, c, missing[0])
        )
          return this.save(b, "hold", error);
        const proof = await proveTest(b, missing[0], api);
        if (!proof)
          return this.save(
            b,
            "hold",
            error + " · No se pudo demostrar equivalencia con develop.",
          );
        b.proof = proof;
        console.log("Verified equivalent test", b.id, proof.kind, proof.path);
      }
      if (b.proof && !(await verifyTest(b, b.proof, api)))
        return this.save(
          b,
          "hold",
          "Cambió el test cuya equivalencia se había verificado.",
        );
      const inputs = await this.inputs(b, api);
      if (inputs === "waiting") return this.save(b, "hold", sourceCIWaiting);
      if (inputs !== "stale" && this.needsFix(b, inputs))
        return this.queueSourceFix(b);
      if (!(await this.hasCorrection(b, api, c.files)))
        return this.save(
          b,
          "hold",
          "No se pudo verificar un cambio en el parche tras el fallo de CI.",
        );
      if (b.reviewFix && b.cloud?.phase !== "integration") {
        if (inputs === "stale") return this.save(b, "hold", "Inputs changed");
        b.primaryReviews ??= [];
        if (!(await this.reviewSources(b, c))) return;
      }
      b.reviewVerdict = "ok";
      if (inputs === "stale") {
        if (b.proof?.kind && !b.recoveredFrom && b.attempt === 1) {
          const base_sha = (await api("branches/develop")).commit.sha;
          const updated = { ...b, base_sha };
          if (
            base_sha !== b.base_sha &&
            (await this.fresh(updated, api)) &&
            (await verifyTest(updated, b.proof, api))
          )
            return this.save(
              b,
              "requeued",
              "Test equivalente verificado. Develop avanzó durante la revisión y el lote volverá a revisarse una vez.",
            );
        }
        return this.save(b, "hold", "Inputs changed");
      }
      b.head = c.sha;
      if (
        b.items.some(inspectionOnly) ||
        (b.items.some((i) => i.paths.some(backendPath)) &&
          c.stats.total > 1250 &&
          b.items.length === 1)
      )
        return this.save(
          b,
          "hold",
          "Revisado por Opus. Cambio de datos o de gran tamaño. Requiere inspección antes de integrar.",
        );
      const existing = await api(
        "pulls?state=all&head=franprince:" + branch(b),
      );
      const pr =
        existing[0] ||
        (await api("pulls", "POST", {
          head: branch(b),
          base: "develop",
          title:
            "feat: integrate Stitch " +
            b.items.map((i) => "#" + i.pr).join(", "),
          body:
            "Stitch batch " +
            b.id +
            (b.proof
              ? "\nTest equivalente en develop · " +
                b.proof.path +
                " (" +
                (b.proof.kind ?? "manual") +
                ")"
              : "") +
            (b.primaryReviews
              ? "\nRevisión · " +
                b.primaryReviews
                  .map(
                    (r) =>
                      "#" +
                      r.pr +
                      " " +
                      r.reviewer +
                      (r.validation ? " + Opus" : ""),
                  )
                  .join(", ")
              : "") +
            (b.review
              ? (b.primaryReviews ? "\nIntegración · " : "\nReview · ") +
                b.review.model +
                " · " +
                (b.review.reasons.join(", ") || "standard")
              : "") +
            "\n\n" +
            b.items.map((i) => "#" + i.pr + " " + i.head_sha).join("\n"),
        }));
      b.pr = pr.number;
      return this.save(b, "checking");
    }
    if (
      b.items.some(inspectionOnly) ||
      (b.items.some((i) => i.paths.some(backendPath)) &&
        b.review?.model !== "opus")
    )
      return this.save(b, "hold", "Se requiere inspección del backend.");
    const p = await api("pulls/" + b.pr);
    if (
      p.base.ref !== "develop" ||
      p.head.sha !== b.head ||
      p.head.ref !== branch(b) ||
      p.head.repo?.full_name !== name(b.repo)
    )
      return this.save(b, "hold", "Candidate changed");
    if (p.merged) {
      if (!["closing", "merging"].includes(b.state))
        return this.save(b, "hold", "Externally merged");
      this.save(b, "closing");
      for (const i of b.items)
        if (eligible(await api("pulls/" + i.pr), b.repo, i.head_sha))
          await api("pulls/" + i.pr, "PATCH", { state: "closed" });
      return this.save(b, "done");
    }
    if (p.state !== "open" || p.draft)
      return this.save(b, "hold", "Candidate or inputs stale");
    const inputs = await this.inputs(b, api);
    if (inputs === "stale")
      return this.save(b, "hold", "Candidate or inputs stale");
    if (inputs === "waiting") return this.save(b, "hold", sourceCIWaiting);
    if (
      b.state !== "retryQueued" &&
      b.state !== "waiting" &&
      this.controls.elapsed(b.repo, b.started) > 7200000
    )
      return this.save(b, "hold", "CI timeout");
    let verdict;
    if (this.needsFix(b, inputs)) {
      verdict = "failed";
    } else if (b.repo === "nihongo-renshuu") {
      const runs = await api("commits/" + b.head + "/check-runs?per_page=100");
      if (runs.total_count > 100)
        return this.save(b, "hold", "Too many checks");
      verdict = status(b.repo, runs.check_runs);
      if (
        verdict === "failed" &&
        !runs.check_runs.some(
          (x: any) =>
            x.app?.id === 15368 &&
            checks[b.repo].includes(x.name) &&
            x.conclusion === "failure",
        )
      )
        return this.save(b, "hold", "External or infrastructure failure");
    } else {
      verdict = await actionsGate(
        { repo: b.repo, sha: b.head, start: b.started, branch: branch(b) },
        api,
      );
      if (verdict === "blocked")
        return this.save(b, "hold", "Required CI unavailable");
    }
    if (verdict === "failed") {
      if (b.attempt >= 2) return this.save(b, "hold", "CI failed twice");
      if (await changesRequested(api, b.pr!))
        return this.save(b, "hold", "Review required");
      try {
        reviewCredentials(b.repo, "opus", this.env);
      } catch {
        return this.save(b, "hold", "Missing Opus routine");
      }
      if (!allowRetry || !this.budget(participants).order.includes(b.repo))
        return this.save(
          b,
          "retryQueued",
          "Falló el CI. La corrección con Opus espera el turno del proyecto.",
        );
      this.save(b, "superseded");
      await this.launch(
        {
          repo: b.repo,
          base_sha: b.base_sha,
          items: b.items,
          proof: b.proof,
          recoveredFrom: b.recoveredFrom,
          isolatedFrom: b.isolatedFrom,
          manual: b.manual,
          sourceFailures: inputs.length ? inputs : undefined,
        },
        b.pr,
      );
      return;
    }
    if (
      verdict !== "green" ||
      p.mergeable !== true ||
      p.mergeable_state !== "clean"
    ) {
      if (b.state === "retryQueued")
        this.save(
          b,
          "hold",
          "Cambió el estado del CI durante la espera. Revisar el PR.",
        );
      return;
    }
    if (await changesRequested(api, b.pr!))
      return this.save(b, "hold", "Review required");
    const latest = await this.inputs(b, api);
    if (latest === "stale") return this.save(b, "hold", "Inputs changed");
    if (latest === "waiting") return this.save(b, "hold", sourceCIWaiting);
    if (this.needsFix(b, latest))
      return this.save(
        b,
        "retryQueued",
        "Falló el CI de origen antes del merge.",
      );
    this.save(b, "merging");
    const m = await api("pulls/" + b.pr + "/merge", "PUT", {
      sha: b.head,
      merge_method: "squash",
    });
    if (m.merged) this.save(b, "closing");
    else this.save(b, "hold", "Merge declined");
  }
  async recover(b: Batch, proof: TestProof) {
    const api = this.client(b.repo);
    if (
      b.state !== "hold" ||
      b.pr ||
      !b.session ||
      b.attempt !== 1 ||
      (b.message !== "Blocked or unexpected result" &&
        !b.message?.startsWith("Faltan archivos del lote")) ||
      !allowed(proof.path, b.repo)
    )
      return;
    const original = await api("commits/" + branch(b));
    if (
      original.files?.some((f: any) => f.filename === proof.path) ||
      resultError(b, original, proof.path) ||
      !(await verifyTest(b, proof, api))
    )
      return;
    for (const i of b.items) {
      if (!eligible(await api("pulls/" + i.pr), b.repo, i.head_sha)) return;
    }
    b.proof = proof;
    b.reviewVerdict = "ok";
    this.save(
      b,
      "requeued",
      "El test " +
        proof.path +
        " ya contenía el cambio. Se verificó su equivalencia. Pendiente de revisión sobre develop actualizado.",
    );
  }
  async tick(enabled: Repo[], participants = enabled) {
    enabled = enabled.filter((r) => !this.controls.stopped(r));
    if (!enabled.length) return;
    const current = this.findActive().find(
      (b) => !this.controls.stopped(b.repo),
    );
    if (current) {
      if (enabled.includes(current.repo)) await this.step(current, false);
      await this.reconcileHolds(enabled);
      return;
    }
    const config = this.env.RECHECK_BATCH?.split(":");
    if (config?.length === 4) {
      const [id, path, source, base] = config;
      const old = this.findById(id);
      if (
        old &&
        enabled.includes(old.repo) &&
        old.state === "hold" &&
        !this.hasNewerBatchForPRs(old)
      ) {
        try {
          await this.recover(old, { path, source, base });
        } catch {
          console.warn("Cannot verify recovery", old.id);
        }
      }
    }
    await this.reconcileHolds(enabled);
    const waiting = this.findWaiting(enabled).filter(
      (b) =>
        recheckExisting(b) &&
        Date.now() - (b.recoveryChecked ?? 0) >= 5 * 60000 &&
        !this.hasNewerBatchForPRs(b),
    );
    if (waiting.length) {
      const b = waiting.sort(
        (a, b) => (a.recoveryChecked ?? 0) - (b.recoveryChecked ?? 0),
      )[0];
      b.recoveryChecked = Date.now();
      this.save(b, "waiting", b.message);
      try {
        if (!b.pr) {
          const api = this.client(b.repo);
          let changed = false;
          for (const i of b.items) {
            if (!eligible(await api("pulls/" + i.pr), b.repo, i.head_sha))
              changed = true;
          }
          if (changed) {
            this.save(b, "hold", "Inputs changed");
          } else {
            const refs = await api("git/matching-refs/heads/" + branch(b));
            if (refs.some((x: any) => x.ref === "refs/heads/" + branch(b))) {
              // Read the late result through the same session and scope gates.
              delete b.recovery;
              delete b.recoveryChecked;
              b.state = "awaiting";
              await this.step(b, false, participants);
            }
          }
        } else await this.step(b, false, participants);
      } catch (error) {
        console.warn(
          "Integration check deferred",
          b.repo,
          b.id,
          error instanceof Error ? error.message : "check error",
        );
      }
      if (this.findActive().some((x) => !this.controls.stopped(x.repo))) return;
      if (b.state === "hold") await this.reconcileHolds(enabled);
    }
    const budget = this.budget(participants);
    for (const r of budget.order) {
      if (
        !enabled.includes(r) ||
        !Object.hasOwn(targets, r) ||
        !checks[r]?.length
      )
        continue;
      try {
        const pending = this.findPending(r);
        if (pending?.state === "retryQueued" && pending.pr)
          return await this.step(pending, true, participants);
        if (!pending) {
          const plan = await this.nextPlan(r);
          if (!plan) continue;
          // A request may arrive while the ordinary planner is reading GitHub.
          if (
            !plan.manual &&
            this.requests
              .pending(r)
              .some((x) =>
                plan.items.some((i) => i.pr === x.num && i.head_sha === x.sha),
              )
          )
            return;
          const latest = this.budget(participants);
          if (!latest.order.includes(r) || plan.items.length > latest.batchSize)
            return;
          await this.launch(plan);
          return;
        }
        const b = pending;
        const api = this.client(b.repo);
        const base_sha =
          b.state === "retryQueued"
            ? b.base_sha
            : (await api("branches/develop")).commit.sha;
        const updated = { ...b, base_sha };
        const inputs = await this.inputs(updated, api);
        if (inputs === "waiting") continue;
        if (
          inputs === "stale" ||
          (b.proof && !(await verifyTest(updated, b.proof, api))) ||
          (b.state === "requeued" && !b.proof)
        ) {
          this.save(
            b,
            "hold",
            "Cambió un PR o el test revisado. Se requiere otra inspección.",
          );
          continue;
        }
        if (b.state === "retryQueued" && !inputs.length && b.session) {
          // A successful rerun while queued lets the original correlated
          // result go through all the same checks again without a new session.
          this.save(b, "awaiting");
          return;
        }
        const parent = b.isolatedFrom && this.findById(b.isolatedFrom);
        if (
          (await this.openPRs(b.repo, api, parent ? parent.pr : undefined))
            .integrating
        )
          continue;
        if (!this.budget(participants).order.includes(r)) return;
        await this.launch({
          repo: b.repo,
          base_sha,
          items: b.items,
          proof: b.proof,
          sourceFailures: inputs.length ? inputs : undefined,
          recoveredFrom: b.id,
          isolatedFrom: b.isolatedFrom,
          manual: b.manual,
        });
        return;
      } catch (error) {
        // A failed dispatch has already reserved a session. Never start another.
        if (this.findActive().length) throw error;
        console.warn(
          "Cannot prepare batch",
          r,
          error instanceof Error ? error.message : "unknown",
        );
      }
    }
  }
}
