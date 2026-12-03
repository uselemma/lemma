import { test } from "node:test";
import assert from "node:assert/strict";
import { annotations, summary } from "./report.mjs";
import { result } from "./result.mjs";

const broken = result({ check: "mint-broken-links", status: "failed", checked: 5, skipped: 0, reasons: ["1 broken link(s) in 1 file(s)"],
  details: { brokenCount: 1, broken: [{ file: "changelog/docs.mdx", link: "/tracing/x#y" }] } });
const skills = result({ check: "skill-mcp-tools", status: "failed", checked: 2, skipped: 0, reasons: ["1 skill citation(s) don't match the saved schema"],
  details: { problems: [{ path: "skills/lemma-x/SKILL.md", line: 3, message: "`gone` is not an operation" }] } });
const validate = result({ check: "mint-validate", status: "failed", checked: 5, skipped: 0, reasons: ["1 error(s)"],
  details: { diagnostics: [{ file: "guides/a.mdx", line: 7, message: "Invalid frontmatter", severity: "error" }, { message: "No file given", severity: "error" }] } });
const notRun = result({ check: "mint-validate", status: "not_run", checked: null, skipped: null, reasons: ["Mintlify needs https://x.test/openapi.json, which couldn't be fetched (HTTP 503)"] });
const passed = result({ check: "mint-validate", status: "passed", checked: 5, skipped: 0, reasons: [] });

test("each broken link, skill problem and diagnostic becomes an annotation on its file", () => {
  assert.deepEqual(annotations([broken, skills, validate]), [
    "::error file=docs/changelog/docs.mdx::Broken link /tracing/x#y",
    "::error file=skills/lemma-x/SKILL.md,line=3::`gone` is not an operation",
    "::error file=docs/guides/a.mdx,line=7::Invalid frontmatter",
    "::error::mint-validate: No file given",
  ]);
});

test("a check that didn't run is an error annotation with its reason; a pass adds nothing", () => {
  assert.deepEqual(annotations([notRun, passed]), [
    "::error::mint-validate didn't run: Mintlify needs https://x.test/openapi.json, which couldn't be fetched (HTTP 503)",
  ]);
});

test("annotation text can't break the workflow command", () => {
  const nasty = result({ check: "skill-mcp-tools", status: "failed", checked: 1, skipped: 0, reasons: ["x"],
    details: { problems: [{ path: "skills/a,b.md", line: 1, message: "50%\nnext::line" }] } });
  assert.deepEqual(annotations([nasty]), ["::error file=skills/a%2Cb.md,line=1::50%25%0Anext::line"]);
});

test("the summary has a row per check and lists what failed", () => {
  const text = summary([passed, broken, notRun], ["skill-mcp-tools"]);
  assert.match(text, /\| mint-broken-links \| failed \| 5 \| 1 broken link\(s\) in 1 file\(s\) \|/);
  assert.match(text, /\| skill-mcp-tools \| skipped \|/);
  assert.match(text, /- `docs\/changelog\/docs\.mdx`: broken link `\/tracing\/x#y`/);
});

test("the summary caps long lists", () => {
  const many = result({ check: "mint-broken-links", status: "failed", checked: 5, skipped: 0, reasons: ["60"],
    details: { broken: Array.from({ length: 60 }, (_, i) => ({ file: "a.mdx", link: `/l${i}` })) } });
  assert.match(summary([many], []), /and 10 more/);
});
