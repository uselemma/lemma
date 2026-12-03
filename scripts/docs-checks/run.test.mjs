import { test } from "node:test";
import assert from "node:assert/strict";
import { runAll, exitCode } from "./run.mjs";
import { result } from "./result.mjs";
import { exec } from "./exec.mjs";

/** No GITHUB_* or RUNNER_* variables: the release checks see the same environment locally and in Actions. */
const ENV = {};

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

test("releaseChecks is empty without --pr, --base and --head, and needs all three together", async () => {
  const { releaseChecks } = await import("./run.mjs");
  assert.deepEqual(releaseChecks({ env: ENV }), []);
  assert.throws(() => releaseChecks({ pr: 1 , env: ENV }), /--pr, --base and --head/);
  assert.throws(() => releaseChecks({ base: "a", head: "b", env: ENV }), /--pr, --base and --head/);
});

test("releaseChecks gives the two release checks, which --skip can leave out", async () => {
  const { releaseChecks, selectChecks } = await import("./run.mjs");
  const checks = releaseChecks({ pr: 7, base: "a", head: "b", client: {} , env: ENV });
  assert.deepEqual(checks.map((c) => c.checkName), ["release-sources", "release-bump"]);
  assert.deepEqual(selectChecks([pass("x"), ...checks].map((c, i) => (i ? c : Object.assign(c, { checkName: "x" }))), ["release-sources", "release-bump"]).map((c) => c.checkName), ["x"]);
});

test("a check that reports it skipped is kept with its reason and warnings, out of the results", async () => {
  const { partition } = await import("./run.mjs");
  const skips = Object.assign(async () => ({ skipped: "no code PR cited", warnings: [{ file: "docs/a.mdx", message: "m" }] }), { checkName: "release-sources" });
  const outcomes = await runAll([skips, Object.assign(pass("ok"), { checkName: "ok" })]);
  const { results, skipped } = partition(outcomes, ["mint-validate"]);
  assert.deepEqual(results.map((r) => r.check), ["ok"]);
  assert.deepEqual(skipped, [
    { check: "mint-validate", reason: "not in scope for this change", warnings: [] },
    { check: "release-sources", reason: "no code PR cited", warnings: [{ file: "docs/a.mdx", message: "m" }] },
  ]);
  assert.equal(exitCode(results, skipped), 0);
  assert.equal(exitCode([], []), 1);
});

test("the API description is probed only when a mint check is selected", async () => {
  const { prepareChecks } = await import("./run.mjs");
  const mk = (name) => Object.assign(pass(name), { checkName: name });
  let probes = 0;
  const probe = async () => { probes += 1; return "API down"; };
  const releaseOnly = await prepareChecks([mk("mint-validate"), mk("release-sources")], ["mint-validate"], probe);
  assert.equal(probes, 0);
  assert.equal(releaseOnly.apiDown, null);
  assert.deepEqual(releaseOnly.checks.map((c) => c.checkName), ["release-sources"]);

  const withMint = await prepareChecks([mk("mint-validate"), mk("release-sources")], [], probe);
  assert.equal(probes, 1);
  assert.equal(withMint.apiDown, "API down");
  const results = await runAll(withMint.checks);
  assert.deepEqual(results.map((r) => [r.check, r.status]), [["mint-validate", "not_run"], ["release-sources", "passed"]]);
  assert.deepEqual(results[0].reasons, ["API down"]);
});

/** A temp repo: base has the PyPI SDK at 1.0.0; head changes its source and a docs page, at `headVersion`. */
async function sdkRepo(headVersion, { versionAtBase = true } = {}) {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "release-bump-"));
  const git = async (...args) => (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir })).stdout.trim();
  const put = async (path, text) => { await mkdir(join(dir, path, ".."), { recursive: true }); await writeFile(join(dir, path), text); };
  await git("init", "-q");
  await put("packages/py/tracing/src/uselemma_tracing/a.py", "x = 1\n");
  if (versionAtBase) await put("packages/py/tracing/pyproject.toml", 'version = "1.0.0"\n');
  await git("add", "-A"); await git("commit", "-qm", "base");
  const base = await git("rev-parse", "HEAD");
  await put("packages/py/tracing/src/uselemma_tracing/a.py", "x = 2\n");
  await put("packages/py/tracing/pyproject.toml", `version = "${headVersion}"\n`);
  await put("docs/a.mdx", "# a\n");
  await git("add", "-A"); await git("commit", "-qm", "head");
  return { dir, base, head: await git("rev-parse", "HEAD") };
}
const bumpCheck = async (repo, overrides = {}) => {
  const { releaseChecks } = await import("./run.mjs");
  const checks = releaseChecks({ pr: 1, base: repo.base, head: repo.head, repoRoot: repo.dir, client: {}, ...overrides , env: ENV });
  return (await runAll(checks.filter((c) => c.checkName === "release-bump")))[0];
};

test("release-bump reads the diff and each side's version from git", async () => {
  const bumped = await bumpCheck(await sdkRepo("1.1.0"));
  assert.equal(bumped.status, "passed");
  assert.deepEqual(bumped.details.warnings, []);
  const unbumped = await bumpCheck(await sdkRepo("1.0.0"));
  assert.equal(unbumped.status, "passed");
  assert.equal(unbumped.details.warnings.length, 1);
  assert.equal(unbumped.details.warnings[0].file, "docs/a.mdx");
  assert.match(unbumped.details.warnings[0].message, /uselemma-tracing.*still 1\.0\.0/);
});

test("release-bump turns a git failure into a skip with a warning, never not_run", async () => {
  const repo = await sdkRepo("1.0.0");
  const badDiff = await bumpCheck({ ...repo, base: "0000000000000000000000000000000000000000" });
  assert.equal(badDiff.status, undefined);
  assert.match(badDiff.skipped, /^couldn't check: git merge-base failed/);
  assert.deepEqual(badDiff.warnings, [{ message: `release-bump ${badDiff.skipped}` }]);

  const newSdk = await bumpCheck(await sdkRepo("1.0.0", { versionAtBase: false }));
  assert.match(newSdk.skipped, /^couldn't check: /);
  assert.equal(newSdk.warnings.length, 1);

  const throwing = await bumpCheck(repo, { exec: async () => { throw new Error("spawn broke"); } });
  assert.deepEqual(throwing, { check: "release-bump", skipped: "couldn't check: git merge-base failed: spawn broke", warnings: [{ message: "release-bump couldn't check: git merge-base failed: spawn broke" }] });
});

test("release-bump measures a branch behind main from its merge-base: main's SDK change isn't the PR's", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "release-bump-behind-"));
  const git = async (...args) => (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir })).stdout.trim();
  const put = async (path, text) => { await mkdir(join(dir, path, ".."), { recursive: true }); await writeFile(join(dir, path), text); };
  await git("init", "-q", "-b", "main");
  await put("packages/py/tracing/src/uselemma_tracing/a.py", "x = 1\n");
  await put("packages/py/tracing/pyproject.toml", 'version = "1.0.0"\n');
  await git("add", "-A"); await git("commit", "-qm", "base");
  await git("checkout", "-q", "-b", "docs");
  await put("docs/a.mdx", "# a\n");
  await git("add", "-A"); await git("commit", "-qm", "docs only");
  const head = await git("rev-parse", "HEAD");
  await git("checkout", "-q", "main");
  await put("packages/py/tracing/src/uselemma_tracing/a.py", "x = 2\n");
  await git("add", "-A"); await git("commit", "-qm", "main merges SDK source");
  const base = await git("rev-parse", "HEAD");
  const r = await bumpCheck({ dir, base, head });
  assert.equal(r.status, undefined, JSON.stringify(r));
  assert.equal(r.skipped, "No SDK source changed.");
  assert.deepEqual(r.warnings, []);
});

test("release-sources is not_run when git can't find the merge-base", async () => {
  const { releaseChecks } = await import("./run.mjs");
  const repo = await sdkRepo("1.0.0");
  const checks = releaseChecks({ pr: 1, base: "0000000000000000000000000000000000000000", head: repo.head, repoRoot: repo.dir, client: {} , env: ENV });
  const [r] = await runAll(checks.filter((c) => c.checkName === "release-sources"));
  assert.equal(r.status, "not_run");
  assert.match(r.reasons[0], /^git merge-base failed/);
});

test("a skip's details (citations not checked) are kept for the summary", async () => {
  const { partition } = await import("./run.mjs");
  const details = { ignored: ["#12 (not a PR)"], skipped: ["#41 (no SDK source changed)"] };
  const skips = Object.assign(async () => ({ skipped: "no cited PR changed SDK source", warnings: [], details }), { checkName: "release-sources" });
  const { skipped } = partition(await runAll([skips]));
  assert.deepEqual(skipped, [{ check: "release-sources", reason: "no cited PR changed SDK source", warnings: [], details }]);
});

test("parseScope reads --scope's list and rejects unknown names", async () => {
  const { parseScope } = await import("./run.mjs");
  assert.deepEqual(parseScope("docs,release"), { docs: true, skills: false, release: true });
  assert.deepEqual(parseScope(""), { docs: false, skills: false, release: false });
  assert.deepEqual(parseScope(" skills , docs "), { docs: true, skills: true, release: false });
  assert.throws(() => parseScope("docs,relase"), /relase/);
});

test("scopePlan leaves out what the scope doesn't cover, as the workflow did", async () => {
  const { scopePlan, parseScope } = await import("./run.mjs");
  const plan = (text, opts = {}) => scopePlan(parseScope(text), opts);
  assert.deepEqual(plan("docs,skills").skip, []);
  assert.deepEqual(plan("docs").skip, ["skill-mcp-tools"]);
  assert.deepEqual(plan("release", { env: { PR: "7", BASE: "b", HEAD_SHA: "h" } }).skip, ["mint-validate", "mint-broken-links", "skill-mcp-tools"]);
  assert.deepEqual(plan("docs", { skip: ["skill-mcp-tools", "mint-validate"] }).skip, ["skill-mcp-tools", "mint-validate"]);
});

test("scopePlan takes the release arguments from flags, then PR, BASE, HEAD_SHA and MAIN", async () => {
  const { scopePlan, parseScope } = await import("./run.mjs");
  const env = { PR: "7", BASE: "b", HEAD_SHA: "h", MAIN: "m" };
  assert.deepEqual(scopePlan(parseScope("docs,release"), { env }).release, { pr: "7", base: "b", head: "h", main: "m", mergeBase: undefined, changedFiles: undefined });
  assert.deepEqual(scopePlan(parseScope("release"), { pr: "8", env: { ...env, MAIN: "" } }).release, { pr: "8", base: "b", head: "h", main: undefined, mergeBase: undefined, changedFiles: undefined });
  // Out of scope, the release checks are left out even when the PR is known.
  assert.deepEqual(scopePlan(parseScope("docs"), { pr: "8", env }).release, {});
  assert.throws(() => scopePlan(parseScope("release"), { env: { PR: "7" } }), /PR, BASE and HEAD_SHA/);
});

test("without --scope, the flags are used as given", async () => {
  const { scopePlan } = await import("./run.mjs");
  const out = scopePlan(null, { skip: ["mint-validate"], pr: "1", base: "b", head: "h", env: { PR: "9" } });
  assert.deepEqual(out, { skip: ["mint-validate"], release: { pr: "1", base: "b", head: "h", main: undefined, mergeBase: undefined, changedFiles: undefined } });
});

test("exec writes `input` to the command's stdin", async () => {
  const r = await exec("cat", [], { input: "a\nb\n", timeoutMs: 5000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "a\nb\n");
});

test("exec decodes multi-byte UTF-8 split across output chunks", async () => {
  const text = "é".repeat(100_000);
  const r = await exec("cat", [], { input: text, timeoutMs: 5000 });
  assert.equal(r.stdout, text);
});

test("release-sources is not_run without GITHUB_REPOSITORY; release-bump doesn't need it", async () => {
  const { releaseChecks } = await import("./run.mjs");
  const repo = await sdkRepo("1.0.0");
  const checks = releaseChecks({ pr: 1, base: repo.base, head: repo.head, repoRoot: repo.dir, env: { GITHUB_TOKEN: "t" } });
  const [sources, bump] = await runAll(checks);
  assert.equal(sources.status, "not_run");
  assert.deepEqual(sources.reasons, ["GITHUB_REPOSITORY is not set"]);
  assert.equal(bump.status, "passed");
});

test("scopePlan passes on the merge-base and changed-files list, from flags or MERGE_BASE and CHANGED_FILES", async () => {
  const { scopePlan, parseScope } = await import("./run.mjs");
  const env = { PR: "7", BASE: "b", HEAD_SHA: "h", MAIN: "m", MERGE_BASE: "mb", CHANGED_FILES: "/t/c.txt" };
  assert.deepEqual(scopePlan(parseScope("release"), { env }).release, { pr: "7", base: "b", head: "h", main: "m", mergeBase: "mb", changedFiles: "/t/c.txt" });
  const flags = scopePlan(parseScope("release"), { "merge-base": "x", "changed-files": "/f", env: { ...env, MERGE_BASE: "", CHANGED_FILES: "" } }).release;
  assert.equal(flags.mergeBase, "x");
  assert.equal(flags.changedFiles, "/f");
  const none = scopePlan(parseScope("release"), { env: { ...env, MERGE_BASE: "", CHANGED_FILES: "" } }).release;
  assert.equal(none.mergeBase, undefined);
  assert.equal(none.changedFiles, undefined);
  assert.equal(scopePlan(null, { "merge-base": "x", "changed-files": "/f" }).release.mergeBase, "x");
});

test("given the merge-base and changed files, the release checks don't recompute them", async () => {
  const { releaseChecks } = await import("./run.mjs");
  const repo = await sdkRepo("1.0.0");
  const subs = [];
  const run = (cmd, args, opts) => { subs.push(args[0]); return exec(cmd, args, opts); };
  const changedFiles = ["docs/a.mdx", "packages/py/tracing/src/uselemma_tracing/a.py"];
  const checks = releaseChecks({ pr: 1, base: repo.base, head: repo.head, repoRoot: repo.dir, client: {}, exec: run, mergeBase: repo.base, changedFiles , env: ENV });
  const [bump] = await runAll(checks.filter((c) => c.checkName === "release-bump"));
  assert.equal(bump.details.warnings.length, 1);
  assert.ok(!subs.includes("merge-base") && !subs.includes("diff"), subs.join(", "));
});

test("releaseChecks never reads process.env itself: without an env it has no repository and no client", async () => {
  const { releaseChecks } = await import("./run.mjs");
  const saved = { repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN };
  process.env.GITHUB_REPOSITORY = "uselemma/lemma";
  process.env.GITHUB_TOKEN = "x";
  try {
    const repo = await sdkRepo("1.0.0");
    const [sources] = await runAll(releaseChecks({ pr: 1, base: repo.base, head: repo.head, repoRoot: repo.dir }).filter((c) => c.checkName === "release-sources"));
    assert.deepEqual(sources.reasons, ["GITHUB_REPOSITORY is not set"]);
  } finally {
    for (const [k, v] of [["GITHUB_REPOSITORY", saved.repo], ["GITHUB_TOKEN", saved.token]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
