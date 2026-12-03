#!/usr/bin/env node
// Runs every docs safety check and exits 0 only when all of them passed.
// Usage: node scripts/docs-checks/run.mjs --schema <saved openapi.json> [--skip <check>]... [--out <report.json>] [--repo <root>]
//          [--pr <number> --base <sha> --head <sha> [--main <sha>]]   (adds the release checks)
//          [--merge-base <sha>] [--changed-files <file>]   (scope.mjs's merge-base and changed paths, else computed)
//          [--scope docs,skills,release]   (scope.mjs's answer; the release arguments then default to PR, BASE, HEAD_SHA and
//                                           MAIN from the environment, and --main to origin/main)

import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { result, STATUSES } from "./result.mjs";
import { exec } from "./exec.mjs";
import { runMintValidate, MINT } from "./mint-validate.mjs";
import { runMintBrokenLinks } from "./mint-broken-links.mjs";
import { runSkillCheck } from "./skill-check.mjs";
import { unreachableApiDescription } from "./openapi.mjs";
import { runReleaseSources } from "./release-sources.mjs";
import { runReleaseBump } from "./release-bump.mjs";
import { makeClient } from "./release-client.mjs";
import { readVersion } from "./release-sdks.mjs";
import { mergeBase } from "./release-commit.mjs";
import { annotations, summary } from "./report.mjs";

const named = (checkName, fn) => Object.assign(fn, { checkName });
const NOT_IN_SCOPE = "not in scope for this change";
const GIT_TIMEOUT_MS = 30_000;

/**
 * The release checks for a pull request: none without --pr, --base and --head; all three or none. The GitHub client is
 * built from `env`'s GITHUB_REPOSITORY and GITHUB_TOKEN (empty unless given, so only the command line reads process.env); without a repository,
 * release-sources is not_run. release-bump needs no network.
 */
export function releaseChecks({ pr, base, head, main = base, repoRoot, client, exec: run = exec, env = {},
  mergeBase: knownMergeBase, changedFiles: knownChanged } = {}) {
  const given = [pr, base, head].filter((v) => v !== undefined && v !== null && v !== "");
  if (given.length === 0) return [];
  if (given.length < 3) throw new Error("--pr, --base and --head must be given together");
  const number = Number(pr);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`--pr must be a pull request number, not "${pr}"`);
  const repo = env.GITHUB_REPOSITORY;
  const github = client ?? (repo ? makeClient({ token: env.GITHUB_TOKEN, repo }) : null);
  const git = async (args) => {
    const r = await run("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.error || r.stderr || "timed out").trim()}`);
    return r.stdout;
  };
  // A PR's own change runs from where it branched off, not from base's tip; computed once for both checks, unless
  // scope.mjs already did (`mergeBase`, `changedFiles`).
  let mb;
  const branchPoint = () => (mb ??= knownMergeBase ? Promise.resolve({ commit: knownMergeBase }) : mergeBase({ base, head, repoRoot, run }));
  const notRun = (check, reason) => result({ check, status: "not_run", checked: null, skipped: null, reasons: [reason] });
  return [
    named("release-sources", async () => {
      if (!github) return notRun("release-sources", "GITHUB_REPOSITORY is not set");
      const { commit, error } = await branchPoint();
      if (error) return notRun("release-sources", error);
      return runReleaseSources({ pr: number, base, head, main, mergeBase: commit, changed: knownChanged, repoRoot, client: github });
    }),
    // Part C is advisory: when git can't answer, it warns instead of blocking the job.
    named("release-bump", async () => {
      let reason;
      try {
        const { commit: from, error } = await branchPoint();
        if (error) throw new Error(error);
        const versionAt = async (sdk, side) => readVersion(sdk, await git(["show", `${side === "base" ? from : head}:${sdk.versionFile}`]));
        const changedFiles = knownChanged ?? (await git(["diff", "--name-only", "--no-renames", "--end-of-options", from, head])).split("\n").filter(Boolean);
        const r = await runReleaseBump({ changedFiles, versionAt });
        if (r?.status !== "not_run") return r;
        reason = r.reasons.join("; ");
      } catch (error) {
        reason = error?.message ?? String(error);
      }
      return { skipped: `couldn't check: ${reason}`, warnings: [{ message: `release-bump couldn't check: ${reason}` }] };
    }),
  ];
}

const SCOPES = ["docs", "skills", "release"];

/** Parses --scope's comma-separated list (docs, skills, release); an unknown name is a typo. */
export function parseScope(text) {
  const names = text.split(",").map((n) => n.trim()).filter(Boolean);
  const unknown = names.filter((n) => !SCOPES.includes(n));
  if (unknown.length) throw new Error(`unknown scope(s): ${unknown.join(", ")}`);
  return Object.fromEntries(SCOPES.map((n) => [n, names.includes(n)]));
}

/**
 * The checks to skip and the release checks' arguments. Without docs, the mint and skill checks are left out; with docs
 * but not skills, the skill check. The release checks run only when in scope, from the flags or else PR, BASE, HEAD_SHA,
 * MAIN, MERGE_BASE and CHANGED_FILES (a file listing the changed paths) in `env`. Without a scope (null), the flags are
 * used as given.
 */
export function scopePlan(scope, { skip = [], pr, base, head, main, "merge-base": mergeBase, "changed-files": changedFiles, env = {} } = {}) {
  if (!scope) return { skip, release: { pr, base, head, main, mergeBase, changedFiles } };
  const out = !scope.docs ? ["mint-validate", "mint-broken-links", "skill-mcp-tools"] : !scope.skills ? ["skill-mcp-tools"] : [];
  const skipped = [...new Set([...skip, ...out])];
  if (!scope.release) return { skip: skipped, release: {} };
  const or = (flag, name) => flag ?? (env[name] || undefined);
  const release = { pr: or(pr, "PR"), base: or(base, "BASE"), head: or(head, "HEAD_SHA"), main: or(main, "MAIN"),
    mergeBase: or(mergeBase, "MERGE_BASE"), changedFiles: or(changedFiles, "CHANGED_FILES") };
  if (!release.pr || !release.base || !release.head) throw new Error("the release scope needs PR, BASE and HEAD_SHA (or --pr, --base and --head)");
  return { skip: skipped, release };
}

/** Runs checks at the same time, keeping their order; a throw or a hang past `timeoutMs` becomes not_run; a `{ skipped }` answer is kept as a skip. */
export async function runAll(checks, { timeoutMs = 15 * 60_000 } = {}) {
  return Promise.all(checks.map(async (check) => {
    const check_ = check.checkName ?? check.name ?? "unnamed";
    const notRun = (reason) => result({ check: check_, status: "not_run", checked: null, skipped: null, reasons: [reason] });
    let timer;
    const timeout = new Promise((res) => { timer = setTimeout(() => res(notRun(`timed out after ${timeoutMs} ms`)), timeoutMs); });
    try {
      const r = await Promise.race([check(), timeout]);
      if (typeof r?.skipped === "string" && !("status" in r)) {
        return { check: check_, skipped: r.skipped, warnings: r.warnings ?? [], ...(r.details ? { details: r.details } : {}) };
      }
      return STATUSES.includes(r?.status) ? r : notRun(`check returned no result: ${JSON.stringify(r)}`);
    } catch (error) {
      return notRun(`check threw: ${error?.message ?? error}`);
    } finally {
      clearTimeout(timer);
    }
  }));
}

/** The checks minus the ones named in `skip`; a name that matches nothing is a typo, and skipping everything is an error. */
export function selectChecks(checks, skip) {
  const names = checks.map((c) => c.checkName);
  const unknown = skip.filter((name) => !names.includes(name));
  if (unknown.length) throw new Error(`unknown check(s) to skip: ${unknown.join(", ")}`);
  const kept = checks.filter((c) => !skip.includes(c.checkName));
  if (kept.length === 0) throw new Error("no checks left to run");
  return kept;
}

/**
 * Selects the checks, then probes the API description only when a mint check is left.
 * When it's down, the mint checks become not_run without running.
 */
export async function prepareChecks(checks, skip, probe) {
  const isMint = (c) => c.checkName.startsWith("mint-");
  const kept = selectChecks(checks, skip);
  const apiDown = kept.some(isMint) ? await probe() : null;
  if (!apiDown) return { apiDown: null, checks: kept };
  const down = (check) => named(check, async () => result({ check, status: "not_run", checked: null, skipped: null, reasons: [apiDown] }));
  return { apiDown, checks: kept.map((c) => (isMint(c) ? down(c.checkName) : c)) };
}

/** Splits runAll's output into results and skipped entries ({ check, reason, warnings, details? }), the --skip names first. */
export function partition(outcomes, skip = []) {
  const isSkip = (o) => typeof o.skipped === "string" && !("status" in o);
  return {
    results: outcomes.filter((o) => !isSkip(o)),
    skipped: [
      ...skip.map((check) => ({ check, reason: NOT_IN_SCOPE, warnings: [] })),
      ...outcomes.filter(isSkip).map(({ check, skipped, warnings, details }) => ({ check, reason: skipped, warnings, ...(details ? { details } : {}) })),
    ],
  };
}

/** 0 only when every result passed and something was looked at: a result, or a check that found nothing in scope. */
export const exitCode = (results, skipped = []) =>
  (results.length + skipped.length > 0 && results.every((r) => r.status === "passed") ? 0 : 1);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    repo: { type: "string" }, schema: { type: "string" }, out: { type: "string" }, skip: { type: "string", multiple: true, default: [] },
    pr: { type: "string" }, base: { type: "string" }, head: { type: "string" }, main: { type: "string" }, scope: { type: "string" },
    "merge-base": { type: "string" }, "changed-files": { type: "string" },
  } });
  const repo = values.repo ? resolve(values.repo) : fileURLToPath(new URL("../..", import.meta.url));
  const docsDir = join(repo, "docs");
  const head = await exec("git", ["rev-parse", "HEAD"], { cwd: repo });
  const startedAt = new Date().toISOString();
  const scope = values.scope === undefined ? null : parseScope(values.scope);
  const { skip, release } = scopePlan(scope, { ...values, env: process.env });
  // The release check compares against main's current tip, not the PR's base.
  if (scope?.release && !release.main) {
    const tip = await exec("git", ["rev-parse", "--verify", "origin/main"], { cwd: repo, timeoutMs: GIT_TIMEOUT_MS });
    if (tip.code !== 0) throw new Error(`git rev-parse origin/main failed: ${(tip.error || tip.stderr || "timed out").trim()}`);
    release.main = tip.stdout.trim();
  }

  // Mint fails with missing pages and broken links when it can't fetch the API
  // description; that's an outage, not a docs problem, so the mint checks
  // report not_run without running. Probed once, before anything installs,
  // and only when a mint check is selected.
  const { apiDown, checks } = await prepareChecks([
    named("mint-validate", () => runMintValidate({ docsDir, exec })),
    named("mint-broken-links", () => runMintBrokenLinks({ docsDir, exec })),
    named("skill-mcp-tools", () => runSkillCheck({ repoRoot: repo, schemaPath: values.schema && resolve(values.schema) })),
    ...releaseChecks({
      ...release, main: release.main ?? release.base, repoRoot: repo, env: process.env,
      changedFiles: release.changedFiles === undefined ? undefined : (await readFile(release.changedFiles, "utf8")).split("\n").filter(Boolean),
    }),
  ], skip, () => unreachableApiDescription({ docsDir }));
  // The mint checks run at the same time; install the CLI once first so two
  // npx installs don't race. A failed install shows up in the checks.
  if (!apiDown && checks.some((c) => c.checkName.startsWith("mint-"))) await exec("npx", ["-y", "-p", MINT, "true"], { cwd: docsDir, timeoutMs: 5 * 60_000 });
  const { results, skipped } = partition(await runAll(checks), skip);

  const report = { repo, sha: head.stdout.trim() || null, mint: MINT, startedAt, skipped, results };
  for (const s of skipped) console.log(`skipped  ${s.check.padEnd(18)} ${s.reason}`);
  if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
  for (const r of results) {
    console.log(`${r.status.padEnd(8)} ${r.check.padEnd(18)} checked=${r.checked ?? "-"} ${r.reasons.join("; ")}`);
  }
  for (const line of annotations(results, skipped)) console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary(results, skipped));
  process.exitCode = exitCode(results, skipped);
}
