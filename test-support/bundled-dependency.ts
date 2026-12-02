import { readFile, readdir, stat } from "node:fs/promises";
import { join, posix, sep } from "node:path";

/** Manifest fields a package manager installs for the package's consumers. */
const INSTALLED_DEPENDENCY_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

type DependencyField = (typeof INSTALLED_DEPENDENCY_FIELDS)[number];

type Manifest = { files?: string[] } & Partial<
  Record<DependencyField, Record<string, string>>
>;

/** Shipped files that can load a module: scripts and type declarations. */
const LOADING_FILE = /\.(?:[cm]?js|d\.[cm]?ts)$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The scripts and declarations a manifest's `files` field ships, as
 * `/`-separated paths on every platform.
 */
async function shippedLoadingFiles(
  packageRoot: string,
  files: readonly string[],
): Promise<string[]> {
  const shipped: string[] = [];
  for (const entry of files) {
    const path = join(packageRoot, entry);
    const names = (await stat(path)).isDirectory()
      ? (await readdir(path, { recursive: true })).map((name) =>
          posix.join(entry, ...name.split(sep)),
        )
      : [entry];
    shipped.push(...names.filter((name) => LOADING_FILE.test(name)));
  }
  if (shipped.length === 0) {
    throw new Error(`${packageRoot} ships no scripts or declarations`);
  }
  return shipped.sort();
}

/**
 * Where a bundled dependency still reaches consumers at install or run time:
 * the manifest fields that make consumers install it, and the shipped files
 * that import or require it. Both lists are empty when the package bundles
 * it.
 */
export async function unbundledDependency(
  packageRoot: string,
  dependency: string,
): Promise<{ manifestFields: string[]; importingFiles: string[] }> {
  const manifest = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  ) as Manifest;
  const manifestFields = INSTALLED_DEPENDENCY_FIELDS.filter(
    (field) => dependency in (manifest[field] ?? {}),
  );

  // Static imports and re-exports, side-effect imports, dynamic imports,
  // require calls, and esbuild's `__require` shim in ESM bundles. A bundled
  // SDK still names itself in its User-Agent and log prefixes, so a bare
  // substring match would always hit.
  const specifier = `["']${escapeRegExp(dependency)}(?:/[^"']*)?["']`;
  const loads = new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\b(?:__)?require\\s*\\(\\s*)${specifier}`,
  );
  const importingFiles: string[] = [];
  for (const file of await shippedLoadingFiles(
    packageRoot,
    manifest.files ?? [],
  )) {
    if (loads.test(await readFile(join(packageRoot, file), "utf8"))) {
      importingFiles.push(file);
    }
  }
  return { manifestFields, importingFiles };
}
