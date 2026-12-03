#!/usr/bin/env node
// Decides what the Docs workflow checks: docs, skills and the release checks.
// On a pull request (BASE set), it reads the files the PR changed from where it
// branched off (`git merge-base BASE HEAD_SHA`, HEAD when HEAD_SHA is unset) and
// writes the answers to $GITHUB_OUTPUT, with the merge-base and the path of a
// file under $RUNNER_TEMP listing the changed files, so run.mjs reuses them.
//
// BASE=<base sha> HEAD_SHA=<head sha> node scripts/docs-checks/scope.mjs

import { appendFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "./exec.mjs";
import { mergeBase } from "./release-commit.mjs";
import { SDKS, isDocs } from "./release-sdks.mjs";

const DOCS = /^(docs\/|skills\/|scripts\/docs-checks\/|scripts\/check-skill-mcp-tools|scripts\/docs-agent-rules|\.agents\/skills\/lemma-(writing-guidelines|changelog)\/|AGENTS\.md$|\.github\/workflows\/docs\.yml)/;
const SKILLS = /^(skills\/|scripts\/docs-checks\/|scripts\/check-skill-mcp-tools|\.github\/workflows\/docs\.yml)/;
const GIT_TIMEOUT_MS = 30_000;

/**
 * Off pull requests everything but the release check runs. On a pull request the skill check runs only when skills or
 * their check changed, so a production outage doesn't fail a docs-only change, and the release check runs when the PR
 * changes docs pages (not the generated docs/.mintlify/) or SDK source.
 */
export function decideScope({ pullRequest, changed }) {
  if (!pullRequest) return { docs: true, skills: true, release: false };
  return {
    docs: changed.some((p) => DOCS.test(p)),
    skills: changed.some((p) => SKILLS.test(p)),
    release: changed.some((p) => isDocs(p) || SDKS.some((sdk) => p.startsWith(sdk.root))),
  };
}

/** merge-base(base, head) and the files changed from it to head: { mergeBase, changed }; throws when git fails. */
export async function changedFiles({ base, head, repoRoot, run = exec }) {
  const { commit, error } = await mergeBase({ base, head, repoRoot, run });
  if (error) throw new Error(error);
  const r = await run("git", ["diff", "--name-only", "--no-renames", "--end-of-options", commit, head], { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`git diff failed: ${(r.error || r.stderr || "timed out").trim()}`);
  return { mergeBase: commit, changed: r.stdout.split("\n").filter(Boolean) };
}

/** The step outputs: each flag, `checks_scope` (the checks job's --scope list; the release job runs on its own), and on a pull request `merge_base` and `changed_files`. */
export function scopeOutputs(scope, { mergeBase, changedFilesPath } = {}) {
  const names = ["docs", "skills", "release"];
  let out = names.map((n) => `${n}=${scope[n]}\n`).join("") + `checks_scope=${["docs", "skills"].filter((n) => scope[n]).join(",")}\n`;
  if (mergeBase) out += `merge_base=${mergeBase}\n`;
  if (changedFilesPath) out += `changed_files=${changedFilesPath}\n`;
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const base = process.env.BASE ?? "";
    const pullRequest = base !== "";
    let changed = [], mergeBase, changedFilesPath;
    if (pullRequest) {
      ({ mergeBase, changed } = await changedFiles({ base, head: process.env.HEAD_SHA || "HEAD", repoRoot: process.cwd() }));
      changedFilesPath = join(process.env.RUNNER_TEMP || tmpdir(), "docs-changed-files.txt");
      await writeFile(changedFilesPath, changed.map((p) => `${p}\n`).join(""));
    }
    const outputs = scopeOutputs(decideScope({ pullRequest, changed }), { mergeBase, changedFilesPath });
    process.stdout.write(outputs);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, outputs);
  } catch (error) {
    console.log(`::error::Could not decide what to check: ${error.message}`);
    process.exitCode = 1;
  }
}
