/**
 * Drive vercelAI() through real AI SDK generateText.
 * No network: MockLanguageModelV3 + mocked ingest.
 */
import { generateText } from "ai";
import { generateText as generateTextV6 } from "ai-v6";
import { MockLanguageModelV3 as MockLanguageModelV6 } from "ai-v6/test";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { resetIntegrationClientErrors } from "./integration-client";
import { vercelAI } from "./vercel-ai";

function mockModel(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      finishReason: "stop",
      usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
      content: [{ type: "text", text }],
      warnings: [],
    }),
  });
}

describe("vercelAI through real AI SDK", () => {
  it("generateText sends one owned trace", async () => {
    const fetchMock = ingestFetchMock();
    const lemmaTelemetry = vercelAI({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
      metadata: { threadId: "thread-1", userId: "user-1" },
    });

    const result = await generateText({
      model: mockModel("hello from vercel ai"),
      prompt: "hi",
      telemetry: {
        isEnabled: true,
        functionId: "support-agent",
        integrations: [lemmaTelemetry],
      },
    });
    await lemmaTelemetry.flush();

    expect(result.text).toBe("hello from vercel ai");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(trace).toMatchObject({
      name: "support-agent",
      thread_id: "thread-1",
      user_id: "user-1",
    });
    expect(
      trace.spans.some((span: { type: string }) => span.type === "generation"),
    ).toBe(true);
  });

  describe("when credentials are missing", () => {
    beforeEach(() => {
      resetIntegrationClientErrors();
      vi.stubEnv("LEMMA_API_KEY", "");
      vi.stubEnv("LEMMA_PROJECT_ID", "");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("logs one console error per process while AI SDK 7 runs finish", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      const texts = [];
      for (const answer of ["first", "second"]) {
        const lemmaTelemetry = vercelAI();
        const result = await generateText({
          model: mockModel(answer),
          prompt: "hi",
          telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
        });
        await lemmaTelemetry.flush();
        texts.push(result.text);
      }

      expect(texts).toEqual(["first", "second"]);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toContain(
        "vercelAI() can't send traces: Missing LEMMA_API_KEY. Set LEMMA_API_KEY and LEMMA_PROJECT_ID",
      );
    });

    it("logs one console error while an AI SDK 6 run finishes", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const lemmaTelemetry = vercelAI();

      const result = await generateTextV6({
        model: new MockLanguageModelV6({
          doGenerate: async () => ({
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: {
                total: 8,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 4, text: undefined, reasoning: undefined },
            },
            content: [{ type: "text", text: "v6 answer" }],
            warnings: [],
          }),
        }),
        prompt: "hi",
        experimental_telemetry: {
          isEnabled: true,
          functionId: "agent",
          integrations: [lemmaTelemetry],
        },
      });
      await lemmaTelemetry.flush();

      expect(result.text).toBe("v6 answer");
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toContain(
        "vercelAI() can't send traces: Missing LEMMA_API_KEY.",
      );
    });
  });
});
