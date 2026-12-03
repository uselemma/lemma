import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { result } from "./result.mjs";

const CHECK = "skill-mcp-tools";
const notRun = (reason, details = {}) => result({ check: CHECK, status: "not_run", checked: null, skipped: null, reasons: [reason], details });

/**
 * The repo's own skill tool/route check, run against a saved schema through
 * its structured `checkCatalog` result. A document it skips becomes a
 * blocking not_run instead of its CLI's "warn and pass".
 */
export async function runSkillCheck({ repoRoot, schemaPath }) {
  if (!schemaPath) return notRun("no saved schema; live fetch is advisory only");

  let bytes, document;
  try {
    bytes = await readFile(schemaPath);
    document = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    return notRun(`saved schema unreadable: ${error.message}`);
  }
  const schemaSha256 = createHash("sha256").update(bytes).digest("hex");

  let skillFiles;
  try {
    skillFiles = (await readdir(join(repoRoot, "skills"), { recursive: true })).filter((n) => n.endsWith(".md")).length;
  } catch (error) {
    return notRun(`skills folder unreadable: ${error.message}`, { schemaSha256 });
  }
  if (skillFiles === 0) return notRun("no skill files to check", { schemaSha256 });

  let checkCatalog;
  try {
    ({ checkCatalog } = await import(pathToFileURL(join(repoRoot, "scripts", "check-skill-mcp-tools.mjs")).href));
  } catch (error) {
    return notRun(`skill check script unavailable: ${error.message}`, { schemaSha256 });
  }
  if (typeof checkCatalog !== "function") return notRun("skill check script has no checkCatalog export", { schemaSha256 });

  let checked;
  try {
    checked = await checkCatalog({ document, root: repoRoot });
  } catch (error) {
    return notRun(`skill check crashed: ${error.message}`, { schemaSha256 });
  }
  if (checked?.skipped) return notRun(`saved schema unusable: ${checked.skipped}`, { schemaSha256 });

  const { operations, problems: found, warnings = [] } = checked ?? {};
  const problems = Array.isArray(found) ? found.map(({ path, line, message }) => ({ file: path, line, message })) : found;
  if (!Number.isInteger(operations) || operations === 0 || !Array.isArray(problems)) {
    return notRun("skill check returned no usable result", { schemaSha256, checked });
  }
  if (problems.length > 0) {
    return result({ check: CHECK, status: "failed", checked: skillFiles, skipped: 0,
      reasons: [`${problems.length} skill citation(s) don't match the saved schema`], details: { schemaSha256, operations, problems, warnings } });
  }
  return result({ check: CHECK, status: "passed", checked: skillFiles, skipped: 0, reasons: [], details: { schemaSha256, operations, warnings } });
}
