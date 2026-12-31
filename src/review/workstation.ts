// Private SSH entry point. The workstation receives only screened evidence.
// Neither the CLI nor the transport can merge, close or edit a pull request.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { inspectSource, writablePR } from "../candidate";
import { claimDependency, projects } from "../dependency-review";
import { sensitivePatch } from "../eligibility";
import { type API, loopPullAPI } from "../github";
import { oldestPullFirst } from "../metrics";
import {
  dispatched,
  independentReview,
  occupiedSlots,
  projectUsage,
  rotateProjects,
  taskRoutine,
} from "../project-planner";
import { openDatabase } from "../queue";
import { ReviewControls } from "../quota";
import { pcReviewBlocked } from "../repo-turns";
import { fromGitHub, oid } from "../review-patch";
import { rolloutLocked } from "../rollout-guard";
import { hasTable } from "../schema";
import type { CodexOffer } from "./codex";
import { githubFeedback } from "./github-review";
import { decision, prepareReview } from "./primary-review";
import { providerFor } from "./providers";
import { loopRole, pcOfferCutoff } from "./receipts";
import { inspectionOnly } from "./review-model";
import { safeSelection, selectionAnswer } from "./selection";
import { routineVote } from "./sessions";

type Offer = {
  id: string;
  repo: string;
  subject: string;
  kind: string;
  created: number;
  result: string;
  review?: CodexOffer;
};
const latest = `rowid=(SELECT rowid FROM loop_effects
  WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
  ORDER BY created DESC,rowid DESC LIMIT 1)`;
const digest = /^[a-f0-9]{64}$/;

function enabledRepos(raw = "") {
  return raw
    .split(",")
    .map((repo) => repo.trim())
    .filter(Boolean);
}

export async function claimCodex(
  db: Database,
  env: Record<string, string | undefined>,
  client: (repo: string, pr: number, sha: string) => API = loopPullAPI,
) {
  const rows = db
    .query<Offer, [number]>(`
      SELECT id,repo,subject,kind,created,result FROM loop_effects e
      WHERE kind IN ('routine-review','routine-scope','routine-selection','routine-opinion','review') AND state='retry' AND created>?
        AND json_extract(result,'$.provider')='codex' AND ${latest}
      ORDER BY created,rowid`)
    .all(pcOfferCutoff());
  if (!rows.length) return null;
  // Reorder only the review slots belonging to the same project. Selection,
  // scope and second opinions keep their original places in the queue.
  const reviews = new Map<
    string,
    { index: number; row: Offer; num: number; createdAt?: string }[]
  >();
  for (const [index, row] of rows.entries()) {
    if (row.kind !== "routine-review") continue;
    row.review = JSON.parse(row.result) as CodexOffer;
    const { pr, createdAt } = row.review;
    const list = reviews.get(row.repo) ?? [];
    list.push({ index, row, num: pr, createdAt });
    reviews.set(row.repo, list);
  }
  for (const list of reviews.values()) {
    const ordered = list.slice().sort(oldestPullFirst);
    for (const [i, { index }] of list.entries()) rows[index] = ordered[i].row;
  }
  const controls = new ReviewControls(db);
  const enabled = enabledRepos(env.ENABLED_REPOS);
  const allowed = projects(db, enabled);
  const snapshotSettings = controls.read();
  if (snapshotSettings.paused) return null;
  const snapshotStops = new Set(controls.stops());
  if (snapshotStops.has("*")) return null;
  const configured = (repo: string, kind: string, settings: ReturnType<ReviewControls["read"]>) => {
    const role = loopRole(kind);
    return !!role && providerFor(settings.projects?.[repo], role).ready(repo, env);
  };
  const readySnapshot = (repo: string, kind: string) =>
    allowed.has(repo) &&
    configured(repo, kind, snapshotSettings) &&
    snapshotSettings.caps[repo] !== 0 &&
    !snapshotStops.has(repo);
  const ready = (repo: string, kind: string, settings = controls.read()) =>
    projects(db, enabled).has(repo) &&
    configured(repo, kind, settings) &&
    !settings.paused &&
    settings.caps[repo] !== 0 &&
    !controls.stopped(repo);
  const usage = projectUsage(db);
  const occupied = new Set([
    ...usage.active.map((p) => p.repo),
    ...usage.background.map((p) => p.repo),
    ...usage.reserved,
    ...usage.locked,
  ]);
  const full = occupiedSlots(usage) >= snapshotSettings.parallelBatches;
  const developShas = new Map<string, string>();
  // Give idle projects first use of the remaining turns.
  for (const row of rotateProjects(db, rows).sort(
    (a, b) => Number(occupied.has(a.repo)) - Number(occupied.has(b.repo)),
  )) {
    const { repo, id } = row;
    if (full && !taskRoutine(row.kind)) continue;
    if (!readySnapshot(repo, row.kind)) continue;
    const candidate = row.review ?? JSON.parse(row.result);
    const identity =
      row.kind === "routine-review" &&
      candidate.purpose === "review" &&
      candidate.autonomous === true &&
      Number.isSafeInteger(candidate.pr) &&
      typeof candidate.identity === "string" &&
      digest.test(candidate.identity)
        ? candidate.identity
        : undefined;
    if (
      occupied.has(repo) &&
      (snapshotSettings.projects?.[repo]?.reviewer !== "codex" ||
        !identity ||
        !independentReview(db, repo, candidate.pr, identity))
    )
      continue;
    const claim = randomBytes(16).toString("hex");
    const take = (result: string) =>
      db
        .transaction(() => {
          const role = loopRole(row.kind);
          const settings = controls.read();
          if (
            pcReviewBlocked(
              db,
              repo,
              candidate.pr,
              row.created,
              settings.projects?.[repo]?.reviewer === "codex" ? identity : undefined,
              row.kind,
              candidate.sha,
            ) ||
            !ready(repo, row.kind, settings) ||
            !role ||
            (row.kind !== "routine-review" &&
              row.kind !== "routine-scope" &&
              settings.projects?.[repo]?.[role] !== "codex")
          )
            return false;
          const claimed =
            db.run(
              `
              UPDATE loop_effects AS e SET state='sent',result=?
              WHERE id=? AND state='retry' AND result=? AND created=? AND created>? AND ${latest}`,
              [result, id, row.result, row.created, pcOfferCutoff()],
            ).changes === 1;
          if (claimed) dispatched(db, repo);
          return claimed;
        })
        .immediate();
    if (taskRoutine(row.kind)) {
      const { purpose, input, count } = candidate;
      const selection = row.kind === "routine-selection";
      if (
        !input ||
        !safeSelection(JSON.stringify(input)) ||
        (selection
          ? purpose !== "selection" ||
            input.repo !== repo ||
            !Array.isArray(input.options) ||
            !input.options.length ||
            input.options.length !== count
          : purpose !== "task" ||
            input.task?.repo !== repo ||
            row.subject.split("/").at(-1) !== input.task.id)
      )
        continue;
      if (take(JSON.stringify({ provider: "codex", purpose, claim, started: Date.now(), count })))
        return { id, claim, purpose, change: input };
      continue;
    }
    const task: CodexOffer = candidate;
    const { pr, sha, base, patch, purpose, context } = task;
    if (
      row.subject !== repo + "/" + pr ||
      row.kind !== "routine-" + purpose ||
      !Number.isSafeInteger(pr) ||
      pr < 1 ||
      !oid.test(sha) ||
      !oid.test(base) ||
      !digest.test(patch) ||
      (purpose === "review" && (!context || task.proof?.patch !== patch)) ||
      sensitivePatch(row.result.replaceAll('\\"', '"'))
    )
      continue;
    let developSha = developShas.get(repo);
    if (developSha !== undefined && developSha !== base) continue;
    try {
      const api = controls.guard(repo, client(repo, pr, sha));
      if (developSha === undefined) {
        const currentSha = (await api("branches/develop"))?.commit?.sha;
        if (typeof currentSha !== "string" || !oid.test(currentSha)) continue;
        developSha = currentSha;
        developShas.set(repo, developSha);
        if (developSha !== base) continue;
      }
      const { item, pull } = await inspectSource(api, repo, pr, sha);
      if (
        !item ||
        item.exampleBlobs ||
        (inspectionOnly(item) && !context?.repairOnly) ||
        !writablePR(pull, repo, pr, sha) ||
        pull.head.ref !== item.branch
      )
        continue;
      const [source, feedback] = await Promise.all([
        fromGitHub(api, repo, base, item),
        purpose === "opinion" ? githubFeedback(api, item) : Promise.resolve(undefined),
      ]);
      const { sha256, evidence } = prepareReview(source);
      if (sha256 !== patch) continue;
      if (
        purpose === "opinion" &&
        (!feedback ||
          feedback.digest !== task.feedback ||
          feedback.requested ||
          (feedback.verdict !== undefined && feedback.verdict !== "uncertain"))
      )
        continue;
      const [freshPull, freshDevelop] = await Promise.all([
        api("pulls/" + pr),
        api("branches/develop"),
      ]);
      const currentDevelopSha = freshDevelop?.commit?.sha;
      if (typeof currentDevelopSha === "string" && oid.test(currentDevelopSha))
        developShas.set(repo, currentDevelopSha);
      if (
        !writablePR(freshPull, repo, pr, sha) ||
        freshPull.head.ref !== item.branch ||
        currentDevelopSha !== base
      )
        continue;
      // Do not hold a SQLite write lock across GitHub reads. A Claude retry,
      // changed task, paused project or second PC must invalidate this claim.
      const result = JSON.stringify({ ...task, claim, paths: item.paths, started: Date.now() });
      if (take(result)) return { id, claim, purpose, context, change: JSON.parse(evidence) };
    } catch {
      // Leave unverifiable proposals unclaimed. Other projects can proceed.
    }
  }
  return null;
}

type Answer = { id: string; claim: string; review: string | null };
export function completeCodex(db: Database, { id, claim, review }: Answer) {
  if (!digest.test(id) || !/^[a-f0-9]{32}$/.test(claim)) return false;
  return db
    .transaction(() => {
      const row = db
        .query<{ result: string }, [string]>(`
      SELECT result FROM loop_effects WHERE id=? AND state='sent'
      AND kind IN ('routine-review','routine-scope','routine-opinion','routine-selection','review','dependency-review','dependency-diagnosis') AND result IS NOT NULL`)
        .get(id);
      if (!row) return false;
      const task = JSON.parse(row.result);
      if (task.provider !== "codex" || task.claim !== claim || task.failed) return false;
      const field = task.purpose === "selection" ? "decision" : "vote";
      let vote: unknown;
      if (typeof review === "string" && review.length <= 4096) {
        try {
          if (task.purpose === "selection") vote = selectionAnswer(review, task.count);
          else if (task.purpose === "task") {
            const result = decision(
              review,
              ["complete", "repair", "obsolete", "wait"] as const,
              [],
            );
            if (
              result.reason.length <= 500 &&
              !sensitivePatch(result.reason) &&
              !/[<>\x60\p{Cc}]|https?:/iu.test(result.reason)
            )
              vote = result;
          } else {
            const result = routineVote(
              review,
              task.paths,
              (task.purpose === "dependency-ci" && task.canClose === true) ||
                task.purpose === "dependabot" ||
                (task.purpose === "review" && !!task.context && !!task.proof),
            );
            if (task.purpose !== "dependency-ci" || result.verdict !== "approve") vote = result;
          }
        } catch {
          // A bad reply cannot release the reservation or replace a valid vote.
        }
      }
      if (task[field]) return JSON.stringify(task[field]) === JSON.stringify(vote);
      if (rolloutLocked(db)) return false;
      const result = JSON.stringify({ ...task, ...(vote ? { [field]: vote } : { failed: true }) });
      if (hasTable(db, "project_registry"))
        db.run(
          "UPDATE project_registry SET completed=completed+1 WHERE repo=(SELECT repo FROM loop_effects WHERE id=?)",
          [id],
        );
      return (
        db.run("UPDATE loop_effects SET result=? WHERE id=? AND state='sent' AND result=?", [
          result,
          id,
          row.result,
        ]).changes === 1 && !!vote
      );
    })
    .immediate();
}

export async function runQueue() {
  let db: Database | undefined;
  try {
    db = openDatabase((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
      create: false,
    });
    const cmd = process.argv[2];
    if (cmd === "claim") {
      const job = await claimCodex(db, process.env);
      console.log(
        JSON.stringify(job ?? (await claimDependency(db, enabledRepos(process.env.ENABLED_REPOS)))),
      );
    } else if (cmd === "complete")
      console.log(completeCodex(db, JSON.parse(await Bun.stdin.text())));
    else process.exitCode = 1;
  } catch {
    console.error("Codex queue unavailable");
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
