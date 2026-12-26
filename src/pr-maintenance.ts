import { writablePR } from "./candidate";
import { mapWithConcurrency } from "./concurrency";
import type { ClassifiedRow } from "./dashboard-query";
import { type API, changesRequested, isGitHubRefusal } from "./github";
import { approvedBatch, batchBranch } from "./pc-ci";
import type { Processing } from "./processing";
import { collect, fullName, type Pull, type Repo } from "./queue";
import { oid } from "./review-patch";
import { type Batch, resultError, type Worker } from "./worker";

function owned(b: Batch, p: any) {
  const repo = fullName(b.repo);
  // Early integrations ended immediately after the last SHA. Require the
  // complete ordered origin list, including for the current folded format.
  const body = typeof p?.body === "string" ? p.body.replaceAll("\r\n", "\n") : "";
  const origins = body.match(/^#\d+ [0-9a-f]{40}$/gm) ?? [];
  const records = "\n" + origins.join("\n");
  const legacy = body.trimEnd().endsWith(records);
  const folded = body
    .trimEnd()
    .endsWith(
      "<details>\n<summary>Commits de origen</summary>\n\n```text" +
        records +
        "\n```\n\n</details>",
    );
  return (
    !b.direct &&
    (b.reviewVerdict === "ok" || b.reviewVerdict === undefined) &&
    !!b.session &&
    !!b.pr &&
    !!b.items.length &&
    /^[0-9a-f]{32}$/.test(b.id) &&
    !!b.head &&
    oid.test(b.head) &&
    p?.number === b.pr &&
    p.user?.login === repo.split("/")[0] &&
    p.base?.ref === "develop" &&
    p.base.repo?.full_name === repo &&
    p.head?.repo?.full_name === repo &&
    p.head.ref === batchBranch(b) &&
    p.head.sha === b.head &&
    p.title === "feat: integrate Stitch " + b.items.map((i) => "#" + i.pr).join(", ") &&
    body.startsWith("Stitch batch " + b.id + "\n") &&
    (legacy || folded) &&
    origins.length === b.items.length &&
    b.items.every((i, n) => oid.test(i.head_sha) && origins[n] === "#" + i.pr + " " + i.head_sha)
  );
}

function untouched(b: Batch, p: any) {
  return (
    owned(b, p) &&
    p.state === "open" &&
    p.merged === false &&
    p.draft === false &&
    p.auto_merge === null &&
    (p.comments === 0 || p.comments === 1) &&
    p.review_comments === 0 &&
    p.requested_reviewers?.length === 0 &&
    p.requested_teams?.length === 0 &&
    Array.isArray(p.labels) &&
    p.labels.every((l: { name: string }) => ["stitch-ci", "stitch-ci-pc"].includes(l.name))
  );
}

// Keep human discussion and other automation out of automatic cleanup.
// Check the account, type and preview marker, never the comment text alone.
async function quiet(api: API, pr: number, count: number) {
  if (count === 0) return true;
  const comments = await api("issues/" + pr + "/comments?per_page=100");
  if (!Array.isArray(comments) || comments.length !== 1) return false;
  const { user, body } = comments[0];
  return (
    user?.type === "Bot" &&
    user.id === 35613825 &&
    user.login === "vercel[bot]" &&
    typeof body === "string" &&
    body.startsWith("[vc]: #")
  );
}

async function includesOrigin(api: API, origin: string, head: string) {
  if (origin === head) return true;
  if (!oid.test(head)) return false;
  const compare = await api("compare/" + origin + "..." + head + "?per_page=1");
  return (
    compare.status === "ahead" &&
    compare.behind_by === 0 &&
    compare.base_commit?.sha === origin &&
    compare.merge_base_commit?.sha === origin
  );
}

// A superseded batch is not proof of delivery. Each source must have
// landed on develop, directly or through an exact recorded replacement.
async function delivered(b: Batch, history: Batch[], api: API) {
  const repo = fullName(b.repo);
  const replacements = new Map<string, Promise<boolean>>();
  let undelivered = false;
  const verifyReplacement = (replacement: Batch) => {
    let check = replacements.get(replacement.id);
    if (!check) {
      check = api("pulls/" + replacement.pr).then(
        (result) =>
          owned(replacement, result) && result.state === "closed" && result.merged === true,
      );
      replacements.set(replacement.id, check);
    }
    return check;
  };
  await mapWithConcurrency(
    b.items,
    4,
    async (item) => {
      const p = await api("pulls/" + item.pr);
      if (
        !p.head?.ref?.startsWith("stitch/") ||
        p.number !== item.pr ||
        p.state !== "closed" ||
        p.base?.ref !== "develop" ||
        p.base.repo?.full_name !== repo ||
        (item.branch !== undefined && p.head.ref !== item.branch) ||
        p.head.repo?.full_name !== repo ||
        !(await includesOrigin(api, item.head_sha, p.head.sha))
      ) {
        undelivered = true;
        return;
      }
      if (p.merged === true) return;
      if (p.merged !== false) {
        undelivered = true;
        return;
      }
      const replacement = history.find(
        (x) =>
          x.repo === b.repo &&
          x.state === "done" &&
          !x.direct &&
          x.pr !== b.pr &&
          approvedBatch(x) &&
          x.items.some(
            (i) =>
              i.pr === item.pr &&
              i.head_sha === p.head.sha &&
              (i.branch === undefined || i.branch === p.head.ref),
          ),
      );
      if (!replacement || !(await verifyReplacement(replacement))) {
        undelivered = true;
      }
    },
    () => undelivered,
  );
  return !undelivered;
}

const manual = (reason: string): Processing => ({ status: "manual", reason });
const blocked = (reason: string): Processing => ({ status: "blocked", reason });

// Older workers could mark an integration superseded before reserving
// its replacement. Only an approved original source can leave that state.
export async function resumeStranded(
  worker: Worker,
  b: Batch,
  num: number,
  sha: string,
  base: string,
  current: () => boolean,
) {
  const repo = b.repo;
  const item = b.items.find((i) => i.pr === num && i.head_sha === sha);
  if (
    !item ||
    !approvedBatch(b) ||
    b.state !== "superseded" ||
    b.recovery?.length ||
    b.direct ||
    b.manual ||
    item.queuedReview?.manual ||
    !oid.test(base)
  )
    return false;
  const eligible = () =>
    current() &&
    !worker.controls.stopped(repo) &&
    !worker.requests.pending(repo).some((r) => r.num === num) &&
    JSON.stringify(worker.findById(b.id)) === JSON.stringify(b) &&
    worker.listForPRs(repo, [num])[0]?.id === b.id &&
    !worker.q.db
      .query("SELECT 1 FROM pr_retirements WHERE repo=? AND pr=? AND head=?")
      .get(repo, b.pr, b.head);
  if (!eligible()) return false;
  const api = worker.client(repo);
  const path = "pulls/" + b.pr;
  const conflict = (p: any) =>
    untouched(b, p) && p.mergeable === false && p.mergeable_state === "dirty";
  const p = await api(path);
  if (
    !conflict(p) ||
    !(await quiet(api, b.pr, p.comments)) ||
    (await changesRequested(api, b.pr)) ||
    (await changesRequested(api, num))
  )
    return false;
  const source = await api("pulls/" + num);
  if (
    !writablePR(source, repo, num, sha) ||
    (item.branch && source.head.ref !== item.branch) ||
    (await api("branches/develop")).commit.sha !== base
  )
    return false;
  const latest = await api(path);
  if (!conflict(latest) || latest.body !== p.body || latest.comments !== p.comments) return false;
  return worker.q.db
    .transaction(
      () =>
        eligible() &&
        worker.q.db.run(
          "UPDATE jobs SET state='queued',session=NULL WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state IN ('superseded','queued')",
          [repo, num, sha],
        ).changes === 1,
    )
    .immediate();
}

async function retire(worker: Worker, b: Batch, api: API): Promise<Processing | "closed"> {
  const { db } = worker.q;
  const key = [b.repo, b.pr!, b.head!];
  if (db.query("SELECT 1 FROM pr_retirements WHERE repo=? AND pr=? AND head=?").get(...key))
    return manual("Ya se pidió el cierre. Verificá en GitHub si se reabrió el PR.");
  const path = "pulls/" + b.pr;
  const p = await api(path);
  if (!untouched(b, p) || !(await quiet(api, b.pr!, p.comments)))
    return manual("La integración tiene cambios, comentarios o revisiones pendientes.");
  // The oldest records have no structured verdict. Recheck the original
  // result, including its session, parent and scope, before treating it as OK.
  if (!approvedBatch(b)) {
    const result = await api("commits/" + b.head);
    if (result.sha !== b.head || resultError(b, result, b.proof?.path))
      return manual("No se pudo verificar la aprobación del lote original.");
  }
  const history = worker.listForPRs(
    b.repo,
    b.items.map((i) => i.pr),
  );
  if (!(await delivered(b, history, api)))
    return blocked("Falta confirmar que todos los PRs de origen llegaron a develop.");
  const [hasChangesRequested, isQuiet] = await Promise.all([
    changesRequested(api, b.pr!),
    quiet(api, b.pr!, p.comments),
  ]);
  if (hasChangesRequested) return manual("GitHub registra cambios solicitados en la integración.");
  if (!isQuiet) return manual("Cambió la conversación de la integración.");
  const current = await api(path);
  if (
    !untouched(b, current) ||
    current.body !== p.body ||
    current.comments !== p.comments ||
    worker.controls.stopped(b.repo)
  )
    return blocked("La integración cambió durante la comprobación.");

  // Reserve before PATCH. A timeout or a human reopening the PR must
  // never cause a second automatic close, including after a restart.
  const claim = db.run(
    "INSERT OR IGNORE INTO pr_retirements SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM batches WHERE id=? AND data=?)",
    [...key, Date.now(), b.id, JSON.stringify(b)],
  );
  if (!claim.changes) return blocked("Cambió el lote o ya se reservó el cierre.");
  try {
    const closed = await api(path, "PATCH", { state: "closed" });
    if (!owned(b, closed) || closed.state !== "closed" || closed.merged !== false)
      throw Error("Unconfirmed close");
    return "closed";
  } catch (error) {
    if (isGitHubRefusal(error))
      db.run("DELETE FROM pr_retirements WHERE repo=? AND pr=? AND head=?", key);
    throw error;
  }
}

// These rows are for display only. Never feed a worker branch back into
// the source queue, Loop admissions, conflict fixes or review requests.
export function integrationRows(worker: Worker, repos: Repo[]) {
  const rows: ClassifiedRow[] = [];
  const read = worker.q.db.query<{ data: string }, [string]>(
    "SELECT data FROM open_integrations WHERE repo=?",
  );
  for (const repo of repos) {
    const saved = read.get(repo);
    if (saved) rows.push(...JSON.parse(saved.data));
  }
  return rows;
}

async function evaluate(
  worker: Worker,
  b: Batch,
  p: Pull,
  api: API,
): Promise<Processing | "closed"> {
  if (p.draft) return manual("La integración está en borrador.");
  if (!owned(b, p)) return manual("La integración ya no coincide con el lote registrado.");
  if (b.state === "superseded") return retire(worker, b, api);
  if (["checking", "merging", "closing"].includes(b.state))
    return { status: "active", reason: "El worker comprueba el CI y la integración del lote." };
  return blocked("El lote sigue pendiente. Revisá el intento de integración.");
}

// Independent of review capacity. Finish reading every page before
// publishing the queue snapshot or removing anything from GitHub.
export async function maintainPulls(worker: Worker, repo: Repo) {
  const closed: number[] = [];
  if (worker.controls.stopped(repo)) return closed;
  const api = worker.client(repo);
  const candidates = new Map<number, { batch: Batch; pull: Pull & { updated_at?: string } }>();
  // Queue.replace replaces the sync row atomically. If the ordinary
  // planner published a newer snapshot during pagination, keep that one.
  const sync = worker.q.db.query<{ rowid: number }, [string]>(
    "SELECT rowid FROM syncs WHERE repo=?",
  );
  const previous = sync.get(repo)?.rowid;
  const rows = await collect(repo, async (page) => {
    const pulls = await api("pulls?state=open&per_page=100&page=" + page);
    for (const p of pulls) {
      const id = /^claude\/stitch-([a-f0-9]{32})$/.exec(p.head?.ref)?.[1];
      if (!id || p.head?.repo?.full_name !== fullName(repo)) continue;
      const b = worker.findById(id);
      if (b?.repo === repo && !b.direct && b.pr === p.number)
        candidates.set(p.number, { batch: b, pull: p });
    }
    return pulls;
  });
  if (worker.controls.stopped(repo)) return closed;
  if (sync.get(repo)?.rowid === previous) worker.q.replace(repo, rows);
  const entries = [...candidates.entries()];
  const outcomes = await mapWithConcurrency(
    entries,
    3,
    async ([pr, { batch: b, pull: p }]) => {
      try {
        return await evaluate(worker, b, p, api);
      } catch {
        console.warn("Integration cleanup deferred", repo, pr);
        return blocked("No se pudo confirmar el estado de la integración en GitHub.");
      }
    },
    () => worker.controls.stopped(repo),
  );
  const open: ClassifiedRow[] = [];
  for (let i = 0; i < entries.length; i++) {
    const processing = outcomes[i];
    if (!processing) continue;
    const [pr, { batch: b, pull: p }] = entries[i];
    if (processing === "closed") {
      closed.push(pr);
      continue;
    }
    const changed = b.head !== p.head.sha;
    open.push({
      repo,
      num: pr,
      title: p.title,
      sha: p.head.sha,
      base: p.base.ref,
      updated: p.updated_at ?? new Date(b.started).toISOString(),
      state: "OPEN",
      draft: p.draft,
      modified: changed,
      reviewed: !changed && approvedBatch(b),
      rejected: false,
      githubReviewed: false,
      conflict: false,
      integrated: false,
      batchId: changed ? undefined : b.id,
      originBatchId: b.id,
      batch: undefined,
      preliminary: undefined,
      eligibility: undefined,
      canMerge: false,
      integration: true,
      processing,
    });
  }
  if (!worker.controls.stopped(repo))
    worker.q.db.run("INSERT OR REPLACE INTO open_integrations VALUES(?,?)", [
      repo,
      JSON.stringify(open),
    ]);
  return closed;
}
