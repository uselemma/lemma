import { result, notStarted } from "./result.mjs";
import { countPages } from "./pages.mjs";
import { MINT } from "./mint-validate.mjs";

const CHECK = "mint-broken-links";
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const FOUND = /^found (\d+) broken links? in (\d+) files?$/m;
const SUCCESS = /^success no broken links found$/m;

/**
 * The broken links in mint's text report: a file line after a blank line, then
 * `⎿` link lines that wrap at 80 columns onto unindented continuation lines.
 */
export function parseBroken(text) {
  const broken = [];
  let file = null, last = null, afterBlank = true;
  for (const line of text.split("\n").slice(1)) {
    if (line.trim() === "") { afterBlank = true; last = null; continue; }
    if (line.trimStart().startsWith("⎿")) {
      last = { file, link: line.trimStart().slice(1).trim() };
      broken.push(last);
    } else if (afterBlank) {
      file = line.trim();
    } else if (last) {
      last.link += line.trim();
    }
    afterBlank = false;
  }
  return broken;
}

/** `mint broken-links --check-anchors --check-redirects` from `docsDir`. */
export async function runMintBrokenLinks({ docsDir, exec, timeoutMs = 300_000 }) {
  const run = await exec("npx", ["-y", MINT, "broken-links", "--check-anchors", "--check-redirects"],
    { cwd: docsDir, timeoutMs, env: { CI: "1" } });
  const stopped = notStarted(CHECK, run, timeoutMs);
  if (stopped) return stopped;

  const text = (run.stdout + run.stderr).replace(ANSI, "").replace(/\r/g, "");
  const unreadable = () => result({ check: CHECK, status: "not_run", checked: null, skipped: null,
    reasons: [`unreadable report (exit ${run.code}): ${text.trim().slice(-200)}`] });

  if (run.code === 0 && SUCCESS.test(text)) {
    return result({ check: CHECK, status: "passed", checked: await countPages(docsDir), skipped: 0, reasons: [] });
  }
  const found = text.match(FOUND);
  if (run.code === 1 && found) {
    const broken = parseBroken(text.slice(found.index));
    const brokenCount = Number(found[1]);
    const reasons = [`${brokenCount} broken link(s) in ${found[2]} file(s)`];
    if (broken.length !== brokenCount) reasons.push(`parsed ${broken.length} of ${brokenCount} links from the report`);
    return result({ check: CHECK, status: "failed", checked: await countPages(docsDir), skipped: 0, reasons,
      details: { brokenCount, broken, problems: broken.map((b) => ({ file: `docs/${b.file}`, message: `Broken link ${b.link}` })) } });
  }
  return unreadable();
}
