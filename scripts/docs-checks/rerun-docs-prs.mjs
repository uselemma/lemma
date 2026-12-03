// Re-runs the Docs workflow on open PRs that change docs, after an SDK
// release, so the release check sees the new release. Run by the Docs
// workflow's `rerun` job on main; it reads only the API, never PR code.
//
// GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/docs-checks/rerun-docs-prs.mjs

import { fileURLToPath } from "node:url";
import { isDocs } from "./release-sdks.mjs";

const GITHUB = "https://api.github.com";
/** GitHub refuses to rerun a workflow run created more than 30 days ago. */
const MAX_RERUN_AGE_MS = 30 * 86_400_000;

/** Re-runs the latest completed Docs run of each open docs PR; `ok` is false when any request failed. */
export async function rerunDocsPrs({ token, repo, fetchImpl = fetch, log = console.log, timeoutMs = 20_000, now = Date.now() }) {
  if (!token || !repo) {
    log(`::error::${!token ? "GITHUB_TOKEN" : "GITHUB_REPOSITORY"} is not set.`);
    return { ok: false };
  }
  const base = `${GITHUB}/repos/${repo}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };

  /** Sends a request; throws naming the URL on a network error or a non-2xx answer. */
  async function send(url, method = "GET") {
    let res;
    try {
      res = await fetchImpl(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new Error(`Could not reach GitHub for ${url}: ${err.message}`);
    }
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${method} ${url}.`);
    return res;
  }

  /** GETs every page of a list, following Link rel="next". */
  async function list(url) {
    const items = [];
    for (let next = url; next; ) {
      const res = await send(next);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error(`${next} did not return a list.`);
      items.push(...data);
      next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
    }
    return items;
  }

  let prs;
  try {
    prs = await list(`${base}/pulls?state=open&per_page=100`);
  } catch (err) {
    log(`::error::Could not list open PRs: ${err.message}`);
    return { ok: false };
  }

  let ok = true;
  for (const pr of prs) {
    const n = pr.number;
    try {
      const files = await list(`${base}/pulls/${n}/files?per_page=100`);
      if (!files.some((f) => isDocs(f.filename ?? "") || isDocs(f.previous_filename ?? ""))) continue;
      const sha = String(pr.head?.sha ?? "");
      if (!/^[0-9a-f]+$/.test(sha)) throw new Error(`its head SHA "${sha}" is not a commit id.`);
      const res = await send(`${base}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${sha}&per_page=1`);
      const latest = (await res.json())?.workflow_runs?.[0];
      if (!latest) {
        log(`#${n}: no Docs run for ${sha}; skipped.`);
      } else if (latest.status === "in_progress") {
        log(`::notice::#${n}'s run is in progress; if it started before this release, rerun it by hand`);
      } else if (latest.status !== "completed") {
        log(`#${n}: Docs run ${latest.id} is ${latest.status}; skipped.`);
      } else if (now - Date.parse(latest.created_at) > MAX_RERUN_AGE_MS) {
        log(`skipped #${n}: its last Docs run is over 30 days old; push to the PR to rerun`);
      } else {
        await send(`${base}/actions/runs/${latest.id}/rerun`, "POST");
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
