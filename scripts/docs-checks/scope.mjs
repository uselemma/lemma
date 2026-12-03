#!/usr/bin/env node
// Decides what the Docs workflow checks: docs, skills and the release checks.
// On a pull request (BASE set), it reads the files the PR changed from where it
// branched off (`git merge-base BASE HEAD`) and writes the answers to $GITHUB_OUTPUT.
//
// BASE=<base sha> node scripts/docs-checks/scope.mjs

import { appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { exec } from "./exec.mjs";
import { mergeBase } from "./release-commit.mjs";

const DOCS = /^(docs\/|skills\/|scripts\/docs-checks\/|scripts\/check-skill-mcp-tools|scripts\/docs-agent-rules|\.agents\/skills\/lemma-(writing-guidelines|changelog)\/|AGENTS\.md$|\.github\/workflows\/docs\.yml)/;
const SKILLS = /^(skills\/|scripts\/docs-checks\/|scripts\/check-skill-mcp-tools|\.github\/workflows\/docs\.yml)/;
const RELEASE = /^(docs\/|packages\/(ts|py|go)\/tracing\/)/;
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
    release: changed.some((p) => !p.startsWith("docs/.mintlify/") && RELEASE.test(p)),
  };
}

/** The files changed from merge-base(base, head) to head; throws when git fails. */
export async function changedFiles({ base, head, repoRoot, run = exec }) {
  const { commit, error } = await mergeBase({ base, head, repoRoot, run });
  if (error) throw new Error(error);
  const r = await run("git", ["diff", "--name-only", "--no-renames", "--end-of-options", commit, head], { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`git diff failed: ${(r.error || r.stderr || "timed out").trim()}`);
  return r.stdout.split("\n").filter(Boolean);
}

/** The step outputs: each flag, and `scope`, the list run.mjs takes as --scope. */
export function scopeOutputs(scope) {
  const names = ["docs", "skills", "release"];
  return names.map((n) => `${n}=${scope[n]}\n`).join("") + `scope=${names.filter((n) => scope[n]).join(",")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const base = process.env.BASE ?? "";
    const pullRequest = base !== "";
    const changed = pullRequest ? await changedFiles({ base, head: "HEAD", repoRoot: process.cwd() }) : [];
    const outputs = scopeOutputs(decideScope({ pullRequest, changed }));
    process.stdout.write(outputs);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, outputs);
  } catch (error) {
    console.log(`::error::Could not decide what to check: ${error.message}`);
    process.exitCode = 1;
  }
}
