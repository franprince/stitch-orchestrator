import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productionRequest } from "./pc-queue";
import { Queue } from "./queue";
import { Releases } from "./releases";

test("production recheck approval applies to one enabled and unpaused merge and can be revoked", () => {
  const dir = mkdtempSync(join(tmpdir(), "production-permit-"));
  const db = new Queue().db;
  try {
    const repo = "asaichi-coffee";
    const merge = "a".repeat(40);
    const releases = new Releases(db);
    releases.enqueue(repo, "nightly");
    const release = releases.list()[0];
    Object.assign(release, { merge, main: "b".repeat(40), sha: "c".repeat(40), pr: 2 });
    releases.save(release, "failed", "", {
      code: "production_workflow_failed",
      params: { workflow: "checks.yml", conclusion: "failure" },
    });
    const read = () => productionRequest(db, [repo], [repo], dir);
    const permit = join(dir, `production-recheck-${merge}.txt`);
    const other = join(dir, `production-recheck-${release.sha}.txt`);
    const plain = read();
    expect(plain?.merge).toBe(merge);
    expect(plain?.recheckRun).toBeUndefined();
    writeFileSync(other, "12", { mode: 0o600 });
    expect(read()).toEqual(plain);
    symlinkSync(other, permit);
    expect(read()).toEqual(plain);
    unlinkSync(permit);
    for (const invalid of ["", "0", "-1", "01", "1.5", "1\n2", "9007199254740992", "1e3"]) {
      writeFileSync(permit, invalid, { mode: 0o600 });
      expect(read()).toEqual(plain);
    }
    writeFileSync(permit, "12345678901\n");
    expect(read()?.recheckRun).toBe(12345678901);
    expect(productionRequest(db, [repo], [], dir)).toBeUndefined();
    db.run("INSERT INTO pauses VALUES('*',1,NULL)");
    expect(read()).toBeUndefined();
    db.run("UPDATE pauses SET ended=2");
    expect(read()?.recheckRun).toBe(12345678901);
    chmodSync(permit, 0o644);
    expect(read()).toEqual(plain);
    unlinkSync(permit);
    expect(read()).toEqual(plain);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
