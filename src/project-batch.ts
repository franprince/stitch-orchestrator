import type { Database } from "bun:sqlite";
import { type Item, reviewable, screenedBlob, writablePR } from "./candidate";
import { GITHUB_OWNER } from "./config";
import { type API, batchPublisher, loopPullAPI } from "./github";
import { loopCI } from "./loop-ci";
import { loopFallback, trustedCI } from "./managed-ci";
import { oldestPullFirst } from "./metrics";
import { createVerifiedCommit, testMerge } from "./original-pr";
import { batchState, ensureBatchState } from "./project-evidence";
import { fullName } from "./queue";
import { githubFeedback } from "./review/github-review";
import { fingerprint, type LoopEffects } from "./review/receipts";
import { batchExclusion, inspectionOnly, largeChange } from "./review/review-model";
import { oid } from "./review-patch";

const collectMs = 5 * 60000;
const individualMs = 45 * 60000;
type Turn = { pr: number; sha: string; since: number };
export type Approved = {
  createdAt?: string;
  item: Item;
  base: string;
  check: () => Promise<unknown>;
  refresh?: (previous: string) => Promise<boolean>;
};
type Member = { pr: number; sha: string };
type Individual = Member & { reviewUntil?: number };
type Group = {
  base: string;
  members: Member[];
  id: string;
  created: number;
  lastPCWait?: number;
  head?: string;
  pr?: number;
};
export type BatchState = {
  active?: Group;
  waiting?: { member: Member; since: number; base: string };
  separate?: Individual[];
  since?: number;
  // PRs whose review has started. Finish these before picking another.
  turn?: Turn[];
  locked?: boolean;
};
const matches = (m: Member, item: Item) => m.pr === item.pr && m.sha === item.head_sha;
const member = ({ item }: Approved) => ({ pr: item.pr, sha: item.head_sha });

// Only drop the scheduling preference. The PR reservation, review history
// and in-flight integrations are independent of this selection.
export function releaseSelection(state: BatchState, pr: number, sha: string, now: number) {
  if (state.active) return false;
  const same = (m?: Member) => m?.pr === pr && m.sha === sha;
  const waiting = same(state.waiting?.member);
  const individual = same(state.separate?.[0]);
  if (waiting) delete state.waiting;
  if (individual) {
    state.separate!.shift();
    state.since = now;
  }
  return waiting || individual;
}

// A new Stitch task would occupy the project before the selected PR's
// next poll. Keep existing reviews and CI eligible during the reservation.
export function hasIndividualTurn(
  db: Database,
  repo: string,
  workspace?: string,
  now = Date.now(),
) {
  if (!workspace) return false;
  const state = batchState(db, repo, workspace);
  if (!state) return false;
  const selected = state.separate?.[0];
  if (!selected) return false;
  return selected.reviewUntil
    ? now < selected.reviewUntil
    : now - (state.since ?? 0) <= individualMs;
}

// Check up to four already reviewed sources independently of session capacity. Try each
// subset so one large or overlapping change cannot strand a compatible set.
export function compatible(offers: Approved[], size: number, anchorFirst = false) {
  const candidates = offers.slice(0, 4);
  let best: Approved[] = [];
  for (let mask = 1; mask < 1 << candidates.length; mask++) {
    if (anchorFirst && !(mask & 1)) continue;
    const subset = candidates.filter((_, i) => mask & (1 << i));
    if (subset.length > best.length && subset.length <= size && fits(subset)) best = subset;
  }
  return best;
}
function fits(offers: Approved[]) {
  const group: Approved[] = [];
  for (const candidate of offers) {
    const { item, base } = candidate;
    if (
      !item.paths.length ||
      item.incomplete ||
      item.conflict ||
      item.exampleBlobs ||
      inspectionOnly(item) ||
      item.paths.some((p) => !reviewable(p) && !screenedBlob(item, p)) ||
      !Number.isSafeInteger(item.lines) ||
      item.lines! < 0 ||
      !item.branch?.startsWith("stitch/") ||
      item.branch.startsWith("stitch/integration-")
    )
      return false;
    if (
      group.length &&
      (group[0].base !== base ||
        group.some((x) => x.item.pr === item.pr || x.item.head_sha === item.head_sha) ||
        batchExclusion(
          group.map((x) => x.item),
          item,
        ))
    )
      return false;
    group.push(candidate);
  }
  return true;
}

type Blob = { path: string; mode: string; sha: string; type: string };
async function tree(api: API, sha: string) {
  const data = await api("git/trees/" + sha + "?recursive=1");
  if (data.sha !== sha || data.truncated !== false || !Array.isArray(data.tree))
    throw Error("Incomplete tree");
  const files = new Map<string, Blob>();
  for (const b of data.tree as Blob[]) {
    if (b.type === "tree") continue;
    if (!b.path || files.has(b.path) || !oid.test(b.sha)) throw Error("Invalid entry");
    files.set(b.path, b);
  }
  return files;
}

// Use GitHub's test merge for each reviewed head against exactly the same
// develop. Reject any additional change, mode switch or overlapping path.
export async function combinedTree(api: API, offers: Approved[]) {
  const base = offers[0].base;
  const baseTree = async () => {
    const commit = await api("git/commits/" + base);
    if (commit.sha !== base || !oid.test(commit.tree?.sha)) throw Error("Missing base");
    return { sha: commit.tree.sha as string, files: await tree(api, commit.tree.sha) };
  };
  const offerTree = async (offer: Approved) => {
    const pull = await offer.check();
    if (!pull) return;
    const merged = await testMerge(api, pull);
    if (typeof merged === "string") return;
    if (merged.base !== base) return { offer, previous: merged.base };
    return tree(api, merged.tree);
  };
  const [origin, ...incomingTrees] = await Promise.all([baseTree(), ...offers.map(offerTree)]);
  if (incomingTrees.some((t) => !t)) return;
  const stale = incomingTrees.flatMap((t) => (t && "offer" in t ? [t] : []));
  if (stale.length) return stale;
  const original = origin.files;
  const changes = new Map<string, Blob>();
  for (let i = 0; i < offers.length; i++) {
    const incoming = incomingTrees[i];
    if (!(incoming instanceof Map)) return;
    const paths = new Set(offers[i].item.paths);
    for (const [path, next] of incoming) {
      const old = original.get(path);
      if (old?.sha === next.sha && old?.mode === next.mode && old?.type === next.type) continue;
      if (
        !paths.delete(path) ||
        (!reviewable(path) && screenedBlob(offers[i].item, path) !== next.sha) ||
        changes.has(path) ||
        next.mode !== "100644" ||
        next.type !== "blob" ||
        (old && (old.mode !== "100644" || old.type !== "blob"))
      )
        return;
      changes.set(path, { path, sha: next.sha, mode: "100644", type: "blob" });
    }
    for (const path of original.keys()) {
      if (!incoming.has(path)) return;
    }
    if (paths.size) return;
  }
  if (!changes.size) return;
  const result = await api("git/trees", "POST", {
    base_tree: origin.sha,
    tree: [...changes.values()],
  });
  if (!oid.test(result.sha)) throw Error("Invalid combined tree");
  return result.sha as string;
}

export class ProjectBatch {
  private state: BatchState;
  private offers: Approved[] = [];
  private individualChecks: Member[] = [];
  private available?: Map<number, string>;
  private now: number;
  constructor(
    private db: Database,
    private effects: LoopEffects,
    private repo: string,
    private workspace: string,
    private size: number,
    private current: () => boolean,
    private publisher = batchPublisher,
    private pull = loopPullAPI,
    now = Date.now(),
  ) {
    this.now = now;
    ensureBatchState(db);
    this.state = batchState(db, repo, workspace) ?? {};
  }
  private save() {
    this.db.run("INSERT OR REPLACE INTO project_batch_state(repo,workspace,data) VALUES(?,?,?)", [
      this.repo,
      this.workspace,
      JSON.stringify(this.state),
    ]);
  }
  get multiple() {
    return this.size > 1;
  }
  get integrating() {
    return !!this.state.active;
  }
  // A changed head can earn prompt inspection, never the old head's admission.
  replacingIndividual(pr: number, sha: string) {
    const first = this.state.separate?.[0];
    return !this.integrating && first?.pr === pr && first.sha !== sha;
  }
  priority(pr: number, sha: string) {
    const { active, waiting, separate } = this.state;
    const match = (m: Member) => m.pr === pr && m.sha === sha;
    return !!(
      active?.members.some(match) ||
      (!active && ((waiting && match(waiting.member)) || (separate?.[0] && match(separate[0]))))
    );
  }
  // Only an individually selected fallback can use the original PR path.
  solo(pr: number, sha: string) {
    return (
      !this.state.active &&
      this.state.separate?.[0]?.pr === pr &&
      this.state.separate[0].sha === sha &&
      !this.state.separate[0].reviewUntil
    );
  }
  // A selected PR closes the turn. Until then a batch can still collect
  // sources up to its size. Track numbers, so a develop sync keeps its place.
  private get turn() {
    const selected = this.state.active?.members ?? this.selected;
    return selected?.length ? selected : (this.state.turn ?? []);
  }
  // A held, closed or expired selection must not keep the others waiting.
  private get selected() {
    const first = this.state.separate?.[0];
    if (!first || (this.available && !this.available.has(first.pr))) return undefined;
    const expired = first.reviewUntil
      ? this.now >= first.reviewUntil
      : this.now - (this.state.since ?? 0) > individualMs;
    return expired ? undefined : [first];
  }
  get turnPRs() {
    return this.turn.map((m) => m.pr);
  }
  inTurn(pr: number) {
    return this.turnPRs.includes(pr);
  }
  mustWait(pr: number) {
    if (this.inTurn(pr)) return false;
    return (
      this.integrating ||
      !!this.selected ||
      !!(this.state.turn?.length && (this.state.locked || this.state.turn.length >= this.size))
    );
  }
  // Drop PRs that closed, need a person or another commit, or ran out of time.
  refreshTurn(heads: Map<number, string>) {
    this.available = heads;
    const { turn } = this.state;
    if (!turn?.length || !this.current()) return;
    this.setTurn(
      turn.flatMap((m) => {
        const sha = heads.get(m.pr);
        if (!sha) return [];
        if (sha !== m.sha) return [{ pr: m.pr, sha, since: this.now }];
        return this.now - m.since < individualMs ? [m] : [];
      }),
    );
  }
  engage(pr: number, sha: string) {
    if (!this.current() || this.integrating || this.mustWait(pr)) return;
    const turn = this.state.turn ?? [];
    if (!turn.some((m) => m.pr === pr)) this.setTurn([...turn, { pr, sha, since: this.now }]);
  }
  leaveTurn(pr: number) {
    if (this.current() && this.state.turn?.some((m) => m.pr === pr))
      this.setTurn(this.state.turn.filter((m) => m.pr !== pr));
  }
  private setTurn(turn: Turn[]) {
    if (turn.length) this.state.turn = turn;
    else {
      delete this.state.turn;
      delete this.state.locked;
    }
    this.save();
  }
  // Keep the time already spent by each selected source.
  private lockTurn(selected: Member[]) {
    this.state.turn = selected.map(
      ({ pr, sha }) =>
        this.state.turn?.find((m) => m.pr === pr && m.sha === sha) ?? { pr, sha, since: this.now },
    );
    this.state.locked = true;
  }
  individual(pr: number, sha: string) {
    this.individualChecks.push({ pr, sha });
  }
  description(pr: number) {
    const g = this.state.active;
    if (g?.members.some((m) => m.pr === pr))
      return (
        "Lote de " +
        g.members.length +
        " PRs. " +
        (g.pr ? "Verificando CI del PR #" + g.pr + "." : "Preparando integración.")
      );
  }
  offer(value: Approved) {
    if (value.item.incomplete) return this.individual(value.item.pr, value.item.head_sha);
    this.offers.push(value);
  }
  rememberCollection() {
    // Another task can end the pass before advance(). Save only the
    // collection time, never the approval or a reservation.
    if (this.integrating || this.state.separate?.length || !this.current()) return;
    const [value] = this.candidates(() => true);
    if (value && !this.sameWait(value)) {
      this.state.waiting = { member: member(value), since: this.now, base: value.base };
      this.save();
    }
  }
  private sameWait(value: Approved) {
    const { waiting } = this.state;
    return !!waiting && matches(waiting.member, value.item) && waiting.base === value.base;
  }
  private collected(value: Approved) {
    const { waiting } = this.state;
    return (
      this.size === 1 ||
      largeChange(value.item) ||
      (!!waiting && this.sameWait(value) && this.now - waiting.since >= collectMs)
    );
  }
  private candidates(valid: (m: Member) => boolean) {
    const age = (o: Approved) => ({ num: o.item.pr, createdAt: o.createdAt });
    const offers = this.offers
      .filter((o) => valid(member(o)) && !this.state.separate?.some((m) => matches(m, o.item)))
      // Finish a collection already in progress. A previously blocked
      // source must not restart its successor's clock on every poll.
      .sort(
        (a, b) =>
          Number(this.sameWait(b)) - Number(this.sameWait(a)) || oldestPullFirst(age(a), age(b)),
      );
    // Do not let a stream of smaller pairs displace an older solo source.
    // An unusable source cannot anchor a batch.
    const start = offers.findIndex((o) => fits([o]));
    return start < 0
      ? []
      : compatible(offers.slice(start), this.size, !this.state.separate?.length);
  }
  // Only offers verified in this cycle can reserve the selection step.
  // advance still validates the live heads and the combined tree.
  get readyToSelect() {
    if (this.integrating) return false;
    const chosen = this.candidates(() => true);
    if (chosen.length > 1) return true;
    if (this.state.separate?.length) return false;
    if (chosen.length) return this.collected(chosen[0]);
    return !this.state.waiting && this.individualChecks.length > 0;
  }
  reviewed(selected: Member) {
    return (
      this.offers.some((o) => matches(selected, o.item)) ||
      this.individualChecks.some((m) => m.pr === selected.pr && m.sha === selected.sha)
    );
  }
  releasePassive(pr: number, sha: string) {
    if (!this.current() || this.integrating || this.reviewed({ pr, sha })) return;
    if (releaseSelection(this.state, pr, sha, this.now)) this.save();
  }
  get renewedIndividual() {
    const first = this.state.separate?.[0];
    return (
      !this.integrating &&
      first?.reviewUntil &&
      this.now < first.reviewUntil &&
      this.reviewed(first)
    );
  }
  private done(split = false) {
    const group = this.state.active!;
    // A failed combination must not jump ahead of the individual already in flight.
    const hadTurn = this.state.separate?.length;
    if (split) this.state.separate = [...(this.state.separate ?? []), ...group.members];
    if (group.pr && group.head)
      loopFallback(
        this.db,
        this.repo,
        group.pr,
        "stitch/integration-" + group.id,
        group.head,
        group.base,
      ).save();
    if (this.state.separate?.length && (group.pr || !hadTurn)) this.state.since = this.now;
    delete this.state.active;
    this.save();
  }
  // An update receipt identifies the previous head. It only reserves a
  // review turn. The new revision must pass LoopReview before solo CI.
  private resumeUpdate(first: Individual, sha: string): Individual | undefined {
    const update = this.effects.latest(
      this.repo,
      "loop-update-branch",
      this.workspace + "/pr/" + first.pr,
    );
    if (
      update?.state !== "sent" ||
      update.result !== first.sha ||
      update.created < (this.state.since ?? 0) ||
      update.created > this.now
    )
      return;
    const reviewUntil = update.created + 15 * 60000;
    if (this.now < reviewUntil) return { pr: first.pr, sha, reviewUntil };
  }
  async advance(
    heads: Map<number, string>,
    completing?: Member,
    interrupted = false,
    admit?: (selected: Approved[]) => void,
  ) {
    const valid = (m: Member) => heads.get(m.pr) === m.sha;
    const state = this.state;
    if (!state.active && state.separate?.length) {
      const first = state.separate[0];
      const sha = heads.get(first.pr);
      if (sha && sha !== first.sha && !first.reviewUntil) {
        const next = this.resumeUpdate(first, sha);
        if (next) state.separate[0] = next;
      }
      const selected = state.separate[0];
      if (selected.reviewUntil) {
        if (this.now >= selected.reviewUntil) state.separate.shift();
        else if (this.reviewed(selected))
          state.separate[0] = { pr: selected.pr, sha: selected.sha };
      } else if (this.now - (state.since ?? 0) > individualMs) state.separate.shift();
      // A reply to a completion request can temporarily put the selected
      // task back in ACTIVE. Keep its place only, never add it to heads.
      state.separate = state.separate.filter(
        (m) =>
          valid(m) ||
          (m === first &&
            !first.reviewUntil &&
            !heads.has(m.pr) &&
            completing?.pr === m.pr &&
            completing.sha === m.sha),
      );
      if (first !== state.separate[0]) state.since = this.now;
      this.save();
    }
    if (!state.active) {
      // A billing-only task is waiting on its own proof. It cannot join
      // a batch or reserve the entire project while the PC is unavailable.
      const chosen = this.candidates(valid);
      // A running Stitch task excluded the other sources from inspection.
      // An available pass still expires an unmatched wait after 15 minutes.
      if (
        state.waiting &&
        (!valid(state.waiting.member) ||
          (!interrupted &&
            this.now - state.waiting.since > 15 * 60000 &&
            !chosen.some((o) => this.sameWait(o))))
      )
        delete state.waiting;
      if (state.separate?.length && chosen.length < 2) {
        if (chosen.length && !state.waiting)
          state.waiting = { member: member(chosen[0]), since: this.now, base: chosen[0].base };
        this.save();
        return;
      }
      if (!chosen.length) {
        const individual = this.individualChecks.find(valid);
        if (!state.waiting && individual) {
          state.separate = [individual];
          state.since = this.now;
          this.lockTurn([individual]);
        }
        this.save();
        return;
      }
      const first = chosen[0];
      // Decide once, before handing the selected sources to a writer. A
      // previous combined PR always stays with the publisher that opened it.
      if (admit && (chosen.length > 1 || this.collected(first))) {
        if (
          !this.current() ||
          !(await Promise.all(chosen.map((o) => o.check()))).every(Boolean) ||
          !this.current()
        )
          return;
        if (chosen.length === 1) {
          state.separate = [member(first)];
          state.since = this.now;
        }
        this.lockTurn(chosen.map(member));
        delete state.waiting;
        this.db
          .transaction(() => {
            this.save();
            admit(chosen);
          })
          .immediate();
        return;
      }
      if (chosen.length === 1) {
        if (!this.sameWait(first))
          state.waiting = { member: member(first), since: this.now, base: first.base };
        if (this.collected(first)) {
          state.separate = [member(first)];
          state.since = this.now;
          this.lockTurn([member(first)]);
          delete state.waiting;
        }
        this.save();
        return;
      }
      const members = chosen.map(member);
      const id = fingerprint(this.workspace, first.base, members).slice(0, 32);
      if (
        !this.effects.commit(this.repo, () => {
          state.active = { members, id, base: first.base, created: this.now };
          this.lockTurn(members);
          delete state.waiting;
          this.save();
          return true;
        })
      )
        return;
    }
    if (!state.active) return;
    const g = state.active;
    const api = this.publisher(this.repo, g.id);
    const branch = "stitch/integration-" + g.id;
    const current = async () =>
      this.current() && (await api("branches/develop")).commit.sha === g.base && this.current();
    const offered = g.members
      .map((m) => this.offers.find((x) => matches(m, x.item) && x.base === g.base))
      .filter((x): x is Approved => !!x);
    const complete =
      offered.length === g.members.length &&
      compatible(offered, this.size).length === g.members.length;
    if (!this.current()) return;
    // While the PC has no capacity, keep the exact candidate. A saved request
    // alone cannot extend this deadline. Never retain a group beyond one day.
    const hour = 60 * 60000;
    const expired =
      this.now - (g.lastPCWait ?? g.created) > hour || this.now - g.created > 24 * hour;
    const stale = !g.members.every(valid) || !(await current()) || expired;
    if (!this.current()) return;
    if (!g.pr && stale) {
      this.done(expired);
      return;
    }
    const once = async (kind: string, run: () => Promise<string>) => {
      const result = await this.effects.once(this.repo, "group-" + kind, this.workspace, g.id, run);
      if (result.state !== "sent" || !result.result) throw Error("Unconfirmed group " + kind);
      return result.result;
    };
    if (!g.head) {
      if (!complete) return;
      const tree = await combinedTree(api, offered);
      if (!tree) {
        this.done(true);
        return;
      }
      if (Array.isArray(tree)) {
        // Never combine stale trees. A different individual already in CI
        // can change develop again, so let that turn finish first.
        if (!(await current())) return;
        if (tree.some(({ offer }) => !offer.refresh)) {
          this.done(true);
          return;
        }
        if (state.separate?.length) {
          this.done();
          return;
        }
        for (const { offer, previous } of tree) {
          if (!(await current())) return;
          const refreshed = await offer.refresh?.(previous);
          if (!this.current()) return;
          if (!refreshed) {
            this.done(true);
            return;
          }
        }
        // Only a fresh selection can use the updated heads.
        this.done();
        return;
      }
      if (!(await current())) return;
      const message = "Integrate Stitch " + g.members.map((m) => "#" + m.pr).join(", ");
      const parents = [g.base, ...g.members.map((m) => m.sha)];
      const sha = await createVerifiedCommit(api, message, tree, parents);
      if (!sha) throw Error("Unexpected parents");
      g.head = sha;
      this.save();
    }
    const head = g.head!;
    const checkSources = async () =>
      complete &&
      (await Promise.all(offered.map((o) => o.check()))).every(Boolean) &&
      (await current());
    if (!g.pr) {
      if (!(await checkSources()) || !(await trustedCI(api, g.base, head)) || !this.current())
        return;
      const ref = "refs/heads/" + branch;
      await once("ref", async () => {
        const result = await api("git/refs", "POST", { ref, sha: head });
        if (result.ref !== ref || result.object.sha !== head) throw Error("Unexpected ref");
        return head;
      });
      const tip = await api("git/ref/heads/" + branch);
      if (tip.object.sha !== head || !this.current()) return;
      const list = g.members.map((m) => "#" + m.pr).join(", ");
      g.pr = Number(
        await once("open", async () => {
          const p = await api("pulls", "POST", {
            head: branch,
            base: "develop",
            title: "Stitch · " + list,
            body: "Integración automática de " + list + ". CI sobre el resultado combinado.",
          });
          if (
            !Number.isSafeInteger(p.number) ||
            p.number < 1 ||
            p.head.sha !== head ||
            p.head.ref !== branch
          )
            throw Error("Unexpected PR");
          return String(p.number);
        }),
      );
      this.save();
      return;
    }
    const pr = g.pr;
    const client = this.pull(this.repo, pr, head);
    const path = "pulls/" + pr;
    const owned = (p: any) =>
      p.number === pr &&
      p.head?.ref === branch &&
      p.head.sha === head &&
      p.head.repo?.full_name === fullName(this.repo) &&
      p.base?.ref === "develop" &&
      p.base.repo?.full_name === fullName(this.repo) &&
      p.user?.login === GITHUB_OWNER;
    const readyIntegrationPR = (p: any, requireClean = false) =>
      writablePR(p, this.repo, pr, head) &&
      p.head?.repo?.private === true &&
      p.base?.repo?.private === true &&
      !p.requested_reviewers?.length &&
      !p.requested_teams?.length &&
      (!requireClean || (p.mergeable_state === "clean" && p.mergeable === true));
    const p = await client(path);
    if (!owned(p)) return;
    if (p.state === "closed") {
      this.done(!p.merged);
      return;
    }
    if (!readyIntegrationPR(p) || !this.current()) return;
    const fallback = {
      ...loopFallback(this.db, this.repo, pr, branch, head, g.base),
      onPCWait: () => {
        if (!this.current()) return;
        g.lastPCWait = this.now;
        this.save();
      },
    };
    const ci = stale
      ? "stale"
      : await loopCI(client, this.repo, pr, head, g.base, branch, fallback);
    if (!this.current()) return;
    if (ci === "stale" || ci === "failed" || ci === "installation") {
      await once("close", async () => {
        const closed = await client(path, "PATCH", { state: "closed" });
        if (closed.state !== "closed") throw Error("Unconfirmed close");
        return "closed";
      });
      this.done(ci === "failed" || ci === "installation" || expired);
      return;
    }
    if (ci !== "passed" || !complete || !readyIntegrationPR(p, true)) return;
    const feedback = await githubFeedback(client, { pr, head_sha: head });
    if (
      feedback.requested ||
      (feedback.verdict && feedback.verdict !== "ok") ||
      !(await checkSources())
    )
      return;
    const latest = await client(path);
    if (
      !owned(latest) ||
      !readyIntegrationPR(latest, true) ||
      latest.base.sha !== g.base ||
      !(await current())
    )
      return;
    await once("merge", async () => {
      const result = await client(path + "/merge", "PUT", { sha: head, merge_method: "merge" });
      if (result.merged !== true || !oid.test(result.sha)) throw Error("Unconfirmed merge");
      return result.sha;
    });
    this.done();
  }
}
