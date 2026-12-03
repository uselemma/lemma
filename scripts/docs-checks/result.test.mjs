import { test } from "node:test";
import assert from "node:assert/strict";
import { result } from "./result.mjs";

test("result rejects an unknown status", () => {
  assert.throws(() => result({ check: "x", status: "ok", checked: 1, skipped: 0, reasons: [] }));
});

test("result rejects a pass that checked nothing", () => {
  assert.throws(() => result({ check: "x", status: "passed", checked: 0, skipped: 0, reasons: [] }));
  assert.throws(() => result({ check: "x", status: "passed", checked: null, skipped: 0, reasons: [] }));
});

test("result keeps a not_run with its reasons", () => {
  const r = result({ check: "x", status: "not_run", checked: null, skipped: null, reasons: ["timed out"] });
  assert.equal(r.status, "not_run");
  assert.deepEqual(r.reasons, ["timed out"]);
});
