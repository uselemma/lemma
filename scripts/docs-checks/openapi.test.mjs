import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteApiDescriptions, unreachableApiDescription } from "./openapi.mjs";

const URL_A = "https://api.example.test/openapi.json";

async function docsWith(config) {
  const dir = await mkdtemp(join(tmpdir(), "docs-checks-openapi-"));
  await writeFile(join(dir, "docs.json"), JSON.stringify(config));
  return dir;
}

test("finds every remote openapi source in docs.json, at any depth, once each", () => {
  const config = { navigation: { tabs: [{ openapi: URL_A }, { groups: [{ openapi: URL_A }, { openapi: "openapi/local.json" }] }] }, api: { openapi: [URL_A, "https://b.example.test/spec.yaml"] } };
  assert.deepEqual(remoteApiDescriptions(config), [URL_A, "https://b.example.test/spec.yaml"]);
});

test("reachable sources give null", async () => {
  const docsDir = await docsWith({ openapi: URL_A });
  assert.equal(await unreachableApiDescription({ docsDir, fetchImpl: async () => new Response("{}", { status: 200 }) }), null);
});

test("an HTTP error names the source and the status", async () => {
  const docsDir = await docsWith({ openapi: URL_A });
  const reason = await unreachableApiDescription({ docsDir, fetchImpl: async () => new Response("", { status: 503 }) });
  assert.match(reason, new RegExp(`${URL_A.replaceAll(".", "\\.")}.*HTTP 503`));
});

test("a network error names the source and the error", async () => {
  const docsDir = await docsWith({ openapi: URL_A });
  const reason = await unreachableApiDescription({ docsDir, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  assert.match(reason, /fetch failed/);
});

test("no remote sources means nothing to fetch", async () => {
  const docsDir = await docsWith({ openapi: "openapi/local.json" });
  assert.equal(await unreachableApiDescription({ docsDir, fetchImpl: async () => { throw new Error("should not fetch"); } }), null);
});

test("an unreadable docs.json is reported, not thrown", async () => {
  const docsDir = await mkdtemp(join(tmpdir(), "docs-checks-openapi-"));
  assert.match(await unreachableApiDescription({ docsDir, fetchImpl: fetch }), /docs\.json/);
});

test("a check behind an unreachable API description is not_run without running; a reachable one runs", async () => {
  const { gatedOnApiDescription } = await import("./openapi.mjs");
  let ran = 0;
  const run = async () => { ran++; return { check: "mint-validate", status: "passed" }; };
  const down = await gatedOnApiDescription("mint-validate", run, async () => "it's down")();
  assert.equal(down.status, "not_run");
  assert.deepEqual(down.reasons, ["it's down"]);
  assert.equal(ran, 0);
  assert.equal((await gatedOnApiDescription("mint-validate", run, async () => null)()).status, "passed");
  assert.equal(ran, 1);
});
