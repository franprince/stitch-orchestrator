import { expect, test } from "bun:test";
import { allowed, inspectSource, sourceScope } from "./candidate";
import { summarize } from "./metrics";
import { Queue, fullName } from "./queue";
import { route } from "./review-patch";
import { Worker, resultError, type Batch } from "./worker";

const repo = "asaichi-coffee";
const other = "b".repeat(40),
  base = "c".repeat(40);
const cases = [
  {
    pr: 332,
    path: "apps/frontend/src/features/operations/AdminPage.tsx",
    head: "2831eae12c4d1affaa4e03ba36c6d7147bae2184",
    blob: "191e3f792724c05c941317ffb8e5cac0b2c29432",
    baseBlob: "daa56b20237d621967a1f45848b235893628b8dd",
  },
];
for (const { pr, head, path, blob, baseBlob } of cases) {
  test(
    "Asaichi #" +
      pr +
      " admits only the reviewed change, through source, review and integration",
    async () => {
      const pull = {
        number: pr,
        state: "open",
        draft: false,
        head: {
          ref: "stitch/ui",
          repo: { full_name: fullName(repo) },
          sha: head,
        },
        base: { ref: "develop", sha: base },
        changed_files: 1,
        additions: 1,
        deletions: 1,
      };
      const file = {
        filename: path,
        sha: blob,
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-before\n+after",
      };
      let target = baseBlob;
      const api = async (endpoint: string) => {
        if (endpoint === "branches/develop") return { commit: { sha: base } };
        if (endpoint === "pulls/" + pr) return pull;
        if (endpoint === "pulls/" + pr + "/files?per_page=100") return [file];
        if (endpoint === "contents/" + path + "?ref=" + base)
          return { type: "file", sha: target };
        throw Error(endpoint);
      };
      const inspect = () => inspectSource(api, repo, pr, pull.head.sha);
      const metadata = (headRefOid: string, number = pr) =>
        summarize(
          {
            number,
            state: "OPEN",
            headRefOid,
            additions: 1,
            deletions: 1,
            files: { totalCount: 1, nodes: [{ path, changeType: "MODIFIED" }] },
            labels: { nodes: [] },
            reviews: { totalCount: 0 },
            commits: { totalCount: 1 },
          },
          repo,
        ).scope?.status;
      expect(allowed(path, repo)).toBeFalse();
      expect(metadata(head)).toBe("ok");
      expect(metadata(other)).toBe("ok");
      expect(metadata(head, pr + 1)).toBe("sensitive");
      const revision = { pr, head_sha: head };
      expect(sourceScope("spoty-stats", 1, 2, [file], revision).status).toBe(
        "sensitive",
      );
      expect(
        sourceScope(repo, 1, 2, [{ ...file, sha: undefined }], revision).status,
      ).toBe("sensitive");
      expect(
        sourceScope(repo, 2, 4, [file, { filename: "src/auth.ts" }], revision)
          .status,
      ).toBe("sensitive");
      const changed = sourceScope(repo, 1, 2, [file], { pr, head_sha: other });
      expect(changed.status).toBe("ok");
      const { item } = await inspect();
      expect(item?.pr).toBe(pr);
      const batch: Batch = {
        id: "one",
        repo,
        items: [item!],
        base_sha: base,
        state: "awaiting",
        attempt: 1,
        started: Date.now(),
      };
      const result = {
        commit: { message: "Stitch-Result: one ok" },
        parents: [{ sha: base }],
        files: [file],
        stats: { total: 2 },
      };
      const worker = new Worker(new Queue(), () => api);
      const review = () =>
        route({
          repo,
          base_sha: base,
          item: item!,
          files: [file],
          concurrent: [],
        });
      expect(review).not.toThrow();
      expect(() =>
        route({
          repo,
          base_sha: base,
          item: item!,
          files: [file],
          concurrent: [{ ...file }],
        }),
      ).toThrow();
      expect(resultError(batch, result)).toBeUndefined();
      expect(await worker.fresh(batch, api)).toBeTrue();
      target = other;
      expect(await worker.fresh(batch, api)).toBeFalse();
      expect((await inspect()).item).toBeUndefined();
      target = baseBlob;
      pull.head.sha = other;
      expect((await inspect()).item?.head_sha).toBe(other);
      file.sha = other;
      expect((await inspect()).item).toBeUndefined();
      expect(review).toThrow();
      expect(resultError(batch, result)).toBeDefined();
      file.sha = blob;
      file.status = "renamed";
      expect((await inspect()).item).toBeUndefined();
      expect(resultError(batch, result)).toBeDefined();
    },
  );
}

test("both reviewed configuration blobs must match on the base, source and candidate", async () => {
  const repo = "spoty-stats",
    pr = 294;
  const files = [
    {
      filename: "vite.config.ts",
      sha: "9818fcb424574662d414314066504775cec70307",
      status: "modified",
      patch: "@@ -1 +1 @@\n-before\n+after",
    },
    {
      filename: "eslint.config.js",
      sha: "d88f4e5ebfab90517da8d3b44fcbc9d160034518",
      status: "modified",
      patch: "@@ -1 +1 @@\n-before\n+after",
    },
  ];
  const pull = {
    number: pr,
    state: "open",
    draft: false,
    head: {
      ref: "stitch/config",
      repo: { full_name: fullName(repo) },
      sha: other,
    },
    base: { ref: "develop", sha: base },
    changed_files: 2,
    additions: 2,
    deletions: 2,
  };
  let lint = "1c936e5f34176a5f56168c24e4e9cc2eaee5ba0c";
  const api = async (path: string) => {
    if (path === "pulls/294") return pull;
    if (path === "pulls/294/files?per_page=100") return files;
    if (path === "contents/vite.config.ts?ref=" + base)
      return { type: "file", sha: "a288ae19bdec295c8f56be5aef8fb7e6f3d211c5" };
    if (path === "contents/eslint.config.js?ref=" + base)
      return { type: "file", sha: lint };
    throw Error(path);
  };
  const inspect = () => inspectSource(api, repo, pr);
  const { item } = await inspect();
  expect(item?.paths).toHaveLength(2);
  const batch: Batch = {
    repo,
    id: "config",
    state: "awaiting",
    base_sha: base,
    items: [item!],
    attempt: 1,
    started: 0,
  };
  const result = {
    commit: { message: "Stitch-Result: config ok" },
    parents: [{ sha: base }],
    files,
    stats: { total: 4 },
  };
  expect(resultError(batch, result)).toBeUndefined();
  lint = other;
  expect((await inspect()).item).toBeUndefined();
  files[0].sha = other;
  expect(resultError(batch, result)).toBeDefined();
  expect(sourceScope(repo, 2, 4, files, { pr, head_sha: other }).status).toBe(
    "sensitive",
  );
  expect(
    sourceScope(repo, 2, 4, files, { pr: 295, head_sha: other }).status,
  ).toBe("sensitive");
});
