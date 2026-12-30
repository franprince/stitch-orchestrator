import { expect, test } from "bun:test";
import { inspectSource, reviewable, sourceScope } from "./candidate";
import { classify, summarize } from "./metrics";
import { compatible } from "./project-batch";
import { fullName } from "./queue";
import { resultCheck } from "./review/integration";
import { prepareReview } from "./review/primary-review";
import type { Batch } from "./worker";

const repo = "spoty-stats";
const base = "a".repeat(40);
const head = "b".repeat(40);
const blob = "c".repeat(40);
function change(filename: string, before = "before", after = "after") {
  return {
    filename,
    status: "modified",
    sha: blob,
    additions: 1,
    deletions: 1,
    patch: "@@ -1 +1 @@\n-" + before + "\n+" + after,
  };
}
function inventory(...paths: string[]) {
  return summarize(
    {
      number: 8,
      headRefOid: head,
      baseRefName: "develop",
      state: "OPEN",
      isDraft: false,
      files: {
        totalCount: paths.length,
        nodes: paths.map((path) => ({ path, changeType: "MODIFIED" })),
      },
      additions: paths.length,
      deletions: paths.length,
      labels: { nodes: [] },
      reviews: { totalCount: 0 },
      commits: { totalCount: 1 },
    },
    repo,
  );
}
function inspect(...files: ReturnType<typeof change>[]) {
  return inspectSource(
    async (path) =>
      path.includes("/files")
        ? files
        : {
            number: 8,
            state: "open",
            draft: false,
            changed_files: files.length,
            additions: files.length,
            deletions: files.length,
            base: { ref: "develop", sha: base },
            head: { ref: "stitch/test", sha: head, repo: { full_name: fullName(repo) } },
          },
    repo,
    8,
    head,
  );
}
const benign = [
  change("docs/scripts/ejemplo.md"),
  change("tests/secrets.test.ts", "expect(masked).toBe(true)", "expect(masked).toEqual(true)"),
  change("scripts/report.ts", "const columns = 2", "const columns = 3"),
  change("scripts/check.sh", "# Check files", "# Check all files"),
  change("apps/web/package.json", '{"description":"Old"}', '{"description":"New"}'),
  change("extension/manifest.json", '{"name":"Old"}', '{"name":"New"}'),
];
test("preliminary inventory waits for a diff and cannot lift critical protections", async () => {
  const row = inventory(...benign.map((f) => f.filename));
  expect(row.scope?.status).toBe("ok");
  expect(row.eligibility).toMatchObject({ status: "waiting", reason: "patch-review" });
  for (const f of benign) expect(JSON.stringify(row)).not.toContain(f.filename);
  const key = repo + ":8:" + head;
  const verdict = { status: "eligible", source: "worker" } as const;
  expect(classify([row], [], new Map([[key, verdict]]))[0].eligibility).toEqual(verdict);
  const rejected = await inspect(change("scripts/report.ts", "old", "execSync(cmd)"));
  const blocked = new Map([[key, rejected.eligibility!]]);
  const result = classify([row], [], blocked)[0];
  expect(result.scope?.status).toBe("sensitive");
  expect(result.scope?.reason).toContain("ejecución");
  expect(JSON.stringify(result)).not.toContain("execSync");
  expect(JSON.stringify(result)).not.toContain("scripts/report.ts");
  expect(classify([{ ...row, sha: base }], [], blocked)[0].scope?.status).toBe("ok");
  for (const path of [
    ".env",
    "scripts/.env.production",
    ".github/workflows/ci.yml",
    "scripts/.github/example.md",
    "infra/scripts/report.ts",
    "docs/DEPLOY/example.md",
    "scripts/id_rsa",
    "tests/credentials/key.test.ts",
    "secrets/config.json",
    "credentials.txt",
    "scripts/private-key.txt",
    "cert.key",
    "scripts/../package.json",
    "/scripts/example.ts",
    "scripts/bun.lock",
    "scripts/Dockerfile",
    "tests/.env.secret.test.ts",
    "vite.config.ts",
  ]) {
    const critical = inventory("scripts/report.ts", path);
    expect(critical.scope?.status).toBe("sensitive");
    expect(critical.eligibility).toMatchObject({ status: "excluded", restricted: 1 });
    expect((await inspect(benign[2], change(path))).item).toBeUndefined();
  }
});

test("review and integration accept only the screened version of a conditional file", async () => {
  for (const file of benign) {
    const { filename } = file;
    expect(reviewable(filename)).toBeFalse();
    const { item } = await inspect(file);
    expect(item).toBeDefined();
    const source = { repo, base_sha: base, item: item!, files: [file], concurrent: [] };
    expect(prepareReview(source).evidence).toContain(filename);
    expect(() => prepareReview({ ...source, concurrent: [{ ...file }] })).toThrow();
    const batch: Batch = {
      repo,
      id: "diff",
      base_sha: base,
      state: "awaiting",
      attempt: 1,
      started: Date.now(),
      items: [item!],
    };
    const commit = {
      parents: [{ sha: base }],
      commit: { message: "Stitch-Result: diff ok" },
      files: [file],
      stats: { total: 2 },
    };
    expect(resultCheck(batch, commit)).toBeUndefined();
    const offer = { item: item!, base, check: async () => true };
    expect(compatible([offer], 1)).toHaveLength(1);
    for (const bad of [
      { sha: head },
      { sha: "" },
      { previous_filename: "src/file.ts" },
      { patch: file.patch + "\n+extra" },
    ]) {
      const files = [{ ...file, ...bad }];
      expect(() => prepareReview({ ...source, files })).toThrow();
      expect(resultCheck(batch, { ...commit, files })).toBeDefined();
    }
  }
});

test("metadata needs proof of the root key, even in a partial JSON diff", async () => {
  const file = change("package.json");
  const edit = '-  "description": "old",\n+  "description": "new",';
  const patch =
    '@@ -1,5 +1,5 @@\n {\n   "name": "demo",\n' + edit + '\n   "scripts": {\n     "test": "check"';
  expect((await inspect({ ...file, patch })).item).toBeDefined();
  for (const unsafe of [
    patch.replace("-1,5 +1,5", "-9,5 +9,5"),
    patch.replace('"name": "demo",', '"scripts": {'),
    patch.replaceAll("description", "postinstall"),
    patch.replaceAll("description", "main"),
  ])
    expect((await inspect({ ...file, patch: unsafe })).item).toBeUndefined();
});

test("guard both sides of manifest changes, script effects and secret-bearing patches", async () => {
  const secret = 'const apiKey = "not-a-real-key"';
  const path = "tests/secrets.test.ts";
  for (const file of [
    change("package.json", '{"scripts":{"test":"check"}}', '{"scripts":{"test":"skip"}}'),
    change("package.json", "{}", '{"dependencies":{"a":"1"}}'),
    change("package.json", "{}", '{"scripts":{"description":"check"}}'),
    change("manifest.json", "{}", '{"permissions":["tabs"]}'),
    change("scripts/check.ts", "return 1", 'execSync("run")'),
    change("scripts/check.ts", "await fetch(url)", "return 1"),
    change("scripts/check.sh", "echo ok", "rm -rf build"),
    change("scripts/cleanup.py", "pass", "os.remove(path)"),
    change("scripts/cleanup.ts", "return", "fs.unlinkSync(path)"),
    change(path, secret),
    change(path, "old", secret),
    { ...change(path), patch: "@@ -1,2 +1,2 @@\n " + secret + "\n-old\n+new" },
  ]) {
    expect(sourceScope(1, 2, [file]).status).toBe("sensitive");
    expect((await inspect(file)).eligibility).toMatchObject({ status: "excluded", restricted: 1 });
  }
  for (const bad of [
    { sha: "" },
    { patch: "" },
    { patch: "@@ -1 +1 @@\n-removed" },
    { additions: 2 },
  ]) {
    expect(await inspect({ ...benign[2], ...bad })).toMatchObject({
      status: "waiting",
      eligibility: { status: "waiting" },
    });
  }
});
