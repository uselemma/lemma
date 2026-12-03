import { test } from "node:test";
import assert from "node:assert/strict";
import { annotations, summary } from "./report.mjs";
import { result } from "./result.mjs";

const broken = result({ check: "mint-broken-links", status: "failed", checked: 5, skipped: 0, reasons: ["1 broken link(s) in 1 file(s)"],
  details: { problems: [{ file: "docs/changelog/docs.mdx", message: "Broken link /tracing/x#y" }] } });
const skills = result({ check: "skill-mcp-tools", status: "failed", checked: 2, skipped: 0, reasons: ["1 problem"],
  details: { problems: [{ file: "skills/lemma-x/SKILL.md", line: 3, message: "`gone` is not an operation" }] } });
const noFile = result({ check: "mint-validate", status: "failed", checked: 5, skipped: 0, reasons: ["1 error(s)"],
  details: { problems: [{ message: "No file given" }] } });
const down = (check) => result({ check, status: "not_run", checked: null, skipped: null, reasons: ["Mintlify needs https://x.test/openapi.json, which couldn't be fetched (HTTP 503)"] });
const passed = result({ check: "mint-validate", status: "passed", checked: 5, skipped: 0, reasons: [] });

test("each problem a failed check reports becomes an annotation on its file", () => {
  assert.deepEqual(annotations([broken, skills, noFile]), [
    "::error file=docs/changelog/docs.mdx::Broken link /tracing/x#y",
    "::error file=skills/lemma-x/SKILL.md,line=3::`gone` is not an operation",
    "::error::mint-validate: No file given",
  ]);
});

test("checks that didn't run for the same reason give one annotation; a pass adds nothing", () => {
  assert.deepEqual(annotations([down("mint-validate"), down("mint-broken-links"), passed]), [
    "::error::mint-validate, mint-broken-links didn't run: Mintlify needs https://x.test/openapi.json, which couldn't be fetched (HTTP 503)",
  ]);
});

test("annotation text can't break the workflow command", () => {
  const nasty = result({ check: "skill-mcp-tools", status: "failed", checked: 1, skipped: 0, reasons: ["x"],
    details: { problems: [{ file: "skills/a,b.md", line: 1, message: "50%\nnext::line" }] } });
  assert.deepEqual(annotations([nasty]), ["::error file=skills/a%2Cb.md,line=1::50%25%0Anext::line"]);
});

test("the summary has a row per check and lists what failed", () => {
  const text = summary([passed, broken, down("mint-broken-links")], [{ check: "skill-mcp-tools", reason: "not in scope for this change" }]);
  assert.match(text, /\| mint-broken-links \| failed \| 5 \| 1 broken link\(s\) in 1 file\(s\) \|/);
  assert.match(text, /\| skill-mcp-tools \| skipped \| - \| not in scope for this change \|/);
  assert.match(text, /- `docs\/changelog\/docs\.mdx`: Broken link \/tracing\/x#y/);
});

test("the summary caps long lists", () => {
  const many = result({ check: "mint-broken-links", status: "failed", checked: 5, skipped: 0, reasons: ["60"],
    details: { problems: Array.from({ length: 60 }, (_, i) => ({ file: "docs/a.mdx", message: `Broken link /l${i}` })) } });
  assert.match(summary([many], []), /and 10 more/);
});

test("every warning becomes a ::warning annotation, on passed, failed and skipped checks alike", () => {
  const warned = result({ check: "release-bump", status: "passed", checked: 1, skipped: 0, reasons: [],
    details: { warnings: [{ file: "docs/a.mdx", message: "m" }] } });
  assert.deepEqual(annotations([warned]), ["::warning file=docs/a.mdx::m"]);
  const failedWarned = result({ check: "release-sources", status: "failed", checked: 1, skipped: 0, reasons: ["x"],
    details: { problems: [{ file: "docs/b.mdx", line: 2, message: "p" }], warnings: [{ file: "docs/a,b.mdx", line: 4, message: "50%" }, { message: "waived" }] } });
  assert.deepEqual(annotations([failedWarned]), [
    "::error file=docs/b.mdx,line=2::p",
    "::warning file=docs/a%2Cb.mdx,line=4::50%25",
    "::warning::release-sources: waived",
  ]);
  const skipped = [{ check: "release-sources", reason: "no code PR cited", warnings: [{ file: "docs/c.mdx", message: "Add a Based on line" }] }];
  assert.deepEqual(annotations([], skipped), ["::warning file=docs/c.mdx::Add a Based on line"]);
});

test("the summary shows skipped reasons and lists warnings per check", () => {
  const warned = result({ check: "release-bump", status: "passed", checked: 1, skipped: 0, reasons: [],
    details: { warnings: [{ file: "docs/a.mdx", message: "bump it" }] } });
  const text = summary([warned], [{ check: "release-sources", reason: "no code PR cited", warnings: [{ file: "docs/c.mdx", message: "cite it" }] }]);
  assert.match(text, /\| release-sources \| skipped \| - \| no code PR cited \|/);
  assert.match(text, /### release-bump\n\nWarnings:\n\n- `docs\/a\.mdx`: bump it/);
  assert.match(text, /### release-sources\n\nWarnings:\n\n- `docs\/c\.mdx`: cite it/);
});

test("the summary lists the citations a check didn't check, on results and skips", () => {
  const checked = result({ check: "release-sources", status: "passed", checked: 1, skipped: 1, reasons: [],
    details: { problems: [], warnings: [], ignored: ["#12 (not a PR)", "#300 (this PR)"], skipped: ["#41 (no SDK source changed)"] } });
  assert.match(summary([checked]), /### release-sources\n\nNot checked: #12 \(not a PR\), #300 \(this PR\), #41 \(no SDK source changed\)/);
  const skip = { check: "release-sources", reason: "no cited PR changed SDK source", warnings: [], details: { ignored: ["#12 (not a PR)"], skipped: ["#41 (no SDK source changed)"] } };
  assert.match(summary([], [skip]), /### release-sources\n\nNot checked: #12 \(not a PR\), #41 \(no SDK source changed\)/);
  assert.doesNotMatch(summary([result({ check: "release-bump", status: "passed", checked: 1, skipped: 0, reasons: [] })]), /Not checked/);
});
