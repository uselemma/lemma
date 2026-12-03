# Contribute to Lemma

Thank you for contributing.

## How to contribute

Check [open and closed issues](https://github.com/uselemma/lemma/issues?q=is%3Aissue) for anything similar. Comment on an existing issue if you have more context. Open a new issue for a bug or a change that needs discussion.

To contribute code: fork the repo, develop locally, and open a pull request against `main`. This project follows the [all-contributors](https://allcontributors.org) specification. After a PR merges, a maintainer adds the author to the [README table](README.md#contributing):

```bash
npx all-contributors-cli add <github-username> code
```

### Pull requests

Until the PR merges, the author:

1. **Keeps the branch up to date with `main`.** Merge `origin/main` (or `upstream/main` from a fork), or use GitHub's **Update branch** button. Do not leave merge conflicts.
2. **Resolves every review comment.** Thermo-Nuclear Review runs on ready PRs, plus human review. Fix it or reply on the thread; do not leave comments unanswered.
3. **Keeps every CI check green.** Path-filtered plugin workflows that do not run are fine; anything that does run must pass. Push a fix for failures. Re-run only when the failure is infrastructure.

Mark the PR **Ready for review** when you want it reviewed. Drafts skip Thermo-Nuclear Review.

On a fork PR, enable **Allow edits from maintainers** so maintainers can update the branch.

When a PR documents SDK changes from other PRs, list those PRs on one line of its description that starts with `Based on` (for example, `Based on #281`); the Docs check fails when no published release contains them.

Changes to packages (`packages/`, `plugins/`) and skills (`skills/`) follow [SemVer](https://semver.org/). Bump every affected version in the same PR:

| Path | Version field |
| --- | --- |
| `packages/ts/tracing` | `package.json` and `src/version.ts` |
| `packages/ts/setup` | `package.json` |
| `packages/py/tracing` | `pyproject.toml` and `uv.lock` |
| `packages/go/tracing` | `Version` in `version.go` |
| `plugins/lemma-*` | `package.json`, and the harness manifest where one exists (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json`, `hermes-plugin/lemma/plugin.yaml`) |
| `skills/<name>` | `SKILL.md` `metadata.version` |

npm and PyPI publish only when a published package's version field changes on `main`. Skill `metadata.version` is for traceability; skills are not published.

Do not commit generated plugin bundles. Paths differ by plugin (`runtime/`, `scripts/`, Hermes `hermes-plugin/lemma/runtime/`, Pi `extensions/`). See each plugin README and `.gitignore`. CI builds them.

## Releases

Package publishing is driven by package version changes on `main`.

- Changes to `packages/ts/tracing/package.json` publish `@uselemma/tracing` on npm when the version is not already present.
- Changes to `packages/ts/setup/package.json` publish `@uselemma/setup` on npm when the version is not already present.
- Changes to `packages/py/tracing/pyproject.toml` publish `uselemma-tracing` on PyPI when the version is not already present.
- The Go module in `packages/go/tracing` has no publish workflow. After a `Version` bump in `version.go` is on `main`, a maintainer tags that commit `packages/go/tracing/v<Version>` and pushes the tag; the Go module proxy serves it from the tag.
- Changes to `plugins/lemma-pi/package.json`, `plugins/lemma-hermes/package.json`, `plugins/lemma-openclaw/package.json`, or `plugins/lemma-opencode/package.json` publish `@uselemma/pi`, `@uselemma/hermes`, `@uselemma/openclaw`, or `@uselemma/opencode` on npm when the version is not already present.

Private plugins (`lemma-codex`, `lemma-cursor`, `lemma-claude-code`) still bump SemVer; they are not npm-published.

## Development

Install:

```bash
pnpm install
uv sync
```

TypeScript SDK:

```bash
pnpm --filter @uselemma/tracing test
pnpm --filter @uselemma/tracing type-check
pnpm --filter @uselemma/tracing build
```

`*.framework.test.ts` files call the real framework (`generateText`, `run`,
`createAgent`, `graph.invoke`, Mastra `generate`) with fake models. The
scripted `*.test.ts` files only replay hand-written adapter events.

Python SDK:

```bash
uv run --project packages/py/tracing --extra dev pytest packages/py/tracing/tests
uv build --package uselemma-tracing
```

`--extra dev` installs LangChain, LangGraph, and OpenAI Agents so
`test_*_framework.py` can `ainvoke` / `Runner.run` a real chain. The scripted
`test_langchain.py` cases only replay callback events.

CI runs the suite on the Python versions in `.github/workflows/tracing-sdk.yml`
from the workspace lock, and on 3.9, the package's declared floor, from the
package's own metadata (the lock needs 3.10+). To run the floor locally:

```bash
uv venv --no-project --python 3.9 .venv-floor
uv pip install --python .venv-floor/bin/python "packages/py/tracing[dev]"
.venv-floor/bin/python -m pytest packages/py/tracing/tests
```

Keep runtime expressions 3.9-compatible: `X | Y` is safe only in
annotations of a module with `from __future__ import annotations`; write a
runtime union as `Optional[...]` / `Union[...]` or an `isinstance` tuple.
Framework test modules that need Python 3.10+ are listed in `collect_ignore` in
`packages/py/tracing/tests/conftest.py`.

Go SDK (standard library only; needs Go 1.21 or later):

```bash
cd packages/go/tracing
gofmt -l . && go vet ./... && go test ./... -race
```

Setup command:

```bash
pnpm --filter @uselemma/setup test
pnpm --filter @uselemma/setup type-check
pnpm --filter @uselemma/setup build
```

Plugin packages use `pnpm --filter <package> type-check`, `test`, and `build`. Examples: `@uselemma/codex-plugin`, `@uselemma/opencode`, `@uselemma/pi`. See each plugin README.

Tests never reach the network. The vitest setup of every TypeScript package (`test-support/vitest.setup.ts`) and the Python suite (`packages/py/tracing/tests/network_guard.py`) set `LEMMA_BASE_URL` to `http://127.0.0.1:9`, and block every connection to a host other than localhost and every request to that URL. The test that made the request fails, even when the SDK swallows the error. Stub the transport or `fetch`, or serve the test from a local server. A request sent after its test ended fails whichever test runs then. The guard doesn't reach child processes, which inherit only `LEMMA_BASE_URL`, or the `node --test` scripts, so those stub their transport themselves.

Skills: every Lemma MCP tool a skill names in backticks, every `operation_id` example with its `input` keys, and every backticked route outside code blocks, written with its method as in `GET /projects/{project_id}/analytics` and with its query parameters, must match an operation in production's public [OpenAPI document](https://api.uselemma.ai/openapi.json). A GET operation's `fields` values aren't checked, since the document declares them as one string. The [Docs workflow](scripts/docs-checks/README.md) checks this on each change to `skills/` and weekly, against a downloaded copy of the document, and fails when that copy can't be read or used. Locally, the standalone check reads production and only warns when it can't:

```bash
node --test scripts/check-skill-mcp-tools.test.mjs
node scripts/check-skill-mcp-tools.mjs
```

If you edit Mintlify docs, validate the config:

```bash
python3 -m json.tool docs/docs.json >/dev/null
```

## License

Contributions are licensed under [MIT](LICENSE).
