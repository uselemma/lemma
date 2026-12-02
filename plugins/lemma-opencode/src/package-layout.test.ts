import { access, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { unbundledDependency } from "../../../test-support/bundled-dependency.js";

describe("OpenCode package layout", () => {
  it("ships self-contained plugin and setup bundles", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      name: string;
      bin: Record<string, string>;
      types: string;
      files: string[];
    };
    expect(packageJson).toMatchObject({
      name: "@uselemma/opencode",
      bin: { "lemma-opencode": "./scripts/setup.mjs" },
      types: "./runtime/lemma.d.ts",
    });
    expect(packageJson.files).toEqual(
      expect.arrayContaining([
        "runtime/lemma.mjs",
        "runtime/lemma.d.ts",
        "scripts/setup.mjs",
        "README.md",
      ]),
    );
    await Promise.all([
      access(new URL("../build.mjs", import.meta.url)),
      access(new URL("../README.md", import.meta.url)),
    ]);
  });

  it("bundles @uselemma/tracing instead of installing it", async () => {
    await expect(
      unbundledDependency(
        fileURLToPath(new URL("..", import.meta.url)),
        "@uselemma/tracing",
        ["runtime/lemma.mjs", "scripts/setup.mjs"],
      ),
    ).resolves.toEqual({ manifestFields: [], importingFiles: [] });
  });

  it("loads the self-contained ESM plugin bundle", async () => {
    const plugin = (await import(
      new URL("../runtime/lemma.mjs", import.meta.url).href
    )) as { LemmaPlugin?: unknown };

    expect(plugin.LemmaPlugin).toBeTypeOf("function");
  });
});
