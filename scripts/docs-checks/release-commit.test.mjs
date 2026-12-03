import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { SDKS } from "./release-sdks.mjs";
import { releaseCommit, isAncestor } from "./release-commit.mjs";
import { exec } from "./exec.mjs";

const ts = SDKS.find((s) => s.id === "ts");
const go = SDKS.find((s) => s.id === "go");

function git(cwd, args, date) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd, encoding: "utf8",
    env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) },
  }).trim();
}

function commit(dir, files, msg, date) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", msg], date);
  return git(dir, ["rev-parse", "HEAD"]);
}

const pkg = (v) => JSON.stringify({ name: "@uselemma/tracing", version: v });

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "release-commit-"));
  git(dir, ["init", "-q", "-b", "main"]);
  const c1 = commit(dir, { [ts.versionFile]: pkg("7.15.0") }, "v7.15.0", "2026-01-01T00:00:00Z");
  commit(dir, { "packages/ts/tracing/src/a.ts": "a" }, "src", "2026-01-02T00:00:00Z");
  const c2 = commit(dir, { [ts.versionFile]: pkg("7.16.0") }, "v7.16.0", "2026-01-03T00:00:00Z");
  commit(dir, { "packages/ts/tracing/src/b.ts": "b" }, "src2", "2026-01-04T00:00:00Z");
  return { dir, c1, c2 };
}

test("published version at head returns its commit, no newer", async () => {
  const { dir, c2 } = makeRepo();
  const r = await releaseCommit({ sdk: ts, published: { version: "7.16.0" }, base: "main", repoRoot: dir });
  assert.deepEqual(r, { commit: c2 });
});

test("older published version reports the newer one", async () => {
  const { dir, c1, c2 } = makeRepo();
  const r = await releaseCommit({ sdk: ts, published: { version: "7.15.0" }, base: "main", repoRoot: dir });
  assert.equal(r.commit, c1);
  assert.deepEqual(r.newer, { version: "7.16.0", commit: c2, time: Date.parse("2026-01-03T00:00:00Z") });
});

test("version never on base is not_run", async () => {
  const { dir } = makeRepo();
  const r = await releaseCommit({ sdk: ts, published: { version: "7.17.0" }, base: "main", repoRoot: dir });
  assert.match(r.notRun, /no commit on main/);
  assert.match(r.notRun, /@uselemma\/tracing 7\.17\.0/);
});

test("go returns the tag commit without git", async () => {
  const r = await releaseCommit({ sdk: go, published: { version: "1.0.0", commit: "abc" }, base: "main", repoRoot: "/nonexistent" });
  assert.deepEqual(r, { commit: "abc" });
  const m = await releaseCommit({ sdk: go, published: { version: "1.0.0" }, base: "main", repoRoot: "/nonexistent" });
  assert.ok(m.notRun);
});

test("unparseable version file names the file", async () => {
  const { dir } = makeRepo();
  commit(dir, { [ts.versionFile]: "not json" }, "break", "2026-01-05T00:00:00Z");
  const r = await releaseCommit({ sdk: ts, published: { version: "7.15.0" }, base: "main", repoRoot: dir });
  assert.match(r.notRun, /packages\/ts\/tracing\/package\.json/);
});

test("git failure is not_run", async () => {
  const { dir } = makeRepo();
  const r = await releaseCommit({ sdk: ts, published: { version: "7.15.0" }, base: "no-such-branch", repoRoot: dir });
  assert.ok(r.notRun);
});

test("version file deleted then re-added still finds the earlier release", async () => {
  const { dir, c1 } = makeRepo();
  git(dir, ["rm", "-q", ts.versionFile]);
  git(dir, ["commit", "-m", "delete"], "2026-01-05T00:00:00Z");
  commit(dir, { [ts.versionFile]: pkg("7.18.0") }, "v7.18.0", "2026-01-06T00:00:00Z");
  const r = await releaseCommit({ sdk: ts, published: { version: "7.15.0" }, base: "main", repoRoot: dir });
  assert.equal(r.commit, c1);
  assert.equal(r.newer.version, "7.18.0");
});

test("follows first-parent history: a bump on a side branch resolves to the merge commit", async () => {
  const { dir } = makeRepo();
  git(dir, ["checkout", "-q", "-b", "side"]);
  commit(dir, { [ts.versionFile]: pkg("7.19.0") }, "v7.19.0 on side", "2026-01-07T00:00:00Z");
  git(dir, ["checkout", "-q", "main"]);
  commit(dir, { "packages/ts/tracing/src/c.ts": "c" }, "main work", "2026-01-08T00:00:00Z");
  git(dir, ["merge", "--no-ff", "-m", "merge side", "side"], "2026-01-09T00:00:00Z");
  const merge = git(dir, ["rev-parse", "HEAD"]);
  const r = await releaseCommit({ sdk: ts, published: { version: "7.16.0" }, base: "main", repoRoot: dir });
  assert.equal(r.newer.version, "7.19.0");
  assert.equal(r.newer.commit, merge);
  assert.equal(r.newer.time, Date.parse("2026-01-09T00:00:00Z"));
});

test("an unparseable version file older than the published release is skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-commit-old-"));
  git(dir, ["init", "-q", "-b", "main"]);
  commit(dir, { [ts.versionFile]: "not json" }, "broken, long ago", "2026-01-01T00:00:00Z");
  const c1 = commit(dir, { [ts.versionFile]: pkg("7.15.0") }, "v7.15.0", "2026-01-02T00:00:00Z");
  const c2 = commit(dir, { [ts.versionFile]: pkg("7.16.0") }, "v7.16.0", "2026-01-03T00:00:00Z");
  const r = await releaseCommit({ sdk: ts, published: { version: "7.15.0" }, base: "main", repoRoot: dir });
  assert.deepEqual(r, { commit: c1, newer: { version: "7.16.0", commit: c2, time: Date.parse("2026-01-03T00:00:00Z") } });
});

test("an unparseable version file at or after the published release is not_run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-commit-new-"));
  git(dir, ["init", "-q", "-b", "main"]);
  commit(dir, { [ts.versionFile]: pkg("7.15.0") }, "v7.15.0", "2026-01-01T00:00:00Z");
  commit(dir, { [ts.versionFile]: "not json" }, "broken", "2026-01-02T00:00:00Z");
  commit(dir, { [ts.versionFile]: pkg("7.16.0") }, "v7.16.0", "2026-01-03T00:00:00Z");
  const r = await releaseCommit({ sdk: ts, published: { version: "7.15.0" }, base: "main", repoRoot: dir });
  assert.match(r.notRun, /packages\/ts\/tracing\/package\.json/);
});

test("reads every version in one git cat-file --batch after the log, newest first", async () => {
  const { dir, c2 } = makeRepo();
  const c3 = commit(dir, { [ts.versionFile]: pkg("7.17.0") }, "v7.17.0", "2026-01-05T00:00:00Z");
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ sub: args[0], args, input: opts.input });
    return exec(cmd, args, opts);
  };
  const r = await releaseCommit({ sdk: ts, published: { version: "7.16.0" }, base: "main", repoRoot: dir, run });
  assert.deepEqual(r, { commit: c2, newer: { version: "7.17.0", commit: c3, time: Date.parse("2026-01-05T00:00:00Z") } });
  assert.deepEqual(calls.map((c) => c.sub), ["log", "cat-file"]);
  assert.deepEqual(calls[1].args, ["cat-file", "--batch"]);
  const asked = calls[1].input.split("\n").filter(Boolean);
  assert.equal(asked[0], `${c3}:${ts.versionFile}`, "newest first");
  assert.ok(asked.every((l) => l.endsWith(`:${ts.versionFile}`)));
});

test("a version file with multi-byte characters is read whole", async () => {
  const { dir } = makeRepo();
  const c3 = commit(dir, { [ts.versionFile]: JSON.stringify({ name: "@uselemma/tracing", description: "tracé ✓", version: "7.17.0" }) }, "v7.17.0", "2026-01-05T00:00:00Z");
  const r = await releaseCommit({ sdk: ts, published: { version: "7.17.0" }, base: "main", repoRoot: dir });
  assert.deepEqual(r, { commit: c3 });
});

test("a cat-file failure is not_run", async () => {
  const { dir } = makeRepo();
  const run = (cmd, args, opts) => (args[0] === "cat-file" ? { code: 128, stdout: "", stderr: "fatal: boom" } : exec(cmd, args, opts));
  const r = await releaseCommit({ sdk: ts, published: { version: "7.16.0" }, base: "main", repoRoot: dir, run });
  assert.equal(r.notRun, "git cat-file failed: fatal: boom");
});

test("a run of commits at the published version resolves to its oldest", async () => {
  const { dir, c2 } = makeRepo();
  commit(dir, { [ts.versionFile]: JSON.stringify({ name: "@uselemma/tracing", version: "7.16.0", private: false }) }, "same version", "2026-01-05T00:00:00Z");
  const r = await releaseCommit({ sdk: ts, published: { version: "7.16.0" }, base: "main", repoRoot: dir });
  assert.deepEqual(r, { commit: c2 });
});

test("isAncestor asks the local history: true, false, and false for a commit it doesn't have", async () => {
  const { dir, c1, c2 } = makeRepo();
  assert.equal(await isAncestor({ commit: c1, of: c2, repoRoot: dir }), true);
  assert.equal(await isAncestor({ commit: c2, of: c2, repoRoot: dir }), true);
  assert.equal(await isAncestor({ commit: c2, of: c1, repoRoot: dir }), false);
  // A stacked PR's merge commit that never reached this history.
  assert.equal(await isAncestor({ commit: "1111111", of: c2, repoRoot: dir }), false);
  assert.equal(await isAncestor({ commit: "f".repeat(40), of: c2, repoRoot: dir }), false);
});

test("isAncestor throws on any other git failure, an unknown `of` included", async () => {
  const { dir, c1 } = makeRepo();
  await assert.rejects(isAncestor({ commit: c1, of: "f".repeat(40), repoRoot: dir }), /git merge-base --is-ancestor failed/);
  await assert.rejects(isAncestor({ commit: c1, of: c1, repoRoot: join(dir, "nope") }), /git merge-base --is-ancestor failed/);
  const timedOut = async () => ({ code: null, stdout: "", stderr: "", timedOut: true });
  await assert.rejects(isAncestor({ commit: c1, of: c1, repoRoot: dir, run: timedOut }), /timed out/);
});
