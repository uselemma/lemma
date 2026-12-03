// What a run shows in GitHub: an annotation on each problem a failed check
// reports in `details.problems` and on each warning any check reports in
// `details.warnings` ({ file?, line?, message }, file relative to the repo
// root), and a job summary. The full report stays in the uploaded artifact.
// `skipped` entries are { check, reason, warnings?, details? }: checks left out
// by --skip, or that found nothing in scope for this change. A check lists what
// it chose not to check (such as a citation that isn't a PR) in
// `details.ignored` and `details.skipped`, as strings, on results and skips.

const MAX_LISTED = 50;

// Workflow command escaping, as @actions/core does it.
const escapeData = (s) => String(s).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (s) => escapeData(s).replaceAll(":", "%3A").replaceAll(",", "%2C");

const problemsOf = (r) => (r.status === "failed" ? (r.details?.problems ?? []) : []);

/** Every check's warnings, from results and skipped entries: [{ check, warnings }]. */
const warningsOf = (results, skipped) => [
  ...results.map((r) => ({ check: r.check, warnings: r.details?.warnings ?? [] })),
  ...skipped.map((s) => ({ check: s.check, warnings: s.warnings ?? [] })),
];

/** What a result or skipped entry chose not to check, as strings. */
const notCheckedOf = (entry) => [...(entry?.details?.ignored ?? []), ...(entry?.details?.skipped ?? [])].filter((x) => typeof x === "string");

/** One workflow command (`error` or `warning`) for an item, on its file when it names one. */
const command = (kind, check, p) => {
  if (!p.file) return `::${kind}::${escapeData(`${check}: ${p.message}`)}`;
  const props = [`file=${escapeProperty(p.file)}`, ...(p.line ? [`line=${escapeProperty(p.line)}`] : [])].join(",");
  return `::${kind} ${props}::${escapeData(p.message)}`;
};

/** Workflow commands: `::error` per problem and per reason checks didn't run, `::warning` per warning. */
export function annotations(results, skipped = []) {
  const lines = [];
  const notRun = new Map();
  for (const r of results.filter((x) => x.status === "not_run")) {
    const reason = r.reasons.join("; ");
    notRun.set(reason, [...(notRun.get(reason) ?? []), r.check]);
  }
  for (const [reason, checks] of notRun) lines.push(`::error::${escapeData(`${checks.join(", ")} didn't run: ${reason}`)}`);
  for (const r of results) for (const p of problemsOf(r)) lines.push(command("error", r.check, p));
  for (const { check, warnings } of warningsOf(results, skipped)) for (const w of warnings) lines.push(command("warning", check, w));
  return lines;
}

/** A Markdown job summary: one row per check, then what each check found and warned about. */
export function summary(results, skipped = []) {
  const cell = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
  const item = (p) => `- ${p.file ? `\`${p.file}${p.line ? `:${p.line}` : ""}\`: ` : ""}${p.message}`;
  const list = (out, items) => {
    for (const p of items.slice(0, MAX_LISTED)) out.push(item(p));
    if (items.length > MAX_LISTED) out.push(`- and ${items.length - MAX_LISTED} more (see the docs-checks artifact)`);
  };
  const out = ["## Docs checks", "", "| Check | Status | Checked | Notes |", "| --- | --- | --- | --- |"];
  for (const r of results) out.push(`| ${r.check} | ${r.status} | ${r.checked ?? "-"} | ${cell(r.reasons.join("; "))} |`);
  for (const s of skipped) out.push(`| ${s.check} | skipped | - | ${cell(s.reason)} |`);
  const warned = new Map(warningsOf(results, skipped).map(({ check, warnings }) => [check, warnings]));
  for (const check of [...results.map((r) => r.check), ...skipped.map((s) => s.check)]) {
    const entry = results.find((r) => r.check === check) ?? skipped.find((s) => s.check === check);
    const found = problemsOf(entry ?? {});
    const warnings = warned.get(check) ?? [];
    const notChecked = notCheckedOf(entry);
    if (!found.length && !warnings.length && !notChecked.length) continue;
    out.push("", `### ${check}`, "");
    if (notChecked.length) {
      out.push(`Not checked: ${notChecked.join(", ")}`);
      if (found.length || warnings.length) out.push("");
    }
    list(out, found);
    if (warnings.length) {
      if (found.length) out.push("");
      out.push("Warnings:", "");
      list(out, warnings);
    }
  }
  return out.join("\n") + "\n";
}
