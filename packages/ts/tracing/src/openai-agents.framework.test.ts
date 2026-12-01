/**
 * Drive openAIAgents() through the real OpenAI Agents SDK.
 * No network: local Model + mocked ingest.
 * Replaces the default OpenAI trace backend so CI never calls api.openai.com.
 */
import {
  Agent,
  run,
  setTraceProcessors,
  setTracingDisabled,
  Usage,
  withGenerationSpan,
  withTrace,
  type Model,
} from "@openai/agents";
import { afterEach, describe, expect, it } from "vitest";
import {
  gate,
  ingestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import { openAIAgents } from "./openai-agents";

function scriptedModel(text: string, hold?: Promise<void>): Model {
  const response = () => ({
    usage: new Usage({
      requests: 1,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    }),
    output: [
      {
        type: "message" as const,
        role: "assistant" as const,
        status: "completed" as const,
        content: [{ type: "output_text" as const, text }],
      },
    ],
  });
  return {
    name: "scripted",
    async getResponse() {
      await hold;
      // Custom models do not emit generation spans unless they open one.
      return withGenerationSpan(async () => response(), {
        data: {
          type: "generation",
          model: "scripted",
          output: [{ role: "assistant", content: text }],
        },
      });
    },
    async *getStreamedResponse() {
      await hold;
      const { usage, output } = response();
      yield {
        type: "response_done" as const,
        response: {
          id: "resp_1",
          usage: {
            requests: usage.requests,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
          },
          output,
        },
      };
    },
  };
}

describe("openAIAgents through real Agents SDK", () => {
  afterEach(() => {
    setTraceProcessors([]);
    // Restore the SDK's NODE_ENV=test default.
    setTracingDisabled(true);
  });

  it("run() sends one owned trace", async () => {
    const fetchMock = ingestFetchMock();
    const processor = openAIAgents({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    // The Agents SDK disables tracing when NODE_ENV=test (vitest).
    setTracingDisabled(false);
    setTraceProcessors([processor]);

    const agent = new Agent({
      name: "support-agent",
      instructions: "Be brief.",
      model: scriptedModel("hello from agents"),
    });

    const result = await withTrace(
      "support-agent",
      async () => run(agent, "hi"),
      {
        groupId: "thread-1",
        metadata: { userId: "user-1" },
      },
    );
    await processor.forceFlush();

    expect(String(result.finalOutput ?? "")).toContain("hello");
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

  it("each request's forceFlush sends only its own trace when runs overlap", async () => {
    const fetchMock = ingestFetchMock();
    const processor = openAIAgents({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    setTracingDisabled(false);
    setTraceProcessors([processor]);
    const slowModel = gate();

    async function callAgent(userMessage: string, hold?: Promise<void>) {
      const agent = new Agent({
        name: "support-agent",
        instructions: "Be brief.",
        model: scriptedModel(`answer to ${userMessage}`, hold),
      });
      const result = await run(agent, userMessage);
      await processor.forceFlush();
      return result.finalOutput;
    }

    const slow = callAgent("slow", slowModel.opened);
    // The slow run is still waiting on its model when the fast one flushes.
    await callAgent("fast");
    slowModel.open();
    await slow;

    const traces: { output: string; spans: { type: string; ended_at?: string }[] }[] =
      fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(
      traces.map((trace) => ({
        output: trace.output,
        spans: trace.spans.map((span) => `${span.type}:${Boolean(span.ended_at)}`),
      })),
    ).toEqual([
      { output: "answer to fast", spans: ["span:true", "generation:true"] },
      { output: "answer to slow", spans: ["span:true", "generation:true"] },
    ]);
  });

  it("forceFlush after a streamed run completes sends its trace", async () => {
    const fetchMock = ingestFetchMock();
    const processor = openAIAgents({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    setTracingDisabled(false);
    setTraceProcessors([processor]);
    const agent = new Agent({
      name: "support-agent",
      instructions: "Be brief.",
      model: scriptedModel("streamed answer"),
    });

    const result = await run(agent, "hi", { stream: true });
    await result.completed;
    await processor.forceFlush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("forceFlush after a streamed run completes sends its trace behind an earlier processor", async () => {
    const fetchMock = ingestFetchMock();
    const processor = openAIAgents({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    // Settles onTraceEnd on microtasks, as the SDK's default exporter does.
    const earlier = {
      onTraceStart: async () => {},
      onTraceEnd: async () => {
        await Promise.resolve();
      },
      onSpanStart: async () => {},
      onSpanEnd: async () => {},
      shutdown: async () => {},
      forceFlush: async () => {},
    };
    setTracingDisabled(false);
    setTraceProcessors([earlier, processor]);
    const agent = new Agent({
      name: "support-agent",
      instructions: "Be brief.",
      model: scriptedModel("streamed answer"),
    });

    const result = await run(agent, "hi", { stream: true });
    await result.completed;
    await processor.forceFlush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
