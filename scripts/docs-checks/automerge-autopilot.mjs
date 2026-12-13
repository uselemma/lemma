// Squash-merges Mintlify Autopilot's docs PRs once every gate passes, so they don't wait days for a review. The owner
// reviews them afterwards, from a "Docs review" queue in Linear (ENG-4083). Run by the Docs auto-merge workflow on main
// when a commit's Thermo-Nuclear Review status or its Docs run finishes; it reads only the API, never PR code.
//
// GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo HEAD_SHA=<sha> node scripts/docs-checks/automerge-autopilot.mjs

import { fileURLToPath } from "node:url";
import { isDocs } from "./release-sdks.mjs";
import { makeClient } from "./release-client.mjs";
import { newCodePart } from "./mdx-code.mjs";
import { fileReviewIssue } from "./linear-review.mjs";

/** The account Mintlify Autopilot opens PRs as. Only its PRs auto-merge; human and Cursor PRs stay manual. */
export const AUTOPILOT_LOGIN = "mintlify[bot]";
/** The status the Thermo-Nuclear review posts on each commit, and the app that posts it. Anyone who can write a status
 * could post the same context, so only this app's status counts. */
export const REVIEW_STATUS = "Thermo-Nuclear Review";
export const REVIEW_PUBLISHER = "lemma-code-review-publisher[bot]";
/** Docs workflow jobs that must succeed. `release` must have run, not been skipped. */
export const REQUIRED_DOCS_JOBS = ["checks", "release"];
/** A person adds this label to waive the release check, so the PR waits for that person. */
const RELEASE_SKIP_LABEL = "release-check: skip";
/** Changelog pages stay manual: a changelog entry announces a release, so a person decides when it goes out. */
const CHANGELOG = /^docs\/changelog(\.mdx|\/)/;
/** Pages and raster images only. `docs.json` (navigation, redirects), scripts, styles and SVGs, which can carry script,
 * always wait for a person. */
const PAGE_OR_IMAGE = /\.(mdx|md|png|jpe?g|gif|webp)$/i;

/** Why a PR's files rule it out, or null when every file is a docs page other than the changelog. */
export function filesProblem(files) {
  if (files.length === 0) return "it changes no files";
  for (const f of files) {
    for (const path of [f.filename, f.previous_filename].filter(Boolean)) {
      if (!isDocs(path) || !PAGE_OR_IMAGE.test(path)) return `it changes ${path}, which isn't a docs page or image`;
      if (CHANGELOG.test(path)) return `it changes the changelog (${path})`;
    }
  }
  return null;
}

/** Why the PR itself is ruled out, or null. */
export function pullProblem(pr, repo) {
  if (pr.state !== "open") return `it's ${pr.state}`;
  if (pr.user?.login !== AUTOPILOT_LOGIN) return `it was opened by ${pr.user?.login}, not Autopilot`;
  if (pr.draft) return "it's a draft";
  if ((pr.labels ?? []).some((l) => l.name === RELEASE_SKIP_LABEL)) return `it has the ${RELEASE_SKIP_LABEL} label, so a person decides`;
  if (pr.base?.ref !== pr.base?.repo?.default_branch) return `it targets ${pr.base?.ref}, not the default branch`;
  if (pr.head?.repo?.full_name !== repo) return "its branch is in another repository";
  return null;
}

/** Why the review rules the commit out, or null when its newest status (statuses come newest first) is the review
 * app's `success`. */
export function reviewProblem(statuses) {
  const review = statuses.find((s) => s.context === REVIEW_STATUS);
  if (!review) return `${REVIEW_STATUS} hasn't reported`;
  if (review.creator?.login !== REVIEW_PUBLISHER) return `its newest ${REVIEW_STATUS} status was posted by ${review.creator?.login}, not the review app`;
  if (review.state !== "success") return `${REVIEW_STATUS} is ${review.state}`;
  return null;
}

/** Autopilot's commits are made through GitHub's API: committed by web-flow and signed by GitHub. A local push can
 * claim Autopilot's author email but can't carry that signature. */
const API_COMMITTER = "web-flow";

/** Why the PR's commits rule it out, or null when Autopilot made every one through GitHub. A person's commit on its
 * branch means a person should review it before it merges. */
export function commitsProblem(commits, expected) {
  if (commits.length === 0) return "it has no commits";
  if (commits.length !== expected) return `GitHub listed ${commits.length} of its ${expected} commits`;
  for (const c of commits) {
    const id = String(c.sha).slice(0, 7);
    if (c.author?.login !== AUTOPILOT_LOGIN) return `commit ${id} is by ${c.author?.login ?? c.commit?.author?.email}, not Autopilot`;
    if (c.committer?.login !== API_COMMITTER || c.commit?.verification?.verified !== true) return `commit ${id} wasn't made and signed through GitHub`;
  }
  return null;
}

/** Why a changed page rules the PR out, or null when no page gains a part that can run code (see mdx-code.mjs). `fileText(path, side)`
 * reads a page at the PR's head ("head") or its base ("base"); a page new to the PR has no base text. */
export async function codeProblem(files, fileText) {
  for (const f of files) {
    if (!/\.mdx?$/i.test(f.filename) || f.status === "removed") continue;
    const base = f.status === "added" ? "" : await fileText(f.previous_filename ?? f.filename, "base");
    const hit = newCodePart(base, await fileText(f.filename, "head"));
    if (hit) return `${f.filename} adds code (${hit.slice(0, 80)}), so a person checks it`;
  }
  return null;
}

/** Why the file list can't be trusted, or null when it has every file GitHub counts. */
export function fileCountProblem(details, files) {
  if (typeof details?.changed_files !== "number") return "GitHub didn't say how many files it changes";
  if (files.length !== details.changed_files) return `GitHub listed ${files.length} of its ${details.changed_files} files`;
  return null;
}

/** Why the Docs run rules PR `n` out, or null when its run completed and every required job succeeded. */
export function docsProblem(run, jobs, n) {
  if (!run) return "it has no Docs run";
  if (!(run.pull_requests ?? []).some((p) => p.number === n)) return `its newest Docs run ${run.id} is for another PR`;
  if (run.status !== "completed") return `its Docs run is ${run.status}`;
  for (const name of REQUIRED_DOCS_JOBS) {
    const job = jobs.find((j) => j.name === name);
    if (!job) return `the Docs ${name} job didn't run`;
    if (job.conclusion !== "success") return `the Docs ${name} job is ${job.conclusion ?? job.status}`;
  }
  return null;
}

/** Checks PR `n` at `head`; `problem` is why it can't merge, or null. Reads the PR as it is now, not as the list showed
 * it, runs the metadata gates first and fetches the file list only when they pass, then checks page code last. Returns
 * the PR and its files for the review issue. */
export async function mergeBlocker(github, n, head, repo) {
  const pr = await github.pullDetails(n);
  if (!pr) return { problem: "it no longer exists" };
  let files = null;
  const gates = [
    async () => pullProblem(pr, repo),
    async () => (pr.head?.sha !== head ? "its head moved while checking" : null),
    async () => commitsProblem(await github.pullCommits(n), pr.commits),
    async () => reviewProblem(await github.commitStatuses(head)),
    async () => docsProblemForHead(github, head, n),
    async () => {
      files = await github.pullFiles(n);
      return fileCountProblem(pr, files) ?? filesProblem(files);
    },
    async () => codeProblem(files, (path, side) => github.fileText(path, side === "head" ? head : pr.base.sha)),
  ];
  for (const gate of gates) {
    const problem = await gate();
    if (problem) return { problem, pr, files };
  }
  return { problem: null, pr, files };
}

/** Why the newest Docs run for `head` rules PR `n` out, or null. */
export async function docsProblemForHead(github, head, n) {
  const run = await github.latestDocsRunForHead(head);
  return docsProblem(run, run?.status === "completed" ? await github.runJobs(run.id) : [], n);
}

/**
 * Merges each open Autopilot PR that passes every gate: the PRs whose head is `sha` when it's given, else every open
 * Autopilot PR (the scheduled sweep, which catches a gate that turned green without an event). A PR that doesn't
 * qualify yet is logged and left alone; `ok` is false only when a request failed, a merge included, so a refused merge
 * shows as a failed run.
 */
export async function automerge({ token, repo, sha, linearKey, fetchImpl = fetch, client, log = console.log, timeoutMs = 20_000 }) {
  if (!token || !repo || (sha && !/^[0-9a-f]{40}$/.test(sha))) {
    log(`::error::${!token ? "GITHUB_TOKEN is not set" : !repo ? "GITHUB_REPOSITORY is not set" : `HEAD_SHA "${sha}" is not a commit id`}.`);
    return { ok: false, merged: [] };
  }
  // Every auto-merged PR needs its review issue, so nothing merges until Linear can take one.
  if (!linearKey) {
    log("::warning::LINEAR_API_KEY is not set, so nothing merges: each merged PR needs a Docs review issue in Linear.");
    return { ok: true, merged: [] };
  }
  const github = client ?? makeClient({ token, repo, fetchImpl, timeoutMs });

  let prs;
  try {
    prs = (await github.listOpenPulls()).filter((pr) => (sha ? pr.head?.sha === sha : pr.user?.login === AUTOPILOT_LOGIN));
  } catch (err) {
    log(`::error::Could not list open PRs: ${err.message}`);
    return { ok: false, merged: [] };
  }
  if (prs.length === 0) log(sha ? `No open PR has head ${sha}.` : "No open Autopilot PRs.");

  let ok = true;
  const merged = [];
  for (const listed of prs) {
    const n = listed.number;
    const head = String(listed.head?.sha ?? "");
    try {
      const { problem, pr, files } = await mergeBlocker(github, n, head, repo);
      if (problem) {
        log(`#${n}: not merging, ${problem}.`);
        continue;
      }
      await github.squashMerge(n, head);
      merged.push(n);
      log(`#${n}: squash-merged ${head}.`);
      // A merged PR without its issue would drop out of review, so a failure here fails the run, naming the PR.
      const filed = await fileReview({ n, pr, files, linearKey, fetchImpl, timeoutMs, log });
      if (!filed.ok) ok = false;
    } catch (err) {
      ok = false;
      log(`::error::#${n}: ${err.message}`);
    }
  }
  return { ok, merged };
}

/**
 * Files the Docs review issue for merged PR `prNumber`, the same issue the auto-merge files after merging. For a
 * filing that failed, or a PR merged by hand; an issue that already exists is reused, not duplicated.
 */
export async function fileForMergedPr({ token, repo, prNumber, linearKey, fetchImpl = fetch, client, log = console.log, timeoutMs = 20_000 }) {
  const missing = !token ? "GITHUB_TOKEN" : !repo ? "GITHUB_REPOSITORY" : !linearKey ? "LINEAR_API_KEY" : null;
  if (missing || !/^[1-9]\d*$/.test(String(prNumber ?? ""))) {
    log(`::error::${missing ? `${missing} is not set` : `"${prNumber}" is not a pull request number`}.`);
    return { ok: false };
  }
  const n = Number(prNumber);
  const github = client ?? makeClient({ token, repo, fetchImpl, timeoutMs });
  let pr;
  let files;
  try {
    pr = await github.pullDetails(n);
    if (!pr) throw new Error("there is no such pull request");
    if (!pr.merged) throw new Error("it isn't merged, so there is nothing to review yet");
    files = await github.pullFiles(n);
  } catch (err) {
    log(`::error::#${n}: no review issue filed: ${err.message}`);
    return { ok: false };
  }
  return fileReview({ n, pr, files, linearKey, fetchImpl, timeoutMs, log });
}

/**
 * Files merged PR `n`'s Docs review issue, for the auto-merge and for a manual run alike. Refuses a file list shorter
 * than GitHub's count, so the issue never lists part of the PR. A failure is an error naming the PR and how to re-file.
 */
async function fileReview({ n, pr, files, linearKey, fetchImpl, timeoutMs, log }) {
  try {
    const short = fileCountProblem(pr, files);
    if (short) throw new Error(short);
    const id = await fileReviewIssue({ apiKey: linearKey, pr, files, fetchImpl, timeoutMs });
    log(`#${n}: review issue ${id}.`);
    return { ok: true, id };
  } catch (err) {
    log(`::error::#${n} has no Docs review issue: ${err.message}. Run this workflow with review_issue_for_pr=${n} to file it.`);
    return { ok: false };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const common = { token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY, linearKey: process.env.LINEAR_API_KEY };
  const { ok } = process.env.REVIEW_ISSUE_FOR_PR
    ? await fileForMergedPr({ ...common, prNumber: process.env.REVIEW_ISSUE_FOR_PR })
    : await automerge({ ...common, sha: process.env.HEAD_SHA || undefined });
  process.exitCode = ok ? 0 : 1;
}
