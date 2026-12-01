/** Fixtures for driving vercelAI() through the real AI SDK in tests. */
import { MockLanguageModelV3 as MockLanguageModelV6 } from "ai-v6/test";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { Lemma } from "./src/client";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "./test-helpers";

export type GenerateResult = Awaited<
  ReturnType<NonNullable<MockLanguageModelV3["doGenerate"]>>
>;

export function generateResult(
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
export function scripted(results: GenerateResult[]) {
  return async () => {
    const next = results.shift();
    if (!next) throw new Error("scripted model ran out of results");
    return next;
  };
}

export function textResult(text: string) {
  return generateResult([{ type: "text", text }], "stop", {
    input: 8,
    output: 4,
  });
}

export function mockModel(text: string) {
  return new MockLanguageModelV3({ doGenerate: scripted([textResult(text)]) });
}

export function mockModelV6(text: string) {
  return new MockLanguageModelV6({ doGenerate: scripted([textResult(text)]) });
}

/** A tool-call step, then a text step, each with its own usage. */
export function twoStepResults() {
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

export const lookupTool = {
  inputSchema: z.object({ q: z.string() }),
  execute: async () => ({ status: "shipped" }),
};

export function clientWith(fetchMock: ReturnType<typeof ingestFetchMock>) {
  return new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
  });
}

export function sentTraces(fetchMock: ReturnType<typeof ingestFetchMock>) {
  return fetchMock.mock.calls.map((call) => jsonBody(call).trace);
}
