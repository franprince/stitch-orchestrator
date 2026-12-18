import {
  classifyReview,
  reviewCredentials,
  type ReviewInput,
} from "./review-model";
import { Queue, targets, type Repo, collect } from "./queue";
import { github, type API } from "./github";
import { randomBytes } from "node:crypto";

type Item = ReviewInput & { pr: number; head_sha: string };
export type Batch = {
  id: string;
  repo: Repo;
  base_sha: string;
  items: Item[];
  review?: ReturnType<typeof classifyReview>;
  attempt: number;
  started: number;
  state: string;
  session?: string;
  pr?: number;
  head?: string;
  previous_pr?: number;
  message?: string;
};
import { checks, actionsGate } from "./ci";
const active = ["awaiting", "checking", "merging", "closing"];
const branch = (b: Batch) => "claude/stitch-" + b.id;
const name = (repo: Repo) => "franprince/" + repo;
export function eligible(p: any, r: Repo, sha: string) {
  return (
    p.state === "open" &&
    !p.draft &&
    p.base.ref === "develop" &&
    p.head.repo?.full_name === name(r) &&
    p.head.ref.startsWith("stitch/") &&
    p.head.sha === sha
  );
}
export function allowed(path: string, repo?: Repo) {
  if (
    (/^(extension|helper)\//.test(path) || /\.(py|html)$/.test(path)) &&
    repo !== "brave-video-downloader"
  )
    return false;
  return (
    /^(src|app|apps|packages|tests?|e2e|docs|components|lib|extension|helper)\/[\w./()@\[\]-]+\.(tsx?|jsx?|css|md|json|py|html)$/.test(
      path,
    ) &&
    !/(^|\/)(api|auth|billing|payments?|checkout|admin|migrations?|security|server|infra|scripts|deploy|package\.json|.*\.config\.|\.\.)|secret|credential|webhook|middleware|manifest\.json|docker|database|password/i.test(
      path,
    )
  );
}
export function validResult(b: Batch, c: any) {
  const paths = new Set(b.items.flatMap((i) => i.paths));
  return (
    (!b.session ||
      c.commit.message
        .split("\n")
        .includes(
          "Claude-Session: https://claude.ai/code/" +
            b.session.replace(/^cse_/, "session_"),
        )) &&
    c.parents?.length === 1 &&
    c.parents[0].sha === b.base_sha &&
    c.commit.message.split("\n")[0] === "Stitch-Result: " + b.id + " ok" &&
    c.files?.length === paths.size &&
    paths.size > 0 &&
    c.files.every(
      (f: any) =>
        paths.has(f.filename) &&
        allowed(f.filename, b.repo) &&
        !f.previous_filename &&
        typeof f.patch === "string",
    ) &&
    c.stats.total <= 2500
  );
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
  constructor(
    public q: Queue,
    public client: (r: Repo) => API = github,
    public request: typeof fetch = fetch,
    private env: Record<string, string | undefined> = process.env,
  ) {
    q.db.exec(
      "CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)",
    );
  }
  all() {
    return this.q.db
      .query<{ data: string }, []>(
        "SELECT data FROM batches ORDER BY rowid DESC",
      )
      .all()
      .map((x) => JSON.parse(x.data) as Batch);
  }
  save(b: Batch, state: string, msg = "") {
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
  async plan(r: Repo) {
    const api = this.client(r),
      items: Item[] = [];
    const rows = await collect(r, (n) =>
      api("pulls?state=open&base=develop&per_page=100&page=" + n),
    );
    this.q.replace(r, rows);
    const candidates = await api("pulls?state=open&base=develop&per_page=100");
    if (
      candidates.length >= 100 ||
      candidates.some(
        (p: any) =>
          p.head.ref.startsWith("claude/stitch-") &&
          !this.all().some(
            (b) =>
              b.repo === r && b.pr === p.number && b.state === "superseded",
          ),
      )
    )
      return;
    const jobs = this.q
      .list()
      .filter((j) => j.repo === r && j.state === "queued" && !j.draft);
    const seen = new Set<string>();
    for (const j of jobs.slice(0, 15)) {
      let p = await api("pulls/" + j.num);
      if (
        !eligible(p, r, j.sha) ||
        !p.changed_files ||
        p.changed_files > 30 ||
        p.additions + p.deletions > 1250
      )
        continue;
      const files = await api("pulls/" + j.num + "/files?per_page=100");
      if (
        files.length !== p.changed_files ||
        files.some(
          (f: any) =>
            !allowed(f.filename, r) ||
            f.previous_filename ||
            seen.has(f.filename),
        )
      )
        continue;
      const paths = files.map((f: any) => f.filename);
      paths.forEach((s: string) => seen.add(s));
      items.push({
        pr: j.num,
        head_sha: j.sha,
        paths,
        lines: p.additions + p.deletions,
        conflict: p.mergeable === false || p.mergeable_state === "dirty",
        incomplete: files.some(
          (f: any) => typeof f.patch !== "string" || f.status === "removed",
        ),
      });
      if (items.length === 2) break;
    }
    if (
      !items.length ||
      (items.length === 1 &&
        Date.now() -
          Date.parse(rows.find((p) => p.number === items[0].pr)!.created_at) <
          3600000)
    )
      return;
    return {
      repo: r,
      base_sha: (await api("branches/develop")).commit.sha,
      items,
    };
  }
  async launch(
    plan: Pick<Batch, "repo" | "base_sha" | "items">,
    previous_pr?: number,
  ) {
    const b: Batch = {
      ...plan,
      attempt: previous_pr ? 2 : 1,
      previous_pr,
      id: randomBytes(16).toString("hex"),
      started: Date.now(),
      state: "awaiting",
    };
    b.review = classifyReview(b.items, b.attempt);
    const { id, token } = reviewCredentials(b.repo, b.review.model, this.env);
    console.log(
      "Review",
      b.repo,
      b.id,
      b.review.model,
      b.review.lines,
      b.review.files,
      b.review.reasons.join(",") || "standard",
    );
    this.save(b, "awaiting");
    const text = JSON.stringify({
      mode: "batch",
      repository: name(b.repo),
      base: "develop",
      base_sha: b.base_sha,
      id: b.id,
      items: b.items.map(({ pr, head_sha }) => ({ pr, head_sha })),
      attempt: b.attempt,
      previous_pr,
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
    if (typeof session === "string" && /^(cse|session)_\w+$/.test(session)) {
      b.session = session;
      this.save(b, "awaiting");
    }
  }
  async fresh(b: Batch, api: API) {
    if ((await api("branches/develop")).commit.sha !== b.base_sha) return false;
    for (const i of b.items)
      if (!eligible(await api("pulls/" + i.pr), b.repo, i.head_sha))
        return false;
    return true;
  }
  async step(b: Batch) {
    const api = this.client(b.repo);
    if (b.state === "awaiting") {
      const refs = await api("git/matching-refs/heads/" + branch(b));
      const ref = refs.find((x: any) => x.ref === "refs/heads/" + branch(b));
      if (!ref) {
        if (Date.now() - b.started > 3600000)
          this.save(b, "hold", "No result after 1h");
        return;
      }
      const c = await api("commits/" + ref.object.sha);
      if (!b.session || !validResult(b, c))
        return this.save(b, "hold", "Blocked or unexpected result");
      if (!(await this.fresh(b, api)))
        return this.save(b, "hold", "Inputs changed");
      b.head = c.sha;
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
            (b.review
              ? "\nReview · " +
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
    if (p.state !== "open" || p.draft || !(await this.fresh(b, api)))
      return this.save(b, "hold", "Candidate or inputs stale");
    if (Date.now() - b.started > 7200000)
      return this.save(b, "hold", "CI timeout");
    let verdict;
    if (b.repo === "nihongo-renshuu") {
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
      try {
        reviewCredentials(b.repo, "opus", this.env);
      } catch {
        return this.save(b, "hold", "Missing Opus routine");
      }
      this.save(b, "superseded");
      await this.launch(
        { repo: b.repo, base_sha: b.base_sha, items: b.items },
        b.pr,
      );
      return;
    }
    if (
      verdict !== "green" ||
      p.mergeable !== true ||
      p.mergeable_state !== "clean"
    )
      return;
    const reviews = await api("pulls/" + b.pr + "/reviews?per_page=100");
    if (
      reviews.length >= 100 ||
      reviews.some((x: any) => x.state === "CHANGES_REQUESTED")
    )
      return this.save(b, "hold", "Review required");
    if (!(await this.fresh(b, api)))
      return this.save(b, "hold", "Inputs changed");
    this.save(b, "merging");
    const m = await api("pulls/" + b.pr + "/merge", "PUT", {
      sha: b.head,
      merge_method: "squash",
    });
    if (m.merged) this.save(b, "closing");
    else this.save(b, "hold", "Merge declined");
  }
  async tick(enabled: Repo[]) {
    const history = this.all();
    const current = history.find((b) => active.includes(b.state));
    if (current) {
      if (enabled.includes(current.repo)) await this.step(current);
      return;
    }
    if (history.filter((b) => Date.now() - b.started < 86400000).length >= 6)
      return;
    const last = history[0]?.repo;
    const pivot = enabled.indexOf(last) + 1;
    for (const r of [...enabled.slice(pivot), ...enabled.slice(0, pivot)]) {
      if (!Object.hasOwn(targets, r) || !checks[r].length) continue;
      const plan = await this.plan(r);
      if (plan) {
        await this.launch(plan);
        return;
      }
    }
  }
}
