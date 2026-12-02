import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import packageJson from "../package.json" with { type: "json" };
import { SETUP_COMMAND } from "./context.js";

const repositoryRoot = new URL("../../../../", import.meta.url);

// npm publishes package.json's version; these files tell users which exact
// version to run, so a bump that misses one sends them to the old release.
const PINNED_FILES = [
  "packages/ts/setup/README.md",
  "skills/lemma-setup/SKILL.md",
  "docs/reference/setup-command.mdx",
];

describe("pinned setup command", () => {
  it.each(PINNED_FILES)("%s pins the package version", async (path) => {
    const text = await readFile(new URL(path, repositoryRoot), "utf8");
    const pins = [...text.matchAll(/@uselemma\/setup@([^\s`'"]+)/g)].map(
      (match) => match[1],
    );
    expect(pins.length).toBeGreaterThan(0);
    expect(new Set(pins)).toEqual(new Set([packageJson.version]));
    expect(text).toContain(`${SETUP_COMMAND} `);
  });
});
