# Lemma SDK — Agent Instructions

## Docs

Agent skills under `.agents/skills/` are Lemma-owned pins, not product skills (`skills/`). `skills-lock.json` records each as `sourceType: local`.

When writing or reviewing `docs/`, follow [`.agents/skills/lemma-writing-guidelines/SKILL.md`](.agents/skills/lemma-writing-guidelines/SKILL.md). Lemma-specific writing rules live only in [`.agents/skills/lemma-writing-guidelines/command.md`](.agents/skills/lemma-writing-guidelines/command.md); do not duplicate them here. That pin is not the upstream `writing-guidelines` skill name, so a later `npx skills add vercel-labs/agent-skills --skill writing-guidelines` installs beside it instead of replacing it. To refresh the handbook, follow the procedure in that skill.

When adding or editing changelog entries, follow [`.agents/skills/lemma-changelog/SKILL.md`](.agents/skills/lemma-changelog/SKILL.md), including its maintenance section when the skill changes.

`docs/.mintlify/AGENTS.md` is Mintlify's agent's copy of both skills and of the publish protocol below, generated because that agent reads no other file. After editing any of them, run `node scripts/docs-agent-rules.mjs --write` and commit the result; the Docs workflow fails when it's stale.

## Publish protocol

npm and PyPI publish only when a package version field changes on `main`. The Go module is released by git tag instead: see its version field below.

When a change should ship to callers, bump every affected package version in the same PR. If the feature PR already merged without a bump, open a follow-up that only bumps versions and merge it immediately.

Version fields:

- `@uselemma/tracing` — `packages/ts/tracing/package.json` and `packages/ts/tracing/src/version.ts` (the User-Agent version; a test fails when the two differ)
- `@uselemma/setup` — `packages/ts/setup/package.json`. The `lemma-setup` skill, `packages/ts/setup/README.md`, and `docs/reference/setup-command.mdx` pin this exact version in their `npx` commands; bump every pin, and the skill version, with it (a test fails when a pin differs)
- `uselemma-tracing` — `packages/py/tracing/pyproject.toml` and `uv.lock`
- Go module `github.com/uselemma/lemma/packages/go/tracing` — `Version` in `packages/go/tracing/version.go` (the User-Agent version). Nothing publishes it on merge: after the bump is on `main`, a maintainer tags that commit `packages/go/tracing/v<Version>` and pushes the tag
- Harness plugins (`@uselemma/opencode`, `@uselemma/pi`, `@uselemma/hermes`, `@uselemma/openclaw`, and the private `@uselemma/claude-code-plugin`, `@uselemma/codex-plugin`, `@uselemma/cursor-plugin`, which are not published but send their version in the User-Agent) — `plugins/lemma-<name>/package.json`, and the harness manifest where one exists: `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json`, `hermes-plugin/lemma/plugin.yaml` (layout tests fail when it differs)
- Skills (`lemma-tracing`, `lemma-diagnostics`, `lemma-mcp`, `lemma-analytics`, `lemma-artifacts`, `lemma-setup`, `lemma-triage`) — `skills/<name>/SKILL.md` `metadata.version`

A merge that leaves published package versions unchanged does not publish to npm or PyPI. Skill version bumps are for traceability only. Do not land shippable SDK, plugin, or skill changes without a SemVer bump.

`@uselemma/opencode`, `@uselemma/hermes`, and `@uselemma/openclaw` bundle `@uselemma/tracing` and list it only in `devDependencies`, so they install whether or not npm has the tracing version they were built from. `@uselemma/pi` loads `@uselemma/tracing` at runtime from its `dependencies`: a Pi release whose range needs a new tracing version doesn't install until that version is on npm. Each plugin's layout test checks which of the two it is.
