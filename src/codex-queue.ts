// Private SSH entry point. The workstation receives only screened evidence.
// Neither the CLI nor the transport can merge, close or edit a pull request.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { inspectSource, writablePR } from "./candidate";
import { claimDependency, projects } from "./dependency-review";
import { sensitivePatch } from "./eligibility";
import { type API, loopPullAPI } from "./github";
import { type CodexOffer, routineVote, selectionReady } from "./loop-routine";
import { prepareReview } from "./primary-review";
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

export async function claimCodex(
  db: Database,
  env: Record<string, string | undefined>,
  client: (repo: string, pr: number, sha: string) => API,
) {
  const rows = db
    .query<Offer, [number]>(`
      SELECT id,repo,subject,kind,created,result FROM loop_effects e
      WHERE kind IN ('routine-review','routine-scope') AND state='retry' AND created>?
        AND json_extract(result,'$.provider')='codex' AND ${latest}
      ORDER BY created,rowid LIMIT 12`)
    .all(cutoff());
  if (!rows.length) return null;
  const controls = new ReviewControls(db);
  const ready = (repo: string) => {
    const settings = controls.read();
    return (
      selectionReady(repo, env) &&
      !settings.paused &&
      settings.caps[repo] !== 0 &&
      !controls.stopped(repo)
    );
  };
  for (const row of rows) {
    const { repo, id } = row;
    const task: CodexOffer = JSON.parse(row.result);
    const { pr, sha, base, patch, purpose, context } = task;
    if (
      !ready(repo) ||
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
      const pull = await api("pulls/" + pr);
      if (
        !writablePR(pull, repo, pr, sha) ||
        pull.head.ref !== item.branch ||
        (await api("branches/develop")).commit.sha !== base
      )
        continue;
      // Do not hold a SQLite write lock across GitHub reads. A Claude retry,
      // changed task, paused project or second PC must invalidate this claim.
      const claim = randomBytes(16).toString("hex");
      const result = JSON.stringify({ ...task, claim, paths: item.paths, started: Date.now() });
      const taken = db
        .transaction(
          () =>
            ready(repo) &&
            db.run(
              `
              UPDATE loop_effects AS e SET state='sent',result=?
              WHERE id=? AND state='retry' AND result=? AND created=? AND created>? AND ${latest}`,
              [result, id, row.result, row.created, cutoff()],
            ).changes === 1,
        )
        .immediate();
      if (taken) return { id, claim, purpose, context, change: JSON.parse(evidence) };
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
      AND kind IN ('routine-review','routine-scope','dependency-review','dependency-diagnosis') AND result IS NOT NULL`)
        .get(id);
      if (!row) return false;
      const task = JSON.parse(row.result);
      if (task.provider !== "codex" || task.claim !== claim || task.failed) return false;
      let vote: ReturnType<typeof routineVote> | undefined;
      if (typeof review === "string" && review.length <= 4096) {
        try {
          vote = routineVote(
            review,
            task.paths,
            (task.purpose === "dependency-ci" && task.canClose === true) ||
              task.purpose === "dependabot" ||
              (task.purpose === "review" && !!task.context && !!task.proof),
          );
          if (task.purpose === "dependency-ci" && vote.verdict === "approve") vote = undefined;
        } catch {
          // A bad reply cannot release the reservation or replace a valid vote.
        }
      }
      if (task.vote) return JSON.stringify(task.vote) === JSON.stringify(vote);
      const result = JSON.stringify({ ...task, ...(vote ? { vote } : { failed: true }) });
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

export function codexPullClient(
  db: Database,
  enabled: string[],
  client: (repo: string, pr: number, sha: string) => API = loopPullAPI,
) {
  const allowed = projects(db, enabled);
  return (repo: string, pr: number, sha: string) => {
    if (!allowed.has(repo)) throw Error("Unsupported project");
    return client(repo, pr, sha);
  };
}

if (import.meta.main) {
  let db: Database | undefined;
  try {
    db = openDatabase((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
      create: false,
    });
    const cmd = process.argv[2];
    if (cmd === "claim") {
      const enabled = (process.env.ENABLED_REPOS ?? "")
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean);
      const job = await claimCodex(db, process.env, codexPullClient(db, enabled));
      console.log(JSON.stringify(job ?? (await claimDependency(db, enabled))));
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
