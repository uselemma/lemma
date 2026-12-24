import { access, readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { unbundledDependency } from "../../../test-support/bundled-dependency.js";
import { versionedTraceEndpoint } from "../../../test-support/trace-endpoint.js";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("plugin trace endpoint guard", () => {
  it.each(["/v1/traces", "/collector/v1/traces", "/api/public/collector/v1/traces"])(
    "detects a hardcoded trace path in %s",
    (path) => {
      expect(path).toMatch(versionedTraceEndpoint);
    },
  );

  it("allows the SDK ingest path", () => {
    expect("/traces/ingest").not.toMatch(versionedTraceEndpoint);
  });
});

describe("Pi package layout", () => {
  it("declares an installable extension package with Pi peers", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(pluginRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      name: "@uselemma/pi",
      pi: { extensions: ["./extensions"] },
      peerDependencies: {
        "@earendil-works/pi-coding-agent": "^0.84.2",
        "@earendil-works/pi-telemetry": "^0.84.2",
      },
    });
    expect(manifest).not.toHaveProperty("private", true);
  });

  it("loads @uselemma/tracing at runtime from its dependencies", async () => {
    const { manifestFields, importingFiles } = await unbundledDependency(
      pluginRoot,
      "@uselemma/tracing",
    );
    expect(manifestFields).toEqual(["dependencies"]);
    expect(importingFiles).toEqual(["dist/index.js", "extensions/lemma.mjs"]);
  });

  it("ships no MCP, skills, investigation tools, or versioned trace endpoint", async () => {
    for (const path of ["mcp.json", "skills", ".mcp.json", "otel.json"]) {
      await expect(access(resolve(pluginRoot, path))).rejects.toThrow();
    }
    const manifest = await readFile(
      resolve(pluginRoot, "package.json"),
      "utf8",
    );
    expect(manifest).not.toContain("mcpServers");
    expect(manifest).not.toContain('"skills"');
    const sources = await readdir(resolve(pluginRoot, "src"));
    const contents = await Promise.all(
      sources
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
        .map((name) => readFile(resolve(pluginRoot, "src", name), "utf8")),
    );
    expect(contents.join("\n")).not.toMatch(versionedTraceEndpoint);
    expect(contents.join("\n")).not.toContain("diagnostics-otel");
    expect(contents.join("\n")).not.toContain("investigation CLI");
  });
});
