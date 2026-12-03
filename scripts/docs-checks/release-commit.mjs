import { exec } from "./exec.mjs";
import { readVersion } from "./release-sdks.mjs";

const GIT_TIMEOUT_MS = 30_000;

/** The commit a PR branched from (`git merge-base base head`): { commit } or { error }. */
export async function mergeBase({ base, head, repoRoot, run = exec }) {
  try {
    const r = await run("git", ["merge-base", "--end-of-options", base, head], { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
    const commit = r.code === 0 ? r.stdout.trim() : "";
    if (commit) return { commit };
    return { error: `git merge-base failed: ${(r.error || r.stderr || (r.code === 0 ? "no common commit" : "timed out")).trim()}` };
  } catch (error) {
    return { error: `git merge-base failed: ${error?.message ?? error}` };
  }
}

/**
 * Finds the commit on `base` that a published SDK version was released from: the oldest commit of the newest run of
 * commits whose version file has that version. Reads from the newest version-file commit back and stops at the end of
 * that run; `newer` is the oldest commit at the latest version, when that isn't the published one.
 */
export async function releaseCommit({ sdk, published, base, repoRoot, now = Date.now(), run = exec }) {
  if (sdk.registry === "go-tag") {
    return published.commit ? { commit: published.commit } : { notRun: `${sdk.name} ${published.version} has no tag commit to check.` };
  }
  const git = (args) => run("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  const fail = (what, r) => ({ notRun: `git ${what} failed: ${(r.error || r.stderr || "timed out").trim()}` });

  const log = await git(["log", "--first-parent", "--format=%H %ct", "--end-of-options", base, "--", sdk.versionFile]);
  if (log.code !== 0) return fail("log", log);

  let latest, newer, found;
  for (const line of log.stdout.split("\n").filter(Boolean)) {
    const [sha, ct] = line.split(" ");
    const exists = await git(["cat-file", "-e", `${sha}:${sdk.versionFile}`]);
    if (exists.code !== 0) continue; // the file was deleted or renamed away in this commit
    const show = await git(["show", `${sha}:${sdk.versionFile}`]);
    if (show.code !== 0) return fail("show", show);
    let version = null, error = null;
    try { version = readVersion(sdk, show.stdout); } catch (e) { error = e.message; }
    if (found) {
      // A different or unreadable version ends the run; what's older is history.
      if (error || version !== published.version) break;
      found = sha;
      continue;
    }
    // An unreadable version from the published release on can't be skipped.
    if (error) return { notRun: error };
    latest ??= version;
    if (version === published.version) found = sha;
    else if (version === latest) newer = { version, commit: sha, time: Number(ct) * 1000 };
  }

  if (!found) {
    return { notRun: `${sdk.name} ${published.version} is on the registry but no commit on ${base} has that version` };
  }
  return newer ? { commit: found, newer } : { commit: found };
}
