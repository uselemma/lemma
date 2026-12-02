import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Lemma, type LemmaClientOptions } from "./client";
import { SDK_USER_AGENT } from "./version";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  name: string;
  version: string;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

const PLUGIN_USER_AGENT = "@uselemma/example-plugin/1.2.3";

function userAgentOf(call: Parameters<typeof fetch>): string | null {
  return new Headers(call[1]?.headers).get("user-agent");
}

function lemmaWith(
  fetchImpl: typeof fetch,
  options: Pick<LemmaClientOptions, "userAgent"> = {},
) {
  return new Lemma({
    apiKey: "key",
    projectId: "10000000-0000-0000-0000-000000000001",
    baseUrl: "https://api.example.test",
    fetch: fetchImpl,
    ...options,
  });
}

function ingestMock() {
  return vi.fn<typeof fetch>(async () => new Response("{}", { status: 201 }));
}

async function ingestOnce(lemma: Lemma) {
  await lemma.trace({ name: "ingest", input: "hi" }, () => "ok");
}

async function smokeTestIngestCall(
  options: Pick<LemmaClientOptions, "userAgent">,
) {
  const fetchMock = ingestMock();
  await lemmaWith(fetchMock, options).debugSmokeTest();
  return fetchMock.mock.calls.find(([url]) =>
    String(url).endsWith("/traces/ingest"),
  );
}

describe("SDK User-Agent", () => {
  it("names the package and version in package.json", () => {
    expect(SDK_USER_AGENT).toBe(`${packageJson.name}/${packageJson.version}`);
  });

  it("is sent on ingest through a caller-supplied fetch", async () => {
    const fetchMock = ingestMock();

    await ingestOnce(lemmaWith(fetchMock));

    expect(userAgentOf(fetchMock.mock.calls[0]!)).toBe(SDK_USER_AGENT);
  });

  it("is sent on smoke-test ingest", async () => {
    const ingest = await smokeTestIngestCall({});

    expect(ingest && userAgentOf(ingest)).toBe(SDK_USER_AGENT);
  });
});

describe("userAgent option", () => {
  it("replaces the SDK User-Agent on ingest", async () => {
    const fetchMock = ingestMock();

    await ingestOnce(lemmaWith(fetchMock, { userAgent: PLUGIN_USER_AGENT }));

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(userAgentOf(fetchMock.mock.calls[0]!)).toBe(PLUGIN_USER_AGENT);
  });

  it("replaces the SDK User-Agent on smoke-test ingest", async () => {
    const ingest = await smokeTestIngestCall({ userAgent: PLUGIN_USER_AGENT });

    expect(ingest && userAgentOf(ingest)).toBe(PLUGIN_USER_AGENT);
  });

  it("keeps the credentials beside it", async () => {
    const fetchMock = ingestMock();

    await ingestOnce(lemmaWith(fetchMock, { userAgent: PLUGIN_USER_AGENT }));

    const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer key");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("yields to a caller-supplied fetch that sets its own User-Agent", async () => {
    const send = ingestMock();
    const relabel: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("User-Agent", "my-app/1.0.0");
      return send(input, { ...init, headers });
    };

    await ingestOnce(lemmaWith(relabel, { userAgent: PLUGIN_USER_AGENT }));

    expect(userAgentOf(send.mock.calls[0]!)).toBe("my-app/1.0.0");
  });
});

describe("package.json ai peer dependency", () => {
  // vercelAI() needs AI SDK v7 or v6 6.0.111+: 6.0.108-6.0.110 never call the
  // integration. The peer range flags those releases at install, and stays
  // optional so apps without `ai`, or on another major, install cleanly.
  // Ranges skip prereleases, so the v7 and v8 ones are listed: without them
  // npm fails with ERESOLVE for an app pinned to an `ai` beta.
  it("declares ai as an optional peer that excludes v6 before 6.0.111", () => {
    expect(packageJson.peerDependencies?.ai).toBe(
      "<6.0.0 || >=6.0.111 || >=7.0.0-0 || >=8.0.0-0",
    );
    expect(packageJson.peerDependenciesMeta?.ai?.optional).toBe(true);
  });
});
