// What a run shows in GitHub: an annotation on each problem a failed check
// reports in `details.problems` ({ file?, line?, message }, file relative to the
// repo root), and a job summary. The full report stays in the uploaded artifact.

const MAX_LISTED = 50;

// Workflow command escaping, as @actions/core does it.
const escapeData = (s) => String(s).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (s) => escapeData(s).replaceAll(":", "%3A").replaceAll(",", "%2C");

const problemsOf = (r) => (r.status === "failed" ? (r.details?.problems ?? []) : []);

/** `::error` workflow commands: one per problem, and one per reason checks didn't run. */
export function annotations(results) {
  const lines = [];
  const notRun = new Map();
  for (const r of results.filter((x) => x.status === "not_run")) {
    const reason = r.reasons.join("; ");
    notRun.set(reason, [...(notRun.get(reason) ?? []), r.check]);
  }
  for (const [reason, checks] of notRun) lines.push(`::error::${escapeData(`${checks.join(", ")} didn't run: ${reason}`)}`);
  for (const r of results) {
    for (const p of problemsOf(r)) {
      if (!p.file) { lines.push(`::error::${escapeData(`${r.check}: ${p.message}`)}`); continue; }
      const props = [`file=${escapeProperty(p.file)}`, ...(p.line ? [`line=${escapeProperty(p.line)}`] : [])].join(",");
      lines.push(`::error ${props}::${escapeData(p.message)}`);
    }
  }
  return lines;
}

/** A Markdown job summary: one row per check, then what each failed check found. */
export function summary(results, skipped = []) {
  const cell = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
  const out = ["## Docs checks", "", "| Check | Status | Checked | Notes |", "| --- | --- | --- | --- |"];
  for (const r of results) out.push(`| ${r.check} | ${r.status} | ${r.checked ?? "-"} | ${cell(r.reasons.join("; "))} |`);
  for (const name of skipped) out.push(`| ${name} | skipped | - | not in scope for this change |`);
  for (const r of results) {
    const found = problemsOf(r);
    if (!found.length) continue;
    out.push("", `### ${r.check}`, "");
    for (const p of found.slice(0, MAX_LISTED)) out.push(`- ${p.file ? `\`${p.file}${p.line ? `:${p.line}` : ""}\`: ` : ""}${p.message}`);
    if (found.length > MAX_LISTED) out.push(`- and ${found.length - MAX_LISTED} more (see the docs-checks artifact)`);
  }
  return out.join("\n") + "\n";
}
