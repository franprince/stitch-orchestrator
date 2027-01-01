import type { Database } from "bun:sqlite";
import { GITHUB_OWNER } from "./config";
import { WrongProject } from "./loop-api";
import {
  DEFAULT_STITCH_BACKOFF_MS,
  postStitchContext,
  recordStitchBackoff,
  recordStitchLimit,
  stitchBackoffUntil,
  stitchWorkspaceUrl,
} from "./stitch";

function policy(repo: string) {
  return [
    `# Integración de Stitch Loop · ${GITHUB_OWNER}/${repo}`,
    "",
    "Usá develop como rama de partida y destino de todos los fixes y features. Creá las propuestas en ramas stitch/ del mismo repositorio y abrí los PRs contra develop. Reservá main para releases creadas desde develop por el orquestador. No hagas merges directos ni despliegues.",
    "",
    "El orquestador reparte el cupo configurable de revisiones entre los proyectos. Proponé cambios pequeños, independientes y con tests. Evitá duplicar trabajo que ya esté en develop o en un PR abierto. Los cambios de backend requieren revisión reforzada. Separá los cambios de base de datos, restauración o migraciones para inspección específica.",
    "",
    "En un lote individual el orquestador puede agregar correcciones al PR original, pedir CI con la etiqueta stitch-ci e integrar ese PR en develop. Dejá esa etiqueta al orquestador. Un PR cerrado también puede haberse integrado en otro PR. Antes de proponer un seguimiento, comprobá el PR y el contenido de develop. Un merge en develop todavía no confirma la publicación en producción.",
  ].join("\n");
}

interface SyncPoliciesOptions {
  activity?: import("./activity").Activity;
  db: Database;
  repos: readonly string[];
  configuredWorkspace: (repo: string) => string;
  importedWorkspace: (repo: string) => string;
  verifyImportedWritable: (repo: string, workspace: string) => Promise<boolean>;
  token: string;
  stopped: (repo: string) => boolean;
  request?: typeof fetch;
  now?: number;
}

// Queue the policy for explicit per-repository workspaces. Never resend an
// ambiguous POST after a crash or timeout.
export async function notifyPolicy(
  db: Database,
  repo: string,
  workspace: string,
  token: string,
  options: {
    request?: typeof fetch;
    now?: number;
    verifyWritable?: () => Promise<boolean>;
    canSend?: () => boolean;
    activity?: import("./activity").Activity;
  } = {},
) {
  const { request = fetch, now, verifyWritable, canSend, activity } = options;
  if (!workspace || !token) return "pending";
  if (stitchBackoffUntil(db, now ?? Date.now()) > 0) return "pending";
  if (canSend && !canSend()) return "pending";
  const root = stitchWorkspaceUrl(workspace);
  db.run(
    "CREATE TABLE IF NOT EXISTS policies(repo TEXT,workspace TEXT,version INTEGER,state TEXT,PRIMARY KEY(repo,workspace,version))",
  );
  const key: [string, string, number] = [repo, workspace, 3];
  const existing = db
    .query<{ state: string }, [string, string, number]>(
      "SELECT state FROM policies WHERE repo=? AND workspace=? AND version=?",
    )
    .get(...key);
  if (existing) return existing.state;
  if (verifyWritable && !(await verifyWritable())) return "pending";
  if (stitchBackoffUntil(db, now ?? Date.now()) > 0) return "pending";
  if (canSend && !canSend()) return "pending";
  if (!db.run("INSERT OR IGNORE INTO policies VALUES(?,?,?,'sending')", key).changes)
    return (
      db
        .query("SELECT state FROM policies WHERE repo=? AND workspace=? AND version=?")
        .get(...key) as { state: string }
    ).state;
  const { state, status, retryAfterMs } = await postStitchContext(
    root,
    token,
    {
      description: `Política de integración para ${GITHUB_OWNER}/${repo}`,
      annotations: { repository: `${GITHUB_OWNER}/${repo}` },
      data: policy(repo),
    },
    request,
    now,
  );
  if (status === 429) {
    recordStitchBackoff(db, now ?? Date.now(), retryAfterMs ?? DEFAULT_STITCH_BACKOFF_MS);
  }
  if (state === "retry")
    db.run("DELETE FROM policies WHERE repo=? AND workspace=? AND version=?", key);
  else
    db.run("UPDATE policies SET state=? WHERE repo=? AND workspace=? AND version=?", [
      state,
      ...key,
    ]);
  activity?.record(repo + " · Política de Stitch · " + state);
  return state;
}

export async function syncPolicies(options: SyncPoliciesOptions) {
  const {
    db,
    repos,
    configuredWorkspace,
    importedWorkspace,
    verifyImportedWritable,
    token,
    stopped,
    request = fetch,
    now,
  } = options;
  for (const r of repos) {
    if (stitchBackoffUntil(db, now ?? Date.now()) > 0) break;
    if (stopped(r)) continue;
    const configured = configuredWorkspace(r);
    const ws = configured || importedWorkspace(r);
    if (!ws) continue;
    try {
      await notifyPolicy(db, r, ws, token, {
        request,
        now,
        verifyWritable: configured ? undefined : () => verifyImportedWritable(r, ws),
        canSend: () =>
          !stopped(r) && (configured ? configuredWorkspace(r) === ws : importedWorkspace(r) === ws),
        activity: options.activity,
      });
    } catch (err) {
      options.activity?.record(r + " · Error al sincronizar políticas de Stitch");
      if (recordStitchLimit(db, err, now)) break;
      if (err instanceof WrongProject) continue;
      console.warn("Stitch policy", r, err instanceof Error ? err.message : "unknown");
    }
  }
}
