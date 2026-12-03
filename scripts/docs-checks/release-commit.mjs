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
 * Whether `commit` is in `of`'s history (`git merge-base --is-ancestor`). A `commit` this history doesn't have, such as
 * a stacked PR's merge commit that never reached main, isn't in it. Any other failure, an unknown `of` included, throws.
 */
export async function isAncestor({ commit, of, repoRoot, run = exec }) {
  const git = (args) => run("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  const r = await git(["merge-base", "--is-ancestor", "--end-of-options", commit, of]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  if (r.code !== null && (await git(["cat-file", "-e", "--end-of-options", `${commit}^{commit}`])).code !== 0
    && (await git(["cat-file", "-e", "--end-of-options", `${of}^{commit}`])).code === 0) return false;
  throw new Error(`git merge-base --is-ancestor failed: ${(r.error || r.stderr || "timed out").trim()}`);
}

const gitFailed = (what, r) => ({ notRun: `git ${what} failed: ${(r.error || r.stderr || "timed out").trim()}` });

/** Reads `<commit>:<path>` objects in one `git cat-file --batch`: { blobs } (null where the file is absent) or { notRun }. */
async function readAll(git, objects) {
  if (objects.length === 0) return { blobs: [] };
  const r = await git(["cat-file", "--batch"], objects.join("\n") + "\n");
  if (r.code !== 0) return gitFailed("cat-file", r);
  // Each answer is "<name> missing\n", or "<sha> <type> <size>\n" then <size> bytes and "\n".
  const out = Buffer.from(r.stdout, "utf8");
  const blobs = [];
  let at = 0;
  for (const name of objects) {
    const end = out.indexOf(10, at);
    if (end === -1) return { notRun: `git cat-file ended before ${name}` };
    const header = out.toString("utf8", at, end);
    at = end + 1;
    if (header === `${name} missing`) { blobs.push(null); continue; }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) return { notRun: `git cat-file answered "${header}" for ${name}` };
    const size = Number(m[2]);
    if (at + size > out.length) return { notRun: `git cat-file ended inside ${name}` };
    // A tree or submodule where the file should be counts as no file, as `git show` failing did.
    blobs.push(m[1] === "blob" ? out.toString("utf8", at, at + size) : null);
    at += size + 1;
  }
  return { blobs };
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
  const git = (args, input) => run("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS, input });

  const log = await git(["log", "--first-parent", "--format=%H %ct", "--end-of-options", base, "--", sdk.versionFile]);
  if (log.code !== 0) return gitFailed("log", log);

  const commits = log.stdout.split("\n").filter(Boolean).map((line) => {
    const [sha, ct] = line.split(" ");
    return { sha, time: Number(ct) * 1000 };
  });
  const texts = await readAll(git, commits.map((c) => `${c.sha}:${sdk.versionFile}`));
  if (texts.notRun) return texts;

  let latest, newer, found;
  for (const [i, { sha, time }] of commits.entries()) {
    const text = texts.blobs[i];
    if (text === null) continue; // the file was deleted or renamed away in this commit
    let version = null, error = null;
    try { version = readVersion(sdk, text); } catch (e) { error = e.message; }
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
    else if (version === latest) newer = { version, commit: sha, time };
  }

  if (!found) {
    return { notRun: `${sdk.name} ${published.version} is on the registry but no commit on ${base} has that version` };
  }
  return newer ? { commit: found, newer } : { commit: found };
}
