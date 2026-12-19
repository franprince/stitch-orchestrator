import { createLimiter, mapWithConcurrency } from "./auto-recovery";
import { inspectConcurrency } from "./batch-limits";
import type { API } from "./github";

// A sync may replace the head commit without touching the sensitive file.
// Bind the exception to the project, PR and exact before/after Git blobs.
// Other files still pass the normal scope, review and CI gates.
const edits = [
  {
    repo: "asaichi-coffee",
    pr: 332,
    path: "apps/frontend/src/features/operations/AdminPage.tsx",
    blob: "191e3f792724c05c941317ffb8e5cac0b2c29432",
    baseBlob: "daa56b20237d621967a1f45848b235893628b8dd",
  },
  // Update ECMAScript parsing and use Vite's own defineConfig.
  {
    repo: "spoty-stats",
    pr: 294,
    path: "eslint.config.js",
    blob: "d88f4e5ebfab90517da8d3b44fcbc9d160034518",
    baseBlob: "1c936e5f34176a5f56168c24e4e9cc2eaee5ba0c",
  },
  {
    repo: "spoty-stats",
    pr: 294,
    path: "vite.config.ts",
    blob: "9818fcb424574662d414314066504775cec70307",
    baseBlob: "a288ae19bdec295c8f56be5aef8fb7e6f3d211c5",
  },
  // Version-only update from 0.2.2 to 0.2.3.
  {
    repo: "brave-video-downloader",
    pr: 230,
    path: "extension/manifest.json",
    blob: "39a7e7f209fcf284b48207db80b6c30a248d3f59",
    baseBlob: "f8a1f7ec0ec427b18b3e06ca611aabb4997d2b15",
  },
  {
    repo: "brave-video-downloader",
    pr: 230,
    path: "package.json",
    blob: "e9a20e027c147dd87de043a3f9113ed2967025db",
    baseBlob: "b9e1084ba2ae6846d9ae51398bc6346b42674261",
  },
];

export function reviewedEdits(repo: string, pr: number) {
  return edits.filter((e) => e.repo === repo && e.pr === pr);
}

export function matchesUIEdit(
  repo: string,
  revision: { pr: number; head_sha: string },
  file: { filename: string; status?: string; sha?: string },
) {
  return (
    /^[a-f0-9]{40}$/.test(revision.head_sha) &&
    file.status === "modified" &&
    reviewedEdits(repo, revision.pr).some((e) => e.path === file.filename && e.blob === file.sha)
  );
}

export async function unchangedUIBase(
  api: API,
  repo: string,
  item: { pr: number; paths: string[] },
  base: string,
  concurrency = inspectConcurrency,
) {
  const protectedFiles = reviewedEdits(repo, item.pr);
  if (!protectedFiles.some((e) => item.paths.includes(e.path))) return true;
  if (!/^[a-f0-9]{40}$/.test(base)) return false;
  if (protectedFiles.some((edit) => !item.paths.includes(edit.path))) return false;
  const limit = createLimiter(concurrency);
  let ok = true;
  await mapWithConcurrency(protectedFiles, concurrency, async (edit) => {
    if (!ok) return;
    const entry = await limit(() => api("contents/" + edit.path + "?ref=" + base));
    if (entry?.type !== "file" || entry.sha !== edit.baseBlob) ok = false;
  });
  return ok;
}
