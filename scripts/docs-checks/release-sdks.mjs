/** The published SDKs the release check covers. */
export const SDKS = [
  { id: "ts", name: "@uselemma/tracing", root: "packages/ts/tracing/", versionFile: "packages/ts/tracing/package.json", registry: "npm", packageName: "@uselemma/tracing" },
  { id: "py", name: "uselemma-tracing", root: "packages/py/tracing/", versionFile: "packages/py/tracing/pyproject.toml", registry: "pypi", packageName: "uselemma-tracing" },
  { id: "go", name: "github.com/uselemma/lemma/packages/go/tracing", root: "packages/go/tracing/", versionFile: "packages/go/tracing/version.go", registry: "go-tag", packageName: "github.com/uselemma/lemma/packages/go/tracing", tagPrefix: "packages/go/tracing/v" },
];

/** Strings that mark a docs page as documenting one of the SDKs. */
export const SDK_PAGE_MARKERS = ["@uselemma/tracing", "uselemma-tracing", "uselemma_tracing", "packages/go/tracing"];

const TEST_DIR = /(^|\/)(__tests__|tests|testdata|examples)\//;
const TEST_FILE = /(\.test\.|\.spec\.|_test\.go$|\/test_[^/]*$|(^|\/)test-[^/]*$)/;

/** The SDK whose shipped source this repo-relative path is, or null. */
export function sdkForSource(path) {
  const sdk = SDKS.find((s) => path.startsWith(s.root));
  if (!sdk || path === sdk.versionFile) return null;
  const rel = path.slice(sdk.root.length);
  if (TEST_DIR.test(rel) || TEST_FILE.test(rel)) return null;
  if (sdk.id === "ts") return /^src\/.*\.(ts|tsx|js|mjs)$/.test(rel) && rel !== "src/version.ts" ? sdk : null;
  if (sdk.id === "py") return /^src\/.*\.py$/.test(rel) ? sdk : null;
  return rel.endsWith(".go") ? sdk : null;
}

/** True for a docs page, not the generated agent rules under docs/.mintlify/. */
export function isDocs(path) {
  return path.startsWith("docs/") && !path.startsWith("docs/.mintlify/");
}

/** Reads the SDK's version from its version file's text; throws naming the file when not found. */
export function readVersion(sdk, text) {
  let version;
  if (sdk.registry === "npm") {
    try { version = JSON.parse(text).version; } catch { /* fall through */ }
  } else if (sdk.registry === "pypi") {
    version = /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1];
  } else {
    version = /const Version = "([^"]+)"/.exec(text)?.[1];
  }
  if (typeof version !== "string" || !version) throw new Error(`Could not find the version in ${sdk.versionFile}.`);
  return version;
}
