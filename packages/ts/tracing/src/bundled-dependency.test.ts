import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unbundledDependency } from "../../../../test-support/bundled-dependency";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** A package directory with `manifest` as its package.json and `files`. */
async function fixture(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lemma-bundled-dependency-"));
  roots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
  return root;
}

describe("unbundledDependency", () => {
  it.each([
    ["a static import", 'import { Lemma } from "@uselemma/tracing";'],
    ["a re-export of a subpath", "export * from '@uselemma/tracing/sub';"],
    ["a side-effect import", 'import "@uselemma/tracing";'],
    ["a dynamic import", 'await import("@uselemma/tracing");'],
    ["a require call", 'const t = require("@uselemma/tracing");'],
    ["esbuild's ESM require shim", 'var t = __require("@uselemma/tracing");'],
  ])("reports a shipped script with %s", async (_case, source) => {
    const root = await fixture(
      { files: ["dist"] },
      { "dist/index.mjs": source },
    );
    await expect(
      unbundledDependency(root, "@uselemma/tracing"),
    ).resolves.toEqual({
      manifestFields: [],
      importingFiles: ["dist/index.mjs"],
    });
  });

  it("reports a type import in a shipped declaration", async () => {
    const root = await fixture(
      { files: ["index.d.ts"] },
      { "index.d.ts": 'import type { Lemma } from "@uselemma/tracing";' },
    );
    await expect(
      unbundledDependency(root, "@uselemma/tracing"),
    ).resolves.toMatchObject({ importingFiles: ["index.d.ts"] });
  });

  it("ignores the package name outside an import", async () => {
    const root = await fixture(
      { files: ["dist/index.js"] },
      {
        "dist/index.js": [
          'var SDK_USER_AGENT = "@uselemma/tracing/7.15.0";',
          'console.warn("@uselemma/tracing: failed to ingest trace");',
          'var manifest = { devDependencies: { "@uselemma/tracing": "workspace:^" } };',
          'import { other } from "@uselemma/tracing-extra";',
        ].join("\n"),
      },
    );
    await expect(
      unbundledDependency(root, "@uselemma/tracing"),
    ).resolves.toEqual({ manifestFields: [], importingFiles: [] });
  });

  it("reports the install-time manifest fields, not devDependencies", async () => {
    const root = await fixture(
      {
        files: ["index.js"],
        dependencies: { "@uselemma/tracing": "^7.15.0" },
        peerDependencies: { "@uselemma/tracing": "^7.15.0" },
        devDependencies: { "@uselemma/tracing": "workspace:^" },
      },
      { "index.js": "" },
    );
    await expect(
      unbundledDependency(root, "@uselemma/tracing"),
    ).resolves.toEqual({
      manifestFields: ["dependencies", "peerDependencies"],
      importingFiles: [],
    });
  });

  it("walks shipped directories and skips files that load nothing", async () => {
    const root = await fixture(
      { files: ["runtime", "README.md"] },
      {
        "runtime/nested/flush.mjs": 'import "@uselemma/tracing";',
        "runtime/plugin.yaml": 'requires: "@uselemma/tracing"',
        "README.md": 'import { Lemma } from "@uselemma/tracing";',
      },
    );
    await expect(
      unbundledDependency(root, "@uselemma/tracing"),
    ).resolves.toEqual({
      manifestFields: [],
      importingFiles: [join("runtime", "nested", "flush.mjs")],
    });
  });

  it("fails when the manifest ships no scripts or declarations", async () => {
    const root = await fixture({ files: ["README.md"] }, { "README.md": "" });
    await expect(
      unbundledDependency(root, "@uselemma/tracing"),
    ).rejects.toThrow("ships no scripts or declarations");
  });
});
