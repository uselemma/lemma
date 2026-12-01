/**
 * Drive vercelAI() through real AI SDK generateText.
 * No network: MockLanguageModelV3 + mocked ingest.
 */
import { generateText, stepCountIs, tool } from "ai";
import {
  generateText as generateTextV6,
  stepCountIs as stepCountIsV6,
  tool as toolV6,
} from "ai-v6";
import { MockLanguageModelV3 as MockLanguageModelV6 } from "ai-v6/test";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { resetIntegrationClientErrors } from "./integration-client";
import { vercelAI } from "./vercel-ai";

type GenerateResult = Awaited<
  ReturnType<NonNullable<MockLanguageModelV3["doGenerate"]>>
>;

function generateResult(
  content: GenerateResult["content"],
  finishReason: "stop" | "tool-calls",
  usage: { input: number; output: number },
): GenerateResult {
  return {
    finishReason: { unified: finishReason, raw: undefined },
    usage: {
      inputTokens: {
        total: usage.input,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: usage.output,
        text: undefined,
        reasoning: undefined,
      },
    },
    content,
    warnings: [],
  };
}

/** Returns `results` in order, one per model call. */
function scripted(results: GenerateResult[]) {
  return async () => {
    const next = results.shift();
    if (!next) throw new Error("scripted model ran out of results");
    return next;
  };
}

function textResult(text: string) {
  return generateResult([{ type: "text", text }], "stop", {
    input: 8,
    output: 4,
  });
}

function mockModel(text: string) {
  return new MockLanguageModelV3({ doGenerate: scripted([textResult(text)]) });
}

function mockModelV6(text: string) {
  return new MockLanguageModelV6({ doGenerate: scripted([textResult(text)]) });
}

/** A tool-call step, then a text step, each with its own usage. */
function twoStepResults() {
  return [
    generateResult(
      [
        {
          type: "tool-call",
          toolCallId: "tc1",
          toolName: "lookup",
          input: JSON.stringify({ q: "order" }),
        },
      ],
      "tool-calls",
      { input: 100, output: 10 },
    ),
    generateResult([{ type: "text", text: "It ships Friday." }], "stop", {
      input: 200,
      output: 20,
    }),
  ];
}

const lookupTool = {
  inputSchema: z.object({ q: z.string() }),
  execute: async () => ({ status: "shipped" }),
};

type StepUsage = { inputTokens?: number; outputTokens?: number };

/** One generation per step, each with that step's usage, summing to the total. */
function expectOneGenerationPerStep(
  fetchMock: ReturnType<typeof ingestFetchMock>,
  result: { steps: Array<{ usage: StepUsage }>; totalUsage: StepUsage },
) {
  const generations: Array<{ usage?: Record<string, number> }> = jsonBody(
    fetchMock.mock.calls[0],
  ).trace.spans.filter((span: { type: string }) => span.type === "generation");
  const tokens = (key: string) => generations.map((span) => span.usage?.[key]);
  const sum = (values: Array<number | undefined>) =>
    values.reduce<number>((total, value) => total + (value ?? 0), 0);

  expect(result.steps).toHaveLength(2);
  expect(tokens("input_tokens")).toEqual(
    result.steps.map((step) => step.usage.inputTokens),
  );
  expect(tokens("output_tokens")).toEqual(
    result.steps.map((step) => step.usage.outputTokens),
  );
  expect(sum(tokens("input_tokens"))).toBe(result.totalUsage.inputTokens);
  expect(sum(tokens("output_tokens"))).toBe(result.totalUsage.outputTokens);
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

  it("records one generation per AI SDK 7 step with usage counted once", async () => {
    const fetchMock = ingestFetchMock();
    const lemmaTelemetry = vercelAI({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });

    const result = await generateText({
      model: new MockLanguageModelV3({
        doGenerate: scripted(twoStepResults()),
      }),
      prompt: "where is my order?",
      tools: { lookup: tool(lookupTool) },
      stopWhen: stepCountIs(2),
      telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
    });
    await lemmaTelemetry.flush();

    expectOneGenerationPerStep(fetchMock, result);
  });

  it("records one generation per AI SDK 6 step with usage counted once", async () => {
    const fetchMock = ingestFetchMock();
    const lemmaTelemetry = vercelAI({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });

    const result = await generateTextV6({
      model: new MockLanguageModelV6({
        doGenerate: scripted(twoStepResults()),
      }),
      prompt: "where is my order?",
      tools: { lookup: toolV6(lookupTool) },
      stopWhen: stepCountIsV6(2),
      experimental_telemetry: {
        isEnabled: true,
        functionId: "agent",
        integrations: [lemmaTelemetry],
      },
    });
    await lemmaTelemetry.flush();

    expectOneGenerationPerStep(fetchMock, result);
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
        model: mockModelV6("v6 answer"),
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
