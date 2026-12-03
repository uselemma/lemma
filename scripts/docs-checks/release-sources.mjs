import { exec } from "./exec.mjs";
import { result } from "./result.mjs";
import { SDKS, SDK_PAGE_MARKERS, sdkForSource, isDocs, readVersion } from "./release-sdks.mjs";
import { parseCitations } from "./release-citations.mjs";
import { Unavailable } from "./release-client.mjs";
import { releaseCommit, mergeBase } from "./release-commit.mjs";

const CHECK = "release-sources";
const SKIP_LABEL = "release-check: skip";
const GIT_TIMEOUT_MS = 30_000;
const MAX_FOLLOWS = 3;
const STUCK_MS = 2 * 3600_000;
const MAX_LISTED = 5;
const LOCKFILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|go\.sum)$/;
const VERSION_FILES = new Set([...SDKS.map((s) => s.versionFile), "packages/ts/tracing/src/version.ts"]);
const NO_CITATION = "This PR edits an SDK page but cites no code PR. Add a line starting \"Based on\" that links the code PRs it describes.";
const AUTOPILOT_NO_CITATION = "Autopilot PRs must list their sources on a 'Based on' line.";

class NotRun extends Error {}

/**
 * Part A: fails a docs PR that cites SDK code no published release contains, and warns when a later release changed it.
 * The PR's own change is measured from `merge-base(base, head)` to `head` (pass `mergeBase` when it's already known), so
 * what main changed since the branch point isn't counted as the PR's. `main` is the current tip of main (defaults to
 * `base`), used for cited PRs and releases.
 */
export async function runReleaseSources({ pr, base, head, main = base, mergeBase: from, repoRoot, client, now = Date.now() }) {
  const git = (args) => exec("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  const gitOrNotRun = async (args) => {
    const r = await git(args);
    if (r.code !== 0) throw new NotRun(`git ${args[0]} failed: ${(r.error || r.stderr || "timed out").trim()}`);
    return r.stdout;
  };
  /** A file's text at a commit, or null when it doesn't exist there. */
  const show = async (commit, path) => {
    const r = await git(["show", `${commit}:${path}`]);
    return r.code === 0 ? r.stdout : null;
  };
  const notRun = (reasons, details = {}) => result({ check: CHECK, status: "not_run", checked: null, skipped: null, reasons, details });

  try {
    if (!from) {
      const mb = await mergeBase({ base, head, repoRoot });
      if (mb.error) throw new NotRun(mb.error);
      from = mb.commit;
    }
    // 1. Only PRs that change docs pages.
    const changed = (await gitOrNotRun(["diff", "--name-only", "--no-renames", "--end-of-options", from, head])).split("\n").filter(Boolean);
    const docs = changed.filter(isDocs);
    if (docs.length === 0) return { skipped: "no docs change", warnings: [] };

    const self = await client.pull(pr);
    if (!self) throw new NotRun(`#${pr} isn't a pull request.`);
    const { cited, ignored } = parseCitations(self.body, pr);
    // The label waives only while it's on the PR and the latest time it was added was by a person.
    const waive = async (problems, warnings) =>
      ((self.labels ?? []).includes(SKIP_LABEL) && (await client.labelAddedByHuman(pr, SKIP_LABEL)))
        ? [...warnings, ...problems, { message: `waived by the ${SKIP_LABEL} label` }] : null;

    /** The first changed docs page that names an SDK package, or null. */
    const sdkPage = async () => {
      for (const path of docs) {
        const text = await show(head, path);
        if (text !== null && SDK_PAGE_MARKERS.some((m) => text.includes(m))) return path;
      }
      return null;
    };
    const autopilot = self.author?.type === "Bot" && String(self.author?.login ?? "").startsWith("mintlify");
    /** Autopilot must cite SDK code for an SDK page: fails (or is waived), else the skip with `warnings`. */
    const uncited = async (reason, page, warnings, details) => {
      if (!page || !autopilot) return { skipped: reason, warnings, details };
      const problems = [{ file: page, message: AUTOPILOT_NO_CITATION }];
      const waived = await waive(problems, []);
      if (waived) return { skipped: reason, warnings: waived, details };
      return result({ check: CHECK, status: "failed", checked: 0, skipped: details.skipped.length, reasons: [AUTOPILOT_NO_CITATION], details: { problems, warnings: [], ...details } });
    };

    // 2. No citations: warn a person, fail Autopilot, when a changed page documents an SDK.
    if (cited.length === 0) {
      const page = await sdkPage();
      const warnings = page && !autopilot ? [{ file: page, message: NO_CITATION }] : [];
      return uncited("no code PR cited", page, warnings, { ignored, skipped: [] });
    }

    const problems = [];
    const warnings = [];
    const notRuns = [];
    const skipped = [];
    const sources = []; // { n, merge, sdk, files } per merged cited PR and SDK it touched
    let checked = 0;

    for (const n of cited) {
      // 3. Not a PR.
      const pull = await client.pull(n);
      if (!pull) { ignored.push(`#${n} (not a PR)`); continue; }
      // 4. No SDK source.
      const touched = SDKS.filter((sdk) => pull.files.some((f) => sdkForSource(f.filename) === sdk || (f.previous_filename && sdkForSource(f.previous_filename) === sdk)));
      if (touched.length === 0) { skipped.push(`#${n} (no SDK source changed)`); continue; }
      checked += 1;
      // 5. Unmerged.
      if (!pull.merged) { problems.push({ message: `#${n} isn't merged; merge it, or remove it from the Based on line.` }); continue; }
      // 6. Merge commit not on main: follow stacked PRs.
      let merge = pull.mergeCommit;
      if (!merge || !(await client.contains(merge, main))) {
        if (pull.baseRef === "main") { notRuns.push(`#${n}'s merge commit isn't on main yet; rerun after it lands`); continue; }
        const chain = [`#${n}`];
        let at = pull;
        merge = null;
        for (let i = 0; i < MAX_FOLLOWS && !merge; i++) {
          const next = await client.mergedPullForHead(at.baseRef);
          if (!next) break;
          chain.push(`#${next.number}`);
          if (next.mergeCommit && (await client.contains(next.mergeCommit, main))) merge = next.mergeCommit;
          at = next;
        }
        if (!merge) { notRuns.push(`#${n}'s merge commit isn't on main, following ${chain.join(" → ")}; merge the stack into main first.`); continue; }
      }
      for (const sdk of touched) {
        const files = pull.files.flatMap((f) => [f.filename, f.previous_filename]).filter((p) => p && p.startsWith(sdk.root));
        sources.push({ n, merge, sdk, files });
      }
    }

    // Citing only non-SDK PRs doesn't meet Autopilot's duty to cite.
    if (checked === 0) return uncited("no cited PR changed SDK source", autopilot ? await sdkPage() : null, [], { ignored, skipped });

    const releases = new Map();
    /** The release a cited SDK change must be in: this PR's merge when it bumps the version, else the published one. */
    const releaseFor = async (sdk) => {
      if (releases.has(sdk.id)) return releases.get(sdk.id);
      let release;
      const headText = await show(head, sdk.versionFile);
      const headVersion = headText === null ? null : readVersion(sdk, headText);
      const baseText = await show(from, sdk.versionFile);
      const baseVersion = baseText === null ? null : readVersion(sdk, baseText);
      // 7. Go publishes only on a tag, so its version bump isn't a release.
      if (sdk.registry !== "go-tag" && headVersion && baseVersion && headVersion !== baseVersion) {
        // The release is this PR's merge, which contains main's tip.
        release = { commit: main, version: headVersion, bumped: true };
      } else {
        // 8. The commit the published version was released from.
        const published = await client.published(sdk);
        const found = await releaseCommit({ sdk, published, base: main, repoRoot, now });
        release = found.notRun ? { notRun: found.notRun } : { ...found, version: published.version, headVersion };
      }
      releases.set(sdk.id, release);
      return release;
    };

    for (const { n, merge, sdk, files } of sources) {
      const release = await releaseFor(sdk);
      if (release.notRun) { if (!notRuns.includes(release.notRun)) notRuns.push(release.notRun); continue; }
      if (!release.bumped && !(await client.contains(merge, release.commit))) {
        const { newer } = release;
        if (newer && (await client.contains(merge, newer.commit))) {
          notRuns.push(now - newer.time > STUCK_MS
            ? `${sdk.name} ${newer.version} hasn't reached the registry after 2 hours; check the publish workflow`
            : `publish in progress for ${sdk.name} ${newer.version}; rerun`);
        } else {
          problems.push({ message: `${sdk.name} ${release.version} doesn't contain #${n}; ${releaseStep(sdk, release)} before merging these docs, or add the ${SKIP_LABEL} label with a reason.` });
        }
        continue;
      }
      // 9. Changed later.
      const later = await changedLater(gitOrNotRun, merge, release.commit, files);
      if (later.length > 0) {
        const listed = later.slice(0, MAX_LISTED).map((sha) => sha.slice(0, 7)).join(", ");
        const more = later.length > MAX_LISTED ? ` and ${later.length - MAX_LISTED} more` : "";
        warnings.push({ message: `${sdk.name} ${release.version} changed the files #${n} changed after it merged (${listed}${more}). Check the docs against ${sdk.name} ${release.version}.` });
      }
    }

    const details = { problems, warnings, ignored, skipped };
    if (notRuns.length > 0) return notRun(notRuns, details);
    if (problems.length > 0) {
      // 11. Label waiver.
      const waived = await waive(problems, warnings);
      if (waived) return result({ check: CHECK, status: "passed", checked, skipped: skipped.length, reasons: [], details: { problems: [], warnings: waived, ignored, skipped } });
      return result({ check: CHECK, status: "failed", checked, skipped: skipped.length,
        reasons: [`${problems.length} cited code PR(s) aren't in a published release`], details });
    }
    return result({ check: CHECK, status: "passed", checked, skipped: skipped.length, reasons: [], details });
  } catch (error) {
    // 10. Outages and unreadable history are not run.
    if (error instanceof Unavailable || error instanceof NotRun) return notRun([error.message]);
    if (/^Could not find the version in /.test(error?.message ?? "")) return notRun([error.message]);
    throw error;
  }
}

/** Commits in merge..release that changed `files`, ignoring ones that changed only version files or lockfiles. */
async function changedLater(gitOrNotRun, merge, release, files) {
  if (files.length === 0) return [];
  const out = await gitOrNotRun(["log", "--format=%H", "-M", "--name-status", "--end-of-options", `${merge}..${release}`, "--", ...files]);
  const commits = [];
  for (const line of out.split("\n")) {
    if (/^[0-9a-f]{40}$/.test(line)) commits.push({ sha: line, paths: [] });
    else if (line.includes("\t") && commits.length) commits.at(-1).paths.push(...line.split("\t").slice(1));
  }
  return commits.filter((c) => c.paths.some((p) => !VERSION_FILES.has(p) && !LOCKFILE.test(p))).map((c) => c.sha);
}

/** What to do so a release contains the cited change: Go needs a tag (and a Version bump when there isn't one). */
function releaseStep(sdk, release) {
  if (sdk.registry !== "go-tag") return "release a version that contains it";
  if (!release.headVersion || release.headVersion === release.version) {
    return `bump Version in ${sdk.versionFile}, then push the tag ${sdk.tagPrefix}<new version>`;
  }
  return `push the tag ${sdk.tagPrefix}${release.headVersion}`;
}
