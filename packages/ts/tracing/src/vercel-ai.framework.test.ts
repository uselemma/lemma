/**
 * Drive vercelAI() through real AI SDK generateText.
 * No network: MockLanguageModelV3 + mocked ingest.
 */
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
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

  it("an aborted generateText closes the model call in flight as failed", async () => {
    const fetchMock = ingestFetchMock();
    const lemmaTelemetry = vercelAI({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    const controller = new AbortController();
    // The model call never returns: it rejects only when the caller aborts.
    const stalledModel = new MockLanguageModelV3({
      doGenerate: ({ abortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          abortSignal?.addEventListener("abort", () =>
            reject(abortSignal.reason),
          );
          controller.abort(new Error("The operation was aborted"));
        }),
    });

    const failure = await generateText({
      model: stalledModel,
      prompt: "hi",
      abortSignal: controller.signal,
      telemetry: {
        isEnabled: true,
        functionId: "support-agent",
        integrations: [lemmaTelemetry],
      },
    }).catch((error: unknown) => error);
    await lemmaTelemetry.fail(failure);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(trace).toMatchObject({
      status: "ERROR",
      error: "The operation was aborted",
    });
    expect(trace.spans).toHaveLength(1);
    expect(trace.spans[0]).toMatchObject({
      type: "generation",
      status: "ERROR",
      error: "The operation was aborted",
      model: "mock-model-id",
      input: [{ role: "user", content: "hi" }],
      ended_at: trace.ended_at,
    });
    expect(trace.spans[0]).not.toHaveProperty("output");
  });
});
