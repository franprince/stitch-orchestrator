import {
  applyConflict,
  ConflictError,
  type Proposal,
  prepareConflict,
  type Target,
} from "./conflict-merge";
import { type API, conflictAPI } from "./github";
import type { Family } from "./review/conflict-model";
import type { Worker } from "./worker";

type Job = {
  id: string;
  family: Family;
  result: "preparing" | "proposed" | "applying" | "applied" | "unknown" | "error";
  proposal?: Proposal;
  commit?: string;
  error?: string;
};
const key = ({ repo, num, sha }: Target) => repo + "/" + num + "/" + sha;

// The private dashboard has one authorized owner and one server replica.
// Keep code only in memory. Losing a job can never trigger a model call or
// ref update on restart. Status polling is read-only.
export class ConflictFixes {
  private jobs = new Map<string, Job>();
  private _revision = 0;
  client = conflictAPI;
  prepare = prepareConflict;
  apply = applyConflict;
  constructor(private worker: Worker) {}

  get revision() {
    return this._revision;
  }

  status(target: Target) {
    const job = this.jobs.get(key(target));
    if (!job) return { result: "ready" };
    const { result, family, commit, error } = job;
    return { result, family, commit, error };
  }

  change(target: Target, form: URLSearchParams, authorized: () => boolean) {
    const action = form.get("action");
    const k = key(target);
    let job = this.jobs.get(k);
    if (action === "status") {
      const proposal = job?.proposal;
      if (!job || !proposal || job.result !== "proposed") return this.status(target);
      const { model, branch, base, blocks } = proposal;
      return { result: "proposed", id: job.id, model, branch, base, blocks };
    }
    if (!authorized()) return { result: "stale" };
    const done = this.worker.turns.claim(target.repo, "repair");
    if (!done) return { result: "stale" };
    let submitted = false;
    try {
      if (action === "propose") {
        const choice = this.worker.conflictModels
          .options(target.repo)
          .find((m) => m.family === form.get("model"));
        if (!choice || form.get("metered") !== "yes") return { result: "invalid" };
        if (!choice.available || (job && job.result !== "error")) return { result: "stale" };
        job = {
          id: crypto.randomUUID(),
          family: choice.family,
          result: "preparing",
        };
        this.jobs.set(k, job);
        this._revision++;
        const id = job.id;
        setTimeout(() => {
          if (this.jobs.get(k)?.id === id) {
            this.jobs.delete(k);
            this._revision++;
          }
        }, 15 * 60_000).unref();
      } else if (action === "apply" || action === "discard") {
        if (job?.result !== "proposed" || form.get("id") !== job.id) return { result: "stale" };
        if (action === "discard") {
          this.jobs.delete(k);
          this._revision++;
          return { result: "ready" };
        }
        if (form.get("confirm") !== "branch") return { result: "invalid" };
        job.result = "applying";
        this._revision++;
      } else return { result: "invalid" };
      const current = job;
      const pending = this.worker.activity.run(
        target.repo +
          " #" +
          target.num +
          " · " +
          (action === "apply" ? "Aplicar corrección" : "Preparar resolución de conflictos"),
        () =>
          this.run(target, current, () => this.jobs.get(k) === current && authorized()).finally(
            done,
          ),
      );
      submitted = true;
      this.worker.onBackground?.(pending);
      return this.status(target);
    } finally {
      if (!submitted) done();
    }
  }

  private async run(target: Target, job: Job, authorized: () => boolean) {
    try {
      const client = this.worker.controls.guard(target.repo, this.client(target.repo, target.num));
      const api: API = async (path, method = "GET", body) => {
        if (method !== "GET" && !authorized())
          throw new ConflictError("Cambió el estado del PR o de la sesión.");
        return client(path, method, body);
      };
      if (job.result === "preparing") {
        job.proposal = await this.prepare(
          api,
          target,
          job.family,
          this.worker.conflictModels,
          authorized,
        );
        job.result = "proposed";
        this._revision++;
      } else {
        const proposal = job.proposal!;
        delete job.proposal;
        job.commit = await this.apply(api, target, proposal);
        job.result = job.commit ? "applied" : "unknown";
        this._revision++;
      }
    } catch (error) {
      job.result = "error";
      job.error =
        error instanceof ConflictError
          ? error.message
          : "No se pudo verificar la operación con GitHub. Actualizá el panel antes de volver a intentarlo.";
      this._revision++;
    }
  }
}
