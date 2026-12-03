// Re-runs the Docs workflow on open PRs that change docs, after an SDK
// release, so the release check sees the new release. Run by the Docs
// workflow's `rerun` job on main; it reads only the API and the default
// branch's version files, never PR code. After an npm or PyPI publish
// (GITHUB_EVENT_NAME=workflow_run) it first waits for the registries to serve
// the default branch's versions.
//
// GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/docs-checks/rerun-docs-prs.mjs

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SDKS, isDocs, readVersion } from "./release-sdks.mjs";
import { makeClient } from "./release-client.mjs";

/** GitHub refuses to rerun a workflow run created more than 30 days ago. */
const MAX_RERUN_AGE_MS = 30 * 86_400_000;
const REGISTRY_NAMES = { npm: "npm", pypi: "PyPI" };

/**
 * Waits until npm and PyPI serve each SDK's version in the default branch's checkout (`localVersion`), polling with
 * backoff from `firstDelayMs` to `maxDelayMs`. A registry's cache can serve the old version for a few minutes after a
 * publish, and a rerun before then would still see it. After `timeoutMs` it warns naming the SDK and goes on.
 */
export async function waitForRegistries({ client, localVersion, sleep = delay, clock = Date.now, log = console.log,
  firstDelayMs = 10_000, maxDelayMs = 60_000, timeoutMs = 15 * 60_000 }) {
  const deadline = clock() + timeoutMs;
  await Promise.all(SDKS.filter((sdk) => sdk.registry in REGISTRY_NAMES).map(async (sdk) => {
    const registry = REGISTRY_NAMES[sdk.registry];
    let want;
    try {
      want = localVersion(sdk);
    } catch (err) {
      log(`::warning::Not waiting for ${registry} to serve ${sdk.name}: ${err.message}`);
      return;
    }
    let served;
    for (let wait = firstDelayMs; ; wait = Math.min(wait * 2, maxDelayMs)) {
      try {
        served = (await client.published(sdk)).version;
      } catch (err) {
        served = `nothing (${err.message})`;
      }
      if (served === want) {
        log(`${registry} serves ${sdk.name} ${want}.`);
        return;
      }
      const left = deadline - clock();
      if (left <= 0) break;
      await sleep(Math.min(wait, left));
    }
    log(`::warning::${registry} still serves ${sdk.name} ${served}, not ${want} from the default branch, after ${Math.round(timeoutMs / 60_000)} minutes; rerunning anyway.`);
  }));
}

/**
 * Re-runs the latest completed Docs run of each open docs PR; `ok` is false when any request failed. With `wait`, it
 * first waits for the registries (see waitForRegistries); a Go tag needs no wait.
 */
export async function rerunDocsPrs({ token, repo, fetchImpl = fetch, client, log = console.log, timeoutMs = 20_000, now = Date.now(),
  wait = false, localVersion, sleep, clock }) {
  if (!token || !repo) {
    log(`::error::${!token ? "GITHUB_TOKEN" : "GITHUB_REPOSITORY"} is not set.`);
    return { ok: false };
  }
  const github = client ?? makeClient({ token, repo, fetchImpl, timeoutMs });
  if (wait) await waitForRegistries({ client: github, localVersion, sleep, clock, log });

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
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const { ok } = await rerunDocsPrs({
    token: process.env.GITHUB_TOKEN,
    repo: process.env.GITHUB_REPOSITORY,
    wait: process.env.GITHUB_EVENT_NAME === "workflow_run",
    localVersion: (sdk) => readVersion(sdk, readFileSync(join(root, sdk.versionFile), "utf8")),
  });
  process.exitCode = ok ? 0 : 1;
}
