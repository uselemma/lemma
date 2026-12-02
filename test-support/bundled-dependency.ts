import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Manifest fields a package manager installs for the package's consumers. */
const INSTALLED_DEPENDENCY_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Where a bundled dependency still reaches consumers at install or run time:
 * the manifest fields that make consumers install it, and the built files
 * that import or require it. Both lists are empty when the package bundles
 * it.
 */
export async function unbundledDependency(
  packageRoot: string,
  dependency: string,
  builtFiles: readonly string[],
): Promise<{ manifestFields: string[]; importingFiles: string[] }> {
  const manifest = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const manifestFields = INSTALLED_DEPENDENCY_FIELDS.filter((field) => {
    const entries = manifest[field];
    return (
      typeof entries === "object" && entries !== null && dependency in entries
    );
  });

  // Static imports and re-exports, side-effect imports, dynamic imports, and
  // require calls. A bundled SDK still names itself in its User-Agent and
  // log prefixes, so a bare substring match would always hit.
  const specifier = `["']${escapeRegExp(dependency)}(?:/[^"']*)?["']`;
  const loads = new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)${specifier}`,
  );
  const importingFiles: string[] = [];
  for (const file of builtFiles) {
    if (loads.test(await readFile(join(packageRoot, file), "utf8"))) {
      importingFiles.push(file);
    }
  }
  return { manifestFields, importingFiles };
}
