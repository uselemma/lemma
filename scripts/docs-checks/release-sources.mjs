import { exec } from "./exec.mjs";
import { result } from "./result.mjs";
import { SDKS, SDK_PAGE_MARKERS, sdkForSource, isDocs, readVersion } from "./release-sdks.mjs";
import { parseCitations } from "./release-citations.mjs";
import { Unavailable } from "./release-client.mjs";
import { releaseCommit, mergeBase, isAncestor } from "./release-commit.mjs";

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
 * what main changed since the branch point isn't counted as the PR's; `changed` is that diff's paths, when already known. `main` is the current tip of main (defaults to
 * `base`), used for cited PRs and releases.
 *
 * Phases: collect the citations and resolve the cited SDK PRs, resolve each SDK's release, evaluate each cited PR against
 * it, then apply the waiver and Autopilot policy and build the result.
 */
export async function runReleaseSources({ pr, base, head, main = base, mergeBase: from, changed, repoRoot, client, now = Date.now() }) {
  const git = gitHelpers(repoRoot);
  try {
    if (!from) {
      const mb = await mergeBase({ base, head, repoRoot });
      if (mb.error) throw new NotRun(mb.error);
      from = mb.commit;
    }
    // 1. Only PRs that change docs pages.
    changed ??= (await git.orNotRun(["diff", "--name-only", "--no-renames", "--end-of-options", from, head])).split("\n").filter(Boolean);
    const docs = changed.filter(isDocs);
    if (docs.length === 0) return { skipped: "no docs change", warnings: [] };

    const self = await client.pull(pr);
    if (!self) throw new NotRun(`#${pr} isn't a pull request.`);
    const { cited, ignored } = parseCitations(self.body, pr);
    const policy = makePolicy({ pr, self, docs, head, client, git });

    // 2. No citations: warn a person, fail Autopilot, when a changed page documents an SDK.
    if (cited.length === 0) return policy.noCitation(ignored);

    const pulls = await resolveCitedPulls({ cited, ignored, client, git, main });
    // Citing only non-SDK PRs doesn't meet Autopilot's duty to cite.
    if (pulls.checked === 0) return policy.noSdkCitation(ignored, pulls.skipped);

    const releases = await resolveReleases({ sources: pulls.sources, head, from, main, repoRoot, client, git, now });
    const evaluation = await evaluateSources({ sources: pulls.sources, releases, git, now });
    return policy.finish({
      checked: pulls.checked, ignored, skipped: pulls.skipped,
      problems: [...pulls.problems, ...evaluation.problems],
      warnings: evaluation.warnings,
      notRuns: [...pulls.notRuns, ...evaluation.notRuns],
    });
  } catch (error) {
    // 10. Outages and unreadable history are not run.
    if (error instanceof Unavailable || error instanceof NotRun) return notRun([error.message]);
    if (/^Could not find the version in /.test(error?.message ?? "")) return notRun([error.message]);
    throw error;
  }
}

const notRun = (reasons, details = {}) => result({ check: CHECK, status: "not_run", checked: null, skipped: null, reasons, details });

/**
 * git in the repo: `orNotRun` returns stdout or throws NotRun; `show` returns a file's text at a commit, or null when it
 * doesn't exist there; `isAncestor` answers containment from the checkout's full history.
 */
function gitHelpers(repoRoot) {
  const git = (args) => exec("git", args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  return {
    async orNotRun(args) {
      const r = await git(args);
      if (r.code !== 0) throw new NotRun(`git ${args[0]} failed: ${(r.error || r.stderr || "timed out").trim()}`);
      return r.stdout;
    },
    async show(commit, path) {
      const r = await git(["show", `${commit}:${path}`]);
      return r.code === 0 ? r.stdout : null;
    },
    /** Whether `commit` is in `of`'s history; a commit this history doesn't have isn't. Other git failures are not run. */
    async isAncestor(commit, of) {
      try {
        return await isAncestor({ commit, of, repoRoot });
      } catch (error) {
        throw new NotRun(error.message);
      }
    },
  };
}

/**
 * Phase 1: looks up each cited PR. Returns the merged ones that changed SDK source as `sources` ({ n, merge, sdk, files }
 * per PR and SDK it touched), how many cited PRs changed SDK source (`checked`), and the problems and not-run reasons
 * found on the way. Adds non-PRs to `ignored`.
 */
async function resolveCitedPulls({ cited, ignored, client, git, main }) {
  const out = { sources: [], checked: 0, problems: [], notRuns: [], skipped: [] };
  for (const n of cited) {
    // 3. Not a PR.
    const pull = await client.pull(n);
    if (!pull) { ignored.push(`#${n} (not a PR)`); continue; }
    // 4. No SDK source.
    const touched = SDKS.filter((sdk) => pull.files.some((f) => sdkForSource(f.filename) === sdk || (f.previous_filename && sdkForSource(f.previous_filename) === sdk)));
    if (touched.length === 0) { out.skipped.push(`#${n} (no SDK source changed)`); continue; }
    out.checked += 1;
    // 5. Unmerged.
    if (!pull.merged) { out.problems.push({ message: `#${n} isn't merged; merge it, or remove it from the Based on line.` }); continue; }
    const merge = await mergeOnMain(n, pull, client, git, main);
    if (merge.notRun) { out.notRuns.push(merge.notRun); continue; }
    for (const sdk of touched) {
      const files = pull.files.flatMap((f) => [f.filename, f.previous_filename]).filter((p) => p && p.startsWith(sdk.root));
      out.sources.push({ n, merge: merge.commit, sdk, files });
    }
  }
  return out;
}

/** 6. The commit on main that brought cited PR #n in, following stacked PRs: { commit } or { notRun }. */
async function mergeOnMain(n, pull, client, git, main) {
  if (pull.mergeCommit && (await git.isAncestor(pull.mergeCommit, main))) return { commit: pull.mergeCommit };
  if (pull.baseRef === "main") return { notRun: `#${n}'s merge commit isn't on main yet; rerun after it lands` };
  const chain = [`#${n}`];
  let at = pull;
  for (let i = 0; i < MAX_FOLLOWS; i++) {
    const next = await client.mergedPullForHead(at.baseRef);
    if (!next) break;
    chain.push(`#${next.number}`);
    if (next.mergeCommit && (await git.isAncestor(next.mergeCommit, main))) return { commit: next.mergeCommit };
    at = next;
  }
  return { notRun: `#${n}'s merge commit isn't on main, following ${chain.join(" → ")}; merge the stack into main first.` };
}

/**
 * Phase 2: the release each cited SDK's change must be in, by SDK id: this PR's merge when it bumps the version, else the
 * published one ({ commit, version, newer?, headVersion }), or { notRun }.
 */
async function resolveReleases({ sources, head, from, main, repoRoot, client, git, now }) {
  const releases = new Map();
  for (const { sdk } of sources) {
    if (releases.has(sdk.id)) continue;
    const headText = await git.show(head, sdk.versionFile);
    const headVersion = headText === null ? null : readVersion(sdk, headText);
    const baseText = await git.show(from, sdk.versionFile);
    const baseVersion = baseText === null ? null : readVersion(sdk, baseText);
    // 7. Go publishes only on a tag, so its version bump isn't a release.
    if (sdk.registry !== "go-tag" && headVersion && baseVersion && headVersion !== baseVersion) {
      // The release is this PR's merge, which contains main's tip.
      releases.set(sdk.id, { commit: main, version: headVersion, bumped: true });
      continue;
    }
    // 8. The commit the published version was released from.
    const published = await client.published(sdk);
    const found = await releaseCommit({ sdk, published, base: main, repoRoot, now });
    releases.set(sdk.id, found.notRun ? { notRun: found.notRun } : { ...found, version: published.version, headVersion });
  }
  return releases;
}

/** Phase 3: checks each cited SDK change against its release; returns the problems, warnings and not-run reasons. */
async function evaluateSources({ sources, releases, git, now }) {
  const out = { problems: [], warnings: [], notRuns: [] };
  for (const { n, merge, sdk, files } of sources) {
    const release = releases.get(sdk.id);
    if (release.notRun) { if (!out.notRuns.includes(release.notRun)) out.notRuns.push(release.notRun); continue; }
    if (!release.bumped && !(await git.isAncestor(merge, release.commit))) {
      const { newer } = release;
      if (newer && (await git.isAncestor(merge, newer.commit))) {
        out.notRuns.push(now - newer.time > STUCK_MS
          ? `${sdk.name} ${newer.version} hasn't reached the registry after 2 hours; check the publish workflow`
          : `publish in progress for ${sdk.name} ${newer.version}; rerun`);
      } else {
        out.problems.push({ message: `${sdk.name} ${release.version} doesn't contain #${n}; ${releaseStep(sdk, release)} before merging these docs, or add the ${SKIP_LABEL} label with a reason.` });
      }
      continue;
    }
    // 9. Changed later.
    const later = await changedLater(git.orNotRun, merge, release.commit, files);
    if (later.length > 0) {
      const listed = later.slice(0, MAX_LISTED).map((sha) => sha.slice(0, 7)).join(", ");
      const more = later.length > MAX_LISTED ? ` and ${later.length - MAX_LISTED} more` : "";
      out.warnings.push({ message: `${sdk.name} ${release.version} changed the files #${n} changed after it merged (${listed}${more}). Check the docs against ${sdk.name} ${release.version}.` });
    }
  }
  return out;
}

/**
 * Phases 4 and 5: the waiver and Autopilot policy, and the result. The label waives only while it's on the PR and the
 * latest time it was added was by a person. Autopilot (Mintlify's app) must cite SDK code for a page naming an SDK.
 */
function makePolicy({ pr, self, docs, head, client, git }) {
  const waive = async (problems, warnings) =>
    ((self.labels ?? []).includes(SKIP_LABEL) && (await client.labelAddedByHuman(pr, SKIP_LABEL)))
      ? [...warnings, ...problems, { message: `waived by the ${SKIP_LABEL} label` }] : null;
  const autopilot = self.author?.type === "Bot" && String(self.author?.login ?? "").startsWith("mintlify");

  /** The first changed docs page that names an SDK package, or null. */
  const sdkPage = async () => {
    for (const path of docs) {
      const text = await git.show(head, path);
      if (text !== null && SDK_PAGE_MARKERS.some((m) => text.includes(m))) return path;
    }
    return null;
  };

  /** Autopilot must cite SDK code for an SDK page: fails (or is waived), else the skip with `warnings`. */
  const uncited = async (reason, page, warnings, details) => {
    if (!page || !autopilot) return { skipped: reason, warnings, details };
    const problems = [{ file: page, message: AUTOPILOT_NO_CITATION }];
    const waived = await waive(problems, []);
    if (waived) return { skipped: reason, warnings: waived, details };
    return result({ check: CHECK, status: "failed", checked: 0, skipped: details.skipped.length, reasons: [AUTOPILOT_NO_CITATION], details: { problems, warnings: [], ...details } });
  };

  return {
    /** No citations at all: a person's SDK page gets a warning, Autopilot's fails. */
    async noCitation(ignored) {
      const page = await sdkPage();
      const warnings = page && !autopilot ? [{ file: page, message: NO_CITATION }] : [];
      return uncited("no code PR cited", page, warnings, { ignored, skipped: [] });
    },
    /** Citations, but none that changed SDK source. */
    async noSdkCitation(ignored, skipped) {
      return uncited("no cited PR changed SDK source", autopilot ? await sdkPage() : null, [], { ignored, skipped });
    },
    /** The checked citations' result: not run, failed (unless waived), or passed. */
    async finish({ checked, ignored, skipped, problems, warnings, notRuns }) {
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
    },
  };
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
