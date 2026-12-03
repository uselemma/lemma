import { test } from "node:test";
import assert from "node:assert/strict";
import { runReleaseBump } from "./release-bump.mjs";

const versions = (map) => async (sdk, side) => map[`${sdk.id}:${side}`];

test("same version with source and docs warns about the publish protocol", async () => {
  const r = await runReleaseBump({
    changedFiles: ["packages/py/tracing/src/a.py", "docs/a.mdx"],
    versionAt: versions({ "py:base": "1.0.0", "py:head": "1.0.0" }),
  });
  assert.equal(r.status, "passed");
  assert.equal(r.checked, 1);
  assert.equal(r.details.warnings.length, 1);
  assert.match(r.details.warnings[0].message, /publish protocol/);
  assert.equal(r.details.warnings[0].file, "docs/a.mdx");
});

test("bumped version gives no warnings", async () => {
  const r = await runReleaseBump({
    changedFiles: ["packages/py/tracing/src/a.py", "docs/a.mdx"],
    versionAt: versions({ "py:base": "1.0.0", "py:head": "1.1.0" }),
  });
  assert.equal(r.status, "passed");
  assert.equal(r.details.warnings.length, 0);
});

test("go warns with the head tag", async () => {
  const r = await runReleaseBump({
    changedFiles: ["packages/go/tracing/x.go", "packages/go/tracing/version.go", "docs/a.mdx"],
    versionAt: versions({ "go:base": "0.2.0", "go:head": "0.3.0" }),
  });
  assert.equal(r.details.warnings.length, 1);
  assert.match(r.details.warnings[0].message, /packages\/go\/tracing\/v0\.3\.0/);
});

test("source with only agent rules docs is skipped", async () => {
  const r = await runReleaseBump({ changedFiles: ["packages/py/tracing/src/a.py", "docs/.mintlify/AGENTS.md"], versionAt: versions({}) });
  assert.ok(r.skipped);
});

test("docs and version field without source is skipped", async () => {
  const r = await runReleaseBump({ changedFiles: ["docs/a.mdx", "packages/py/tracing/pyproject.toml"], versionAt: versions({}) });
  assert.ok(r.skipped);
});

test("a failing version read is not_run", async () => {
  const r = await runReleaseBump({
    changedFiles: ["packages/ts/tracing/src/a.ts", "docs/a.mdx"],
    versionAt: async () => { throw new Error("git broke"); },
  });
  assert.equal(r.status, "not_run");
  assert.match(r.reasons[0], /git broke/);
});

test("go with version.go unchanged tells the author to bump it, not to push an existing tag", async () => {
  const r = await runReleaseBump({
    changedFiles: ["packages/go/tracing/x.go", "docs/a.mdx"],
    versionAt: versions({ "go:base": "0.2.0", "go:head": "0.2.0" }),
  });
  const msg = r.details.warnings[0].message;
  assert.match(msg, /version\.go/);
  assert.ok(!msg.includes("v0.2.0"));
  assert.match(msg, /github\.com\/uselemma\/lemma\/packages\/go\/tracing/);
});
