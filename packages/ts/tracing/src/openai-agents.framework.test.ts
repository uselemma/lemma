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
  tool,
  Usage,
  withGenerationSpan,
  withResponseSpan,
  withTrace,
  type Model,
} from "@openai/agents";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createV1ContractTracker } from "../../../../test-support/trace-contract-validator";
import {
  gate,
  ingestFetchMock as baseIngestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import { openAIAgents } from "./openai-agents";

const v1Contract = createV1ContractTracker();
const ingestFetchMock = () =>
  v1Contract.track(baseIngestFetchMock(), "openai-agents.framework");

afterEach(() => {
  v1Contract.assertAll();
});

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

  it("recovers tool_call_id on parallel same-named tool spans through real run()", async () => {
    const fetchMock = ingestFetchMock();
    const processor = openAIAgents({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    setTracingDisabled(false);
    setTraceProcessors([processor]);

    let turn = 0;
    const toolModel: Model = {
      async getResponse() {
        turn += 1;
        return withResponseSpan(async (span) => {
          if (turn === 1) {
            const output = [
              {
                type: "function_call" as const,
                callId: "call_nyc_real",
                name: "lookup",
                arguments: '{"city":"NYC"}',
              },
              {
                type: "function_call" as const,
                callId: "call_sf_real",
                name: "lookup",
                arguments: '{"city":"SF"}',
              },
            ];
            (span.spanData as Record<string, unknown>)._response = {
              model: "gpt-4.1",
              output: [
                {
                  type: "function_call",
                  call_id: "call_nyc_real",
                  name: "lookup",
                  arguments: '{"city":"NYC"}',
                },
                {
                  type: "function_call",
                  call_id: "call_sf_real",
                  name: "lookup",
                  arguments: '{"city":"SF"}',
                },
              ],
            };
            return {
              usage: new Usage({
                requests: 1,
                inputTokens: 5,
                outputTokens: 5,
                totalTokens: 10,
              }),
              output,
            };
          }
          const finalOutput = [
            {
              type: "message" as const,
              role: "assistant" as const,
              status: "completed" as const,
              content: [
                { type: "output_text" as const, text: "NYC 22C, SF 18C" },
              ],
            },
          ];
          (span.spanData as Record<string, unknown>)._response = {
            model: "gpt-4.1",
            output: finalOutput,
          };
          return {
            usage: new Usage({
              requests: 1,
              inputTokens: 5,
              outputTokens: 5,
              totalTokens: 10,
            }),
            output: finalOutput,
          };
        });
      },
      async *getStreamedResponse() {},
    };

    const lookupTool = tool({
      name: "lookup",
      description: "Look up city weather",
      parameters: z.object({ city: z.string() }),
      execute: async ({ city }) => {
        if (city === "NYC") {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return `${city}: ok`;
      },
    });

    const agent = new Agent({
      name: "weather-agent",
      instructions: "Use lookup.",
      model: toolModel,
      tools: [lookupTool],
    });

    const result = await withTrace("weather-agent", async () =>
      run(agent, "Weather for NYC and SF"),
    );
    await processor.forceFlush();

    expect(String(result.finalOutput ?? "")).toContain("NYC");
    const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
    const toolSpans = spans.filter(
      (span: { type: string }) => span.type === "tool",
    );
    expect(toolSpans).toHaveLength(2);
    const byCity = Object.fromEntries(
      toolSpans.map((span: { input?: { city?: string }; tool_call_id?: string }) => [
        span.input?.city,
        span.tool_call_id,
      ]),
    );
    expect(byCity).toEqual({
      NYC: "call_nyc_real",
      SF: "call_sf_real",
    });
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

    const traces: {
      output: string;
      spans: { type: string; ended_at?: string }[];
    }[] = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(
      traces.map((trace) => ({
        output: trace.output,
        spans: trace.spans.map(
          (span) => `${span.type}:${Boolean(span.ended_at)}`,
        ),
      })),
    ).toEqual([
      { output: "answer to fast", spans: ["span:true", "generation:true"] },
      { output: "answer to slow", spans: ["span:true", "generation:true"] },
    ]);
  });

  // Why forceFlush() yields a macrotask: when a streamed run's
  // `result.completed` resolves, no processor has seen the trace end yet, so
  // there is nothing to latch or await at that point.
  it("agents-core ends a streamed run's trace only after result.completed resolves", async () => {
    const events: string[] = [];
    const probe = {
      onTraceStart: async () => {},
      onTraceEnd: async () => {
        events.push("onTraceEnd");
      },
      onSpanStart: async () => {},
      onSpanEnd: async () => {},
      shutdown: async () => {},
      forceFlush: async () => {},
    };
    setTracingDisabled(false);
    setTraceProcessors([probe]);
    const agent = new Agent({
      name: "support-agent",
      instructions: "Be brief.",
      model: scriptedModel("streamed answer"),
    });

    const result = await run(agent, "hi", { stream: true });
    await result.completed;
    events.push("completed");
    await new Promise((resolve) => setImmediate(resolve));

    expect(events).toEqual(["completed", "onTraceEnd"]);
  });

  // The SDK's default processor, BatchTraceProcessor, has a no-op onTraceEnd;
  // `earlier` stands in for one registered before Lemma's that settles on
  // microtasks.
  it.each([
    ["alone", false],
    ["behind an earlier processor", true],
  ])(
    "forceFlush after a streamed run completes sends its trace (%s)",
    async (_label, withEarlier) => {
      const fetchMock = ingestFetchMock();
      const processor = openAIAgents({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });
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
      setTraceProcessors(withEarlier ? [earlier, processor] : [processor]);
      const agent = new Agent({
        name: "support-agent",
        instructions: "Be brief.",
        model: scriptedModel("streamed answer"),
      });

      const result = await run(agent, "hi", { stream: true });
      await result.completed;
      await processor.forceFlush();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});
