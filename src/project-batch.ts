import type { Database } from "bun:sqlite";
import { inspectConcurrency, maxBatchSize } from "./batch-limits";
import { type Item, inspectSource, reviewable, screenedBlob, writablePR } from "./candidate";
import { mapWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import { type API, batchPublisher, loopPullAPI } from "./github";
import { loopCI } from "./loop-ci";
import { loopFallback, trustedCI } from "./managed-ci";
import { oldestPullFirst } from "./metrics";
import { createVerifiedCommit, testMerge } from "./original-pr";
import { batchState, ensureBatchState, queueReason, selectedMembers } from "./project-evidence";
import { fullName } from "./queue";
import { githubFeedback } from "./review/github-review";
import { fingerprint, type LoopEffects } from "./review/receipts";
import { batchExclusion, inspectionOnly, largeChange } from "./review/review-model";
import { oid } from "./review-patch";

// Keep some lookahead for overlapping files even in small batches.
export function reviewWindow(size: number) {
  return Math.min(maxBatchSize, Math.max(4, size));
}
export const collectMs = 5 * 60000;
const individualMs = 45 * 60000;
export const separateMs = individualMs;
const operations = ["reviewing", "checking", "merging", "sourceCI"] as const;
type Pending = (typeof operations)[number];
const pendingMs = 60 * 60_000;
// Older selections stored true without an observation time.
type Turn = { pr: number; sha: string; since: number } & Partial<
  Record<Pending, true | { observed: number; recheck?: true }>
>;
const hasPending = (m: Turn) => operations.some((op) => m[op]);

// A long restart is not evidence that a check finished. Keep its marker
// visible to the writer for one pass so a live check can renew it.
function expirePending(member: Turn, now: number) {
  let changed = false;
  for (const op of operations) {
    const marker = member[op];
    if (!marker) continue;
    const observed = marker === true ? member.since : marker.observed;
    if (now - observed < pendingMs) continue;
    if (marker !== true && marker.recheck) delete member[op];
    else member[op] = { observed, recheck: true };
    changed = true;
  }
  return changed;
}
export type Approved = {
  createdAt?: string;
  item: Item;
  base: string;
  check: () => Promise<unknown>;
  refresh?: (previous: string) => Promise<boolean>;
};
export async function checkBatchSources(sources: Approved[]) {
  return (await mapWithConcurrency(sources, inspectConcurrency, (source) => source.check())).every(
    Boolean,
  );
}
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
  // Membership is persisted before the first dispatch, independently of approvals.
  turn?: Turn[];
  // A withdrawn member must not turn a reviewed subset into a new batch.
  selectedCount?: number;
};
const individualExpired = (m: Individual, since: number | undefined, now: number) =>
  m.reviewUntil !== undefined ? now >= m.reviewUntil : now - (since ?? 0) >= individualMs;

const matches = (m: Member, item: Item) => m.pr === item.pr && m.sha === item.head_sha;
const member = ({ item }: Approved) => ({ pr: item.pr, sha: item.head_sha });

function retainMembers(state: BatchState, turn: Turn[]) {
  if (turn.length) {
    // Older snapshots stored just the member list.
    state.selectedCount ??= state.turn?.length ?? turn.length;
    state.turn = turn;
  } else {
    delete state.turn;
    delete state.selectedCount;
  }
}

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
  const held = state.turn?.some(same);
  if (held && state.turn)
    retainMembers(
      state,
      state.turn.filter((m) => !same(m)),
    );
  return !!(waiting || individual || held);
}

// A new Stitch task would occupy the project before the selected PR's
// next poll. Keep existing reviews and CI eligible during the reservation.
export function hasReviewTurn(
  db: Database,
  repo: string,
  workspace?: string,
  now = Date.now(),
  source: "automatic" | "manual" = "automatic",
) {
  if (!workspace) return false;
  const state = batchState(db, repo, workspace);
  if (!state) return false;
  const selected = state.separate?.[0];
  return !!(
    (selected && !individualExpired(selected, state.since, now)) ||
    state.turn?.some(
      (m) => hasPending(m) || (source === "automatic" && !selected && now - m.since < individualMs),
    )
  );
}

type Candidate = Pick<Approved, "item" | "base">;
// Prefer earlier peers on ties. Skip incompatible prefixes and stop once
// no remaining combination can improve the best selection.
export function compatible<T extends Candidate>(offers: T[], size: number, anchorFirst = false) {
  const candidates = offers.slice(0, reviewWindow(size));
  const group: T[] = [];
  let best: T[] = [];
  function search(start: number) {
    if (group.length > best.length) best = group.slice();
    for (let i = start; i < candidates.length; i++) {
      if (best.length >= size || group.length + candidates.length - i <= best.length) break;
      if (anchorFirst && !group.length && i > 0) break;
      const candidate = candidates[i];
      if (!canAppend(group, candidate)) continue;
      group.push(candidate);
      search(i + 1);
      group.pop();
    }
  }
  search(0);
  return best;
}
function canAppend(group: Candidate[], candidate: Candidate) {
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
  const [origin, incomingTrees] = await Promise.all([
    baseTree(),
    mapWithConcurrency(offers, inspectConcurrency - 1, offerTree),
  ]);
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
  private expired = new Set<number>();
  private retained = new Set<number>();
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
  activeMember(pr: number) {
    return !!this.state.active?.members.some((m) => m.pr === pr);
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
  get turnPRs() {
    return selectedMembers(this.state).map((m) => m.pr);
  }
  inTurn(pr: number) {
    return this.turnPRs.includes(pr);
  }
  mustWait(pr: number) {
    const members = selectedMembers(this.state);
    return members.length > 0 && !members.some((m) => m.pr === pr);
  }
  waitingReason() {
    return queueReason(selectedMembers(this.state));
  }
  yielded(pr: number) {
    return this.expired.has(pr);
  }
  retainedTurn(pr: number) {
    return this.retained.has(pr);
  }
  // Reconcile each operation independently. Completing a review releases
  // its protection without clearing a pending check or an uncertain merge.
  setPending(pr: number, sha: string, operation: Pending, active: boolean, observed = this.now) {
    const selected = this.state.turn?.find((m) => m.pr === pr && m.sha === sha);
    if (!selected || !this.current()) return;
    // Re-reading an old merge receipt is not a fresh observation.
    if (active ? this.now - observed >= pendingMs : !selected[operation]) return;
    if (active) selected[operation] = { observed };
    else delete selected[operation];
    this.save();
  }
  // Expire both the priority and the persisted selection before ranking.
  // Never release a live check or uncertain write just because time passed.
  refreshTurn(heads: Map<number, string>, retained: Set<number>) {
    this.retained = retained;
    if (this.integrating || !this.current()) return;
    const state = this.state;
    const solo = state.separate?.[0];
    const turn = state.turn ?? [];
    let changed = false;
    for (const m of turn) if (expirePending(m, this.now)) changed = true;
    // The writer needs every selected source even if only one is running CI.
    if (turn.some((m) => heads.get(m.pr) === m.sha && hasPending(m)))
      for (const m of turn) retained.add(m.pr);
    const canExpire = (m: Member) => !retained.has(m.pr) && heads.get(m.pr) === m.sha;
    if (solo && canExpire(solo) && individualExpired(solo, state.since, this.now))
      this.expired.add(solo.pr);
    for (const m of turn)
      if (canExpire(m) && this.now - m.since >= individualMs) this.expired.add(m.pr);
    const dropSolo = solo && (this.expired.has(solo.pr) || !heads.has(solo.pr));
    if (dropSolo) {
      state.separate!.shift();
      state.since = this.now;
    }
    const dropWait =
      state.waiting &&
      (this.expired.has(state.waiting.member.pr) ||
        heads.get(state.waiting.member.pr) !== state.waiting.member.sha);
    if (dropWait) delete state.waiting;
    const next = turn.flatMap((m) => {
      const sha = heads.get(m.pr);
      if (!sha || this.expired.has(m.pr)) return [];
      return [sha === m.sha ? m : { pr: m.pr, sha, since: this.now }];
    });
    if (
      changed ||
      dropSolo ||
      dropWait ||
      turn.length !== next.length ||
      next.some((m, i) => m !== turn[i])
    )
      this.setTurn(next);
  }

  // Use only source metadata to choose the group.
  // Review and publication independently verify the live inputs.
  async select(
    candidates: Member[],
    client: (repo: string, pr: number, sha: string) => API,
    collect: boolean,
    signal?: AbortSignal,
    reservePeer: (pr: number) => boolean = () => true,
  ): Promise<"selected" | "collecting" | "stale"> {
    const first = candidates[0];
    if (this.turnPRs.length) {
      if (!this.inTurn(first.pr)) return "stale";
      // Split batches and old snapshots can carry a solo without a turn.
      const solo = this.state.separate?.[0];
      if (
        solo &&
        solo.sha === first.sha &&
        !this.state.turn?.length &&
        this.current() &&
        !signal?.aborted
      ) {
        this.lockTurn([first], this.state.since);
        this.save();
      }
      return "selected";
    }
    if (!this.current() || signal?.aborted) return "stale";
    const selection = [first];
    if (this.multiple && (candidates.length > 1 || collect)) {
      const inputs = await mapWithConcurrency(
        candidates.slice(0, reviewWindow(this.size)),
        inspectConcurrency,
        async ({ pr, sha }) => {
          try {
            const source = await inspectSource(client(this.repo, pr, sha), this.repo, pr, sha, {
              signal,
            });
            const base = source.pull?.base?.sha;
            if (source.item && oid.test(base)) return { item: source.item, base: String(base) };
          } catch {
            // A failed speculative read cannot admit a peer or start its review.
          }
        },
        () => !this.current() || !!signal?.aborted,
      );
      if (!this.current() || signal?.aborted) return "stale";
      if (inputs[0]) {
        const group = compatible(
          inputs.filter((v) => v !== undefined),
          this.size,
          true,
        );
        if (group.length > 1) {
          for (const { item } of group.slice(1)) {
            if (!reservePeer(item.pr)) break;
            selection.push({ pr: item.pr, sha: item.head_sha });
          }
        } else if (
          collect &&
          candidates.length === 1 &&
          group.length === 1 &&
          !this.collected(inputs[0])
        ) {
          if (!this.sameWait(inputs[0])) {
            this.state.waiting = { member: first, base: inputs[0].base, since: this.now };
            this.save();
          }
          return "collecting";
        }
      }
    }
    this.lockTurn(selection);
    this.save();
    return "selected";
  }
  releaseFailedTurn() {
    if (!this.integrating && this.current() && !this.state.turn?.some(hasPending)) this.setTurn([]);
  }
  leaveTurn(pr: number) {
    if (this.current() && this.state.turn?.some((m) => m.pr === pr))
      this.setTurn(this.state.turn.filter((m) => m.pr !== pr));
  }
  private setTurn(turn: Turn[]) {
    retainMembers(this.state, turn);
    this.save();
  }
  // Keep the time already spent by each selected source.
  private lockTurn(selected: Member[], since = this.now) {
    // A higher-priority visit can yield without advancing the base. Only
    // consume the collection window when its own member is selected.
    const waiting = this.state.waiting?.member;
    if (waiting && selected.some((m) => m.pr === waiting.pr && m.sha === waiting.sha))
      delete this.state.waiting;
    this.state.turn = selected.map(
      ({ pr, sha }) =>
        this.state.turn?.find((m) => m.pr === pr && m.sha === sha) ?? { pr, sha, since },
    );
    this.state.selectedCount = selected.length;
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
    const w = this.state.waiting;
    if (w?.member.pr === pr) {
      const remaining = Math.max(0, Math.ceil((w.since + collectMs - this.now) / 60000));
      return remaining > 0
        ? "Reuniendo lote · faltan " + remaining + " min para integrar o verificar por separado."
        : "Reuniendo lote · esperando turno de integración.";
    }
    const separateIdx = this.state.separate?.findIndex((m) => m.pr === pr) ?? -1;
    if (separateIdx >= 0) {
      const entry = this.state.separate![separateIdx];
      if (separateIdx === 0 && !g) {
        if (entry.reviewUntil !== undefined) {
          if (this.now >= entry.reviewUntil) {
            return "Revisión pendiente tras actualizar · turno individual vencido.";
          }
          const remaining = Math.ceil((entry.reviewUntil - this.now) / 60000);
          return (
            "Revisión pendiente tras actualizar · quedan " + remaining + " min de turno individual."
          );
        }
        if (individualExpired(entry, this.state.since, this.now)) {
          return "Respaldo individual · ventana vencida.";
        }
        const remaining =
          this.state.since !== undefined
            ? Math.max(0, Math.ceil((this.state.since + separateMs - this.now) / 60000))
            : 0;
        return remaining > 0
          ? "Respaldo individual en curso · quedan " + remaining + " min de ventana."
          : "Respaldo individual en curso.";
      }
      return separateIdx === 0
        ? "En cola de respaldo individual · esperando fin del lote activo."
        : "En cola de respaldo individual (puesto " + (separateIdx + 1) + ").";
    }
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
    if (this.state.waiting && this.turnPRs.length && !this.inTurn(this.state.waiting.member.pr))
      return;
    if (value && !this.sameWait(value)) {
      this.state.waiting = { member: member(value), since: this.now, base: value.base };
      this.save();
    }
  }
  private sameWait(value: Candidate) {
    const { waiting } = this.state;
    return !!waiting && matches(waiting.member, value.item) && waiting.base === value.base;
  }
  private collected(value: Candidate) {
    const { waiting } = this.state;
    return (
      this.size === 1 ||
      (this.state.selectedCount === 1 && this.inTurn(value.item.pr)) ||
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
    const start = offers.findIndex((o) => canAppend([], o));
    return start < 0
      ? []
      : compatible(offers.slice(start), this.size, !this.state.separate?.length);
  }
  // Only offers verified in this cycle can reserve the selection step.
  // advance still validates the live heads and the combined tree.
  private get missingReviews() {
    return this.state.turn?.some((m) => !this.reviewed(m));
  }
  private canStartIndividual(m: Member) {
    return !this.state.waiting || this.inTurn(m.pr);
  }
  get readyToSelect() {
    if (this.integrating || this.missingReviews) return false;
    const chosen = this.candidates(() => true);
    if (chosen.length > 1) return true;
    if (this.state.separate?.length) return false;
    if (chosen.length) return this.collected(chosen[0]);
    return this.individualChecks.some((m) => this.canStartIndividual(m));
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
    this.setTurn([]);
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
      if (!this.retained.has(selected.pr) && individualExpired(selected, state.since, this.now))
        state.separate.shift();
      else if (selected.reviewUntil && this.reviewed(selected))
        state.separate[0] = { pr: selected.pr, sha: selected.sha };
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
      if (
        first.pr !== state.separate[0]?.pr &&
        !valid(first) &&
        state.turn?.some((m) => m.pr === first.pr && m.sha === first.sha)
      )
        this.setTurn([]);
      else this.save();
    }
    if (!state.active) {
      if (this.missingReviews) return;
      // Only the current selection may progress to CI.
      if (state.separate?.length) return;
      const chosen = this.candidates(valid);
      const expected = state.selectedCount ?? state.turn?.length ?? 0;
      if (expected > 1 && chosen.length !== expected) {
        // Never publish a subset. Keep the original count and the surviving
        // heads until the writer reconciles any outstanding checks.
        if (this.current() && !state.turn?.some(hasPending)) this.setTurn([]);
        return;
      }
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
      if (!chosen.length) {
        const individual = this.individualChecks.find(
          (m) => valid(m) && this.canStartIndividual(m),
        );
        if (individual) {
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
        if (!this.current() || !(await checkBatchSources(chosen)) || !this.current()) return;
        if (chosen.length === 1) {
          state.separate = [member(first)];
          state.since = this.now;
        }
        this.lockTurn(chosen.map(member));
        this.db
          .transaction(() => {
            this.save();
            admit(chosen);
          })
          .immediate();
        return;
      }
      if (chosen.length === 1) {
        if (this.collected(first)) {
          state.separate = [member(first)];
          state.since = this.now;
          this.lockTurn([member(first)]);
        } else if (!this.sameWait(first)) {
          state.waiting = { member: member(first), since: this.now, base: first.base };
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
      complete && (await checkBatchSources(offered)) && (await current());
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
