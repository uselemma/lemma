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

  it("gives credential advice only for a missing credential", () => {
    integrationClientGetter("LemmaMastraExporter", {
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      baseUrl: 42 as unknown as string,
    })();

    const line = vi.mocked(console.error).mock.calls[0][0];
    expect(line).toMatch(
      /^@uselemma\/tracing: LemmaMastraExporter can't send traces: TypeError: .+\. It drops traces until this is fixed; this error is logged once per process\.$/,
    );
    expect(line).not.toContain("Set LEMMA_API_KEY");
  });
});
