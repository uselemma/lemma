import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMintValidate, MINT } from "./mint-validate.mjs";
import { runMintBrokenLinks } from "./mint-broken-links.mjs";

const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const fakeExec = (out) => async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...out });

let docsDir;
before(async () => {
  docsDir = await mkdtemp(join(tmpdir(), "docs-"));
  await mkdir(join(docsDir, "guides"));
  await writeFile(join(docsDir, "index.mdx"), "# a");
  await writeFile(join(docsDir, "guides", "b.mdx"), "# b");
  await writeFile(join(docsDir, "docs.json"), "{}");
});

test("validate passes the clean fixture and counts pages", async () => {
  const r = await runMintValidate({ docsDir, exec: fakeExec({ stdout: await fixture("validate.json") }) });
  assert.equal(r.status, "passed");
  assert.equal(r.checked, 2);
  assert.equal(r.check, "mint-validate");
});

test("validate runs the pinned CLI with the json format from docsDir", async () => {
  let call;
  await runMintValidate({ docsDir, exec: async (cmd, args, opts) => { call = { cmd, args, opts }; return { code: 0, stdout: await fixture("validate.json"), stderr: "", timedOut: false }; } });
  assert.equal(MINT, "mint@4.3.121");
  assert.deepEqual(call.args, ["-y", MINT, "validate", "--format", "json"]);
  assert.equal(call.opts.cwd, docsDir);
});

test("validate fails with diagnostics kept", async () => {
  const report = { passed: false, summary: { errors: 1, warnings: 0, byRule: { "missing-nav-page": 1 } },
    diagnostics: [{ rule: "missing-nav-page", file: "docs.json", line: 4, message: "no file" }], build: { ran: false, passed: false } };
  const r = await runMintValidate({ docsDir, exec: fakeExec({ code: 1, stdout: JSON.stringify(report) }) });
  assert.equal(r.status, "failed");
  assert.equal(r.details.diagnostics[0].rule, "missing-nav-page");
  assert.equal(r.details.diagnostics[0].line, 4);
  assert.deepEqual(r.details.problems, [{ file: "docs/docs.json", line: 4, message: "no file" }]);
});

test("validate that passed without the strict build is not_run", async () => {
  const report = { passed: true, summary: { errors: 0, warnings: 0, byRule: {} }, diagnostics: [], build: { ran: false, passed: false } };
  const r = await runMintValidate({ docsDir, exec: fakeExec({ stdout: JSON.stringify(report) }) });
  assert.equal(r.status, "not_run");
  assert.ok(r.reasons.some((x) => x.includes("strict build did not run")));
});

test("validate with extra text around the json is not_run", async () => {
  const r = await runMintValidate({ docsDir, exec: fakeExec({ stdout: "Update available\n" + (await fixture("validate.json")) }) });
  assert.equal(r.status, "not_run");
  assert.ok(r.reasons.some((x) => x.includes("unreadable report")));
});

for (const [name, run] of [["validate", runMintValidate], ["broken-links", runMintBrokenLinks]]) {
  test(`${name} that cannot start is not_run`, async () => {
    const r = await run({ docsDir, exec: fakeExec({ code: null, error: "spawn npx ENOENT" }) });
    assert.equal(r.status, "not_run");
    assert.ok(r.reasons.some((x) => x.includes("spawn npx ENOENT")));
  });
  test(`${name} that times out is not_run`, async () => {
    const r = await run({ docsDir, exec: fakeExec({ code: null, timedOut: true }) });
    assert.equal(r.status, "not_run");
    assert.ok(r.reasons.some((x) => x.includes("timed out")));
  });
}

test("broken-links fails on the captured fixture and keeps the wrapped link", async () => {
  const r = await runMintBrokenLinks({ docsDir, exec: fakeExec({ code: 1, stdout: await fixture("broken-links.txt") }) });
  assert.equal(r.status, "failed");
  assert.equal(r.details.brokenCount, 1);
  assert.deepEqual(r.details.broken, [{ file: "changelog/docs.mdx",
    link: "/tracing/troubleshooting/common-issues#cloudflare-workers-drop-every-trace-with-illegal-invocation" }]);
  assert.deepEqual(r.details.problems, [{ file: "docs/changelog/docs.mdx",
    message: "Broken link /tracing/troubleshooting/common-issues#cloudflare-workers-drop-every-trace-with-illegal-invocation" }]);
});

test("broken-links passes the clean fixture despite spinner escapes", async () => {
  const r = await runMintBrokenLinks({ docsDir, exec: fakeExec({ stdout: await fixture("broken-links-clean.txt") }) });
  assert.equal(r.status, "passed");
  assert.equal(r.checked, 2);
});

test("broken-links runs anchors and redirects with CI=1", async () => {
  let call;
  await runMintBrokenLinks({ docsDir, exec: async (cmd, args, opts) => { call = { args, opts }; return { code: 0, stdout: "success no broken links found\n", stderr: "", timedOut: false }; } });
  assert.deepEqual(call.args, ["-y", MINT, "broken-links", "--check-anchors", "--check-redirects"]);
  assert.equal(call.opts.env.CI, "1");
});

test("broken-links exit 1 with unfamiliar output is not_run", async () => {
  const r = await runMintBrokenLinks({ docsDir, exec: fakeExec({ code: 1, stdout: "something went wrong\n" }) });
  assert.equal(r.status, "not_run");
  assert.ok(r.reasons.some((x) => x.includes("unreadable report")));
});

test("broken-links exit 0 without the success line is not_run", async () => {
  const r = await runMintBrokenLinks({ docsDir, exec: fakeExec({ code: 0, stdout: "" }) });
  assert.equal(r.status, "not_run");
});

test("validate that reports passed but exits nonzero is not_run", async () => {
  const r = await runMintValidate({ docsDir, exec: fakeExec({ code: 1, stdout: await fixture("validate.json") }) });
  assert.equal(r.status, "not_run");
});

test("validate that reports passed with errors in the summary fails", async () => {
  const report = { passed: true, summary: { errors: 2, warnings: 0, byRule: {} }, diagnostics: [], build: { ran: true, passed: true } };
  const r = await runMintValidate({ docsDir, exec: fakeExec({ stdout: JSON.stringify(report) }) });
  assert.equal(r.status, "failed");
});
