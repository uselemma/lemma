import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma } from "./client";
import {
  integrationClientGetter,
  resetIntegrationClientErrors,
} from "./integration-client";

describe("integrationClientGetter", () => {
  beforeEach(() => {
    resetIntegrationClientErrors();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns a provided client without building one", () => {
    const lemma = new Lemma({ apiKey: "key", projectId: LEMMA_PROJECT_ID });

    expect(integrationClientGetter("vercelAI()", { lemma })()).toBe(lemma);
  });

  it("retries construction until it succeeds and logs the first failure once", () => {
    vi.stubEnv("LEMMA_API_KEY", "");
    const getLemma = integrationClientGetter("vercelAI()", {
      projectId: LEMMA_PROJECT_ID,
    });

    expect(getLemma()).toBeUndefined();
    expect(getLemma()).toBeUndefined();
    vi.stubEnv("LEMMA_API_KEY", "key");
    const lemma = getLemma();

    expect(lemma).toBeInstanceOf(Lemma);
    expect(getLemma()).toBe(lemma);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("names the missing variable for each integration once", () => {
    vi.stubEnv("LEMMA_PROJECT_ID", "");
    for (const integration of ["vercelAI()", "LemmaMastraExporter"] as const) {
      integrationClientGetter(integration, { apiKey: "key" })();
      integrationClientGetter(integration, { apiKey: "key" })();
    }

    expect(
      vi.mocked(console.error).mock.calls.map(([line]) => String(line)),
    ).toEqual([
      expect.stringContaining(
        "vercelAI() can't send traces: Missing LEMMA_PROJECT_ID. Set LEMMA_API_KEY and LEMMA_PROJECT_ID",
      ),
      expect.stringContaining(
        "LemmaMastraExporter can't send traces: Missing LEMMA_PROJECT_ID.",
      ),
    ]);
  });

  it("reports a construction failure other than a missing credential with its cause", () => {
    integrationClientGetter("LemmaMastraExporter", {
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      baseUrl: 42 as unknown as string,
    })();

    expect(vi.mocked(console.error).mock.calls[0][0]).toMatch(
      /^@uselemma\/tracing: LemmaMastraExporter can't send traces: TypeError: .+\. Set LEMMA_API_KEY and LEMMA_PROJECT_ID \(and LEMMA_BASE_URL if you use one\)/,
    );
  });
});
