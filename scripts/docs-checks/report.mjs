// What a run shows in GitHub: an annotation on each file with a problem, and a
// job summary. The full report stays in the uploaded artifact.

const MAX_LISTED = 50;

// Workflow command escaping: https://github.com/actions/toolkit (issueCommand).
const escapeData = (s) => String(s).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (s) => escapeData(s).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** Each problem as `{ file, line, message, text }`: `file` relative to the repo root when known. */
function problems(r) {
  const d = r.details ?? {};
  if (r.check === "mint-broken-links") {
    return (d.broken ?? []).map((b) => ({ file: `docs/${b.file}`, message: `Broken link ${b.link}`, text: `broken link \`${b.link}\`` }));
  }
  if (r.check === "skill-mcp-tools") return (d.problems ?? []).map((p) => ({ file: p.path, line: p.line, message: p.message, text: p.message }));
  if (r.check === "mint-validate") {
    return (d.diagnostics ?? []).map((x) => {
      const file = x.file ?? x.path;
      const message = x.message ?? JSON.stringify(x);
      return { file: file ? `docs/${file}` : undefined, line: x.line, message, text: message };
    });
  }
  return [];
}

/** `::error` workflow commands for failed and not-run checks. */
export function annotations(results) {
  const lines = [];
  for (const r of results) {
    if (r.status === "not_run") lines.push(`::error::${escapeData(`${r.check} didn't run: ${r.reasons.join("; ")}`)}`);
    if (r.status !== "failed") continue;
    for (const p of problems(r)) {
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
  for (const r of results.filter((x) => x.status === "failed")) {
    const found = problems(r);
    if (!found.length) continue;
    out.push("", `### ${r.check}`, "");
    for (const p of found.slice(0, MAX_LISTED)) out.push(`- ${p.file ? `\`${p.file}${p.line ? `:${p.line}` : ""}\`: ` : ""}${p.text}`);
    if (found.length > MAX_LISTED) out.push(`- and ${found.length - MAX_LISTED} more (see the docs-checks artifact)`);
  }
  return out.join("\n") + "\n";
}
