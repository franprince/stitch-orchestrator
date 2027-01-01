import { mkdirSync, readFileSync } from "node:fs";
import { mapWithConcurrency } from "./concurrency";
import { coordinateWork } from "./coordinate-work";
import { Dashboard } from "./dashboard";
import { Dependencies, dependencyRetryMs } from "./dependabot";
import { projectAPI } from "./github";
import { statusResponse } from "./health";
import { ServiceLifecycle } from "./lifecycle";
import { ownRepo } from "./loop-api";
import { LoopApps } from "./loop-apps";
import { wireLoopCoordination } from "./loop-targets";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import { prepareRepository, projectName, register, retarget, routinesReady } from "./onboard";
import { notifyPolicy, syncPolicies } from "./policy";
import { maintainPulls, resumeStranded } from "./pr-maintenance";
import { projectUsage } from "./project-planner";
import { projectProfile } from "./project-profiles";
import { registrations, verifiedProjects } from "./project-registry";
import { Queue, type Repo, targets } from "./queue";
import { classifyOnboardingError, type PolicyDeliveryState } from "./reasons";
import { publishing, Releases } from "./releases";
import { rolloutLocked } from "./rollout-guard";
import { initFeedbackTable, sweepFeedback, workspaceKey } from "./stitch";
import { Worker } from "./worker";
import { bindRole, workerRole } from "./worker-role";
import { serveRollout, WorkerRollout } from "./worker-rollout";

const [cmd, repo, version] = Bun.argv.slice(2);
const role = workerRole(process.env.STITCH_WORKER_ROLE);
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
const registry = registrations(worker.q.db);
// Bootstrapping imports and granting GitHub maintenance rights are different
// operations. Being present in the catalog never grants a general branch writer.
const seeds = list(process.env.ENABLED_REPOS);
const enabled = registry?.map(({ repo }) => repo) ?? seeds;
const requested = list(process.env.BATCH_REPOS ?? seeds.join(","));
if (!registry && requested.some((r) => !enabled.includes(r))) throw Error("Invalid BATCH_REPOS");
for (const repo of requested) register(repo);
const writers = requested.filter((r) => projectProfile(r).preparation === "verified");
const additions = requested.filter((r) => projectProfile(r).preparation === "verify");
const permittedReleases = list(process.env.RELEASE_REPOS);
const releaseRepos = permittedReleases.filter(
  (r) => !registry || !!verifiedProjects(worker.q.db)?.some((a) => a.repo === r),
);
if (
  permittedReleases.some((r) => (!registry && !enabled.includes(r)) || !projectProfile(r).release)
)
  throw Error("Invalid RELEASE_REPOS");
if (cmd === "refresh-release") {
  if (!releaseRepos.includes(repo) || !version || !/^[1-9]\d*$/.test(version))
    throw Error("Expected enabled repository and release PR number");
  if (!releases.enqueue(repo, "refresh-" + version + "-" + Date.now(), new Date(), Number(version)))
    throw Error("Release busy or paused");
  console.log("Refresh only queued", repo, version);
} else if (cmd === "release") {
  if (!version || !Object.hasOwn(targets, repo)) throw Error("Expected release REPO VERSION");
  if (!releaseRepos.includes(repo as Repo)) throw Error("Release not enabled");
  if (!releases.enqueue(repo as Repo, version)) throw Error("Already requested or release pending");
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
  const lifecycle = new ServiceLifecycle();
  worker.onBackground = (job) => lifecycle.track(job);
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
    writers,
    { bindWorker: false },
  );
  const configured = Boolean(
    process.env.GITHUB_TOKEN &&
      (enabled.length || (process.env.STITCH_ACCESS_TOKEN && panel.login.ready)),
  );
  if (
    role !== "combined" &&
    (!process.env.GITHUB_TOKEN || !process.env.STITCH_ACCESS_TOKEN || !panel.login.ready)
  )
    throw Error("Split workers require GitHub, Stitch and dashboard credentials");
  bindRole(worker.q.db, role, [...seeds, ...requested, ...permittedReleases]);
  const updates = process.env.STITCH_DEFERRED_UPDATES === "1";
  if (updates && role !== "projects")
    throw Error("Only the projects worker accepts deferred updates");
  if (!updates && rolloutLocked(worker.q.db))
    throw Error("Reconcile the pending worker deployment first");
  const rollout = updates
    ? new WorkerRollout(
        worker.q.db,
        () =>
          lifecycle.busy ||
          worker.turns.busy ||
          panel.metrics.refreshingNow ||
          !!panel.loops?.busy ||
          worker.activity.snapshot().running.length > 0 ||
          worker.controls.stopped("*"),
        Date.now,
        () => worker.waitingForPC(),
        (since, now) => {
          releases.hold(since);
          releases.enqueueNightlies(releaseRepos, new Date(now), since);
        },
      )
    : undefined;
  const locked = () => !!rollout?.locked;
  const draining = () => !!rollout?.draining;
  worker.draining = releases.draining = draining;
  panel.rollout = rollout;
  panel.role = role;
  panel.configured = configured;
  panel.deploymentSource = () => readFileSync(dir + "/deployments.json", "utf8");
  const stopped = (r: string) => locked() || worker.controls.stopped(r);
  const token = process.env.STITCH_ACCESS_TOKEN || "";
  const workspace = (repo: string) => process.env[workspaceKey(repo)] || "";
  const canRefreshGitHub = Boolean(process.env.GITHUB_TOKEN && panel.login.ready);
  const preparedRepos = new Set<string>();
  if (token && panel.login.ready) {
    const apps = new LoopApps(worker.q.db, enabled, workspace, stopped, token, fetch, projectAPI);
    apps.onChange = () => {
      panel.repos = apps.repos;
      const granted = requested.filter(
        (repo) => apps.writable(repo) && !apps.projects.get(repo)?.workflow_sha,
      );
      const prepared = granted.filter(
        (repo) => projectProfile(repo).preparation === "verified" || preparedRepos.has(repo),
      );
      writers.splice(0, writers.length, ...prepared);
      additions.splice(
        0,
        additions.length,
        ...granted.filter((r) => projectProfile(r).preparation === "verify"),
      );
      releaseRepos.splice(
        0,
        releaseRepos.length,
        ...permittedReleases.filter((r) => apps.writable(r)),
      );
    };

    await apps.migrate();
    console.log(
      "Planner imports",
      JSON.stringify(registrations(worker.q.db)?.map(({ repo, status }) => ({ repo, status }))),
    );
    const loops = new Loops(
      worker.q.db,
      apps.repos,
      apps.api,
      stopped,
      panel.metrics,
      undefined,
      (repos) => worker.listForRepos(repos),
      {
        repos: apps.repos,
        cycle: {
          google: apps.api,
          writer: (repo) => writers.includes(repo),
          batchSize: () => worker.controls.read().batchSize,
          env: process.env,
          resume: (batch, num, sha) => worker.resumeLoop(batch, num, sha),
          resumeStranded: (batch, num, sha, base, current) =>
            resumeStranded(worker, batch, num, sha, base, current),
          canRetryTimeout: (batch) => worker.canRetryTimeout(batch),
          currentHold: (batch, queuedPR) => worker.currentLoopHold(batch, queuedPR),
        },
        env: process.env,
        ready: (repo) => {
          const controls = worker.controls.read();
          return configured && apps.writable(repo) && !controls.paused && controls.caps[repo] !== 0;
        },
      },
    );
    wireLoopCoordination({
      worker,
      dashboard: panel,
      loops,
      loopApps: apps,
      stopped,
      refreshGitHub: canRefreshGitHub,
    });
    loops.draining = draining;
    loops.activity = worker.activity;
    loops.afterProject = async (repo) => {
      if (repo === ownRepo && apps.writable(repo)) await panel.advanceLoopPRs();
    };
    const selection = () =>
      JSON.stringify(
        registrations(worker.q.db)?.map(({ repo, workspace, status, workflow_sha }) => [
          repo,
          workspace,
          status,
          workflow_sha,
        ]),
      );
    const discovery = lifecycle.schedule({
      name: "registry",
      intervalMs: 120000,
      run: async () => {
        const before = selection();
        await apps.migrate();
        if (before !== selection()) {
          loops.syncProjects(true);
          panel.wake();
        }
      },
    });
    lifecycle.onShutdown(() => clearTimeout(startDiscovery));
    const startDiscovery = setTimeout(() => void discovery.start(), 120000);
  } else {
    if (registry) throw Error("Stitch credentials required for imported projects");
    wireLoopCoordination({
      worker,
      dashboard: panel,
      stopped,
      refreshGitHub: false,
    });
  }
  const dependencies = new Dependencies(
    worker.q.db,
    panel.repos,
    undefined,
    undefined,
    process.env,
  );
  dependencies.draining = draining;
  dependencies.activity = worker.activity;
  releases.activity = worker.activity;
  coordinateWork(worker, releases, dependencies, panel.loops, () => panel.reviewOwner());
  if (panel.loopApps?.unified)
    worker.turns.planner = {
      db: worker.q.db,
      limit: () => worker.controls.read().parallelBatches,
      elapsed: (r, since) => worker.controls.elapsed(r, since),
    };
  if (rollout) {
    const blocked = worker.turns.blocked;
    worker.turns.blocked = (repo, flow) => {
      if (locked() || blocked(repo, flow)) return true;
      if (!draining()) return false;
      if (flow === "dependency") return !dependencies.busy(repo);
      if (flow === "release") return !releases.listActive([repo]).some((x) => x.state !== "queued");
      if (flow === "batch")
        return !worker.projectCIWait(repo) && !worker.findActive().some((b) => b.repo === repo);
      // Keep collecting existing Loop work without starting another project.
      return !rollout.snapshot()?.projects.includes(repo);
    };
    lifecycle.suspended = locked;
  }
  panel.loops?.poll();
  const dependenciesTask = lifecycle.schedule({
    name: "dependencies",
    intervalMs: dependencyRetryMs,
    run: () =>
      worker.activity.poll("Revisar actualizaciones de Dependabot", async () => {
        try {
          return await dependencies.tick(
            (r) =>
              releases.listActive().some((x) => x.repo === r && publishing(x)) ||
              worker.findActive().some((b) => b.repo === r) ||
              !!worker.projectCIWait(r),
          );
        } catch {
          worker.activity.record("Dependabot · Comprobación aplazada");
          console.warn("Dependabot scan deferred");
          return undefined;
        }
      }),
  });
  if (configured) void dependenciesTask.start();
  const postMergeTask = lifecycle.schedule({
    name: "post-merge",
    intervalMs: 180_000,
    run: () =>
      worker.activity.poll("Verificar CI después del merge", () =>
        panel.postMerge.poll(panel.scopes, releaseRepos, worker.activity),
      ),
  });
  if (configured && panel.login.ready) void postMergeTask.start();
  // Background work is independent from the release/CI cycle.
  const resolvedWorkspace = (repo: string) => panel.loopApps?.workspaceFor(repo) ?? workspace(repo);
  const writeStopped = (r: string) =>
    lifecycle.isStopping || stopped(r) || panel.loopApps?.writable(r) === false;
  const verifyWritable = async (r: string, ws: string) =>
    panel.loopApps ? panel.loopApps.verifyWritable(r, ws) : workspace(r) === ws;
  const prepared = new Map<string, number>();
  const onboardTask = lifecycle.schedule({
    name: "onboard",
    intervalMs: 600_000,
    run: () =>
      worker.activity.poll("Configurar proyectos importados", async () => {
        for (const r of additions) {
          if (lifecycle.isStopping || draining()) return;
          if (stopped(r)) continue;
          try {
            if (!prepared.has(r)) {
              register(r);
              const moved = await prepareRepository(r, worker.client(r));
              prepared.set(r, moved.length);
              preparedRepos.add(r);
              worker.activity.record(r + " · Proyecto configurado");
              console.log("Onboarded", r, moved);
            }
            const ready = routinesReady(r, process.env);
            if (
              (panel.loopApps?.writable(r) || ready) &&
              additions.includes(r) &&
              !writers.includes(r)
            )
              writers.push(r);
            if (writeStopped(r)) continue;
            const ws = resolvedWorkspace(r);
            const delivery = await notifyPolicy(worker.q.db, r, ws, token, {
              verifyWritable: () => verifyWritable(r, ws),
              canSend: () => !writeStopped(r) && resolvedWorkspace(r) === ws,
              activity: worker.activity,
            });
            panel.onboarding[r] = {
              status: "ok",
              routinesReady: ready,
              redirectedPRs: prepared.get(r) ?? 0,
              policyDelivery: delivery as PolicyDeliveryState,
            };
          } catch (e) {
            const raw = e instanceof Error ? e.message : "unknown";
            panel.onboarding[r] = {
              status: "error",
              errorCode: classifyOnboardingError(e),
            };
            worker.activity.record(r + " · Error al configurar el proyecto");
            console.warn("Onboarding", r, raw);
          }
        }
      }),
  });
  const reconcileTask = lifecycle.schedule({
    name: "reconcile-pulls",
    intervalMs: 300_000,
    run: () =>
      worker.activity.poll("Revisar destinos de PRs e integraciones anteriores", async () => {
        if (draining()) return;
        await mapWithConcurrency(
          [...writers],
          3,
          async (r) => {
            if (lifecycle.isStopping) return;
            try {
              if (stopped(r)) return;
              const moved = await retarget(r, worker.client(r));
              if (moved.length) {
                worker.activity.record(r + " · PRs redirigidos a develop · " + moved.length);
                console.log("Stitch fallback", r, "main -> develop", moved);
              }
            } catch (e) {
              worker.activity.record(r + " · Error al revisar destinos de PRs");
              console.warn(
                "Cannot route Stitch PRs",
                r,
                e instanceof Error ? e.message : "unknown",
              );
            }
            try {
              if (lifecycle.isStopping) return;
              const closed = await maintainPulls(worker, r);
              if (closed.length) {
                worker.activity.record(
                  r + " · Integraciones anteriores cerradas · " + closed.length,
                );
                console.log("Retired superseded integrations", r, closed);
              }
            } catch {
              worker.activity.record(r + " · Mantenimiento de PRs aplazado");
              console.warn("PR maintenance deferred", r);
            }
          },
          () => lifecycle.isStopping,
        );
        if (lifecycle.isStopping) return;
        await releases.maintainRepos(releaseRepos, {
          concurrency: 3,
          shouldStop: () => lifecycle.isStopping,
          shouldSkip: (r) =>
            stopped(r) ||
            Boolean(worker.projectCIWait(r)) ||
            worker.findActive().some((b) => b.repo === r),
          onEnqueued: () => panel.wake(),
          onError: (r) => {
            worker.activity.record(r + " · Mantenimiento de releases aplazado");
            console.warn("Release maintenance deferred", r);
          },
        });
      }),
  });
  initFeedbackTable(worker.q.db);
  const feedbackTask = lifecycle.schedule({
    name: "feedback",
    intervalMs: 300_000,
    run: () =>
      worker.activity.poll("Sincronizar políticas y comentarios de Stitch", async () => {
        if (draining()) return;
        const policyRepos = panel.scopes.filter((r) => r !== ownRepo);
        await syncPolicies({
          db: worker.q.db,
          repos: policyRepos,
          configuredWorkspace: (r) => (panel.loopApps ? "" : workspace(r)),
          importedWorkspace: (r) => panel.loopApps?.workspaceFor(r) || "",
          verifyImportedWritable: verifyWritable,
          token,
          stopped: writeStopped,
          activity: worker.activity,
        });
        if (lifecycle.isStopping) return;
        await sweepFeedback(worker.q.db, panel.scopes, resolvedWorkspace, token, {
          request: fetch,
          stopped: writeStopped,
          activity: worker.activity,
          verifyWritable,
        });
      }),
  });
  if (process.env.GITHUB_TOKEN && (additions.length || panel.loopApps)) void onboardTask.start();
  if (process.env.GITHUB_TOKEN && (requested.length || releaseRepos.length || panel.loopApps))
    void reconcileTask.start();
  if (process.env.GITHUB_TOKEN && token && (enabled.length || panel.loopApps))
    void feedbackTask.start();
  if (process.env.GITHUB_TOKEN && panel.login.ready) {
    // Discover PRs for every import, regardless of integration capabilities.
    panel.metrics.activity = worker.activity;
    void panel.metrics.poll(
      () => panel.scopes,
      stopped,
      fetch,
      panel.loops ? "loop" : "standard",
      () => panel.refreshBillingRoute(),
    );
  }
  const releaseHistory =
    process.env.GITHUB_TOKEN && panel.login.ready
      ? lifecycle.once(() =>
          worker.activity.run("Cargar historial de releases", () =>
            releases.loadHistory(releaseRepos),
          ),
        )
      : undefined;
  releaseHistory?.();
  const server = Bun.serve({
    maxRequestBodySize: 4096,
    hostname: "0.0.0.0",
    port: 3180,
    fetch: (req) => {
      if (new URL(req.url).pathname.startsWith("/dashboard")) {
        if (req.method === "POST") {
          if (locked()) return new Response("Actualización en curso", { status: 503 });
          return lifecycle.track(panel.handle(req));
        }
        return panel.handle(req);
      }
      return statusResponse(req, panel.lastTick, {
        configured,
        paused: worker.controls.stopped("*"),
      });
    },
  });
  console.log(
    "Batches",
    panel.participants.join(","),
    "Nightly 23:00 America/Argentina/Buenos_Aires",
    releaseRepos.join(","),
  );
  const pauses = {
    unconfigured: [
      "Faltan credenciales o proyectos",
      "Paused: credentials or enabled repositories missing",
    ],
    paused: ["Pausa global", "Worker tick skipped: global pause active"],
  };
  let lastPause: keyof typeof pauses | undefined;
  let lastCycle: string | undefined;
  const mainTask = lifecycle.schedule({
    name: "worker",
    intervalMs: 120_000,
    run: async () => {
      let delay = 120_000;
      try {
        const pause = !configured
          ? "unconfigured"
          : worker.controls.stopped("*")
            ? "paused"
            : undefined;
        if (pause) {
          if (lastPause !== pause) {
            const [description, diagnostic] = pauses[pause];
            worker.activity.record("Ciclo omitido · " + description);
            console.log(diagnostic);
            lastPause = pause;
            lastCycle = undefined;
          }
        } else {
          lastPause = undefined;
          await worker.activity.poll("Comprobar releases y despliegues", () =>
            releases.tick(releaseRepos),
          );
          if (lifecycle.isStopping) return delay;
          const current = releases.listActive();
          const releasePending = current.some(
            (x) =>
              ["queued", "creating", "checking", "merging", "monitoring"].includes(x.state) &&
              releaseRepos.includes(x.repo) &&
              !stopped(x.repo),
          );
          await worker.activity.poll("Procesar lotes de integración", () =>
            worker.tick(writers, panel.participants),
          );
          if (!worker.controls.stopped("*")) panel.lastTick = Date.now();
          const budget = worker.budget(panel.participants);
          const usage = panel.loopApps && projectUsage(worker.q.db);
          if (usage) budget.activeRepos = usage.active.map((p) => p.repo);
          delay = worker.delayMs(panel.participants, releasePending, budget);
          const cycle = JSON.stringify({
            ...budget,
            nextDelayMs: mainTask.isWakeRequested() ? 0 : delay,
          });
          if (cycle !== lastCycle) {
            if (usage) console.log("Planner projects", JSON.stringify(usage));
            console.log("Worker tick complete", cycle);
            lastCycle = cycle;
          }
        }
      } catch (e) {
        worker.activity.record("Error en el ciclo del worker");
        console.error(e instanceof Error ? e.message : "worker error");
      }
      return delay;
    },
  });
  panel.wake = () => mainTask.wake();
  worker.onWake = () => panel.wake();
  if (rollout) {
    // A replacement must open the original queue and run a read-only
    // readiness pass before the controller can release it for writes.
    const probe = () => {
      if (!locked()) return;
      worker.budget(panel.participants);
      releases.listActive();
      projectUsage(worker.q.db);
      panel.lastTick = Date.now();
    };
    probe();
    const timer = setInterval(probe, 60_000);
    const control = serveRollout(rollout, () => {
      releaseHistory?.();
      panel.wake();
      panel.loops?.wake();
    });
    lifecycle.onShutdown(() => {
      clearInterval(timer);
      return control.stop();
    });
  }
  if (panel.loopApps) {
    // SSH completions happen on a different SQLite connection. Coalesce
    // notifications without running a new inventory poll on an idle system.
    const completions = worker.q.db.query<{ n: number }, []>(
      "SELECT coalesce(sum(completed),0) n FROM project_registry",
    );
    let last = completions.get()!.n;
    const refill = setInterval(() => {
      const n = completions.get()!.n;
      if (last === n || lifecycle.isStopping) return;
      last = n;
      panel.loops?.wake();
      panel.wake();
    }, 2000);
    lifecycle.onShutdown(() => clearInterval(refill));
  }
  lifecycle.onShutdown(() => server.stop(false));
  if (panel.loops) lifecycle.onShutdown(() => panel.loops!.stop());
  lifecycle.onShutdown(() => panel.metrics.stop());
  const handleSignal = (signal: NodeJS.Signals) => {
    if (lifecycle.isStopping) return;
    console.log("Shutting down", signal);
    void lifecycle.shutdown().then((drained) => {
      if (drained) {
        try {
          worker.q.db.close();
        } catch {
          console.warn("Failed to close SQLite cleanly");
        }
      } else {
        console.warn("Shutdown timeout reached with active tasks");
      }
      process.exit(drained ? 0 : 1);
    });
  };
  process.on("SIGTERM", handleSignal);
  process.on("SIGINT", handleSignal);
  await mainTask.start();
} else throw Error("Unknown command");
