/**
 * Drive LemmaMastraExporter through a real Mastra Agent.generate.
 * No network: MockLanguageModelV3 + mocked ingest.
 */
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core";
import { createTool } from "@mastra/core/tools";
import { Observability } from "@mastra/observability";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createV1ContractTracker } from "../../../../test-support/trace-contract-validator";
import {
  ingestFetchMock as baseIngestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import { LemmaMastraExporter } from "./mastra";

const v1Contract = createV1ContractTracker();
const ingestFetchMock = () =>
  v1Contract.track(baseIngestFetchMock(), "mastra.framework");

afterEach(() => {
  v1Contract.assertAll();
});

function mockModel(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 4, text: 4, reasoning: 0 },
      },
      content: [{ type: "text", text }],
      warnings: [],
    }),
  });
}

describe("LemmaMastraExporter through real Mastra", () => {
  it("agent.generate sends one owned trace", async () => {
    const fetchMock = ingestFetchMock();
    const exporter = new LemmaMastraExporter({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
      agentName: "support-agent",
    });
    const supportAgent = new Agent({
      id: "support-agent",
      name: "support-agent",
      instructions: "Be brief.",
      model: mockModel("hello from mastra"),
    });
    const mastra = new Mastra({
      agents: { supportAgent },
      observability: new Observability({
        configs: {
          default: {
            serviceName: "support-agent",
            exporters: [exporter],
          },
        },
      }),
    });

    const result = await mastra.getAgent("supportAgent").generate("hi", {
      tracingOptions: { metadata: { threadId: "thread-1", userId: "user-1" } },
    });
    await exporter.flush();

    expect(result.text).toBe("hello from mastra");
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

  it("agent.generate with a multi-step tool call conforms to v1 contract", async () => {
    const fetchMock = ingestFetchMock();
    const exporter = new LemmaMastraExporter({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
      agentName: "weather-agent",
    });

    let call = 0;
    const toolModel = new MockLanguageModelV3({
      doGenerate: async () => {
        call += 1;
        if (call === 1) {
          return {
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 6, text: 6, reasoning: 0 },
            },
            content: [
              {
                type: "tool-call",
                toolCallId: "call_mastra_weather_1",
                toolName: "weather",
                input: JSON.stringify({ city: "Paris" }),
              },
            ],
            warnings: [],
          };
        }
        return {
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 14, noCache: 14, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          content: [{ type: "text", text: "Paris is sunny." }],
          warnings: [],
        };
      },
    });

    const weatherTool = createTool({
      id: "weather",
      description: "Get city weather",
      inputSchema: z.object({ city: z.string() }),
      execute: async (input) => ({
        city: input.city,
        condition: "sunny",
      }),
    });

    const weatherAgent = new Agent({
      id: "weather-agent",
      name: "weather-agent",
      instructions: "Use weather tool.",
      model: toolModel,
      tools: { weather: weatherTool },
    });

    const mastra = new Mastra({
      agents: { weatherAgent },
      observability: new Observability({
        configs: {
          default: {
            serviceName: "weather-agent",
            exporters: [exporter],
          },
        },
      }),
    });

    const result = await mastra
      .getAgent("weatherAgent")
      .generate("Weather in Paris?", { maxSteps: 3 });
    await exporter.flush();

    expect(result.text).toBe("Paris is sunny.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(
      trace.spans.some((span: { type: string }) => span.type === "generation"),
    ).toBe(true);
    expect(
      trace.spans.some((span: { type: string }) => span.type === "tool"),
    ).toBe(true);
    const step1 = trace.spans.find(
      (span: { name: string }) => span.name === "step: 1",
    );
    expect(step1?.llm_input_messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "tool",
          tool_call_id: "call_mastra_weather_1",
          name: "weather",
        }),
      ]),
    );
  });

  it("agent.generate with parallel + failing tools recovers tool_call_ids and is_error", async () => {
    const fetchMock = ingestFetchMock();
    const exporter = new LemmaMastraExporter({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
      agentName: "multi-tool-agent",
    });

    let call = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        call += 1;
        if (call === 1) {
          return {
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: {
              inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 8, text: 8, reasoning: 0 },
            },
            content: [
              {
                type: "tool-call",
                toolCallId: "call_mastra_ok_1",
                toolName: "lookup",
                input: JSON.stringify({ key: "a" }),
              },
              {
                type: "tool-call",
                toolCallId: "call_mastra_fail_2",
                toolName: "failingTool",
                input: JSON.stringify({ key: "b" }),
              },
            ],
            warnings: [],
          };
        }
        return {
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 16, noCache: 16, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          content: [{ type: "text", text: "Handled both tools." }],
          warnings: [],
        };
      },
    });

    const lookupTool = createTool({
      id: "lookup",
      description: "Look up a key",
      inputSchema: z.object({ key: z.string() }),
      execute: async (input) => ({ value: `val:${input.key}` }),
    });
    const failingTool = createTool({
      id: "failingTool",
      description: "Always fails",
      inputSchema: z.object({ key: z.string() }),
      execute: async () => {
        throw new Error("downstream unavailable");
      },
    });

    const multiToolAgent = new Agent({
      id: "multi-tool-agent",
      name: "multi-tool-agent",
      instructions: "Call both tools.",
      model,
      tools: { lookup: lookupTool, failingTool },
    });

    const mastra = new Mastra({
      agents: { multiToolAgent },
      observability: new Observability({
        configs: {
          default: {
            serviceName: "multi-tool-agent",
            exporters: [exporter],
          },
        },
      }),
    });

    const result = await mastra
      .getAgent("multiToolAgent")
      .generate("Run lookup and failingTool", { maxSteps: 3 });
    await exporter.flush();

    expect(result.text).toBe("Handled both tools.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    const step1 = trace.spans.find(
      (span: { name: string }) => span.name === "step: 1",
    );
    const replayedTools = (step1?.llm_input_messages ?? []).filter(
      (msg: { role: string }) => msg.role === "tool",
    );
    expect(replayedTools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "tool",
          tool_call_id: "call_mastra_ok_1",
          name: "lookup",
          is_error: false,
        }),
        expect.objectContaining({
          role: "tool",
          tool_call_id: "call_mastra_fail_2",
          name: "failingTool",
          is_error: true,
        }),
      ]),
    );
  });
});
