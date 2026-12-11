// Squash-merges Mintlify Autopilot's docs PRs once every gate passes, so they don't wait days for a review. The owner
// reviews them afterwards, from a "Docs review" queue in Linear (ENG-4083). Run by the Docs auto-merge workflow on main
// when a commit's Thermo-Nuclear Review status or its Docs run finishes; it reads only the API, never PR code.
//
// GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo HEAD_SHA=<sha> node scripts/docs-checks/automerge-autopilot.mjs

import { fileURLToPath } from "node:url";
import { isDocs } from "./release-sdks.mjs";
import { makeClient } from "./release-client.mjs";

/** The account Mintlify Autopilot opens PRs as. Only its PRs auto-merge; human and Cursor PRs stay manual. */
export const AUTOPILOT_LOGIN = "mintlify[bot]";
/** The status the Thermo-Nuclear review posts on each commit. */
export const REVIEW_STATUS = "Thermo-Nuclear Review";
/** Docs workflow jobs that must succeed. `release` must have run, not been skipped. */
export const REQUIRED_DOCS_JOBS = ["checks", "release"];
/** Changelog pages stay manual: a changelog entry announces a release, so a person decides when it goes out. */
const CHANGELOG = /^docs\/changelog(\.mdx|\/)/;

/** Why a PR's files rule it out, or null when every file is a docs page other than the changelog. */
export function filesProblem(files) {
  if (files.length === 0) return "it changes no files";
  for (const f of files) {
    for (const path of [f.filename, f.previous_filename].filter(Boolean)) {
      if (!isDocs(path)) return `it changes ${path}, which isn't a docs page`;
      if (CHANGELOG.test(path)) return `it changes the changelog (${path})`;
    }
  }
  return null;
}

/** Why the PR itself is ruled out, or null. */
export function pullProblem(pr, repo) {
  if (pr.user?.login !== AUTOPILOT_LOGIN) return `it was opened by ${pr.user?.login}, not Autopilot`;
  if (pr.draft) return "it's a draft";
  if (pr.base?.ref !== pr.base?.repo?.default_branch) return `it targets ${pr.base?.ref}, not the default branch`;
  if (pr.head?.repo?.full_name !== repo) return "its branch is in another repository";
  return null;
}

/** Why the review status rules the commit out, or null when it's `success`. */
export function reviewProblem(statuses) {
  const review = statuses.find((s) => s.context === REVIEW_STATUS);
  if (!review) return `${REVIEW_STATUS} hasn't reported`;
  if (review.state !== "success") return `${REVIEW_STATUS} is ${review.state}`;
  return null;
}

/** Why the Docs run rules the commit out, or null when it completed and every required job succeeded. */
export function docsProblem(run, jobs) {
  if (!run) return "it has no Docs run";
  if (run.status !== "completed") return `its Docs run is ${run.status}`;
  for (const name of REQUIRED_DOCS_JOBS) {
    const job = jobs.find((j) => j.name === name);
    if (!job) return `the Docs ${name} job didn't run`;
    if (job.conclusion !== "success") return `the Docs ${name} job is ${job.conclusion ?? job.status}`;
  }
  return null;
}

/**
 * Merges each open Autopilot PR whose head is `sha` and passes every gate. A PR that doesn't qualify yet is logged and
 * left alone; `ok` is false only when a request failed, a merge included, so a refused merge shows as a failed run.
 */
export async function automerge({ token, repo, sha, fetchImpl = fetch, client, log = console.log, timeoutMs = 20_000 }) {
  if (!token || !repo || !/^[0-9a-f]{40}$/.test(sha ?? "")) {
    log(`::error::${!token ? "GITHUB_TOKEN is not set" : !repo ? "GITHUB_REPOSITORY is not set" : `HEAD_SHA "${sha}" is not a commit id`}.`);
    return { ok: false, merged: [] };
  }
  const github = client ?? makeClient({ token, repo, fetchImpl, timeoutMs });

  let prs;
  try {
    prs = (await github.listOpenPulls()).filter((pr) => pr.head?.sha === sha);
  } catch (err) {
    log(`::error::Could not list open PRs: ${err.message}`);
    return { ok: false, merged: [] };
  }
  if (prs.length === 0) log(`No open PR has head ${sha}.`);

  let ok = true;
  const merged = [];
  for (const pr of prs) {
    const n = pr.number;
    try {
      const problem = pullProblem(pr, repo)
        ?? filesProblem(await github.pullFiles(n))
        ?? reviewProblem(await github.latestStatuses(sha))
        ?? await (async () => {
          const run = await github.latestDocsRunForHead(sha);
          return docsProblem(run, run?.status === "completed" ? await github.runJobs(run.id) : []);
        })();
      if (problem) {
        log(`#${n}: not merging, ${problem}.`);
        continue;
      }
      await github.squashMerge(n, sha);
      merged.push(n);
      log(`#${n}: squash-merged ${sha}. Review it from Linear's Docs review queue.`);
    } catch (err) {
      ok = false;
      log(`::error::#${n}: ${err.message}`);
    }
  }
  return { ok, merged };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { ok } = await automerge({
    token: process.env.GITHUB_TOKEN,
    repo: process.env.GITHUB_REPOSITORY,
    sha: process.env.HEAD_SHA,
  });
  process.exitCode = ok ? 0 : 1;
}
