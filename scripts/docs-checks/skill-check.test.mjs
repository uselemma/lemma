import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSkillCheck } from "./skill-check.mjs";

const realCheck = fileURLToPath(new URL("../check-skill-mcp-tools.mjs", import.meta.url));
const SCHEMA = { paths: { "/traces/{trace_id}": { get: { operationId: "get_trace", parameters: [{ name: "trace_id", in: "path", required: true }] } } } };
const tmp = () => mkdtemp(join(tmpdir(), "docs-checks-skill-"));

/** A repo with the real skill check script and the given skill files. */
async function repoWith(skills) {
  const root = await tmp();
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "skills", "lemma-x"), { recursive: true });
  await copyFile(realCheck, join(root, "scripts", "check-skill-mcp-tools.mjs"));
  for (const [name, text] of Object.entries(skills)) await writeFile(join(root, "skills", "lemma-x", name), text);
  return root;
}

async function schemaFile(contents) {
  const file = join(await tmp(), "openapi.json");
  await writeFile(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  return file;
}

test("matching citations pass, counting skill files and operations", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({ "SKILL.md": "Call `get_trace`.", "b.md": "No citations." }), schemaPath: await schemaFile(SCHEMA) });
  assert.equal(r.status, "passed");
  assert.equal(r.checked, 2);
  assert.equal(r.details.operations, 1);
  assert.match(r.details.schemaSha256, /^[0-9a-f]{64}$/);
});

test("a citation the schema doesn't have fails with its location", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({ "SKILL.md": "Intro.\nCall `transition_issues`." }), schemaPath: await schemaFile(SCHEMA) });
  assert.equal(r.status, "failed");
  assert.equal(r.details.problems[0].path, "skills/lemma-x/SKILL.md");
  assert.equal(r.details.problems[0].line, 2);
});

test("a missing schema file is not_run, not a throw", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({ "SKILL.md": "x" }), schemaPath: join(await tmp(), "nope.json") });
  assert.equal(r.status, "not_run");
});

test("a schema file that is not json is not_run", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({ "SKILL.md": "x" }), schemaPath: await schemaFile("not json") });
  assert.equal(r.status, "not_run");
});

test("an unusable schema that the original check skips is not_run", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({ "SKILL.md": "x" }), schemaPath: await schemaFile({}) });
  assert.equal(r.status, "not_run");
  assert.deepEqual(r.reasons, ["saved schema unusable: the document has no `paths`"]);
});

test("no schema path is not_run", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({ "SKILL.md": "x" }) });
  assert.equal(r.status, "not_run");
  assert.ok(r.reasons.includes("no saved schema; live fetch is advisory only"));
});

test("a repo with no skill files is not_run, even though the original check passes", async () => {
  const r = await runSkillCheck({ repoRoot: await repoWith({}), schemaPath: await schemaFile(SCHEMA) });
  assert.equal(r.status, "not_run");
  assert.ok(r.reasons.some((x) => x.includes("no skill files")));
});

test("reads the checker's structured result, not its log lines", async () => {
  const root = await repoWith({ "SKILL.md": "x" });
  await writeFile(join(root, "scripts", "check-skill-mcp-tools.mjs"),
    "export const checkCatalog = async () => ({ operations: 7, problems: [{ path: 'skills/lemma-x/SKILL.md', line: 3, message: 'gone' }], warnings: [] });\n" +
    "export const runCheck = async ({ log }) => { log('reworded output'); return 1; };\n");
  const r = await runSkillCheck({ repoRoot: root, schemaPath: await schemaFile(SCHEMA) });
  assert.equal(r.status, "failed");
  assert.equal(r.details.operations, 7);
  assert.deepEqual(r.details.problems, [{ path: "skills/lemma-x/SKILL.md", line: 3, message: "gone" }]);
});
