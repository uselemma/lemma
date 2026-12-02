import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf8"),
) as {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

describe("package.json", () => {
  // vercelAI() needs AI SDK v7 or v6 6.0.111+: 6.0.108-6.0.110 never call the
  // integration. The peer range flags those releases at install, and stays
  // optional so apps without `ai`, or on another major, install cleanly.
  // Ranges skip prereleases, so the v7 and v8 ones are listed: without them
  // npm fails with ERESOLVE for an app pinned to an `ai` beta.
  it("declares ai as an optional peer that excludes v6 before 6.0.111", () => {
    expect(manifest.peerDependencies?.ai).toBe(
      "<6.0.0 || >=6.0.111 || >=7.0.0-0 || >=8.0.0-0",
    );
    expect(manifest.peerDependenciesMeta?.ai?.optional).toBe(true);
  });
});
