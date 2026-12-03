#!/usr/bin/env node
// Runs every docs safety check and exits 0 only when all of them passed.
// Usage: node scripts/docs-checks/run.mjs --schema <saved openapi.json> [--skip <check>]... [--out <report.json>] [--repo <root>]

import { appendFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { result, STATUSES } from "./result.mjs";
import { exec } from "./exec.mjs";
import { runMintValidate, MINT } from "./mint-validate.mjs";
import { runMintBrokenLinks } from "./mint-broken-links.mjs";
import { runSkillCheck } from "./skill-check.mjs";
import { unreachableApiDescription } from "./openapi.mjs";
import { annotations, summary } from "./report.mjs";

const named = (checkName, fn) => Object.assign(fn, { checkName });

/** Runs checks at the same time, keeping their order; a throw or a hang past `timeoutMs` becomes not_run. */
export async function runAll(checks, { timeoutMs = 15 * 60_000 } = {}) {
  return Promise.all(checks.map(async (check) => {
    const check_ = check.checkName ?? check.name ?? "unnamed";
    const notRun = (reason) => result({ check: check_, status: "not_run", checked: null, skipped: null, reasons: [reason] });
    let timer;
    const timeout = new Promise((res) => { timer = setTimeout(() => res(notRun(`timed out after ${timeoutMs} ms`)), timeoutMs); });
    try {
      const r = await Promise.race([check(), timeout]);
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

/** 0 only when there is at least one result and every one passed. */
export const exitCode = (results) => (results.length > 0 && results.every((r) => r.status === "passed") ? 0 : 1);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { repo: { type: "string" }, schema: { type: "string" }, out: { type: "string" }, skip: { type: "string", multiple: true, default: [] } } });
  const repo = values.repo ? resolve(values.repo) : fileURLToPath(new URL("../..", import.meta.url));
  const docsDir = join(repo, "docs");
  const head = await exec("git", ["rev-parse", "HEAD"], { cwd: repo });
  const startedAt = new Date().toISOString();

  // Mint fails with missing pages and broken links when it can't fetch the API
  // description; that's an outage, not a docs problem, so the mint checks
  // report not_run without running. Probed once, before anything installs.
  const apiDown = await unreachableApiDescription({ docsDir });
  const mint = (check, run) => named(check, apiDown ? async () => result({ check, status: "not_run", checked: null, skipped: null, reasons: [apiDown] }) : run);
  const checks = selectChecks([
    mint("mint-validate", () => runMintValidate({ docsDir, exec })),
    mint("mint-broken-links", () => runMintBrokenLinks({ docsDir, exec })),
    named("skill-mcp-tools", () => runSkillCheck({ repoRoot: repo, schemaPath: values.schema && resolve(values.schema) })),
  ], values.skip);
  // The mint checks run at the same time; install the CLI once first so two
  // npx installs don't race. A failed install shows up in the checks.
  if (!apiDown && checks.some((c) => c.checkName.startsWith("mint-"))) await exec("npx", ["-y", "-p", MINT, "true"], { cwd: docsDir, timeoutMs: 5 * 60_000 });
  const results = await runAll(checks);

  const report = { repo, sha: head.stdout.trim() || null, mint: MINT, startedAt, skipped: values.skip, results };
  for (const name of values.skip) console.log(`skipped  ${name}`);
  if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
  for (const r of results) {
    console.log(`${r.status.padEnd(8)} ${r.check.padEnd(18)} checked=${r.checked ?? "-"} ${r.reasons.join("; ")}`);
  }
  for (const line of annotations(results)) console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary(results, values.skip));
  process.exitCode = exitCode(results);
}
