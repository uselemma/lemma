// Re-runs the Docs workflow on open PRs that change docs, after an SDK
// release, so the release check sees the new release. Run by the Docs
// workflow's `rerun` job on main; it reads only the API, never PR code.
//
// GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/docs-checks/rerun-docs-prs.mjs

import { fileURLToPath } from "node:url";
import { isDocs } from "./release-sdks.mjs";
import { makeClient } from "./release-client.mjs";

/** GitHub refuses to rerun a workflow run created more than 30 days ago. */
const MAX_RERUN_AGE_MS = 30 * 86_400_000;

/** Re-runs the latest completed Docs run of each open docs PR; `ok` is false when any request failed. */
export async function rerunDocsPrs({ token, repo, fetchImpl = fetch, client, log = console.log, timeoutMs = 20_000, now = Date.now() }) {
  if (!token || !repo) {
    log(`::error::${!token ? "GITHUB_TOKEN" : "GITHUB_REPOSITORY"} is not set.`);
    return { ok: false };
  }
  const github = client ?? makeClient({ token, repo, fetchImpl, timeoutMs });

  let prs;
  try {
    prs = await github.listOpenPulls();
  } catch (err) {
    log(`::error::Could not list open PRs: ${err.message}`);
    return { ok: false };
  }

  let ok = true;
  for (const pr of prs) {
    const n = pr.number;
    try {
      const files = await github.pullFiles(n);
      if (!files.some((f) => isDocs(f.filename ?? "") || isDocs(f.previous_filename ?? ""))) continue;
      const sha = String(pr.head?.sha ?? "");
      if (!/^[0-9a-f]+$/.test(sha)) throw new Error(`its head SHA "${sha}" is not a commit id.`);
      const latest = await github.latestDocsRunForHead(sha);
      if (!latest) {
        log(`#${n}: no Docs run for ${sha}; skipped.`);
      } else if (latest.status === "in_progress") {
        log(`::notice::#${n}'s run is in progress; if it started before this release, rerun it by hand`);
      } else if (latest.status !== "completed") {
        log(`#${n}: Docs run ${latest.id} is ${latest.status}; skipped.`);
      } else if (now - Date.parse(latest.created_at) > MAX_RERUN_AGE_MS) {
        log(`skipped #${n}: its last Docs run is over 30 days old; push to the PR to rerun`);
      } else {
        await github.rerunWorkflowRun(latest.id);
        log(`#${n}: re-ran Docs run ${latest.id}.`);
      }
    } catch (err) {
      ok = false;
      log(`::error::#${n}: ${err.message}`);
    }
  }
  return { ok };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { ok } = await rerunDocsPrs({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY });
  process.exitCode = ok ? 0 : 1;
}
