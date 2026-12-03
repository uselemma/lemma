import { test } from "node:test";
import assert from "node:assert/strict";
import { runAll, exitCode } from "./run.mjs";
import { result } from "./result.mjs";
import { exec } from "./exec.mjs";

const pass = (check) => async () => result({ check, status: "passed", checked: 3, skipped: 0, reasons: [] });

test("a check that throws becomes not_run and the rest still run", async () => {
  const boom = Object.assign(async () => { throw new Error("boom"); }, { checkName: "boom" });
  const results = await runAll([boom, pass("ok")]);
  assert.equal(results.length, 2);
  assert.equal(results[0].status, "not_run");
  assert.equal(results[0].check, "boom");
  assert.ok(results[0].reasons[0].includes("boom"));
  assert.equal(results[1].status, "passed");
});

test("a check that hangs past timeoutMs is not_run and the next one runs", async () => {
  const hang = Object.assign(() => new Promise(() => {}), { checkName: "hang" });
  const results = await runAll([hang, pass("ok")], { timeoutMs: 50 });
  assert.equal(results[0].status, "not_run");
  assert.ok(results[0].reasons[0].includes("timed out"));
  assert.equal(results[1].status, "passed");
});

test("independent checks run at the same time, and results keep their order", async () => {
  const slow = (check) => Object.assign(() => new Promise((res) => setTimeout(() => res(result({ check, status: "passed", checked: 1, skipped: 0, reasons: [] })), 200)), { checkName: check });
  const started = Date.now();
  const results = await runAll([slow("a"), slow("b"), slow("c")]);
  assert.ok(Date.now() - started < 400, `took ${Date.now() - started} ms`);
  assert.deepEqual(results.map((r) => r.check), ["a", "b", "c"]);
});

test("exec kills a command that outlives its timeout", async () => {
  const run = await exec("sleep", ["5"], { timeoutMs: 100 });
  assert.equal(run.timedOut, true);
  assert.equal(run.code, null);
});

test("exit code is 0 only when every result passed", () => {
  const p = result({ check: "a", status: "passed", checked: 1, skipped: 0, reasons: [] });
  const n = result({ check: "b", status: "not_run", checked: null, skipped: null, reasons: ["x"] });
  const f = result({ check: "c", status: "failed", checked: 1, skipped: 0, reasons: ["x"] });
  assert.equal(exitCode([p]), 0);
  assert.equal(exitCode([p, n]), 1);
  assert.equal(exitCode([p, f]), 1);
  assert.equal(exitCode([]), 1);
});

test("exec timeout also kills grandchildren that hold the output open", async () => {
  const start = Date.now();
  const run = await exec("sh", ["-c", "sleep 4; echo late"], { timeoutMs: 300 });
  assert.equal(run.timedOut, true);
  assert.ok(Date.now() - start < 1500, `took ${Date.now() - start} ms`);
});

test("a check that resolves to something other than a result is not_run", async () => {
  const odd = Object.assign(async () => undefined, { checkName: "odd" });
  const results = await runAll([odd]);
  assert.equal(results[0].status, "not_run");
  assert.equal(results[0].check, "odd");
});

test("selectChecks leaves out the named checks and rejects unknown names", async () => {
  const { selectChecks } = await import("./run.mjs");
  const checks = [pass("a"), pass("b")].map((fn, i) => Object.assign(fn, { checkName: ["a", "b"][i] }));
  assert.deepEqual(selectChecks(checks, ["b"]).map((c) => c.checkName), ["a"]);
  assert.deepEqual(selectChecks(checks, []).map((c) => c.checkName), ["a", "b"]);
  assert.throws(() => selectChecks(checks, ["typo"]), /typo/);
  assert.throws(() => selectChecks(checks, ["a", "b"]), /no checks/);
});
