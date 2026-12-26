// Private SSH entry point. The workstation receives only screened evidence.
// Neither the CLI nor the transport can merge, close or edit a pull request.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { inspectSource, writablePR } from "./candidate";
import { claimDependency, projects } from "./dependency-review";
import { sensitivePatch } from "./eligibility";
import { type API, loopPullAPI } from "./github";
import { githubFeedback } from "./github-review";
import { loopRole } from "./loop-effects";
import { type CodexOffer, routineVote, selectionReady } from "./loop-routine";
import { safeSelection, selectionAnswer } from "./loop-selection";
import { decision, prepareReview } from "./primary-review";
import { openDatabase } from "./queue";
import { ReviewControls } from "./quota";
import { inspectionOnly } from "./review-model";
import { fromGitHub, oid } from "./review-patch";

type Offer = {
  id: string;
  repo: string;
  subject: string;
  kind: string;
  created: number;
  result: string;
};
const latest = `rowid=(SELECT rowid FROM loop_effects
  WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
  ORDER BY created DESC,rowid DESC LIMIT 1)`;
const digest = /^[a-f0-9]{64}$/;
const cutoff = () => Date.now() - 300000;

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
      ORDER BY created,rowid LIMIT 12`)
    .all(cutoff());
  if (!rows.length) return null;
  const controls = new ReviewControls(db);
  const enabled = enabledRepos(env.ENABLED_REPOS);
  const ready = (repo: string) => {
    const settings = controls.read();
    return (
      projects(db, enabled).has(repo) &&
      selectionReady(repo, env) &&
      !settings.paused &&
      settings.caps[repo] !== 0 &&
      !controls.stopped(repo)
    );
  };
  for (const row of rows) {
    const { repo, id } = row;
    if (!ready(repo)) continue;
    const claim = randomBytes(16).toString("hex");
    const take = (result: string) =>
      db
        .transaction(() => {
          const role = loopRole(row.kind);
          if (
            !ready(repo) ||
            !role ||
            (row.kind !== "routine-review" &&
              row.kind !== "routine-scope" &&
              controls.read().projects?.[repo]?.[role] !== "codex")
          )
            return false;
          return (
            db.run(
              `
              UPDATE loop_effects AS e SET state='sent',result=?
              WHERE id=? AND state='retry' AND result=? AND created=? AND created>? AND ${latest}`,
              [result, id, row.result, row.created, cutoff()],
            ).changes === 1
          );
        })
        .immediate();
    if (row.kind === "routine-selection" || row.kind === "review") {
      const { purpose, input, count } = JSON.parse(row.result);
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
    const task: CodexOffer = JSON.parse(row.result);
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
    try {
      const api = controls.guard(repo, client(repo, pr, sha));
      const { item } = await inspectSource(api, repo, pr, sha);
      if (!item || item.exampleBlobs || (inspectionOnly(item) && !context?.repairOnly)) continue;
      const { sha256, evidence } = prepareReview(await fromGitHub(api, repo, base, item));
      if (sha256 !== patch) continue;
      if (purpose === "opinion") {
        const feedback = await githubFeedback(api, item);
        if (
          feedback.digest !== task.feedback ||
          feedback.requested ||
          (feedback.verdict !== undefined && feedback.verdict !== "uncertain")
        )
          continue;
      }
      const pull = await api("pulls/" + pr);
      if (
        !writablePR(pull, repo, pr, sha) ||
        pull.head.ref !== item.branch ||
        (await api("branches/develop")).commit.sha !== base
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
      const result = JSON.stringify({ ...task, ...(vote ? { [field]: vote } : { failed: true }) });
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

if (import.meta.main) {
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
