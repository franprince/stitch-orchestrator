import type { Database } from "bun:sqlite";
import type { Batch } from "./worker";
import { maxBatchFiles, maxBatchLines } from "./batch-limits";
import { reviewMode } from "./primary-review";
import {
  defaults,
  integrationReview,
  requiresOpus,
  reviewCredentials,
  type Selector,
  type PrimaryModel,
} from "./review-model";

type Env = Record<string, string | undefined>;
type Role =
  | "haiku-review"
  | "sonnet-review"
  | "opus-review"
  | "opus-validation";
export function independentRoutine(repo: string, role: Role, env: Env) {
  const selected = reviewCredentials(repo, role, env);
  const prefix = repo.toUpperCase().replaceAll("-", "_") + "_";
  const own = prefix + role.replace("-", "_").toUpperCase() + "_ROUTINE_ID";
  for (const [key, id] of Object.entries(env)) {
    if (
      key.startsWith(prefix) &&
      key.endsWith("_ROUTINE_ID") &&
      key !== own &&
      id === selected.id
    )
      throw Error("La rutina de revisión debe ser independiente");
  }
  return selected;
}

const configuredKey = (repo: string, env: Env) =>
  env.OPENAI_API_KEY?.trim() ||
  env[repo.toUpperCase().replaceAll("-", "_") + "_ASTRA_API_KEY"]?.trim();

const missingKey = "Falta configurar OPENAI_API_KEY en el servidor.";
export function astraKey(repo: string, env: Env) {
  const key = configuredKey(repo, env);
  if (!key) throw Error(missingKey);
  return key;
}
function available(
  repo: string,
  env: Env,
  model: Parameters<typeof reviewCredentials>[1],
) {
  try {
    if (model === "opus" || model === "sonnet")
      reviewCredentials(repo, model, env);
    else independentRoutine(repo, model, env);
    return true;
  } catch {
    return false;
  }
}

const batchModels = ["sonnet", "opus"] as const;
const primary = ["simple", "standard", "complex"] as const;
const batch = ["standardBatch", "complexBatch"] as const;
const bounds = { lines: maxBatchLines, files: maxBatchFiles };

export class ReviewSelectors {
  constructor(
    private db: Database,
    private env: Env,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS review_selectors(repo TEXT,mode TEXT,revision INTEGER NOT NULL,settings TEXT NOT NULL,PRIMARY KEY(repo,mode))",
    );
  }
  astraUnavailable(repo: string) {
    if (!configuredKey(repo, this.env)) return missingKey;
    if (!this.configured(repo) || !available(repo, this.env, "opus"))
      return "Revisá el modo del proyecto y la rutina de integración de Opus.";
    if (
      reviewMode(repo, this.env) === "github" &&
      !available(repo, this.env, "opus-validation")
    )
      return "Falta la rutina independiente de validación de Opus.";
  }
  // A misconfigured project must not take down the other projects' controls.
  configured(repo: string) {
    try {
      reviewMode(repo, this.env);
      return true;
    } catch {
      return false;
    }
  }
  read(repo: string) {
    const mode = reviewMode(repo, this.env);
    const row = this.db
      .query<
        { revision: number; settings: string },
        [string, string]
      >("SELECT revision,settings FROM review_selectors WHERE repo=? AND mode=?")
      .get(repo, mode);
    const settings: Selector = row ? JSON.parse(row.settings) : { ...defaults };
    return { repo, mode, revision: row?.revision ?? 0, settings };
  }
  view(repo: string) {
    const current = this.read(repo);
    const models: PrimaryModel[] = [];
    if (current.mode === "github") {
      models.push("codex");
      for (const m of ["haiku", "sonnet", "opus"] as const)
        if (available(repo, this.env, `${m}-review` as const)) models.push(m);
      if (configuredKey(repo, this.env)) models.push("astra");
    } else if (current.mode === "codex")
      models.push("haiku", "codex", "sonnet", "opus");
    const integrations = batchModels.filter((m) =>
      available(repo, this.env, m),
    );
    return { ...current, models, integrations, defaults, bounds };
  }

  change(form: URLSearchParams, repos: string[], history: Batch[] = []) {
    const repo = form.get("repo") ?? "";
    if (!repos.includes(repo) || !this.configured(repo))
      return { result: "invalid" } as const;
    const current = this.view(repo);
    if (
      form.get("mode") !== current.mode ||
      form.get("revision") !== String(current.revision)
    )
      return { result: "stale" } as const;
    const settings = { ...defaults };
    for (const name of ["lines", "files"] as const) {
      const value = form.get(name) ?? "";
      if (!/^[1-9]\d*$/.test(value) || Number(value) > bounds[name])
        return { result: "invalid" } as const;
      settings[name] = Number(value);
    }
    for (const name of batch) {
      const model = current.integrations.find((m) => m === form.get(name));
      if (!model) return { result: "invalid" } as const;
      settings[name] = model;
    }
    if (current.mode !== "routine") {
      for (const name of primary) {
        const model = current.models.find((m) => m === form.get(name));
        if (!model) return { result: "invalid" } as const;
        settings[name] = model;
      }
    } else if (primary.some((k) => form.has(k)))
      return { result: "invalid" } as const;
    const action = form.get("action");
    if (action === "preview") {
      const attempts = history
        .filter((b) => b.repo === repo && b.review)
        .slice(0, 20);
      const counts = { opus: 0, sonnet: 0, changed: 0, forced: 0 };
      for (const b of attempts) {
        const { model, reasons } = integrationReview(b, settings);
        if (requiresOpus(reasons)) counts.forced++;
        counts[model]++;
        if (model !== b.review!.model) counts.changed++;
      }
      return { result: "preview", counts } as const;
    }
    if (
      action !== "save" ||
      (primary.some((k) => settings[k] === "astra") &&
        form.get("metered") !== "yes")
    )
      return { result: "invalid" } as const;
    const json = JSON.stringify(settings);
    const res =
      current.revision === 0
        ? this.db.run(
            "INSERT OR IGNORE INTO review_selectors(repo,mode,settings,revision) VALUES (?,?,?,1)",
            [repo, current.mode, json],
          )
        : this.db.run(
            "UPDATE review_selectors SET settings=?,revision=revision+1 WHERE repo=? AND mode=? AND revision=?",
            [json, repo, current.mode, current.revision],
          );
    if (!res.changes) return { result: "stale" } as const;
    return { result: "saved", selector: this.view(repo) } as const;
  }
}
