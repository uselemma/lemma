import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Unavailable } from "./release-client.mjs";
import { runReleaseSources } from "./release-sources.mjs";

const PY = "packages/py/tracing/";
const PYPROJECT = `${PY}pyproject.toml`;
const SERIALIZE = `${PY}src/uselemma_tracing/serialize.py`;
const GO_SRC = "packages/go/tracing/span.go";
const GO_VERSION = "packages/go/tracing/version.go";
const HOUR = 3600_000;

function git(cwd, args, date) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8",
    env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) },
  }).trim();
}

let day = 0;
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function commit(dir, files, msg) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) { rmSync(join(dir, path)); continue; }
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, ["add", "-A"]);
  day += 1;
  git(dir, ["commit", "-q", "--allow-empty", "-m", msg], new Date(Date.UTC(2026, 0, day)).toISOString());
  return git(dir, ["rev-parse", "HEAD"]);
}

const pyproject = (v) => `[project]\nname = "uselemma-tracing"\nversion = "${v}"\n`;
const goVersion = (v) => `package tracing\n\nconst Version = "${v}"\n`;

/**
 * main: init (7.14.0) → m191 (serialize.py) → r715 (7.15.0) → later (serialize.py) → r716 (7.16.0).
 * Each test branches `pr` off a base it chooses and adds a docs page.
 */
function makeRepo() {
  day = 0;
  const dir = mkdtempSync(join(tmpdir(), "release-sources-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  const c = {};
  c.init = commit(dir, { [PYPROJECT]: pyproject("7.14.0"), [SERIALIZE]: "v0\n", [`${PY}uv.lock`]: "l0\n", [GO_VERSION]: goVersion("0.1.0"), [GO_SRC]: "g0\n", "docs/index.mdx": "# Home\n" }, "init");
  c.m191 = commit(dir, { [SERIALIZE]: "v1\n", [`${PY}uv.lock`]: "l1\n" }, "#191 serialize bytes");
  c.r715 = commit(dir, { [PYPROJECT]: pyproject("7.15.0") }, "release 7.15.0");
  c.lock = commit(dir, { [`${PY}uv.lock`]: "l2\n" }, "lockfile only");
  c.later = commit(dir, { [SERIALIZE]: "v2\n" }, "rewrite serialize");
  c.r716 = commit(dir, { [PYPROJECT]: pyproject("7.16.0") }, "release 7.16.0");
  return { dir, c };
}

/** A docs PR branch off `base`; returns { base, head }. */
function docsPr(dir, base, files = { "docs/sdk/python.mdx": "Install `uselemma-tracing`.\n" }) {
  git(dir, ["checkout", "-q", "-B", "docs-pr", base]);
  const head = commit(dir, files, "docs");
  git(dir, ["checkout", "-q", "main"]);
  return { base, head };
}

const pyPull = (n, mergeCommit, extra = {}) => ({
  number: n, state: "closed", merged: true, mergeCommit, baseRef: "main", headRef: `feat-${n}`, body: "",
  author: { login: "dev", type: "User" }, labels: [],
  files: [{ filename: SERIALIZE }, { filename: `${PY}uv.lock` }], ...extra,
});

/** A fake client with no `contains`: containment is asked of the temp repo's git. Calls are recorded in `calls`. */
function fakeClient(dir, { body = "", author = { login: "dev", type: "User" }, pulls = {}, published = {}, heads = {}, waived = false, labels = waived ? ["release-check: skip"] : [], fail } = {}) {
  const calls = [];
  const rec = (name, ...args) => { calls.push([name, ...args]); if (fail?.[name]) throw fail[name]; };
  return {
    calls,
    async pull(n) {
      rec("pull", n);
      if (n === 999) return { number: 999, state: "open", merged: false, mergeCommit: "x", baseRef: "main", headRef: "docs-pr", body, author, labels, files: [] };
      return pulls[n] ?? null;
    },
    async mergedPullForHead(ref) { rec("mergedPullForHead", ref); return heads[ref] ?? null; },
    async labelAddedByHuman(n, label) { rec("labelAddedByHuman", n, label); return waived; },
    async published(sdk) { rec("published", sdk.id); return published[sdk.id] ?? { version: "7.16.0" }; },
  };
}

const run = (dir, pr, client, now = Date.UTC(2026, 0, 30), main) => runReleaseSources({ pr: 999, base: pr.base, head: pr.head, main, repoRoot: dir, client, now });

test("1: no docs change is skipped without network", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716, { [SERIALIZE]: "v3\n", "docs/.mintlify/rules.md": "x\n" });
  const client = fakeClient(dir);
  const r = await run(dir, pr, client);
  assert.deepEqual(r, { skipped: "no docs change", warnings: [] });
  assert.deepEqual(client.calls, []);
});

test("2: no citations on a human PR editing an SDK page warns", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const r = await run(dir, pr, fakeClient(dir, { body: "Fixes the python page. Closes #191." }));
  assert.equal(r.skipped, "no code PR cited");
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].file, "docs/sdk/python.mdx");
  assert.match(r.warnings[0].message, /Based on/);
});

test("2: no citations on a page that names no SDK has no warning", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716, { "docs/guide.mdx": "# Guide\n" });
  const r = await run(dir, pr, fakeClient(dir));
  assert.deepEqual(r, { skipped: "no code PR cited", warnings: [], details: { ignored: [], skipped: [] } });
});

test("2: no citations on an Autopilot PR editing an SDK page fails", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const r = await run(dir, pr, fakeClient(dir, { author: { login: "mintlify[bot]", type: "Bot" } }));
  assert.equal(r.check, "release-sources");
  assert.equal(r.status, "failed");
  assert.match(r.details.problems[0].message, /Autopilot PRs must list their sources on a 'Based on' line/);
  assert.equal(r.details.problems[0].file, "docs/sdk/python.mdx");
});

test("3 and 4: non-PRs are ignored, non-SDK PRs skipped whatever their state", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const pulls = {
    191: pyPull(191, c.m191),
    200: pyPull(200, "deadbeef", { state: "closed", merged: false, files: [{ filename: "docs/a.mdx" }, { filename: `${PY}tests/test_x.py` }] }),
  };
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #191, #200 and #77", pulls }));
  assert.equal(r.status, "passed", JSON.stringify(r));
  assert.equal(r.checked, 1);
  assert.deepEqual(r.details.ignored, ["#77 (not a PR)"]);
  assert.equal(r.details.skipped.length, 1);
  assert.match(r.details.skipped[0], /^#200\b/);
});

test("12: no cited PR changed SDK source is skipped", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const pulls = { 200: pyPull(200, null, { state: "open", merged: false, files: [{ filename: "README.md" }] }) };
  const client = fakeClient(dir, { body: "Based on #200 and #77", pulls });
  const r = await run(dir, pr, client);
  assert.equal(r.skipped, "no cited PR changed SDK source");
  assert.ok(!client.calls.some(([n]) => n === "published"));
});

test("5: a cited, unmerged SDK PR fails", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const pulls = { 191: pyPull(191, c.m191), 205: pyPull(205, c.r716, { state: "open", merged: false }) };
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #191 and #205", pulls }));
  assert.equal(r.status, "failed");
  assert.equal(r.checked, 2);
  assert.deepEqual(r.details.problems.map((p) => p.message).filter((m) => /merged/.test(m)), ["#205 isn't merged; merge it, or remove it from the Based on line."]);
});

test("6: a stacked PR follows its base to the PR that reached main", async () => {
  const { dir, c } = makeRepo();
  git(dir, ["checkout", "-q", "-b", "stack", c.init]);
  const side = commit(dir, { [SERIALIZE]: "side\n" }, "#195 into feat-188");
  git(dir, ["checkout", "-q", "main"]);
  const pr = docsPr(dir, c.r716);
  const pulls = { 195: pyPull(195, side, { baseRef: "feat-188" }) };
  const heads = { "feat-188": { number: 188, mergeCommit: c.m191, baseRef: "main" } };
  const client = fakeClient(dir, { body: "Based on #195", pulls, heads });
  const r = await run(dir, pr, client);
  assert.equal(r.status, "passed", JSON.stringify(r));
  assert.deepEqual(client.calls.filter(([n]) => n === "mergedPullForHead"), [["mergedPullForHead", "feat-188"]]);
  assert.equal(r.details.warnings.length, 1); // changed later, measured from #188's merge
});

test("6: a stacked PR that never reaches main is not run with the chain", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const pulls = { 191: pyPull(191, "1111111", { baseRef: "a" }) };
  const heads = {
    a: { number: 188, mergeCommit: "2222222", baseRef: "b" },
    b: { number: 185, mergeCommit: "3333333", baseRef: "c" },
    c: { number: 180, mergeCommit: "4444444", baseRef: "d" },
    d: { number: 170, mergeCommit: c.m191, baseRef: "main" },
  };
  const client = fakeClient(dir, { body: "Based on #191", pulls, heads });
  const r = await run(dir, pr, client);
  assert.equal(r.status, "not_run");
  assert.match(r.reasons.join(" "), /#191 → #188 → #185 → #180/);
  assert.equal(client.calls.filter(([n]) => n === "mergedPullForHead").length, 3);
});

test("7: a PR that bumps the version releases from its base", async () => {
  const { dir, c } = makeRepo();
  const m210 = commit(dir, { [SERIALIZE]: "v4\n" }, "#210 after 7.16.0");
  const pr = docsPr(dir, m210, { "docs/sdk/python.mdx": "uselemma-tracing\n", [PYPROJECT]: pyproject("7.17.0") });
  const client = fakeClient(dir, { body: "Based on #210", pulls: { 210: pyPull(210, m210) } });
  const r = await run(dir, pr, client);
  assert.equal(r.status, "passed", JSON.stringify(r));
  assert.ok(!client.calls.some(([n]) => n === "published"));
  assert.deepEqual(r.details.warnings, []);
});

test("8: merge commit only in the newer version on main is a publish in progress", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const opts = { body: "Based on #300", pulls: { 300: pyPull(300, c.later) }, published: { py: { version: "7.15.0" } } };
  const r716Time = Date.UTC(2026, 0, 6);
  const soon = await run(dir, pr, fakeClient(dir, opts), r716Time + HOUR);
  assert.equal(soon.status, "not_run");
  assert.deepEqual(soon.reasons, ["publish in progress for uselemma-tracing 7.16.0; rerun"]);
  const stuck = await run(dir, pr, fakeClient(dir, opts), r716Time + 3 * HOUR);
  assert.equal(stuck.status, "not_run");
  assert.deepEqual(stuck.reasons, ["uselemma-tracing 7.16.0 hasn't reached the registry after 2 hours; check the publish workflow"]);
});

test("8: merge commit in no release fails", async () => {
  const { dir, c } = makeRepo();
  const m210 = commit(dir, { [SERIALIZE]: "v4\n" }, "#210 after 7.16.0");
  const pr = docsPr(dir, m210);
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on https://github.com/uselemma/lemma/pull/210", pulls: { 210: pyPull(210, m210) } }));
  assert.equal(r.status, "failed");
  assert.equal(r.details.problems[0].message, "uselemma-tracing 7.16.0 doesn't contain #210; release a version that contains it before merging these docs, or add the release-check: skip label with a reason.");
});

test("8: an untagged Go change fails with the tag step", async () => {
  const { dir, c } = makeRepo();
  const m220 = commit(dir, { [GO_SRC]: "g1\n", [GO_VERSION]: goVersion("0.1.1") }, "#220 go");
  const pr = docsPr(dir, m220, { "docs/sdk/go.mdx": "packages/go/tracing\n" });
  const pulls = { 220: pyPull(220, m220, { files: [{ filename: GO_SRC }, { filename: GO_VERSION }] }) };
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #220", pulls, published: { go: { version: "0.1.0", commit: c.init } } }));
  assert.equal(r.status, "failed");
  assert.match(r.details.problems[0].message, /github\.com\/uselemma\/lemma\/packages\/go\/tracing 0\.1\.0 doesn't contain #220/);
  assert.match(r.details.problems[0].message, /push the tag packages\/go\/tracing\/v0\.1\.1/);
});

test("#281: contained in 7.15.0, then changed by 7.16.0, passes with one warning", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const pulls = { 191: pyPull(191, c.m191) };
  const r = await run(dir, pr, fakeClient(dir, { body: "Docs for bytes.\n\nBased on [#191](https://github.com/uselemma/lemma/pull/191)", pulls }));
  assert.equal(r.status, "passed", JSON.stringify(r));
  assert.equal(r.checked, 1);
  assert.equal(r.details.warnings.length, 1);
  const msg = r.details.warnings[0].message;
  assert.match(msg, /uselemma-tracing 7\.16\.0/);
  assert.match(msg, /#191/);
  assert.ok(msg.includes(c.later.slice(0, 7)), msg);
  assert.ok(!msg.includes(c.lock.slice(0, 7)) && !msg.includes(c.r716.slice(0, 7)), "lockfile and version commits don't count");
});

test("9: more than 5 later commits are listed as 5 and N more, renames followed", async () => {
  const { dir, c } = makeRepo();
  const renamed = `${PY}src/uselemma_tracing/encode.py`;
  for (let i = 0; i < 6; i++) commit(dir, { [SERIALIZE]: `v${10 + i}\n` }, `change ${i}`);
  commit(dir, { [SERIALIZE]: null, [renamed]: "v15\n" }, "rename");
  commit(dir, { [renamed]: "v15\nmore\n" }, "after rename");
  const rel = commit(dir, { [PYPROJECT]: pyproject("7.17.0") }, "release 7.17.0");
  const pr = docsPr(dir, rel);
  const pulls = { 191: pyPull(191, c.m191, { files: [{ filename: renamed, previous_filename: SERIALIZE }] }) };
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #191", pulls, published: { py: { version: "7.17.0" } } }));
  assert.equal(r.status, "passed", JSON.stringify(r));
  assert.match(r.details.warnings[0].message, /and 4 more/);
});

test("10: an unavailable registry is not run", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const client = fakeClient(dir, { body: "Based on #191", pulls: { 191: pyPull(191, c.m191) }, fail: { published: new Unavailable("pypi.org answered 503") } });
  const r = await run(dir, pr, client);
  assert.equal(r.status, "not_run");
  assert.deepEqual(r.reasons, ["pypi.org answered 503"]);
});

test("10: an unavailable PR lookup is not run", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const r = await run(dir, pr, fakeClient(dir, { fail: { pull: new Unavailable("GITHUB_TOKEN is not set") } }));
  assert.equal(r.status, "not_run");
  assert.deepEqual(r.reasons, ["GITHUB_TOKEN is not set"]);
});

test("11: the skip label waives failures into warnings", async () => {
  const { dir, c } = makeRepo();
  const m210 = commit(dir, { [SERIALIZE]: "v4\n" }, "#210 after 7.16.0");
  const pr = docsPr(dir, m210);
  const client = fakeClient(dir, { body: "Based on #210", pulls: { 210: pyPull(210, m210) }, waived: true });
  const r = await run(dir, pr, client);
  assert.equal(r.status, "passed");
  const messages = r.details.warnings.map((w) => w.message);
  assert.ok(messages.includes("uselemma-tracing 7.16.0 doesn't contain #210; release a version that contains it before merging these docs, or add the release-check: skip label with a reason."));
  assert.ok(messages.includes("waived by the release-check: skip label"));
  assert.ok(client.calls.some(([n, num, label]) => n === "labelAddedByHuman" && num === 999 && label === "release-check: skip"));
});

test("11: the skip label waives an Autopilot PR's missing citations", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const r = await run(dir, pr, fakeClient(dir, { author: { login: "mintlify-app[bot]", type: "Bot" }, waived: true }));
  assert.equal(r.skipped, "no code PR cited");
  const messages = r.warnings.map((w) => w.message);
  assert.ok(messages.some((m) => /Autopilot PRs must list/.test(m)));
  assert.ok(messages.includes("waived by the release-check: skip label"));
});

test("11: without the label a failure stays failed", async () => {
  const { dir, c } = makeRepo();
  const m210 = commit(dir, { [SERIALIZE]: "v4\n" }, "#210 after 7.16.0");
  const pr = docsPr(dir, m210);
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #210", pulls: { 210: pyPull(210, m210) } }));
  assert.equal(r.status, "failed");
});

test("8: an unbumped Go change says to bump Version, then tag", async () => {
  const { dir, c } = makeRepo();
  const m221 = commit(dir, { [GO_SRC]: "g2\n" }, "#221 go, no bump");
  const pr = docsPr(dir, m221, { "docs/sdk/go.mdx": "packages/go/tracing\n" });
  const pulls = { 221: pyPull(221, m221, { files: [{ filename: GO_SRC }] }) };
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #221", pulls, published: { go: { version: "0.1.0", commit: c.init } } }));
  assert.equal(r.status, "failed");
  const msg = r.details.problems[0].message;
  assert.match(msg, /bump Version in packages\/go\/tracing\/version\.go, then push the tag packages\/go\/tracing\/v<new version>/);
  assert.ok(!msg.includes("<Version>") && !msg.includes("v0.1.0"), msg);
});

test("6: a PR merged into main after this PR's base is checked against main, not followed", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const m230 = commit(dir, { [SERIALIZE]: "v5\n" }, "#230 on main after the docs PR branched");
  const client = fakeClient(dir, { body: "Based on #230", pulls: { 230: pyPull(230, m230) } });
  const r = await run(dir, pr, client, undefined, m230);
  assert.equal(r.status, "failed", JSON.stringify(r));
  assert.match(r.details.problems[0].message, /^uselemma-tracing 7\.16\.0 doesn't contain #230;/);
  assert.ok(!client.calls.some(([n]) => n === "mergedPullForHead"));
});

test("6: a main PR whose merge commit isn't on main yet is not run", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const client = fakeClient(dir, { body: "Based on #231", pulls: { 231: pyPull(231, "5555555") } });
  const r = await run(dir, pr, client);
  assert.equal(r.status, "not_run");
  assert.deepEqual(r.reasons, ["#231's merge commit isn't on main yet; rerun after it lands"]);
  assert.ok(!client.calls.some(([n]) => n === "mergedPullForHead"));
});

test("1: a branch behind main is measured from its merge-base, so main's release isn't the PR's own", async () => {
  const { dir, c } = makeRepo();
  // The docs PR forked at 7.15.0; main then released 7.16.0 and merged #210, which no release contains.
  const fork = docsPr(dir, c.r715);
  const m210 = commit(dir, { [SERIALIZE]: "v4\n" }, "#210 after 7.16.0");
  const client = fakeClient(dir, { body: "Based on #210", pulls: { 210: pyPull(210, m210) } });
  const r = await runReleaseSources({ pr: 999, base: m210, head: fork.head, main: m210, repoRoot: dir, client, now: Date.UTC(2026, 0, 30) });
  assert.equal(r.status, "failed", JSON.stringify(r));
  assert.match(r.details.problems[0].message, /^uselemma-tracing 7\.16\.0 doesn't contain #210;/);
});

test("1: a merge-base git can't find is not run", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const r = await runReleaseSources({ pr: 999, base: "0000000000000000000000000000000000000000", head: pr.head, repoRoot: dir, client: fakeClient(dir) });
  assert.equal(r.status, "not_run");
  assert.match(r.reasons[0], /^git merge-base failed/);
});

test("11: a removed skip label no longer waives, even though a person once added it", async () => {
  const { dir, c } = makeRepo();
  const m210 = commit(dir, { [SERIALIZE]: "v4\n" }, "#210 after 7.16.0");
  const pr = docsPr(dir, m210);
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #210", pulls: { 210: pyPull(210, m210) }, waived: true, labels: [] }));
  assert.equal(r.status, "failed", JSON.stringify(r));
  const autopilot = await run(dir, docsPr(dir, c.r716), fakeClient(dir, { author: { login: "mintlify[bot]", type: "Bot" }, waived: true, labels: [] }));
  assert.equal(autopilot.status, "failed", JSON.stringify(autopilot));
});

test("3: skips carry the citations they didn't check, for the summary", async () => {
  const { dir, c } = makeRepo();
  const none = await run(dir, docsPr(dir, c.r716, { "docs/guide.mdx": "# Guide\n" }),
    fakeClient(dir, { body: "Based on #999 and https://github.com/other/repo/pull/5" }));
  assert.equal(none.skipped, "no code PR cited");
  assert.deepEqual(none.details, { ignored: ["#999 (this PR)", "https://github.com/other/repo/pull/5 (another repository)"], skipped: [] });
  const pulls = { 200: pyPull(200, null, { state: "open", merged: false, files: [{ filename: "README.md" }] }) };
  const noSdk = await run(dir, docsPr(dir, c.r716), fakeClient(dir, { body: "Based on #200 and #77", pulls }));
  assert.equal(noSdk.skipped, "no cited PR changed SDK source");
  assert.deepEqual(noSdk.details, { ignored: ["#77 (not a PR)"], skipped: ["#200 (no SDK source changed)"] });
});

test("2: an Autopilot PR editing an SDK page that cites only non-SDK PRs fails like citing nothing", async () => {
  const { dir, c } = makeRepo();
  const pulls = { 200: pyPull(200, c.m191, { files: [{ filename: "docs/a.mdx" }] }) };
  const bot = { login: "mintlify[bot]", type: "Bot" };
  const r = await run(dir, docsPr(dir, c.r716), fakeClient(dir, { author: bot, body: "Based on #200 and #77", pulls }));
  assert.equal(r.status, "failed", JSON.stringify(r));
  assert.deepEqual(r.details.problems, [{ file: "docs/sdk/python.mdx", message: "Autopilot PRs must list their sources on a 'Based on' line." }]);
  assert.deepEqual(r.details.ignored, ["#77 (not a PR)"]);
  assert.deepEqual(r.details.skipped, ["#200 (no SDK source changed)"]);

  const waived = await run(dir, docsPr(dir, c.r716), fakeClient(dir, { author: bot, body: "Based on #200", pulls, waived: true }));
  assert.equal(waived.skipped, "no cited PR changed SDK source");
  assert.ok(waived.warnings.some((w) => w.message === "waived by the release-check: skip label"));

  const guide = await run(dir, docsPr(dir, c.r716, { "docs/guide.mdx": "# Guide\n" }), fakeClient(dir, { author: bot, body: "Based on #200", pulls }));
  assert.equal(guide.skipped, "no cited PR changed SDK source");
  assert.deepEqual(guide.warnings, []);
});

test("1: a changed-files list passed in is used instead of git diff", async () => {
  const { dir, c } = makeRepo();
  const pr = docsPr(dir, c.r716);
  const client = fakeClient(dir);
  const r = await runReleaseSources({ pr: 999, base: pr.base, head: pr.head, repoRoot: dir, client, changed: ["README.md"] });
  assert.deepEqual(r, { skipped: "no docs change", warnings: [] });
  assert.deepEqual(client.calls, []);
});

test("6: a release commit the local history doesn't have is not run, not a failure", async () => {
  const { dir, c } = makeRepo();
  const m221 = commit(dir, { [GO_SRC]: "g2\n" }, "#221 go, no bump");
  const pr = docsPr(dir, m221);
  const pulls = { 221: pyPull(221, m221, { files: [{ filename: GO_SRC }] }) };
  const r = await run(dir, pr, fakeClient(dir, { body: "Based on #221", pulls, published: { go: { version: "0.1.1", commit: "f".repeat(40) } } }));
  assert.equal(r.status, "not_run", JSON.stringify(r));
  assert.match(r.reasons[0], /git merge-base --is-ancestor failed/);
});
