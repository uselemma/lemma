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

/** Finds the commit on `base` that a published SDK version was released from. */
export async function releaseCommit({ sdk, published, base, repoRoot, now = Date.now() }) {
  if (sdk.registry === "go-tag") {
    return published.commit ? { commit: published.commit } : { notRun: `${sdk.name} ${published.version} has no tag commit to check.` };
  }
  const git = (args) => exec("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  const fail = (what, r) => ({ notRun: `git ${what} failed: ${(r.error || r.stderr || "timed out").trim()}` });

  const log = await git(["log", "--first-parent", "--reverse", "--format=%H %ct", "--end-of-options", base, "--", sdk.versionFile]);
  if (log.code !== 0) return fail("log", log);

  const entries = [];
  for (const line of log.stdout.split("\n").filter(Boolean)) {
    const [sha, ct] = line.split(" ");
    const exists = await git(["cat-file", "-e", `${sha}:${sdk.versionFile}`]);
    if (exists.code !== 0) continue; // the file was deleted or renamed away in this commit
    const show = await git(["show", `${sha}:${sdk.versionFile}`]);
    if (show.code !== 0) return fail("show", show);
    let version = null, error = null;
    try { version = readVersion(sdk, show.stdout); } catch (e) { error = e.message; }
    entries.push({ sha, version, error, time: Number(ct) * 1000 });
  }

  // An unreadable version only matters from the published release on; older ones are history.
  const at = entries.findIndex((e) => e.version === published.version);
  const unreadable = entries.slice(Math.max(at, 0)).find((e) => e.error);
  if (unreadable) return { notRun: unreadable.error };
  if (at === -1) {
    return { notRun: `${sdk.name} ${published.version} is on the registry but no commit on ${base} has that version` };
  }
  const result = { commit: entries[at].sha };
  const latest = entries[entries.length - 1].version;
  if (latest !== published.version) {
    const first = entries.slice(at + 1).find((e) => e.version === latest);
    if (first) result.newer = { version: latest, commit: first.sha, time: first.time };
  }
  return result;
}
