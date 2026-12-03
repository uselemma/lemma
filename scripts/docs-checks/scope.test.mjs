import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decideScope, changedFiles, scopeOutputs } from "./scope.mjs";

const pr = (...changed) => decideScope({ pullRequest: true, changed });

test("off pull requests, docs and skills are checked and the release check isn't", () => {
  assert.deepEqual(decideScope({ pullRequest: false, changed: [] }), { docs: true, skills: true, release: false });
});

test("a docs page change checks docs and releases, not skills", () => {
  assert.deepEqual(pr("docs/tracing.mdx"), { docs: true, skills: false, release: true });
});

test("the generated docs/.mintlify/ files check docs but not releases", () => {
  assert.deepEqual(pr("docs/.mintlify/AGENTS.md"), { docs: true, skills: false, release: false });
});

test("SDK source alone runs only the release check", () => {
  for (const sdk of ["ts", "py", "go"]) assert.deepEqual(pr(`packages/${sdk}/tracing/x`), { docs: false, skills: false, release: true });
});

test("skills and the checks' own files check docs and skills", () => {
  for (const path of ["skills/a/SKILL.md", "scripts/docs-checks/run.mjs", "scripts/check-skill-mcp-tools.mjs", ".github/workflows/docs.yml"]) {
    assert.deepEqual(pr(path), { docs: true, skills: true, release: false }, path);
  }
});

test("the agent rules' sources check docs only", () => {
  for (const path of ["scripts/docs-agent-rules.mjs", ".agents/skills/lemma-writing-guidelines/SKILL.md", ".agents/skills/lemma-changelog/x", "AGENTS.md"]) {
    assert.deepEqual(pr(path), { docs: true, skills: false, release: false }, path);
  }
});

test("anything else checks nothing", () => {
  assert.deepEqual(pr("README.md", "apps/web/a.ts", "packages/ts/other/x", "nested/AGENTS.md"), { docs: false, skills: false, release: false });
  assert.deepEqual(pr(), { docs: false, skills: false, release: false });
});

test("scopeOutputs gives each flag and the --scope list", () => {
  assert.equal(scopeOutputs({ docs: true, skills: false, release: true }), "docs=true\nskills=false\nrelease=true\nscope=docs,release\n");
  assert.equal(scopeOutputs({ docs: false, skills: false, release: false }), "docs=false\nskills=false\nrelease=false\nscope=\n");
});

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
}
function put(dir, path, text) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

test("changedFiles measures from the merge-base: what base changed since the branch point isn't the PR's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.md", "a\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  git(dir, "checkout", "-q", "-b", "pr");
  put(dir, "README.md", "b\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "pr");
  git(dir, "checkout", "-q", "main");
  put(dir, "docs/a.mdx", "# a\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "main");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "pr");
  assert.deepEqual(await changedFiles({ base, head: "HEAD", repoRoot: dir }), ["README.md"]);
  await assert.rejects(changedFiles({ base: "0000000000000000000000000000000000000000", head: "HEAD", repoRoot: dir }), /git merge-base failed/);
});

test("the CLI writes the outputs, and the defaults without BASE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-cli-"));
  const out = join(dir, "out");
  writeFileSync(out, "");
  const script = fileURLToPath(new URL("./scope.mjs", import.meta.url));
  execFileSync(process.execPath, [script], { cwd: dir, env: { ...process.env, BASE: "", GITHUB_OUTPUT: out } });
  assert.equal(readFileSync(out, "utf8"), "docs=true\nskills=true\nrelease=false\nscope=docs,skills\n");
});

test("the release scope follows SDKS and isDocs from release-sdks.mjs", async () => {
  const { SDKS } = await import("./release-sdks.mjs");
  const { decideScope: decide } = await import("./scope.mjs");
  for (const sdk of SDKS) assert.equal(decide({ pullRequest: true, changed: [`${sdk.root}anything`] }).release, true, sdk.root);
  assert.equal(decide({ pullRequest: true, changed: ["docs/a.mdx"] }).release, true);
  assert.equal(decide({ pullRequest: true, changed: ["docs/.mintlify/AGENTS.md"] }).release, false);
  // Only release-sdks.mjs knows the SDK roots: a root added there is in scope here.
  SDKS.push({ id: "rs", root: "packages/rs/tracing/" });
  try {
    assert.equal(decide({ pullRequest: true, changed: ["packages/rs/tracing/lib.rs"] }).release, true);
  } finally {
    SDKS.pop();
  }
});
