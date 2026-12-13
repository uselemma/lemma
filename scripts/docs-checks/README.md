# Docs checks

Checks every change to `docs/` and `skills/`, whoever writes it. The [Docs workflow](../../.github/workflows/docs.yml) runs on every pull request, on `main` and weekly, so it can be a required check, and skips the work when a PR changes neither. [`scope.mjs`](scope.mjs) decides what to check from the files a pull request's head changed since it branched off its base (`git merge-base`, as the release checks measure it); it outputs the merge-base and a file listing those paths, which `run.mjs` takes as `--merge-base` and `--changed-files` (or `MERGE_BASE` and `CHANGED_FILES`) instead of recomputing them: the skill check runs only when skills or their check changed, so a production outage doesn't fail a docs-only change. The `checks` job passes its answer (`checks_scope`) as `--scope docs` or `--scope docs,skills`; the `release` job runs after it, reusing its merge-base, with `--scope release`; `run.mjs` leaves out what isn't in scope, and `--skip <check>` leaves a check out. Only `checks` is meant to be required: `release` reads GitHub's API and the registries, so an outage there shouldn't block merges.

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
| `release-sources` | [`release-sources.mjs`](release-sources.mjs): the code PRs a docs PR cites are in a published SDK release |
| `release-bump` | [`release-bump.mjs`](release-bump.mjs): warns when a PR changes SDK source and docs without a release |

Each check returns one status:

- **`passed`**: it ran and found nothing. A check can't pass with zero pages or skill files.
- **`failed`**: it ran and found problems, listed in `details`.
- **`not_run`**: it couldn't run. For example, the CLI didn't start, it timed out, its output was unreadable, the strict build was skipped, or the API description was missing or unusable. This fails the job, the same as a failure.

`run.mjs` runs the checks at the same time and exits 0 only when every check passed. Before the mint checks, it fetches each remote `openapi` source in `docs.json`: when one can't be fetched, both mint checks report `not_run` with that reason, since mint would otherwise report the API reference's pages as missing and its links as broken. Each check lists its problems in `details.problems` (`file`, `line`, `message`); `report.mjs` prints each as a GitHub annotation on its file, and the job summary lists every check and what it found. The Mintlify CLI version is pinned so a new Mintlify release doesn't change results (its own dependencies aren't pinned); bump `MINT` in `mint-validate.mjs` on purpose. The [fixtures](fixtures/) are captured CLI output that the tests parse.

## Release checks

Docs publish when they merge, but an SDK change reaches users only when a release ships it, so docs can describe behavior nobody can install yet. The release checks run in the workflow's own `release` job, apart from `checks`, and only on pull requests that change docs pages (`docs/`, except the generated `docs/.mintlify/`) or SDK source under `packages/{ts,py,go}/tracing/`. With `release` in `--scope`, `run.mjs` reads the PR's number and commits from `PR`, `BASE` and `HEAD_SHA` in the environment (or `--pr`, `--base` and `--head`) and compares against `origin/main`'s tip (or `MAIN`, or `--main`); without the release scope or those arguments it leaves both checks out. They read the PR's description, files and labels from the GitHub API with `GITHUB_TOKEN`, for the repository in `GITHUB_REPOSITORY`, when they run, so "Re-run jobs" sees the current text and labels; a missing token or repository makes `release-sources` `not_run`.

### `Based on` lines

A docs PR lists the code PRs it documents on a line that starts with `Based on`, as links or `#N`:

```text
Based on #281 and https://github.com/uselemma/lemma/pull/290
```

Only those lines count. Citations in code spans or fences, other repositories' PRs and the PR's own number are ignored. In a Markdown link to a PR, such as `[#12](https://github.com/uselemma/lemma/pull/12)`, only the URL counts, not the link text. Mintlify's agent rules ([`docs-agent-rules.mjs`](../docs-agent-rules.mjs)) tell it to write this line.

### `release-sources` (Part A)

Runs only when the PR changes docs pages. On every such PR it reads the PR's own description from the GitHub API, so an API outage makes it `not_run` there; the cited PRs and the registries are looked up only when there are citations. The PR's own change is measured from where it branched off `main` (`git merge-base`), so what `main` changed since then isn't counted as the PR's. For each cited PR that changed an SDK's shipped source, it checks the merge commit against the published release: npm and PyPI's latest version, or the newest `packages/go/tracing/v*` tag for Go. Whether a commit is on `main` or in a release is answered from the checkout's full history (`git merge-base --is-ancestor`, so the workflow checks out with `fetch-depth: 0`); a merge commit the history doesn't have, such as a stacked PR's that never reached `main`, counts as not in it. A PR that bumps the version itself counts as the release.

- **Fails** when a cited SDK PR isn't merged or no published release contains it, or when Mintlify's app edits a page naming an SDK package and cites no PR that changed SDK source.
- **Warns** when a later commit changed the same files after the cited PR, or when a person's PR edits an SDK page and cites nothing.
- **Not run** when a registry, a tag lookup or the API fails, or when a publish is still in progress for a newer version; rerun the job later.
- Left out, listed as skipped, when the PR changes no docs pages, cites no code PR, or cites none that changed SDK source.
- The job summary lists the citations it didn't check and why: not a PR, this PR, another repository, or no SDK source changed.

The message names the SDK, the version, the PR and what to do: wait for the publish, bump the version, or push the Go tag.

### `release-bump` (Part C)

Warns, and never fails, when a PR changes an SDK's source and docs pages together, measured from where it branched off `main` like Part A. For npm and PyPI it warns when the version field didn't change; for Go it always warns, since Go publishes only when a maintainer pushes the `packages/go/tracing/v<Version>` tag. It needs no network, and when git can't answer it warns instead of failing.

### The `release-check: skip` label

The label turns Part A's failures into warnings, and the summary says the label waived them. It counts only while it's on the PR and the latest time it was added was by a person, not a bot, so Mintlify's app can't waive its own PR. Removing it removes the waiver. Whoever adds it leaves the reason in a PR comment. Adding or removing it reruns the workflow.

### Rerun on release

A PR's result goes stale when an SDK releases after the check ran. The workflow's `rerun` job runs when the "Publish uselemma-tracing (PyPI)" or "Publish @uselemma/tracing (npm)" workflow completes successfully, and on new `packages/go/tracing/v*` tags. After an npm or PyPI publish, [`rerun-docs-prs.mjs`](rerun-docs-prs.mjs) first waits until each registry serves the version in the default branch's version file, since their caches can serve the old one for a few minutes; it polls with backoff from 10 seconds to a minute, and after 15 minutes it warns naming the SDK and both versions and reruns anyway. A Go tag needs no wait. It then finds the open PRs that change docs pages and reruns the latest completed Docs run for each PR's head commit. Its GitHub and registry requests go through [`release-client.mjs`](release-client.mjs), like the release checks'. It's the only job that can rerun workflows (`actions: write`): it never runs on pull requests and checks out only the default branch, never PR code. The `checks` job doesn't run on those events, since they have no PR to check.

It skips a PR whose last Docs run is over 30 days old, since GitHub won't rerun it (push to the PR instead), and posts a notice for a run still in progress, which may have started before the release; rerun that one by hand.

## Auto-merge for Autopilot PRs

[`automerge-autopilot.mjs`](automerge-autopilot.mjs), run by the [Docs auto-merge workflow](../../.github/workflows/docs-automerge.yml), squash-merges a PR without waiting for a person when all of these hold for its head commit:

- Mintlify Autopilot (`mintlify[bot]`) opened it and made every commit on it through GitHub (committed by `web-flow` and signed by GitHub, so a local push claiming Autopilot's email doesn't count), from a branch in this repository, against the default branch. It isn't a draft and doesn't have the `release-check: skip` label.
- It changes only docs pages and raster images under `docs/`: `.mdx`, `.md`, `.png`, `.jpg`, `.gif`, `.webp`. Not `docs.json`, scripts, styles, SVGs, the generated `docs/.mintlify/` or the changelog. No changed page gains anything that can run code on the site. [`mdx-code.mjs`](mdx-code.mjs) parses each page with micromark's MDX extension and lists imports, exports, non-literal `{…}` expressions, elements outside an allowlist of Mintlify components and plain HTML tags, and attributes that are spread, script handlers, non-literal expressions or unsafe URLs. Code blocks and inline code are text to the parser. A part the live page already has was reviewed when it got there, so only new parts count; a page that doesn't parse counts as new code. GitHub's file and commit lists must be complete.
- The newest `Thermo-Nuclear Review` status is `success` and was posted by the review app (`lemma-code-review-publisher[bot]`).
- The PR's newest Docs run completed with both `checks` and `release` succeeding. A skipped `release` job doesn't count.

The workflow starts when the review status or a Docs run finishes, since either can be last, and sweeps every open Autopilot PR every 30 minutes for a gate that turned green without an event. It runs the default branch's script and never checks out PR code. It reads the PR again before checking and merges only the commit it checked, so a push after the check makes the merge fail instead of merging unchecked text. A PR that doesn't qualify yet is logged and left alone; a refused merge or an API error fails the run. To hold a PR, convert it to a draft. Human, Cursor and changelog PRs always wait for a person. After each merge, [`linear-review.mjs`](linear-review.mjs) files a "Docs review" issue in the Auto docs pilot project, assigned to the owner of the `LINEAR_API_KEY` secret, unless one already exists; the owner reviews merged PRs from that queue. Without the secret nothing merges, and a merge whose issue fails fails the run, naming the PR. To file the issue for such a PR, or for a PR merged by hand, run the workflow manually with its number in **review_issue_for_pr**; an issue that already exists isn't duplicated.

A merge made with the workflow's token starts no `push` workflows, so the Docs run on `main` doesn't follow it; the PR's own Docs run already checked the same tree.
