import { result } from "./result.mjs";
import { isDocs, sdkForSource } from "./release-sdks.mjs";

const CHECK = "release-bump";

/** Warns when a PR changes an SDK's source and docs without releasing the SDK. Never fails. */
export async function runReleaseBump({ changedFiles, versionAt }) {
  const docs = changedFiles.filter(isDocs);
  const sdks = [...new Set(changedFiles.map(sdkForSource).filter(Boolean))];
  if (!docs.length) return { skipped: "No docs pages changed." };
  if (!sdks.length) return { skipped: "No SDK source changed." };

  const warnings = [];
  try {
    for (const sdk of sdks) {
      const [base, head] = [await versionAt(sdk, "base"), await versionAt(sdk, "head")];
      if (sdk.registry === "go-tag") {
        const message = base === head
          ? `${sdk.name} source and docs changed but Version is still ${head}. Go publishes only when a maintainer pushes the tag: bump Version in ${sdk.versionFile}, then push ${sdk.tagPrefix}<new version> before or right after merging.`
          : `${sdk.name} publishes only when a maintainer pushes the tag: push ${sdk.tagPrefix}${head} before or right after merging.`;
        warnings.push({ file: docs[0], message });
      } else if (base === head) {
        warnings.push({
          file: docs[0],
          message: `${sdk.name} source and docs changed but the version is still ${head}. The docs publish on merge, while the SDK waits for a version bump under the publish protocol (AGENTS.md). Bump the version in this PR, or land the docs after the release.`,
        });
      }
    }
  } catch (err) {
    return result({ check: CHECK, status: "not_run", reasons: [`could not read SDK versions: ${err.message}`] });
  }
  return result({ check: CHECK, status: "passed", checked: sdks.length, details: { warnings } });
}
