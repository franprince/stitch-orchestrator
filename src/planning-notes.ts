import type { Repo } from "./queue";
import type { ReviewRequest } from "./review/review-requests";

export interface PlanNote {
  status: "blocked" | "eligible";
  reason: string;
  until?: number;
  waitingForLoop?: true;
  yieldedRetry?: string;
}

type StoredPlanNote = PlanNote & { at: number };

const sourceKey = (num: number, sha: string) => num + ":" + sha;

export class PlanningNotes {
  private notes = new Map<Repo, Map<string, StoredPlanNote>>();
  private planning = new Set<Repo>();
  private _revision = 0;

  get revision() {
    return this._revision;
  }

  nextExpiry(now: number) {
    let next = Infinity;
    for (const entries of this.notes.values())
      for (const note of entries.values()) {
        const expiry = Math.min(note.at + 5 * 60000 + 1, note.until || Infinity);
        if (expiry > now && expiry < next) next = expiry;
      }
    return Number.isFinite(next) ? next : null;
  }

  isPlanning(repo: Repo) {
    return this.planning.has(repo);
  }

  startPlanning(repo: Repo) {
    this.planning.add(repo);
    this._revision++;
  }

  finishPlanning(repo: Repo) {
    this.planning.delete(repo);
    this._revision++;
  }

  set(repo: Repo, note: PlanNote, source?: { num: number; sha: string }) {
    let notes = this.notes.get(repo);
    if (!notes) {
      notes = new Map();
      this.notes.set(repo, notes);
    }
    notes.set(source ? sourceKey(source.num, source.sha) : "*", {
      ...note,
      at: Date.now(),
    });
    this._revision++;
  }

  get(source: ReviewRequest | Repo): PlanNote | undefined {
    const project = typeof source === "string";
    const notes = this.notes.get(project ? source : source.repo);
    const key = project ? "*" : sourceKey(source.num, source.sha);
    const note = notes?.get(key) ?? notes?.get("*");
    if (!note || Date.now() - note.at > 5 * 60_000 || (note.until && Date.now() >= note.until))
      return;
    return {
      status: note.status,
      reason: note.reason,
      until: note.until,
      ...(note.waitingForLoop && { waitingForLoop: true }),
      ...(note.yieldedRetry && { yieldedRetry: note.yieldedRetry }),
    };
  }

  hasAny(repo: Repo) {
    return Boolean(this.notes.get(repo)?.size);
  }

  hasProjectNote(repo: Repo) {
    return Boolean(this.notes.get(repo)?.has("*"));
  }

  deleteSource(repo: Repo, num: number, sha: string) {
    const key = sourceKey(num, sha);
    if (this.notes.get(repo)?.delete(key)) {
      this._revision++;
      return true;
    }
    return false;
  }

  clear(repo: Repo) {
    if (this.notes.delete(repo)) {
      this._revision++;
      return true;
    }
    return false;
  }
}
