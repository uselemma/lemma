import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { build, check, OUTPUT, SOURCES } from "./docs-agent-rules.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const WRITING = `---
description: Review Lemma docs
argument-hint: <file-or-pattern>
---

# Lemma overlay

- Curly quotes in Markdown prose only

# Writing Guidelines

Review these files for compliance: $ARGUMENTS

Read files, check against rules below. Output concise but comprehensive: sacrifice grammar for brevity. High signal-to-noise.

## Rules

- Active voice

## Output Format

\`file:line\` findings

## docs/example.mdx

example review
`;

const CHANGELOG = `---
name: lemma-changelog
metadata:
  version: "1.0.0"
---

# Lemma changelog

Also follow [lemma-writing-guidelines](../lemma-writing-guidelines/SKILL.md) for prose.

- Newest entry first

## Maintenance

Refresh skills-lock.json.
`;

const ROOT_AGENTS = `# Lemma SDK — Agent Instructions

## Docs

Follow the skills.

## Publish protocol

npm and PyPI publish only when a package version field changes on \`main\`.

## Later section

Not for the docs agent.
`;

async function repoWith({ writing = WRITING, changelog = CHANGELOG, agents = ROOT_AGENTS } = {}) {
  const root = await mkdtemp(join(tmpdir(), "docs-agent-rules-"));
  for (const [path, text] of [[SOURCES[0], writing], [SOURCES[1], changelog], [SOURCES[2], agents]]) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

describe("build", () => {
  it("keeps the writing rules and the changelog skill, and drops frontmatter and review-only parts", async () => {
    const text = await build(await repoWith());
    assert.match(text, /# Lemma overlay\n\n- Curly quotes in Markdown prose only/);
    assert.match(text, /## Rules\n\n- Active voice/);
    assert.match(text, /# Lemma changelog\n\nAlso follow [^\n]*\n\n- Newest entry first/);
    for (const gone of ["$ARGUMENTS", "Read files, check against rules", "## Output Format", "example review", "argument-hint", 'version: "1.0.0"', "## Maintenance", "skills-lock.json", "Later section", "Follow the skills."]) {
      assert.ok(!text.includes(gone), `still contains ${gone}`);
    }
  });

  it("names each source and says how to regenerate", async () => {
    const text = await build(await repoWith());
    for (const source of SOURCES) assert.ok(text.includes(`- \`${source}\``), `doesn't name ${source}`);
    assert.ok(!text.includes("sha256"));
    assert.ok(text.includes("node scripts/docs-agent-rules.mjs --write"));
  });

  it("copies the publish protocol from the root AGENTS.md, and nothing else from it", async () => {
    const text = await build(await repoWith());
    assert.match(text, /## Publish protocol\n\nnpm and PyPI publish only when/);
  });

  it("tells the agent to apply review-style rules to its own writing", async () => {
    const text = await build(await repoWith());
    assert.match(text, /written for reviewing/);
    assert.ok(text.indexOf("written for reviewing") < text.indexOf("# Lemma overlay"));
  });

  it("asks the agent to name skill files a change made stale, without editing them", async () => {
    const text = await build(await repoWith());
    assert.match(text, /- [^\n]*`skills\/`[^\n]*PR description[^\n]*\n/);
    assert.ok(text.indexOf("`skills/`") < text.indexOf("# Lemma overlay"));
  });

  it("fails loudly when a source loses the section it cuts at", async () => {
    await assert.rejects(build(await repoWith({ writing: "# Lemma overlay\n\nno rules heading\n" })), /Output Format/);
    await assert.rejects(build(await repoWith({ agents: "# Lemma\n\n## Docs\n" })), /Publish protocol/);
    await assert.rejects(build(await repoWith({ changelog: CHANGELOG.replace("## Maintenance", "## Upkeep") })), /Maintenance/);
  });

  it("fails loudly when a review-only line it removes is reworded", async () => {
    await assert.rejects(build(await repoWith({ writing: WRITING.replace("Review these files for compliance", "Check these files") })), /review-only line/);
  });

  it("reads sources saved with CRLF line endings the same way", async () => {
    const crlf = await build(await repoWith({ writing: WRITING.replaceAll("\n", "\r\n"), changelog: CHANGELOG.replaceAll("\n", "\r\n") }));
    assert.ok(!crlf.includes("argument-hint"));
    assert.ok(!crlf.includes("\r"));
  });

  it("builds the same file from CRLF and LF sources", async () => {
    const lf = await build(await repoWith());
    const crlf = await build(await repoWith({ writing: WRITING.replaceAll("\n", "\r\n"), changelog: CHANGELOG.replaceAll("\n", "\r\n"), agents: ROOT_AGENTS.replaceAll("\n", "\r\n") }));
    assert.equal(crlf, lf);
  });

  it("tells the agent not to change version fields, and to say when a rule needs a file it can't read", async () => {
    const text = await build(await repoWith());
    const intro = text.slice(0, text.indexOf("# Lemma overlay"));
    assert.match(intro, /Don’t change version fields/);
    assert.match(intro, /outside this repository/);
  });

  it("asks the agent to list the code PRs it documents on a Based on line", async () => {
    const text = await build(await repoWith());
    const intro = text.slice(0, text.indexOf("# Lemma overlay"));
    assert.match(intro, /start(s)? with `Based on`/);
  });
});

describe("check", () => {
  it("passes when the file matches the sources and fails after a source changes", async () => {
    const root = await repoWith();
    await mkdir(join(root, OUTPUT, ".."), { recursive: true });
    await writeFile(join(root, OUTPUT), await build(root));
    assert.equal((await check(root)).ok, true);

    await writeFile(join(root, SOURCES[1]), CHANGELOG.replace("- Newest entry first", "- Newest entry first\n- One more rule"));
    const stale = await check(root);
    assert.equal(stale.ok, false);
    assert.match(stale.message, /--write/);
  });

  it("still passes after a source changes only outside the parts copied in", async () => {
    const root = await repoWith();
    await mkdir(join(root, OUTPUT, ".."), { recursive: true });
    await writeFile(join(root, OUTPUT), await build(root));

    await writeFile(join(root, SOURCES[2]), ROOT_AGENTS.replace("Follow the skills.", "Follow the skills, and run the tests."));
    await writeFile(join(root, SOURCES[1]), CHANGELOG + "Bump the version too.\n");
    assert.equal((await check(root)).ok, true);
  });

  it("fails when the file is missing", async () => {
    assert.equal((await check(await repoWith())).ok, false);
  });

  it("the committed file is current", async () => {
    assert.equal((await check(repoRoot)).ok, true);
  });
});

it("the committed file keeps the real overlay rules", async () => {
  const text = await readFile(join(repoRoot, OUTPUT), "utf8");
  assert.ok(text.includes("# Lemma overlay"));
  assert.ok(text.includes("# Lemma changelog"));
});
