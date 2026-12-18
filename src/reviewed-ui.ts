import type { API } from "./github";

// These files also contain privileged behavior or accompany backend changes.
// A reviewed edit is bound to its PR, source commit and both Git blob IDs.
// Delete each entry when its PR is closed. Never learn exceptions from a PR.
const edits = [
  // Scroll the selected admin tab into view. Access checks stay untouched.
  {
    pr: 332,
    path: "apps/frontend/src/features/operations/AdminPage.tsx",
    head: "2831eae12c4d1affaa4e03ba36c6d7147bae2184",
    blob: "191e3f792724c05c941317ffb8e5cac0b2c29432",
    baseBlob: "daa56b20237d621967a1f45848b235893628b8dd",
  },
  // Document the delivery-form hints. No payment or order-processing changes.
  {
    pr: 326,
    path: "specs/2026-11-12-configurator-and-checkout/spec.md",
    head: "cb1b59c5274d3449f9e1b21a1287b30fcf6bdc73",
    blob: "c1a4fd8c9f545a478b60f930231f55f87ba0a7cf",
    baseBlob: "f21ba2dccf10c41b4c0dbeea36b7a078cd10ed46",
  },
];
type Revision = { pr: number; head_sha: string };

export function reviewedUI(repo: string, revision: Revision) {
  if (repo !== "asaichi-coffee") return;
  return edits.find(
    (e) => e.pr === revision.pr && e.head === revision.head_sha,
  );
}

export function matchesUIEdit(
  repo: string,
  revision: Revision,
  file: { filename: string; status?: string; sha?: string },
) {
  const edit = reviewedUI(repo, revision);
  return (
    !!edit &&
    file.filename === edit.path &&
    file.status === "modified" &&
    file.sha === edit.blob
  );
}

export async function unchangedUIBase(
  api: API,
  edit: (typeof edits)[number],
  base: string,
) {
  if (!/^[a-f0-9]{40}$/.test(base)) return false;
  const entry = await api("contents/" + edit.path + "?ref=" + base);
  return entry?.type === "file" && entry.sha === edit.baseBlob;
}
