# Docs checks

Checks every change to `docs/` and `skills/`, whoever writes it. The [Docs workflow](../../.github/workflows/docs.yml) runs on every pull request, on `main` and weekly, so it can be a required check, and skips the work when a PR changes neither. On a pull request, the skill check runs only when skills or their check changed, so a production outage doesn't fail a docs-only change; `--skip <check>` leaves a check out.

```sh
curl -fsS https://api.uselemma.ai/openapi.json -o /tmp/openapi.json
node scripts/docs-checks/run.mjs --schema /tmp/openapi.json --out /tmp/docs-checks.json
node --test 'scripts/docs-checks/*.test.mjs'
```

| Check | What it runs |
| --- | --- |
| `mint-validate` | `mint@4.3.121 validate --format json` in `docs/`, including the strict build |
| `mint-broken-links` | `mint@4.3.121 broken-links --check-anchors --check-redirects` in `docs/` |
| `skill-mcp-tools` | [`check-skill-mcp-tools.mjs`](../check-skill-mcp-tools.mjs) against the downloaded API description |

Each check returns one status:

- **`passed`**: it ran and found nothing. A check can't pass with zero pages or skill files.
- **`failed`**: it ran and found problems, listed in `details`.
- **`not_run`**: it couldn't run. For example, the CLI didn't start, it timed out, its output was unreadable, the strict build was skipped, or the API description was missing or unusable. This fails the job, the same as a failure.

`run.mjs` runs the checks at the same time and exits 0 only when every check passed. Before the mint checks, it fetches each remote `openapi` source in `docs.json`: when one can't be fetched, both mint checks report `not_run` with that reason, since mint would otherwise report the API reference's pages as missing and its links as broken. Each check lists its problems in `details.problems` (`file`, `line`, `message`); `report.mjs` prints each as a GitHub annotation on its file, and the job summary lists every check and what it found. The Mintlify CLI version is pinned so a new Mintlify release doesn't change results (its own dependencies aren't pinned); bump `MINT` in `mint-validate.mjs` on purpose. The [fixtures](fixtures/) are captured CLI output that the tests parse.
