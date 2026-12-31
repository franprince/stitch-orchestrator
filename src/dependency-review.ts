import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { runOrderedWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import { dependencyCI, type FailedJob } from "./dependency-ci";
import { type DependencyFile, diagnosis, failureKey } from "./dependency-diagnosis";
import { sensitivePatch } from "./eligibility";
import { type API, changesRequested, dependencyAPI } from "./github";
import { ownRepo } from "./loop-api";
import { projectName } from "./onboard";
import { rotateProjects } from "./project-planner";
import { verifiedProjects } from "./project-registry";
import { fullName } from "./queue";
import { ReviewControls } from "./quota";
import { pcReviewBlocked } from "./repo-turns";
import { workstationProvider } from "./review/contract";
import { fingerprint, LoopEffects, pcOfferCutoff } from "./review/receipts";
import { rejectionLabel } from "./review/review-report";
import { oid, type Patch } from "./review-patch";

export type Dependency = { repo: string; pr: number; branch: string; base: string; head: string };
export const subject = (x: Dependency) => x.repo + "/" + x.pr;
export function projects(db: Database, enabled: string[]) {
  const members = verifiedProjects(db);
  if (members) return new Set(members.map((r) => r.repo));
  const imports = db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='loop_imports'")
    .get()
    ? db
        .query<{ repo: string }, []>("SELECT repo FROM loop_imports")
        .all()
        .map((x) => x.repo)
    : [];
  return new Set([
    ownRepo,
    ...[...enabled, ...imports].filter((r) => r && r !== ownRepo).map(projectName),
  ]);
}
export function active(controls: ReviewControls, repo: string) {
  const settings = controls.read();
  return !settings.paused && settings.caps[repo] !== 0 && !controls.stopped(repo);
}
type Actor = { login: string; id: number; type: string };
const bot = (user?: Actor) =>
  user?.id === 49699333 && user.login === "dependabot[bot]" && user.type === "Bot";
export function candidate(p: any, repo: string) {
  return (
    bot(p?.user) &&
    p.state === "open" &&
    p.draft === false &&
    !p.auto_merge &&
    Number.isSafeInteger(p.number) &&
    p.number > 0 &&
    p.base?.repo?.full_name === fullName(repo) &&
    p.base.ref === "develop" &&
    p.head?.repo?.full_name === fullName(repo) &&
    oid.test(p.head.sha) &&
    /^dependabot\/[A-Za-z0-9_./+-]+$/.test(p.head.ref) &&
    !p.head.ref.includes("..") &&
    p.requested_reviewers?.length === 0 &&
    p.requested_teams?.length === 0 &&
    Array.isArray(p.labels) &&
    !p.labels.some(
      (l: { name: string }) =>
        rejectionLabel(l) ||
        /^(?:do[- ]not[- ]merge|hold|blocked|wip|ignore|invalid)$/i.test(l.name),
    )
  );
}
export async function current(api: API, x: Dependency) {
  const p = await api("pulls/" + x.pr);
  if (
    !(
      candidate(p, x.repo) &&
      p.number === x.pr &&
      p.merged === false &&
      p.head.ref === x.branch &&
      p.head.sha === x.head
    )
  )
    return;
  const [blockedResult, branchResult] = await Promise.allSettled([
    changesRequested(api, x.pr),
    api("branches/develop"),
  ]);
  if (blockedResult.status === "rejected") throw blockedResult.reason;
  if (blockedResult.value) return;
  if (branchResult.status === "rejected") throw branchResult.reason;
  if (branchResult.value.commit.sha === x.base) return p;
}

const manifest =
  /^(?:package(?:-lock)?\.json|bun\.lock|pnpm-lock\.yaml|yarn\.lock|Dockerfile(?:\.[\w-]+)?|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml|requirements[\w.-]*\.txt|pyproject\.toml|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|Gemfile(?:\.lock)?|composer\.(?:json|lock)|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|pom\.xml|[\w.-]+\.(?:gradle(?:\.kts)?|csproj)|gradle\.properties|libs\.versions\.toml)$/i;
function permitted(f: Patch) {
  if (
    !f.filename ||
    !/^[\w./@+-]+$/.test(f.filename) ||
    f.filename.includes("..") ||
    f.status !== "modified" ||
    !oid.test(f.sha ?? "") ||
    !f.patch ||
    sensitivePatch(f.patch)
  )
    return false;
  const edits = f.patch.split("\n").filter((line) => /^[+-]/.test(line));
  if (
    !edits.length ||
    edits.filter((l) => l.startsWith("+")).length !== f.additions ||
    edits.length !== f.additions + f.deletions
  )
    return false;
  if (!f.filename.startsWith(".github/")) return manifest.test(f.filename.split("/").at(-1)!);
  // Workflow changes must exclusively repin existing actions. Never
  // authorize new actions, unpin a SHA or alter the runner or permissions.
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(f.filename)) return false;
  const pins = edits.map(
    (l) => l.match(/^[+-](\s*(?:- )?uses:\s*[\w./-]+@)[a-f0-9]{40}(?:\s+#\s*v?[\d.]+)?\s*$/)?.[1],
  );
  return (
    pins.every(Boolean) &&
    ["+", "-"]
      .map((sign) =>
        pins
          .filter((_, i) => edits[i].startsWith(sign))
          .sort()
          .join("\n"),
      )
      .every((s, _, a) => s === a[0])
  );
}

// Neither a branch prefix nor a PR author alone proves ownership of the
// current tip. Allow a signed sync commit only for our exact recorded parents.
export async function inspect(api: API, effects: LoopEffects, x: Dependency) {
  const p = await current(api, x);
  if (!p || !(p.commits > 0 && p.commits <= 100 && p.changed_files > 0 && p.changed_files <= 100))
    return;
  const [commitsResult, diffResult] = await Promise.allSettled([
    api("pulls/" + x.pr + "/commits?per_page=100"),
    api("compare/" + x.base + "..." + x.head + "?per_page=1"),
  ]);
  if (commitsResult.status === "rejected") throw commitsResult.reason;
  const commits = commitsResult.value;
  if (!Array.isArray(commits) || commits.length !== p.commits || commits.at(-1)?.sha !== x.head)
    return;
  let previous: string | undefined;
  for (const c of commits) {
    if (
      !oid.test(c.sha) ||
      c.commit?.verification?.verified !== true ||
      c.committer?.login !== "web-flow"
    )
      return;
    if (!bot(c.author) || c.parents?.length !== 1) {
      if (!previous || c.author?.login !== GITHUB_OWNER || c.parents?.[0]?.sha !== previous) return;
      if (c.parents.length === 1) {
        const recorded = ["dependency-lock", "dependency-fix"].some((kind) => {
          const receipt = effects.receipt(x.repo, kind, subject(x), "once");
          return receipt?.state === "sent" && receipt.result === c.sha;
        });
        if (!recorded) return;
        previous = c.sha;
        continue;
      }
      if (c.parents.length !== 2) return;
      const record = effects.receipt(
        x.repo,
        "dependency-sync",
        subject(x),
        fingerprint(previous, c.parents[1].sha),
      );
      if (!record || record.state === "retry") return;
    }
    previous = c.sha;
  }
  if (diffResult.status === "rejected") throw diffResult.reason;
  const diff = diffResult.value;
  if (
    diff.base_commit?.sha !== x.base ||
    !oid.test(diff.merge_base_commit?.sha) ||
    !Array.isArray(diff.files) ||
    diff.files.length !== p.changed_files ||
    !diff.files.every(permitted)
  )
    return;
  const composeFiles = (diff.files as Patch[]).filter(
    ({ filename, patch }) => /compose.*\.ya?ml$/i.test(filename) && /postgres:\d+/.test(patch),
  );
  const mounts = new Map<string, boolean>();
  let invalidCompose = false;
  if (composeFiles.length) {
    await runOrderedWithConcurrency(
      composeFiles,
      4,
      ({ filename }) => api("contents/" + filename + "?ref=" + x.head),
      (file, { filename, sha }) => {
        if (
          file.sha !== sha ||
          file.encoding !== "base64" ||
          !file.content ||
          file.content.length > 256000
        ) {
          invalidCompose = true;
          return "stop";
        }
        mounts.set(
          filename,
          /:\/var\/lib\/postgresql\/data\b/.test(Buffer.from(file.content, "base64").toString()),
        );
      },
    );
    if (invalidCompose) return;
  }
  const files = (diff.files as Patch[]).map(({ filename, sha, patch }) => ({
    filename,
    sha,
    patch,
    ...(mounts.get(filename) ? { postgresDataMount: true } : {}),
  }));
  const change = { repo: x.repo, files };
  if (JSON.stringify(change).length > 180000) return;
  return { p, stale: diff.merge_base_commit.sha !== x.base, change, patch: fingerprint(change) };
}

export function diagnosisFor(
  api: API,
  effects: LoopEffects,
  x: Dependency,
  files: DependencyFile[],
  failures: FailedJob[],
) {
  return diagnosis(
    api,
    x,
    files,
    failures,
    !!effects.latest(x.repo, "dependency-fix", subject(x)),
    !!effects.latest(x.repo, "dependency-repair", subject(x)),
  );
}

export type Failure = { attempt: string; revision: string; signature: string; proof: string };
export function offer(db: Database, x: Dependency, patch: string, failure?: Failure) {
  const key = subject(x);
  const kind = failure ? "dependency-diagnosis" : "dependency-review";
  const id = fingerprint(x.repo, kind, key, failure?.revision ?? patch);
  const task = JSON.stringify({
    ...x,
    patch,
    failure: failure?.attempt,
    signature: failure?.signature,
    offered: Date.now(),
    provider: workstationProvider,
    purpose: failure ? "dependency-ci" : "dependabot",
  });
  // Only unsent proposals can be refreshed. A rebase that preserves the
  // screened evidence keeps its decision, including an ambiguous claim.
  db.run(
    `INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'retry',?)
 ON CONFLICT(id) DO UPDATE SET created=excluded.created,result=json_set(excluded.result,'$.offered',coalesce(json_extract(loop_effects.result,'$.offered'),loop_effects.created)) WHERE state='retry'`,
    [id, x.repo, kind, key, Date.now(), task],
  );
  return id;
}

export async function claimDependency(db: Database, enabled: string[], client = dependencyAPI) {
  const rows = db
    .query<{ id: string; result: string; repo: string; created: number }, [number]>(
      "SELECT id,result,repo,created FROM loop_effects WHERE kind IN ('dependency-review','dependency-diagnosis') AND state='retry' AND created>? ORDER BY rowid",
    )
    .all(pcOfferCutoff());
  if (!rows.length) return null;
  const controls = new ReviewControls(db);
  const effects = new LoopEffects(db);
  for (const row of rotateProjects(db, rows)) {
    const x: Dependency & { patch: string; failure?: string; signature?: string } = JSON.parse(
      row.result,
    );
    const ready = () => projects(db, enabled).has(x.repo) && active(controls, x.repo);
    if (
      row.repo !== x.repo ||
      !ready() ||
      !oid.test(x.head) ||
      !oid.test(x.base) ||
      !Number.isSafeInteger(x.pr) ||
      x.pr < 1
    )
      continue;
    try {
      const api = controls.guard(x.repo, client(x.repo));
      const evidence = await inspect(api, effects, x);
      if (
        !evidence ||
        evidence.stale ||
        evidence.p.base.sha !== x.base ||
        evidence.patch !== x.patch
      )
        continue;
      let diagnostic: Awaited<ReturnType<typeof diagnosis>> | undefined;
      if (x.failure) {
        const gate = await dependencyCI(api, x);
        if (gate.state !== "failed" || failureKey(x, x.patch, gate.failures) !== x.failure)
          continue;
        diagnostic = await diagnosisFor(api, effects, x, evidence.change.files, gate.failures);
        if (diagnostic.transient || (x.signature && x.signature !== diagnostic.signature)) continue;
      }
      const live = await current(api, x);
      if (!live || live.base.sha !== x.base) continue;
      const claim = randomBytes(16).toString("hex");
      const result = JSON.stringify({
        ...JSON.parse(row.result),
        claim,
        started: Date.now(),
        proof: diagnostic?.proof,
        canClose: diagnostic?.context.canClose,
        paths: diagnostic
          ? diagnostic.context.fix
            ? [diagnostic.context.fix.path]
            : []
          : evidence.change.files.map((f) => f.filename),
      });
      if (
        db
          .transaction(
            () =>
              ready() &&
              row.created > pcOfferCutoff() &&
              !pcReviewBlocked(db, x.repo, x.pr, { offered: row.created, sha: x.head }) &&
              db.run(
                "UPDATE loop_effects SET state='sent',result=? WHERE id=? AND state='retry' AND result=? AND created=?",
                [result, row.id, row.result, row.created],
              ).changes === 1,
          )
          .immediate()
      )
        return {
          id: row.id,
          claim,
          purpose: diagnostic ? "dependency-ci" : "dependabot",
          context: diagnostic?.context,
          change: evidence.change,
        };
    } catch {
      /* Leave unverified work unclaimed. */
    }
  }
  return null;
}
