import { result, notStarted } from "./result.mjs";
import { countPages } from "./pages.mjs";

export const MINT = "mint@4.3.121";
const CHECK = "mint-validate";

/** `mint validate --format json` from `docsDir`, including the strict build. */
export async function runMintValidate({ docsDir, exec, timeoutMs = 600_000 }) {
  const run = await exec("npx", ["-y", MINT, "validate", "--format", "json"], { cwd: docsDir, timeoutMs });
  const stopped = notStarted(CHECK, run, timeoutMs);
  if (stopped) return stopped;

  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    return result({ check: CHECK, status: "not_run", checked: null, skipped: null,
      reasons: [`unreadable report (exit ${run.code}): ${run.stdout.slice(0, 200)}${run.stderr.slice(0, 200)}`] });
  }
  if (typeof report?.passed !== "boolean" || typeof report?.build?.ran !== "boolean") {
    return result({ check: CHECK, status: "not_run", checked: null, skipped: null, reasons: ["unreadable report: missing passed or build"] });
  }

  const checked = await countPages(docsDir);
  const diagnostics = report.diagnostics ?? [];
  // `problems` is what the job shows: each diagnostic on its file, relative to the repo root.
  const problems = diagnostics.map((d) => ({ ...(d.file ? { file: `docs/${d.file}` } : {}), ...(d.line ? { line: d.line } : {}), message: d.message ?? JSON.stringify(d) }));
  const details = { summary: report.summary, diagnostics, problems, build: report.build };
  const reasons = [];
  if (!report.build.ran) reasons.push("strict build did not run");
  else if (!report.build.passed) reasons.push("strict build failed");
  if (report.summary?.errors) reasons.push(`${report.summary.errors} error(s)`);

  const failed = !report.passed || (report.build.ran && !report.build.passed) || report.summary?.errors > 0;
  if (!failed && run.code !== 0) reasons.push(`report says passed but mint exited ${run.code}`);
  const status = failed ? "failed" : !report.build.ran || run.code !== 0 ? "not_run" : "passed";
  return result({ check: CHECK, status, checked: status === "not_run" ? null : checked, skipped: 0, reasons, details });
}
