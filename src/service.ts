import { GitHubLogin } from "./oauth";
import { Dashboard } from "./dashboard";
import { statusResponse } from "./health";
import { feedback, workspaceKey } from "./stitch";
import { StitchLoops, ownRepo } from "./loop-api";
import { Loops } from "./loops";
import { notifyPolicy } from "./policy";
import {
  prepareRepository,
  projectName,
  register,
  retarget,
  routinesReady,
} from "./onboard";
import { mkdirSync } from "node:fs";
import { Queue, targets, builtins, type Repo } from "./queue";
import { Worker } from "./worker";
import { Releases } from "./releases";
const [cmd, repo, version] = Bun.argv.slice(2);
const dir = process.env.DATA_DIR || "./data";
mkdirSync(dir, { recursive: true });
const worker = new Worker(new Queue(dir + "/queue.sqlite"));
const releases = new Releases(worker.q.db);
const list = (raw = "") => [
  ...new Set(
    raw
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean)
      .map(projectName),
  ),
];
const enabled = list(process.env.ENABLED_REPOS);
const requested = list(process.env.BATCH_REPOS ?? enabled.join(","));
if (requested.some((r) => !enabled.includes(r)))
  throw Error("Invalid BATCH_REPOS");
const batches = requested.filter((r) => Object.hasOwn(builtins, r));
const additions = requested.filter((r) => !Object.hasOwn(builtins, r));
const releaseRepos = list(process.env.RELEASE_REPOS);
if (
  releaseRepos.some((r) => !enabled.includes(r) || !Object.hasOwn(builtins, r))
)
  throw Error("Invalid RELEASE_REPOS");
if (cmd === "release") {
  if (!version || !Object.hasOwn(targets, repo))
    throw Error("Expected release REPO VERSION");
  if (!releaseRepos.includes(repo as Repo)) throw Error("Release not enabled");
  if (!releases.enqueue(repo as Repo, version))
    throw Error("Already requested or release pending");
  console.log("Manual release queued", repo, version);
} else if (cmd === "status") {
  console.log(releases.list());
  console.log(
    worker.all().map(({ repo, id, state, pr, session, message }) => ({
      repo,
      id,
      state,
      pr,
      session,
      message,
    })),
  );
} else if (cmd === "serve") {
  const panel = new Dashboard(
    worker,
    releases,
    enabled,
    releaseRepos,
    new GitHubLogin({
      client: process.env.GITHUB_CLIENT_ID || "",
      key: process.env.GITHUB_CLIENT_SECRET || "",
      owner: process.env.DASHBOARD_OWNER_ID || "",
    }),
    batches,
  );
  const configured = Boolean(process.env.GITHUB_TOKEN && enabled.length);
  panel.configured = configured;
  const stopped = (r: string) => worker.controls.stopped(r);
  const token = process.env.STITCH_ACCESS_TOKEN || "";
  const workspace = (repo: string) => process.env[workspaceKey(repo)] || "";
  if (token && panel.login.ready && enabled.length) {
    const projects = [...new Set([...enabled.filter(workspace), ownRepo])];
    panel.loops = new Loops(
      worker.q.db,
      projects,
      new StitchLoops(token, workspace, stopped),
      stopped,
      panel.metrics,
    );
    panel.loops.poll();
  }
  // Background work is independent from the release/CI cycle.
  const prepared = new Map<string, number>();
  async function onboard() {
    for (const r of additions) {
      if (stopped(r)) continue;
      try {
        if (!prepared.has(r)) {
          register(r);
          const moved = await prepareRepository(r, worker.client(r));
          prepared.set(r, moved.length);
          console.log("Onboarded", r, moved);
        }
        const ready = routinesReady(r, process.env);
        if (ready && !batches.includes(r)) batches.push(r);
        if (stopped(r)) continue;
        const delivery = await notifyPolicy(
          worker.q.db,
          r,
          workspace(r),
          token,
        );
        panel.onboarding[r] = [
          ready ? "Lotes activos" : "Faltan rutinas de Sonnet u Opus",
          prepared.get(r) + " PRs redirigidos",
          delivery === "sent"
            ? "Stitch informado"
            : "Revisar conexión de Stitch · " + delivery,
        ].join(" · ");
      } catch (e) {
        panel.onboarding[r] =
          e instanceof Error ? e.message : "Error en el alta";
        console.warn("Onboarding", r, panel.onboarding[r]);
      }
    }
    setTimeout(onboard, 600000);
  }
  async function reconcileBases() {
    for (const r of [...batches]) {
      try {
        if (stopped(r)) continue;
        const moved = await retarget(r, worker.client(r));
        if (moved.length)
          console.log("Stitch fallback", r, "main -> develop", moved);
      } catch (e) {
        console.warn(
          "Cannot route Stitch PRs",
          r,
          e instanceof Error ? e.message : "unknown",
        );
      }
    }
    setTimeout(reconcileBases, 300000);
  }
  async function sendFeedback() {
    for (const b of worker
      .all()
      .filter((b) => b.state === "done" && enabled.includes(b.repo))) {
      try {
        if (stopped(b.repo)) continue;
        await feedback(worker.q.db, b, workspace(b.repo), token, fetch, () =>
          stopped(b.repo),
        );
      } catch (e) {
        console.warn(
          "Stitch feedback",
          b.repo,
          b.pr,
          e instanceof Error ? e.message : "unknown",
        );
      }
    }
    setTimeout(sendFeedback, 300000);
  }
  if (process.env.GITHUB_TOKEN && additions.length) void onboard();
  if (process.env.GITHUB_TOKEN && requested.length) void reconcileBases();
  if (process.env.GITHUB_TOKEN && token && enabled.length) void sendFeedback();
  if (process.env.GITHUB_TOKEN && panel.login.ready) {
    // The orchestrator accepts explicit Codex mentions only, never batches.
    void panel.metrics.poll(panel.scopes, stopped);
    void releases.loadHistory(releaseRepos);
  }
  Bun.serve({
    maxRequestBodySize: 4096,
    hostname: "0.0.0.0",
    port: 3180,
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/dashboard")
        ? panel.handle(req)
        : statusResponse(req, panel.lastTick, {
            configured,
            paused: worker.controls.stopped("*"),
          }),
  });
  console.log(
    "Batches",
    batches.join(","),
    "Nightly 23:00 America/Argentina/Buenos_Aires",
    releaseRepos.join(","),
  );
  let running = false,
    requestedWake = false;
  let timer: ReturnType<typeof setTimeout>;
  panel.wake = () => {
    if (running) {
      requestedWake = true;
      return;
    }
    clearTimeout(timer);
    void run();
  };
  async function run() {
    running = true;
    let delay = 120_000;
    try {
      if (!configured) {
        console.log("Paused: credentials or enabled repositories missing");
      } else if (worker.controls.stopped("*")) {
        console.log("Worker tick skipped: global pause active");
      } else {
        await releases.tick(releaseRepos);
        const current = releases.list();
        const releasePending = current.some(
          (x) =>
            [
              "queued",
              "creating",
              "checking",
              "merging",
              "monitoring",
            ].includes(x.state) &&
            releaseRepos.includes(x.repo) &&
            !stopped(x.repo),
        );
        const publishing = new Set(
          current
            .filter((x) =>
              ["creating", "checking", "merging"].includes(x.state),
            )
            .map((x) => x.repo),
        );
        await worker.tick(
          batches.filter((r) => !publishing.has(r)),
          batches,
        );
        if (!worker.controls.stopped("*")) panel.lastTick = Date.now();
        const budget = worker.budget(batches);
        delay = worker.delayMs(batches, releasePending, budget);
        console.log(
          "Worker tick complete",
          JSON.stringify({ ...budget, nextDelayMs: requestedWake ? 0 : delay }),
        );
      }
    } catch (e) {
      console.error(e instanceof Error ? e.message : "worker error");
    } finally {
      running = false;
      timer = setTimeout(run, requestedWake ? 0 : delay);
      requestedWake = false;
    }
  }
  await run();
} else throw Error("Unknown command");
