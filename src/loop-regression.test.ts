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
