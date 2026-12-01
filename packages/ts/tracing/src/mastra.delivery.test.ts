import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit, span } from "../mastra-test-helpers";
import { captureWarnings, LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma } from "./client";
import { resetIntegrationClientErrors } from "./integration-client";
import { LemmaMastraExporter, mastra } from "./mastra";

describe("LemmaMastraExporter when a trace can't be sent", () => {
  const root = (id: string) =>
    span({
      id,
      traceId: `trace_${id}`,
      name: "agent-run",
      type: "agent_run",
      isRootSpan: true,
      input: "hi",
      output: "hello",
    });

  beforeEach(() => {
    resetIntegrationClientErrors();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("logs a missing API key once and keeps the host process running", async () => {
    vi.stubEnv("LEMMA_API_KEY", "");
    vi.stubEnv("LEMMA_PROJECT_ID", "");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = captureWarnings();

    // A throw inside the delivery macrotask is an uncaughtException, and
    // flush() would never settle.
    await emit(new LemmaMastraExporter(), "span_ended", root("root_1"));
    const second = mastra();
    await emit(second, "span_ended", root("root_2"));
    await second.shutdown();

    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toContain(
      "LemmaMastraExporter can't send traces: Missing LEMMA_API_KEY. Set LEMMA_API_KEY and LEMMA_PROJECT_ID",
    );
    expect(warnings).not.toHaveBeenCalled();
  });

  it("names a missing project ID", async () => {
    vi.stubEnv("LEMMA_PROJECT_ID", "");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await emit(mastra({ apiKey: "key" }), "span_ended", root("root_project"));

    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toContain(
      "can't send traces: Missing LEMMA_PROJECT_ID.",
    );
  });

  it("reports a trace it fails to build as dropped", async () => {
    const warnings = captureWarnings();
    const lemma = new Lemma({ apiKey: "key", projectId: LEMMA_PROJECT_ID });
    vi.spyOn(lemma, "trace").mockImplementation(() => {
      throw new TypeError("crypto is not defined");
    });
    const exporter = mastra({ lemma });

    await emit(exporter, "span_ended", root("root_build"));

    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings.mock.calls[0][0]).toContain(
      "dropped trace trace_root_build before sending: TypeError: crypto is not defined.",
    );
  });
});
