import { afterEach, describe, expect, it, vi } from "vitest";
import { captureWarnings, LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma, type LemmaClientOptions, TraceContext } from "./client";
import { isDebugModeEnabled, isDebugVerifyEnabled } from "./debug-mode";

const BASE_URL = "https://api.example.test";
const ILLEGAL_INVOCATION =
  "Illegal invocation: function called with incorrect this reference";

/**
 * A fetch that, like the Workers runtime's, throws when it is called with any
 * receiver other than the global object.
 */
function receiverCheckingFetch(urls: string[]) {
  return function workersFetch(
    this: unknown,
    input: string | URL | Request,
  ): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError(ILLEGAL_INVOCATION);
    }
    const url = String(input);
    urls.push(url);
    return Promise.resolve(
      url.includes("/ingest-status")
        ? Response.json({ status: "ready" })
        : new Response("{}", { status: 201 }),
    );
  };
}

/**
 * Runs `run` with no `process` global, as on a runtime that has none.
 * Synchronous, so the global is back before the test runner runs again.
 */
function withoutProcessGlobal<T>(run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
  delete (globalThis as { process?: unknown }).process;
  try {
    return run();
  } finally {
    Object.defineProperty(globalThis, "process", descriptor!);
  }
}

function lemmaWith(options: LemmaClientOptions = {}) {
  return new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    baseUrl: BASE_URL,
    ...options,
  });
}

describe("Workers runtime", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends trace() and ingest() through the global fetch it finds at send time", async () => {
    const warn = captureWarnings();
    const urls: string[] = [];
    const lemma = lemmaWith();
    vi.stubGlobal("fetch", receiverCheckingFetch(urls));

    await lemma.trace("support-agent", async () => "ok");
    await lemma.ingest(new TraceContext({ name: "queued-agent" }), {
      startedAt: new Date(),
    });

    expect(urls).toEqual([
      `${BASE_URL}/traces/ingest`,
      `${BASE_URL}/traces/ingest`,
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("polls ingest status through the same global fetch", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", receiverCheckingFetch(urls));

    const result = await lemmaWith().debugSmokeTest();

    expect(result.ingestStatus).toBe("ready");
    expect(urls[1]).toContain(`${BASE_URL}/traces/ingest-status?`);
  });

  it("calls a passed-in fetch without this client as its receiver", async () => {
    const warn = captureWarnings();
    const urls: string[] = [];
    const lemma = lemmaWith({
      fetch: receiverCheckingFetch(urls),
    });

    await lemma.trace("support-agent", async () => "ok");

    expect(urls).toEqual([`${BASE_URL}/traces/ingest`]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("constructs a client and reads debug flags where there is no process global", () => {
    const { lemma, debug, verify } = withoutProcessGlobal(() => ({
      lemma: new Lemma({ apiKey: "key", projectId: LEMMA_PROJECT_ID }),
      debug: isDebugModeEnabled(),
      verify: isDebugVerifyEnabled(),
    }));

    expect(lemma).toBeInstanceOf(Lemma);
    expect(debug).toBe(false);
    expect(verify).toBe(false);
  });

  it.each([
    ["LEMMA_API_KEY", { projectId: LEMMA_PROJECT_ID }],
    ["LEMMA_PROJECT_ID", { apiKey: "key" }],
  ])("names a missing %s where there is no process global", (name, options) => {
    expect(() => withoutProcessGlobal(() => new Lemma(options))).toThrow(
      `Missing ${name}`,
    );
  });
});
