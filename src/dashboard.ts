import { publicStatus } from "./health";
import { assetPolicy } from "./ui/frame";
import { randomBytes } from "node:crypto";
import { GitHubLogin } from "./oauth";
import { Metrics, classify, batchSummaries, type Row } from "./metrics";
import {
  batchDetailData,
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  prDetailData,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { processingFor } from "./processing";
import { preliminaryWith } from "./review-report";
import { reviewTarget } from "./review-requests";
import { BlockResolutions } from "./block-resolution";
import { ConflictFixes } from "./conflict-fixes";
import { oid } from "./review-patch";
import { ownRepo } from "./loop-api";
import { OrchestratorReviews } from "./orchestrator-reviews";
import { dashboardPage, loginPage } from "./page";
import { publishing, type Releases } from "./releases";
import type { Batch, Worker } from "./worker";
import type { Repo } from "./queue";
import type { OnboardingStatus } from "./reasons";
import { validLoopLimit, type Loops } from "./loops";

const origin = "https://stitch.franprince.dev";
const random = () => randomBytes(32).toString("hex");
const cookie = "__Host-stitch";
export class Dashboard {
  sessions = new Map<string, { expires: number; csrf: string }>();
  lastTick = 0;
  wake = () => {};
  onboarding: Record<string, OnboardingStatus> = {};
  loops?: Loops;
  get scopes() {
    return [...new Set([...this.repos, ...(this.loops?.repos ?? [])])];
  }
  metrics: Metrics;
  private resolutions: BlockResolutions;
  readonly codex: OrchestratorReviews;
  readonly conflicts: ConflictFixes;
  constructor(
    public worker: Worker,
    public releases: Releases,
    public repos: Repo[],
    public publish: Repo[],
    public login: GitHubLogin,
    public batchRepos: Repo[] = repos,
  ) {
    this.metrics = new Metrics(worker.q.db);
    this.resolutions = new BlockResolutions(worker, this.metrics);
    this.codex = new OrchestratorReviews(worker.q.db, worker.controls);
    this.conflicts = new ConflictFixes(worker);
  }
  private reviewRows(history: Batch[], rows: Row[]) {
    const controls = this.worker.controls;
    const { paused, caps } = controls.read();
    const action = (row: ReturnType<typeof classify>[number]) => {
      if (row.repo === ownRepo) return this.codex.action(row);
      if (!this.batchRepos.includes(row.repo)) return;
      if (row.scope?.status === "sensitive" || row.scope?.status === "waiting")
        return;
      const target = reviewTarget(history, row);
      if (!target) return;
      const request = this.worker.requests.get(row);
      const recovery = target.parent?.recovery?.find((i) => i.pr === row.num);
      if (
        request?.error === null ||
        (recovery?.status === "queued" && recovery.sha === row.sha)
      )
        return { status: "queued" };
      if (paused || controls.stopped(row.repo) || caps[row.repo] === 0)
        return { status: "paused" };
      return { status: "ready", error: request?.error };
    };
    return classify(rows, history).map((row) => {
      const active =
        row.state === "OPEN" &&
        !row.integrated &&
        !row.draft &&
        !row.rejected &&
        row.base === "develop";
      const canMerge =
        active &&
        row.repo === ownRepo &&
        !row.conflict &&
        (row.codexReview === "CLEAN" || row.codexReview === "APPROVED") &&
        row.reviewDecision !== "REVIEW_REQUIRED" &&
        row.reviewDecision !== "CHANGES_REQUESTED" &&
        !paused &&
        !controls.stopped(ownRepo);
      const reviewAction = active ? action(row) : undefined;
      const resolution =
        this.batchRepos.includes(row.repo) && row.repo !== ownRepo
          ? this.resolutions.action(history, row)
          : undefined;
      // Both confirmed and inconclusive votes can block a plain retry.
      // Resolve a conflict first, unless a recovery is already pending.
      const blockedConflict =
        row.conflict &&
        !reviewAction &&
        (resolution?.status === "blocked" || resolution?.status === "manual") &&
        caps[row.repo] !== 0 &&
        !history.find((b) => b.id === resolution.batch)?.recovery?.some(
          (i) => i.pr === row.num && i.status === "queued",
        );
      const canFix =
        active &&
        row.conflict &&
        row.scope?.status === "ok" &&
        !paused &&
        !controls.stopped(row.repo) &&
        row.reviewDecision !== "CHANGES_REQUESTED" &&
        (row.repo === ownRepo || reviewAction?.status === "ready" || blockedConflict);
      const conflictFix = canFix
        ? {
            ...this.conflicts.status(row),
            models: this.worker.conflictModels.options(row.repo),
          }
        : undefined;
      const updating =
        conflictFix &&
        ["applying", "applied", "unknown"].includes(conflictFix.result);
      return {
        ...row,
        conflictFix,
        resolution:
          updating || (row.conflict && resolution?.status === "manual")
            ? undefined
            : resolution,
        reviewAction: updating ? undefined : reviewAction,
        canMerge,
      };
    });
  }
  fixConflict(form: URLSearchParams, authorized: () => boolean) {
    const repo = form.get("repo") ?? "";
    const num = form.get("pr") ?? "";
    const sha = form.get("sha") ?? "";
    if (
      !this.scopes.includes(repo) ||
      (repo !== ownRepo && !this.batchRepos.includes(repo)) ||
      !/^[1-9]\d*$/.test(num) ||
      !Number.isSafeInteger(Number(num)) ||
      !oid.test(sha)
    )
      return { result: "invalid" };
    const target = { repo, num: Number(num), sha };
    const ready = () => {
      if (!authorized() || !this.scopes.includes(repo)) return false;
      const history = this.worker.listForRepos([repo]);
      return this.reviewRows(
        history,
        this.metrics.pullRows(repo, target.num),
      ).some(
        (row) => row.num === target.num && row.sha === sha && row.conflictFix,
      );
    };
    return this.conflicts.change(target, form, ready);
  }
  private reviewInput(form: URLSearchParams) {
    const repo = form.get("repo") ?? "";
    const num = form.get("pr") ?? "";
    const sha = form.get("sha") ?? "";
    if (
      repo === ownRepo ||
      !this.repos.includes(repo) ||
      !this.batchRepos.includes(repo) ||
      !/^[1-9]\d*$/.test(num) ||
      !Number.isSafeInteger(Number(num)) ||
      !/^[a-f0-9]{40}$/.test(sha)
    )
      return;
    return { repo, num: Number(num), sha };
  }
  requestReview(form: URLSearchParams) {
    const input = this.reviewInput(form);
    if (!input) return "invalid";
    const { repo, num, sha } = input;
    const row = this.reviewRows(
      this.worker.listForRepos([repo]),
      this.metrics.pullRows(repo, num),
    ).find((r) => r.repo === repo && r.num === num && r.sha === sha);
    if (
      row?.reviewAction?.status !== "ready" ||
      (row.batchId ?? "") !== (form.get("batch") ?? "")
    )
      return "stale";
    return this.worker.requests.enqueue(row) ? "queued" : "stale";
  }
  async resolveBlock(form: URLSearchParams, authorized: () => boolean) {
    const input = this.reviewInput(form);
    if (!input) return "invalid";
    const { repo, num, sha } = input;
    const history = this.worker.listForRepos([repo]);
    const row = this.reviewRows(history, this.metrics.pullRows(repo, num)).find(
      (r) => r.repo === repo && r.num === num && r.sha === sha,
    );
    // A bulk decision for a review block must not carry over to a conflict
    // introduced by develop while the owner's selection dialog was open.
    if (!row?.resolution || (form.get("cause") === "review" && row.conflict))
      return "stale";
    return this.resolutions.resolve(history, row, form, authorized);
  }
  async orchestratorAction(
    action: "review" | "merge",
    form: URLSearchParams,
    authorized: () => boolean,
  ) {
    const num = form.get("pr") ?? "";
    const sha = form.get("sha") ?? "";
    if (
      form.get("repo") !== ownRepo ||
      !this.scopes.includes(ownRepo) ||
      (action === "merge" && form.get("confirm") !== "develop") ||
      form.get("batch") ||
      !/^[1-9]\d*$/.test(num) ||
      !Number.isSafeInteger(Number(num)) ||
      !/^[a-f0-9]{40}$/.test(sha)
    )
      return { result: "invalid" };
    const row = this.reviewRows(
      [],
      this.metrics.pullRows(ownRepo, Number(num)),
    ).find((r) => r.num === Number(num) && r.sha === sha);
    if (action === "merge") {
      if (!row?.canMerge) return { result: "stale" };
      const response = await this.codex.merge(row.num, sha, authorized);
      if (response.result === "merged") this.metrics.markMerged(row);
      return response;
    }
    if (row?.reviewAction?.status !== "ready") return { result: "stale" };
    return this.codex.send(row.num, sha, authorized);
  }
  changeWorker(form: URLSearchParams) {
    const { worker, loops } = this;
    const action = form.get("action");
    const raw =
      action === "save" || action === "resume" ? form.get("loopLimit") : null;
    let loopChanged = false;
    const result = worker.q.db
      .transaction(() => {
        const settings = loops?.settings();
        if (raw !== null) {
          if (!settings || !validLoopLimit(raw)) return "invalid";
          if (form.get("loopRevision") !== String(settings.revision))
            return "stale";
        }
        const result = worker.controls.change(
          form,
          this.batchRepos,
          this.scopes,
        );
        if (result === "invalid" || result === "stale") return result;
        if (loops && settings && raw !== null && Number(raw) !== settings.limit) {
          loops.saveLimit(Number(raw), settings.revision);
          loopChanged = true;
        }
        return result;
      })
      .immediate();
    if (
      result === "resume" ||
      result === "start" ||
      (result === "save" && form.has("busySeconds"))
    )
      this.wake();
    if (result === "start" || loopChanged) loops?.wake();
    return result;
  }
  private loadState() {
    // GitHub also syncs Loop projects outside the worker's allowlist.
    const prRepos = this.scopes;
    const enabled = new Set<string>(this.repos);
    const history = this.worker.all().filter((b) => enabled.has(b.repo));
    const selectors = this.batchRepos
      .filter((repo) => this.worker.selectors.configured(repo))
      .map((repo) => this.worker.selectors.view(repo));
    const limits = new Map(selectors.map((s) => [s.repo, s.settings]));
    const quota = this.worker.budget(this.batchRepos);
    const stopped = this.worker.controls
      .stops()
      .filter((s) => s === "*" || prRepos.includes(s));
    const { processing, turns } = processingFor({
      history,
      batchRepos: this.batchRepos,
      quota,
      stopped,
      worker: this.worker,
      publishing: this.releases
        .listActive(this.repos)
        .filter(publishing)
        .map((r) => r.repo),
    });
    const rows = this.reviewRows(
      history,
      this.metrics.rowsForRepos(prRepos),
    ).map((row) => {
      const { scope, ...view } = row;
      return {
        ...view,
        processing: processing(row),
        preliminary: preliminaryWith(row.preliminary, limits.get(row.repo)),
      };
    });
    const batches = batchSummaries(history).map((batch, i) => ({
      ...batch,
      retryHead:
        this.batchRepos.includes(batch.repo) &&
        this.worker.canRetryCI(history[i])
          ? history[i].head
          : undefined,
    }));
    const turnList = turns(rows);
    return {
      prRepos,
      enabled,
      quota,
      stopped,
      selectors,
      rows,
      turns: turnList,
      batches,
    };
  }
  snapshot(csrf: string) {
    const { prRepos, enabled, quota, stopped, selectors, rows, turns, batches } =
      this.loadState();
    // A busy project should not hide another project's most recent release.
    const releases = this.releases
      .listRecentPerRepo(this.repos, 12)
      .sort((a, b) => b.start - a.start);
    const initialBatches = queryBatches(
      batches,
      rows,
      new URLSearchParams(),
      stopped,
    );
    const currentBatches = queryBatches(
      batches,
      rows,
      new URLSearchParams({ latest: "1" }),
      stopped,
    );
    const initialPRs = queryPRs(
      rows,
      batches,
      new URLSearchParams({ integrated: "0" }),
      enabled,
    );
    const includedBatchIds = new Set([
      ...initialBatches.items.map((b) => b.id),
      ...currentBatches.items.map((b) => b.id),
    ]);
    const batchById = new Map(batches.map((b) => [b.id, b]));
    const turnBatches: Record<string, (typeof batches)[number]> = {};
    for (const turn of turns) {
      if (turn.batchId && !includedBatchIds.has(turn.batchId)) {
        const b = batchById.get(turn.batchId);
        if (b) turnBatches[turn.batchId] = b;
      }
    }
    return {
      prRepos,
      rows: initialPRs.items,
      rowsTotal: initialPRs.total,
      unmergedTotal: initialPRs.unmergedTotal,
      integratedTotal: initialPRs.integratedTotal,
      prBatches: initialPRs.batches,
      turns,
      turnBatches,
      batches: initialBatches.items,
      batchesTotal: initialBatches.total,
      currentBatches: currentBatches.items,
      currentBatchesTotal: currentBatches.total,
      unblockTargets: currentBatches.unblockTargets,
      summary: computeSummary(prRepos, rows, batches),
      processingCounts: computeProcessingCounts(prRepos, rows),
      charts: computeCharts(prRepos, rows),
      batchRepos: this.batchRepos,
      selectors,
      quota,
      stopped,
      loopRepos: this.loops?.repos ?? [],
      loopCapacity: this.loops?.capacity(),
      onboarding: this.onboarding,
      stamps: this.metrics.stamps().filter((r) => prRepos.includes(r.repo)),
      worker: publicStatus(this.lastTick),
      repos: this.repos,
      publish: this.publish,
      releases,
      csrf,
    };
  }
  listBatches(params: URLSearchParams) {
    const { rows, batches, stopped } = this.loadState();
    return queryBatches(batches, rows, params, stopped);
  }
  listPRs(params: URLSearchParams) {
    const { enabled, rows, batches } = this.loadState();
    return queryPRs(rows, batches, params, enabled);
  }
  batchDetail(id: string) {
    const { rows, batches } = this.loadState();
    return batchDetailData(id, batches, rows);
  }
  prDetail(repo: string, num: number) {
    if (!this.scopes.includes(repo)) return null;
    const { rows, batches } = this.loadState();
    return prDetailData(repo, num, rows, batches);
  }
  async handle(req: Request) {
    const u = new URL(req.url),
      path = u.pathname;
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": "text/html; charset=utf-8",
    });
    const nonce = random();
    headers.set(
      "Content-Security-Policy",
      `default-src 'none'; ${assetPolicy} connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    const respond = (body: string, status = 200) =>
      new Response(body, { headers, status });
    const json = (payload: unknown) => {
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json(payload, { headers });
    };
    const redirect = (where: string) => {
      headers.set("Location", where);
      return respond("", 303);
    };
    if (!this.login.ready) return respond("No disponible", 503);
    const now = Date.now();
    for (const [k, v] of this.sessions)
      if (v.expires <= now) this.sessions.delete(k);
    const sid =
      req.headers
        .get("cookie")
        ?.match(/(?:^|;\s*)__Host-stitch=([a-f0-9]{64})(?:;|$)/)?.[1] || "";
    const session = this.sessions.get(sid);
    if (req.method === "GET" && path === "/dashboard/loops") {
      if (!session) return respond("", 401);
      if (!this.loops) return respond("", 503);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json(this.loops.view(), { headers });
    }
    if (req.method === "GET" && path === "/dashboard/release-notes") {
      if (!session) return respond("", 401);
      const repo = u.searchParams.get("repo") ?? "";
      const version = u.searchParams.get("version") ?? "";
      if (!this.repos.includes(repo)) return respond("", 404);
      const notes = this.releases.notes(repo, version);
      if (!notes) return respond("", 404);
      return json(notes);
    }
    if (req.method === "GET" && path === "/dashboard/batches") {
      if (!session) return respond("", 401);
      return json(this.listBatches(u.searchParams));
    }
    if (req.method === "GET" && path === "/dashboard/prs") {
      if (!session) return respond("", 401);
      return json(this.listPRs(u.searchParams));
    }
    if (req.method === "GET" && path === "/dashboard/batch") {
      if (!session) return respond("", 401);
      const id = u.searchParams.get("id") ?? "";
      const detail = id ? this.batchDetail(id) : null;
      if (!detail) return respond("", 404);
      return json(detail);
    }
    if (req.method === "GET" && path === "/dashboard/pr") {
      if (!session) return respond("", 401);
      const repo = u.searchParams.get("repo") ?? "";
      const rawNum = u.searchParams.get("num") ?? "";
      if (!this.scopes.includes(repo) || !/^[1-9]\d*$/.test(rawNum))
        return respond("", 404);
      const detail = this.prDetail(repo, Number(rawNum));
      if (!detail) return respond("", 404);
      return json(detail);
    }
    if (
      req.method === "GET" &&
      (path === "/dashboard" || path === "/dashboard/data")
    ) {
      const refresh = path === "/dashboard/data";
      if (!session)
        return refresh ? respond("", 401) : respond(loginPage(false));
      const data = this.snapshot(session.csrf);
      if (refresh) return json(data);
      // A no-referrer policy on a form navigation can turn its Origin into
      // "null". Keep same-origin form provenance and suppress external referrers.
      headers.set("Referrer-Policy", "same-origin");
      return respond(dashboardPage(data, nonce));
    }
    if (req.method === "GET" && path === "/dashboard/login") {
      try {
        return redirect(this.login.begin(headers));
      } catch {
        return respond(loginPage(true), 429);
      }
    }
    if (req.method === "GET" && path === "/dashboard/callback") {
      headers.set(
        "Set-Cookie",
        "__Host-stitch-oauth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
      );
      try {
        if (!(await this.login.finish(req)))
          return respond(loginPage(true), 403);
      } catch {
        return respond(loginPage(true), 502);
      }
      const id = random();
      this.sessions.set(id, { csrf: random(), expires: now + 43200000 });
      headers.append(
        "Set-Cookie",
        cookie +
          "=" +
          id +
          "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200",
      );
      return redirect("/dashboard");
    }
    if (req.method !== "POST") return respond("", 405);
    if (
      req.headers.get("origin") !== origin ||
      req.headers.get("content-type")?.split(";")[0] !==
        "application/x-www-form-urlencoded"
    )
      return respond("", 403);
    const form = new URLSearchParams(await req.text());
    if (!session || form.get("csrf") !== session.csrf) return respond("", 403);
    const authorized = () =>
      this.sessions.get(sid) === session &&
      session.expires > Date.now() &&
      form.get("csrf") === session.csrf;
    if (path === "/dashboard/retry-ci") {
      const batch = form.get("batch") ?? "";
      const head = form.get("head") ?? "";
      if (!batch || !oid.test(head)) return respond("", 400);
      const result = await this.worker.retryCI(
        batch,
        head,
        this.batchRepos.filter((r) => this.repos.includes(r)),
        authorized,
      );
      if (result === "stale") return respond("", 409);
      if (result === "unavailable") return respond("", 502);
      session.csrf = random();
      headers.set("Content-Type", "application/json; charset=utf-8");
      this.wake();
      return Response.json({ result, csrf: session.csrf }, { headers });
    }
    if (path === "/dashboard/conflicts") {
      const response = this.fixConflict(
        form,
        () =>
          this.sessions.get(sid) === session && session.expires > Date.now(),
      );
      if (response.result === "invalid") return respond("", 400);
      if (response.result === "stale") return respond("", 409);
      if (form.get("action") !== "status") session.csrf = random();
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json({ ...response, csrf: session.csrf }, { headers });
    }
    if (
      path === "/dashboard/codex-review" ||
      path === "/dashboard/orchestrator-merge"
    ) {
      const response = await this.orchestratorAction(
        path === "/dashboard/orchestrator-merge" ? "merge" : "review",
        form,
        authorized,
      );
      if (response.result === "invalid") return respond("", 400);
      if (response.result === "stale") return respond("", 409);
      if (["sent", "merged", "unknown"].includes(response.result))
        session.csrf = random();
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json({ ...response, csrf: session.csrf }, { headers });
    }
    if (path === "/dashboard/review" || path === "/dashboard/resolve") {
      const result =
        path === "/dashboard/review"
          ? this.requestReview(form)
          : await this.resolveBlock(form, authorized);
      if (result === "invalid") return respond("", 400);
      if (result === "stale") return respond("", 409);
      session.csrf = random();
      if (result === "queued" || result === "resumed") this.wake();
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json({ result, csrf: session.csrf }, { headers });
    }
    if (path === "/dashboard/loops") {
      if (!this.loops) return respond("", 503);
      const result = this.loops.change(form);
      if (result === "invalid") return respond("", 400);
      if (result === "stale") return respond("", 409);
      session.csrf = random();
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json({ result, csrf: session.csrf, board: this.loops.view() }, { headers });
    }
    if (path === "/dashboard/logout") {
      this.sessions.delete(sid);
      headers.set(
        "Set-Cookie",
        cookie + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
      );
      return redirect("/dashboard");
    }
    if (path === "/dashboard/selector") {
      const change = this.worker.selectors.change(
        form,
        this.batchRepos,
        form.get("action") === "preview" ? this.worker.all() : [],
      );
      if (change.result === "invalid") return respond("", 400);
      if (change.result === "stale") return respond("", 409);
      if (change.result === "saved") session.csrf = random();
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json({ ...change, csrf: session.csrf }, { headers });
    }
    if (path === "/dashboard/worker") {
      const result = this.changeWorker(form);
      if (result === "invalid") return respond("Límites inválidos", 400);
      if (result === "stale") return redirect("/dashboard?worker=stale");
      session.csrf = random();
      return redirect("/dashboard?worker=" + result);
    }
    if (path !== "/dashboard/release") return respond("", 404);
    const repo = form.get("repo") as Repo;
    if (!this.publish.includes(repo) || form.get("confirm") !== repo)
      return respond("Proyecto no habilitado", 400);
    if (this.worker.controls.stopped(repo))
      return redirect("/dashboard?worker=blocked");
    const version =
      "manual-" + new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const ok = this.releases.enqueue(repo, version);
    session.csrf = random();
    return redirect("/dashboard?release=" + (ok ? "queued" : "busy"));
  }
}
