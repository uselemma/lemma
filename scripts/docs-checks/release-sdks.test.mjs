import { test } from "node:test";
import assert from "node:assert/strict";
import { SDKS, sdkForSource, isDocs, readVersion, SDK_PAGE_MARKERS } from "./release-sdks.mjs";

test("source is src for TypeScript and Python, and non-test .go files for Go", () => {
  assert.equal(sdkForSource("packages/ts/tracing/src/client.ts").id, "ts");
  assert.equal(sdkForSource("packages/py/tracing/src/uselemma_tracing/serialize.py").id, "py");
  assert.equal(sdkForSource("packages/go/tracing/trace.go").id, "go");
  for (const p of ["packages/ts/tracing/src/client.test.ts", "packages/ts/tracing/src/__tests__/a.ts", "packages/ts/tracing/test-helpers.ts",
    "packages/ts/tracing/examples/a.ts", "packages/py/tracing/tests/test_x.py", "packages/go/tracing/trace_test.go",
    "packages/go/tracing/testdata/a.json", "packages/ts/tracing/README.md", "packages/ts/tracing/package.json",
    "packages/ts/tracing/src/version.ts", "packages/go/tracing/version.go", "pnpm-lock.yaml", "uv.lock"]) assert.equal(sdkForSource(p), null, p);
});

test("docs excludes the generated agent rules", () => {
  assert.equal(isDocs("docs/reference/trace-contract.mdx"), true);
  assert.equal(isDocs("docs/.mintlify/AGENTS.md"), false);
  assert.equal(isDocs("scripts/docs-checks/run.mjs"), false);
});

test("reads each version field, and fails loudly when the line moved", () => {
  const [ts, py, go] = SDKS;
  assert.equal(readVersion(ts, '{"name":"@uselemma/tracing","version":"7.16.1"}'), "7.16.1");
  assert.equal(readVersion(py, '[project]\nname = "uselemma-tracing"\nversion = "7.16.1"\n'), "7.16.1");
  assert.equal(readVersion(go, 'package tracing\n\nconst Version = "0.2.0"\n'), "0.2.0");
  assert.throws(() => readVersion(py, "[project]\n"), /pyproject\.toml/);
});

test("table and markers match the contract", () => {
  assert.deepEqual(SDKS.map((s) => s.id), ["ts", "py", "go"]);
  assert.equal(SDKS[2].tagPrefix, "packages/go/tracing/v");
  assert.deepEqual(SDK_PAGE_MARKERS, ["@uselemma/tracing", "uselemma-tracing", "uselemma_tracing", "packages/go/tracing"]);
});
