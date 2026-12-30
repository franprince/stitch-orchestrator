import { expect, test } from "bun:test";
import { regressionChecks, regressionReview } from "./loop-regression";
import type { Patch } from "./review-patch";

function change(filename: string, added: string, removed = ""): Patch {
  const after = added ? added.split("\n").map((s) => "+" + s) : [];
  const before = removed ? removed.split("\n").map((s) => "-" + s) : [];
  return {
    filename,
    status: added ? "modified" : "removed",
    additions: after.length,
    deletions: before.length,
    patch: ["@@ -1," + before.length + " +1," + after.length + " @@", ...before, ...after].join(
      "\n",
    ),
  };
}

test("regression candidates come from executable additions in the proposal", async () => {
  for (const file of [
    change("src/calc.test.ts", 'test("zero", () => expect(calc(0)).toBe(1));'),
    change("tests/calc.spec.tsx", "await expect(\n calc(0)\n).resolves.toEqual(1);"),
    change("__tests__/calc.js", "assert.strictEqual(calc(0), 1);"),
    change("tests/test_calc.py", "    self.assertEqual(calc(0), 1)"),
    change("test_calc.py", "    assert calc(0) == 1"),
    change("tools/check-exports.ts", 'if (!ok) throw new Error("Bad exports");'),
    change("biome.json", '    "noDoubleEquals": "error"'),
    change(".eslintrc.json", '    "eqeqeq": "error",'),
  ]) {
    expect((await regressionChecks([file])).map((c) => c.path)).toEqual([file.filename]);
  }
});

test("prose, disabled or removed checks, and formatting cannot count as a new safeguard", async () => {
  const assertion = "expect(calc(0)).toBe(1);";
  for (const file of [
    change("tests/README.md", assertion),
    change("tests/examples.json", '"assert": "calc(0)"'),
    change("src/calc.ts", assertion),
    change("src/calc.test.ts", "test.skip('zero', () => " + assertion.slice(0, -1) + ");"),
    change("src/calc.test.ts", 'test("nothing", () => {});'),
    change("src/calc.test.ts", 'test("placeholder", () => expect(true).toBe(true));'),
    change("src/calc.test.ts", "assert.ok(true);"),
    change("src/calc.test.ts", "expect(calc(/* fixed */ 0)).toBe(1);", assertion),
    change("src/calc.test.ts", "// " + assertion),
    change("src/calc.test.ts", 'const example = "' + assertion + '";'),
    change("src/calc.test.ts", "", assertion),
    change("src/calc.test.ts", "  expect( calc(0) ).toBe(1);", assertion),
    change("tests/test_calc.py", "    # assert calc(0) == 1"),
    change("tests/test_calc.py", "    assert True"),
    change("tests/test_calc.py", "    assert calc(0) == 1  # fixed", "    assert calc(0) == 1"),
    change("biome.json", '"noDoubleEquals": "off"', '"noDoubleEquals": "error"'),
    change("biome.json", '"noDoubleEquals": "warn"'),
    change("biome.json", '"noDoubleEquals": "error",', '"noDoubleEquals": "error"'),
    change("tools/check-exports.ts", 'console.log("Bad exports");'),
    change("tools/check-exports.ts", 'throw new Error("Bad exports");'),
  ]) {
    expect(await regressionChecks([file])).toEqual([]);
  }
});

test("a stronger static validator changes the condition that fails the build", async () => {
  const check = (condition: string, message: string) =>
    "if (" + condition + ') throw new Error("' + message + '");';
  const validate = (condition: string, message: string) =>
    regressionChecks([
      change("tools/validate.ts", check(condition, message), check("x < 0", "bad")),
    ]);
  expect(await validate("x < 0", "new message")).toEqual([]);
  expect(await validate("x <= 0", "bad")).toHaveLength(1);
});

test("alternating two rejected patches cannot recycle an old assertion as new coverage", async () => {
  const first = change("src/calc.test.ts", "expect(calc(0)).toBe(1);");
  const second = change("src/calc.test.ts", "expect(calc(1)).toBe(2);");
  const a = await regressionReview([first], "a");
  const b = await regressionReview([second], "b", await a.defect("Primer fallo."));
  expect(b.context?.checks).toEqual(["src/calc.test.ts"]);
  const c = await regressionReview([first], "c", await b.defect("Segundo fallo.", "src/calc.ts"));
  expect(c.context).toEqual({
    head: "b",
    path: "src/calc.ts",
    reason: "Segundo fallo.",
    checks: [],
  });
});

const pythonPath = "tests/test_archive.py";
const schema = (members: string, guard = "") =>
  change(
    pythonPath,
    `EXPECTED_TABLES = {
${members}
}

def _check(db):
    assert tables == EXPECTED_TABLES

def test_schema_guard(db):
    _check(db)
${guard}`,
  );
const raises = `    with pytest.raises(AssertionError):
        _check(db)`;

test("pytest message checks must be distinct from the rejected case and guard a call", async () => {
  const guard = (value: string) => raises.replace("Error)", "Error, match=" + value + ")");
  const file = (guard: string) => schema('    "posts",', guard);
  const original = guard('r"Group\\.test_one"');
  const next = guard('r"Group\\.testTwo"');
  const prior = {
    head: "old",
    reason: "missing case",
    pythonEvidence: true as const,
    baseline: (await regressionChecks([file("")])).map((c) => c.hash),
  };
  const old = async (sha: string, kind: string) => {
    expect([sha, kind]).toEqual(["old", "python"]);
    return [file(original)];
  };
  const added = file(original + "\n" + next);
  expect((await regressionReview([added], "b", prior)).context?.checks).toEqual([]);
  const review = await regressionReview([added], "b", prior, old);
  expect(review.context?.checks).toEqual([pythonPath]);
  const updated = await review.defect("still failing");
  expect((await regressionReview([added], "c", updated)).context?.checks).toEqual([]);
  for (const after of [
    raises,
    original + "\n" + original,
    original.replaceAll('"', "'"),
    guard("expected"),
    guard('".*"'),
    guard('""'),
    next.replace("_check(db)", "pass"),
    next.replace("_check(db)", "# _check(db)"),
  ])
    expect((await regressionReview([file(after)], "b", prior, old)).context?.checks).toEqual([]);
});

test("new pytest exception checks and expanded expected sets independently strengthen the schema guard", async () => {
  const first = schema('    "posts",');
  const prior = await (await regressionReview([first], "a")).defect("schema");
  for (const added of [schema('    "posts",', raises), schema('    "posts",\n    "plan_meta",')]) {
    const review = await regressionReview([added], "b", prior);
    expect(review.context?.checks).toEqual([pythonPath]);
    expect(
      (await regressionReview([first], "c", await review.defect("again"))).context?.checks,
    ).toEqual([]);
  }
});

test("formatting, unrelated sets, removed expectations and empty exception checks give no credit", async () => {
  const before = schema('    "posts",\n    "meta",', raises);
  const prior = await (await regressionReview([before], "a")).defect("schema");
  for (const after of [
    schema("    'meta', 'posts', 'posts', # comment", raises),
    schema('    "posts",'),
    schema('    "posts",', '    UNUSED = {"other"}'),
    schema('    "posts",', "    with pytest.raises(ValueError):\n        pass"),
    schema('    "posts",', "    with pytest.raises(ValueError):\n        # check(db)"),
    schema(
      '    "posts",',
      '    """\n    with pytest.raises(ValueError):\n        check(db)\n    """',
    ),
    schema('    "posts",', "    # with pytest.raises(ValueError):\n    check(db)"),
  ])
    expect((await regressionReview([after], "b", prior)).context?.checks).toEqual([]);
});

test("an older diagnosis cannot claim newly supported checks without comparing the rejected revision", async () => {
  const first = schema('    "posts",', raises);
  const more = schema('    "posts",\n    "meta",', raises);
  const prior = {
    head: "a",
    reason: "schema",
    reminded: true,
    baseline: (await regressionChecks([first])).filter((c) => !c.expanded).map((c) => c.hash),
  };
  const old = async (sha: string) => {
    expect(sha).toBe("a");
    return [first];
  };
  expect((await regressionReview([more], "b", prior)).context?.checks).toEqual([]);
  expect((await regressionReview([first], "b", prior, old)).context?.checks).toEqual([]);
  const changed = await regressionReview([more], "c", prior, old);
  expect(changed.context?.checks).toEqual([pythonPath]);
  const rejected = await changed.defect("unrelated");
  expect((await regressionReview([first], "d", rejected)).context?.checks).toEqual([]);
  expect((await regressionReview([more], "e", rejected)).context?.checks).toEqual([]);
});

const inlineFile = "src/calc.test.tsx";
const imports = (modules: string[], severity = "error") =>
  "/* eslint no-restricted-imports: " + JSON.stringify([severity, { paths: modules }]) + " */";

test("only new error-level imports in a test's leading ESLint directive are regression candidates", async () => {
  const rule = imports(["fs", "node:fs"]);
  const previous = imports(["fs"]);
  expect(await regressionChecks([change(inlineFile, rule, previous)])).toHaveLength(1);
  for (const file of [
    change(inlineFile, imports(["fs"], "warn")),
    change(inlineFile, "const comment = " + JSON.stringify(rule)),
    change(inlineFile, "// " + rule),
    change(inlineFile, rule + "\n/* eslint-disable */"),
    change(inlineFile, rule, "// moved\n" + rule),
    change(inlineFile, "/* eslint no-restricted-imports: invalid */"),
    change(inlineFile, imports([])),
    change(inlineFile, imports(["fs", "fs"]), previous),
    change(inlineFile, imports(["node:fs", "fs"]), rule),
    change(inlineFile, previous, rule),
    change("src/calc.ts", rule),
    change("tests/notes.md", rule),
    { ...change(inlineFile, rule), patch: "@@ -10 +10 @@\n+" + rule },
  ])
    expect(await regressionChecks([file])).toEqual([]);
});

test("legacy reminders require a verified comparison to the original rule even with a Python baseline", async () => {
  const old = change(inlineFile, imports(["fs"]));
  const more = change(inlineFile, imports(["node:fs", "fs"]));
  const prior = {
    head: "a",
    reason: "lint",
    path: inlineFile,
    pythonEvidence: true as const,
    reminded: true,
    baseline: [],
  };
  const read = async (sha: string) => {
    expect(sha).toBe("a");
    return [old];
  };
  expect((await regressionReview([more], "b", prior)).context?.checks).toEqual([]);
  expect((await regressionReview([old], "b", prior, read)).context?.checks).toEqual([]);
  const expanded = await regressionReview([more], "b", prior, read);
  expect(expanded.context?.checks).toEqual([inlineFile]);
  const saved = await expanded.defect("a new finding");
  expect((await regressionReview([more], "c", saved)).context?.checks).toEqual([]);
});

test("withdrawn test edits are review context, never new regression checks", async () => {
  const issue = change("src/slow.test.tsx", "}, 15000);", "});");
  const related = change("src/view.test.tsx", "}, 9000);", "});");
  const newCheck = change("tests/test_search.py", "    assert search(term) == [post]");
  const before = [issue, related, change("src/view.ts", "render();")];
  const prior = await (await regressionReview(before, "a")).defect(
    "Remove unrelated test edits.",
    issue.filename,
  );
  const read = async (sha: string, kind: string) => {
    expect(sha).toBe(prior.head);
    expect(kind).toBe("inline");
    return before;
  };
  const restored = await regressionReview([newCheck], "b", prior, read);
  expect(restored.context).toEqual({
    head: "a",
    reason: prior.reason,
    path: issue.filename,
    checks: [newCheck.filename],
    withdrawnTests: [issue.filename, related.filename],
  });
  expect((await restored.defect("still not covered")).baseline).toEqual(
    (await (await regressionReview([newCheck], "b", prior)).defect("still not covered")).baseline,
  );
  expect((await regressionReview([], "b", prior, read)).context).toEqual({
    head: "a",
    reason: prior.reason,
    path: issue.filename,
    checks: [],
    withdrawnTests: [issue.filename, related.filename],
  });
  for (const result of [
    await regressionReview([newCheck], "b", prior),
    await regressionReview([newCheck], "a", prior, read),
    await regressionReview([newCheck, issue], "b", prior, read),
    await regressionReview(
      [newCheck, { ...related, previous_filename: issue.filename }],
      "b",
      prior,
      read,
    ),
    await regressionReview([newCheck], "b", prior, async () => [related]),
    await regressionReview([newCheck], "b", prior, async () => [{ ...issue, status: "added" }]),
    await regressionReview([newCheck], "b", { ...prior, path: "src/view.ts" }, read),
  ])
    expect(result.context?.withdrawnTests).toBeUndefined();
  await expect(
    regressionReview([newCheck], "b", prior, async () => {
      throw Error("Historical comparison unavailable");
    }),
  ).rejects.toThrow("Historical comparison unavailable");
});

test("a new input applied to the asserted object needs a complete test and a verified original case", async () => {
  const table = (values: string, action = "tap(panel, 1, device);", param = "device") =>
    `it.each([${values}] as const)("input %s", async (${param}) => {
      ${action}
      click(panel);
      expect(panel).toHaveAttribute("expanded", "false");
    });`;
  const file = (test: string) => change("src/Panel.test.tsx", test);
  const original = table('"mouse", "touch"');
  const old = file(original);
  const prior = {
    head: "a",
    reason: "input handling",
    path: "src/Panel.ts",
    baseline: (await regressionChecks([old])).filter((c) => !c.interaction).map((c) => c.hash),
    inlineEvidence: true as const,
  };
  const historical = async (sha: string, kind: string) => {
    expect([sha, kind]).toEqual(["a", "inline"]);
    return [old];
  };
  const expanded = file(table('"touch","pen"'));
  expect((await regressionReview([expanded], "b", prior)).context?.checks).toEqual([]);
  const result = await regressionReview([expanded], "b", prior, historical);
  expect(result.context?.checks).toEqual([expanded.filename]);
  const rejected = await result.defect("another finding");
  expect((await regressionReview([expanded], "c", rejected)).context?.checks).toEqual([]);
  expect((await regressionReview([old], "c", rejected)).context?.checks).toEqual([]);
  for (const text of [
    original,
    original + "\n" + original.replace("input", "copy"),
    table('"touch", "mouse", "touch"'),
    table('"touch"', "tap(panel, 1, kind);", "kind"),
    table('"pen"', 'tap(panel, 1, "mouse");'),
    table('"pen"', "tap(other, 1, device);"),
    table('"pen"').replace("it.each", "it.skip.each"),
    table('"pen"').replace("it.each", "it.only.each"),
    table('"pen"').replace('"input %s"', "getLabel()"),
    table('"pen"').replace("tap(", "if (enabled) tap("),
    table('"pen"').replace("tap(", "return; tap("),
    table('"pen"').slice(0, -3),
    table("getInput()"),
  ])
    expect((await regressionReview([file(text)], "b", prior, historical)).context?.checks).toEqual(
      [],
    );
});
