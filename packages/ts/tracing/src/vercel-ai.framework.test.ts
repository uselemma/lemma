/**
 * Drive vercelAI() through real AI SDK 7 and 6 generateText / streamText.
 * No network: MockLanguageModelV3 + mocked ingest.
 */
import { generateText, stepCountIs, streamText, tool } from "ai";
import {
  generateText as generateTextV6,
  stepCountIs as stepCountIsV6,
  streamText as streamTextV6,
  tool as toolV6,
} from "ai-v6";
import {
  MockLanguageModelV3 as MockLanguageModelV6,
  simulateReadableStream as simulateReadableStreamV6,
} from "ai-v6/test";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma } from "./client";
import { resetIntegrationClientErrors } from "./integration-client";
import { CANCELLED_METADATA_KEY, vercelAI } from "./vercel-ai";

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

function clientWith(fetchMock: ReturnType<typeof ingestFetchMock>) {
  return new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
  });
}

function sentTraces(fetchMock: ReturnType<typeof ingestFetchMock>) {
  return fetchMock.mock.calls.map((call) => jsonBody(call).trace);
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

  describe("a stream that fails mid-way", () => {
    const failedStep = [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: "partial " },
      { type: "error" as const, error: new Error("upstream reset") },
      { type: "text-end" as const, id: "t1" },
    ];
    const providerFinish = {
      type: "finish" as const,
      finishReason: { unified: "error" as const, raw: undefined },
      usage: {
        inputTokens: {
          total: 1,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 1, text: undefined, reasoning: undefined },
      },
    };
    const failure = {
      status: "ERROR",
      error: 'Model call ended with finishReason "error"',
      output: "partial ",
    };

    function integrationFor(fetchMock: ReturnType<typeof ingestFetchMock>) {
      return vercelAI({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });
    }

    async function streamV7(
      chunks: unknown[],
      lemmaTelemetry: ReturnType<typeof vercelAI>,
    ) {
      const result = streamText({
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({ chunks: chunks as never[] }),
          }),
        }),
        prompt: "q",
        onError: () => {},
        telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
      });
      for await (const _part of result.fullStream) {
        // Drain the stream like a route handler does.
      }
      return result.text;
    }

    function expectFailedWithPartialOutput(
      fetchMock: ReturnType<typeof ingestFetchMock>,
    ) {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const trace = jsonBody(fetchMock.mock.calls[0]).trace;
      expect(trace).toMatchObject(failure);
      expect(trace.spans).toHaveLength(1);
      expect(trace.spans[0]).toMatchObject({ type: "generation", ...failure });
    }

    it("is sent as failed with its partial output on AI SDK 7", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = integrationFor(fetchMock);

      await streamV7([...failedStep, providerFinish], lemmaTelemetry);
      await lemmaTelemetry.flush();

      expectFailedWithPartialOutput(fetchMock);
    });

    it("is sent as failed when the provider sends no finish after the error", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = integrationFor(fetchMock);

      await streamV7(failedStep, lemmaTelemetry);
      await lemmaTelemetry.flush();

      expectFailedWithPartialOutput(fetchMock);
    });

    it("is sent as failed with its partial output on AI SDK 6", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = integrationFor(fetchMock);

      const result = streamTextV6({
        model: new MockLanguageModelV6({
          doStream: async () => ({
            stream: simulateReadableStreamV6({
              chunks: [...failedStep, providerFinish] as never[],
            }),
          }),
        }),
        prompt: "q",
        onError: () => {},
        experimental_telemetry: {
          isEnabled: true,
          functionId: "agent",
          integrations: [lemmaTelemetry],
        },
      });
      for await (const _part of result.fullStream) {
        // Drain the stream like a route handler does.
      }
      await lemmaTelemetry.flush();

      expectFailedWithPartialOutput(fetchMock);
    });

    it("fails a trace handle passed to vercelAI({ trace })", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });
      const lemmaTelemetry = vercelAI({ trace: lemma.trace("agent") });

      await streamV7([...failedStep, providerFinish], lemmaTelemetry);
      await lemmaTelemetry.flush();

      expectFailedWithPartialOutput(fetchMock);
    });

    it("fails the root of a callback-form lemma.trace()", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await lemma.trace("agent", (trace) =>
        streamV7([...failedStep, providerFinish], vercelAI({ trace })),
      );

      expectFailedWithPartialOutput(fetchMock);
    });
  });

  describe("a run the caller stops or that fails", () => {
    const slowChunks = [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      ...["a", "b", "c", "d", "e"].map((delta) => ({
        type: "text-delta" as const,
        id: "t1",
        delta,
      })),
      { type: "text-end" as const, id: "t1" },
    ];

    /** Reads the stream and aborts once the first text arrives. */
    async function drainUntilFirstText(
      fullStream: AsyncIterable<{ type: string }>,
      controller: AbortController,
    ) {
      const parts: string[] = [];
      for await (const part of fullStream) {
        parts.push(part.type);
        if (part.type === "text-delta") controller.abort();
      }
      return parts;
    }

    function expectCancelled(trace: Record<string, unknown>) {
      expect(trace.status ?? undefined).toBeUndefined();
      expect(trace.error ?? undefined).toBeUndefined();
      expect(trace.metadata).toMatchObject({ [CANCELLED_METADATA_KEY]: true });
      expect(trace.spans).not.toHaveLength(0);
      for (const span of trace.spans as Array<Record<string, unknown>>) {
        expect(span.ended_at).toBeDefined();
        expect(Date.parse(String(span.ended_at))).toBeLessThanOrEqual(
          Date.parse(String(trace.ended_at)),
        );
        expect(span.status ?? undefined).toBeUndefined();
      }
    }

    it("sends an AI SDK 7 stream the caller stops as cancelled, apart from the next run", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = clientWith(fetchMock);
      const lemmaTelemetry = vercelAI({ lemma });
      const controller = new AbortController();

      const stopped = streamText({
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: slowChunks,
              chunkDelayInMs: 5,
            }),
          }),
        }),
        prompt: "long answer please",
        abortSignal: controller.signal,
        telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
      });
      const parts = await drainUntilFirstText(stopped.fullStream, controller);
      await generateText({
        model: mockModel("next answer"),
        prompt: "next question",
        telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
      });
      await lemmaTelemetry.flush();

      expect(parts.at(-1)).toBe("abort");
      const [cancelled, next] = sentTraces(fetchMock);
      expect(cancelled.input).toBe("long answer please");
      expectCancelled(cancelled);
      expect(next).toMatchObject({
        input: "next question",
        output: "next answer",
      });
      expect(next.metadata).not.toHaveProperty(CANCELLED_METADATA_KEY);
      expect(lemma.traces.size).toBe(0);
    });

    it("sends an AI SDK 6 stream the caller stops as cancelled", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = clientWith(fetchMock);
      const lemmaTelemetry = vercelAI({ lemma });
      const controller = new AbortController();

      const stopped = streamTextV6({
        model: new MockLanguageModelV6({
          doStream: async () => ({
            stream: simulateReadableStreamV6({
              chunks: slowChunks as never[],
              chunkDelayInMs: 5,
            }),
          }),
        }),
        prompt: "long answer please",
        abortSignal: controller.signal,
        experimental_telemetry: {
          isEnabled: true,
          functionId: "agent",
          integrations: [lemmaTelemetry],
        },
      });
      const parts = await drainUntilFirstText(stopped.fullStream, controller);
      await lemmaTelemetry.flush();

      expect(parts.at(-1)).toBe("abort");
      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expectCancelled(traces[0]);
      expect(lemma.traces.size).toBe(0);
    });

    it("sends an aborted AI SDK 7 generateText as cancelled", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
      const controller = new AbortController();
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          controller.abort();
          throw new DOMException("This operation was aborted", "AbortError");
        },
      });

      await expect(
        generateText({
          model,
          prompt: "q",
          abortSignal: controller.signal,
          maxRetries: 0,
          telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
        }),
      ).rejects.toThrow();
      await lemmaTelemetry.flush();

      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expectCancelled(traces[0]);
    });

    it("drops a stopped AI SDK 6 run's late tool end and keeps the next run apart", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = clientWith(fetchMock);
      const lemmaTelemetry = vercelAI({ lemma });
      const controller = new AbortController();
      let finishTool: (() => void) | undefined;
      const toolDone = new Promise<void>((resolve) => {
        finishTool = resolve;
      });

      const stopped = streamTextV6({
        model: new MockLanguageModelV6({
          doStream: async () => ({
            stream: simulateReadableStreamV6({
              chunks: [
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "tc1",
                  toolName: "lookup",
                  input: JSON.stringify({ q: "order" }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: undefined },
                  usage: {
                    inputTokens: { total: 1 },
                    outputTokens: { total: 1 },
                  },
                },
              ] as never[],
            }),
          }),
        }),
        prompt: "stop during the tool",
        abortSignal: controller.signal,
        tools: {
          lookup: toolV6({
            inputSchema: z.object({ q: z.string() }),
            execute: async () => {
              controller.abort();
              await new Promise((resolve) => setTimeout(resolve, 10));
              finishTool?.();
              return { status: "shipped" };
            },
          }),
        },
        experimental_telemetry: {
          isEnabled: true,
          functionId: "agent",
          integrations: [lemmaTelemetry],
        },
      });
      for await (const _part of stopped.fullStream) {
        // Drain the stream like a route handler does.
      }
      await toolDone;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await lemmaTelemetry.flush();
      await generateTextV6({
        model: mockModelV6("next answer"),
        prompt: "next question",
        experimental_telemetry: {
          isEnabled: true,
          functionId: "next-agent",
          integrations: [lemmaTelemetry],
        },
      });
      await lemmaTelemetry.flush();

      const [cancelled, next] = sentTraces(fetchMock);
      expect(cancelled.input).toBe("stop during the tool");
      expectCancelled(cancelled);
      expect(next).toMatchObject({
        name: "next-agent",
        input: "next question",
        output: "next answer",
      });
      expect(next.spans.map((span: { type: string }) => span.type)).toEqual([
        "generation",
      ]);
      expect(sentTraces(fetchMock)).toHaveLength(2);
      expect(lemma.traces.size).toBe(0);
    });

    it("sends an AI SDK 6 run that starts already stopped as cancelled", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = clientWith(fetchMock);
      const lemmaTelemetry = vercelAI({ lemma });
      const controller = new AbortController();
      controller.abort();

      const stopped = streamTextV6({
        model: new MockLanguageModelV6({
          doStream: async () => ({
            stream: simulateReadableStreamV6({
              chunks: slowChunks as never[],
            }),
          }),
        }),
        prompt: "already stopped",
        abortSignal: controller.signal,
        experimental_telemetry: {
          isEnabled: true,
          functionId: "agent",
          integrations: [lemmaTelemetry],
        },
      });
      for await (const _part of stopped.fullStream) {
        // Drain the stream like a route handler does.
      }
      await new Promise((resolve) => setImmediate(resolve));
      await lemmaTelemetry.flush();

      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expect(traces[0].input).toBe("already stopped");
      expect(traces[0].metadata).toEqual({ [CANCELLED_METADATA_KEY]: true });
      expect(lemma.traces.size).toBe(0);
    });

    it("sends an AI SDK 7 stream stopped with a custom reason before its first chunk as cancelled", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
      const controller = new AbortController();

      const stopped = streamText({
        model: new MockLanguageModelV3({
          // Like fetch, the provider call rejects with the signal's reason.
          doStream: async ({ abortSignal }) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (abortSignal?.aborted) throw abortSignal.reason;
            return {
              stream: simulateReadableStream({ chunks: slowChunks }),
            };
          },
        }),
        prompt: "q",
        abortSignal: controller.signal,
        onError: () => {},
        telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
      });
      controller.abort("Client connection prematurely closed.");
      for await (const _part of stopped.fullStream) {
        // Drain the stream like a route handler does.
      }
      await lemmaTelemetry.flush();

      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expectCancelled(traces[0]);
    });

    it("sends an AI SDK 7 stream that times out as ERROR, not cancelled", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });

      const result = streamText({
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: slowChunks,
              chunkDelayInMs: 20,
            }),
          }),
        }),
        prompt: "q",
        timeout: { totalMs: 30 },
        telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
      });
      for await (const _part of result.fullStream) {
        // Drain the stream like a route handler does.
      }
      await lemmaTelemetry.flush();

      const [trace] = sentTraces(fetchMock);
      expect(trace.status).toBe("ERROR");
      expect(trace.error).toContain("TimeoutError");
      expect(trace.metadata).not.toHaveProperty(CANCELLED_METADATA_KEY);
    });

    it("sends an AI SDK 7 call stopped by a Next.js disconnect as cancelled", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
      const disconnect = Object.assign(new Error("aborted"), {
        name: "ResponseAborted",
      });

      await expect(
        generateText({
          model: new MockLanguageModelV3({
            doGenerate: async () => {
              throw disconnect;
            },
          }),
          prompt: "q",
          maxRetries: 0,
          telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
        }),
      ).rejects.toThrow();
      await lemmaTelemetry.fail(disconnect);
      await lemmaTelemetry.flush();

      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expectCancelled(traces[0]);
    });

    it("sends an AI SDK 7 provider failure as ERROR without fail()", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = clientWith(fetchMock);
      const lemmaTelemetry = vercelAI({ lemma });
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          throw new Error("provider down");
        },
      });

      await expect(
        generateText({
          model,
          prompt: "q",
          maxRetries: 0,
          telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
        }),
      ).rejects.toThrow("provider down");
      await lemmaTelemetry.flush();

      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        status: "ERROR",
        error: "provider down",
      });
      expect(traces[0].spans[0]).toMatchObject({
        type: "generation",
        status: "ERROR",
        error: "provider down",
      });
      expect(lemma.traces.size).toBe(0);
    });
  });

  describe("one integration shared by concurrent AI SDK 7 runs", () => {
    function slowModel(text: string, delayMs: number) {
      return new MockLanguageModelV3({
        doGenerate: async () => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return textResult(text);
        },
      });
    }

    function summary(fetchMock: ReturnType<typeof ingestFetchMock>) {
      return sentTraces(fetchMock)
        .map((trace) => [
          trace.input,
          trace.output,
          trace.spans.map((span: { output?: unknown }) => span.output),
        ])
        .sort();
    }

    it("sends each run as its own trace", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = clientWith(fetchMock);
      const lemmaTelemetry = vercelAI({ lemma });
      const telemetry = { functionId: "agent", integrations: [lemmaTelemetry] };

      const answers = await Promise.all([
        generateText({
          model: slowModel("answer A", 20),
          prompt: "question A",
          telemetry,
        }),
        generateText({
          model: slowModel("answer B", 5),
          prompt: "question B",
          telemetry,
        }),
      ]);
      await lemmaTelemetry.flush();

      expect(answers.map((answer) => answer.text)).toEqual([
        "answer A",
        "answer B",
      ]);
      expect(summary(fetchMock)).toEqual([
        ["question A", "answer A", ["answer A"]],
        ["question B", "answer B", ["answer B"]],
      ]);
      expect(lemma.traces.size).toBe(0);
    });

    it("stops one run without touching the other", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
      const telemetry = { functionId: "agent", integrations: [lemmaTelemetry] };
      const controller = new AbortController();

      const stopped = streamText({
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                { type: "text-start" as const, id: "t1" },
                ...["a", "b", "c"].map((delta) => ({
                  type: "text-delta" as const,
                  id: "t1",
                  delta,
                })),
              ],
              chunkDelayInMs: 10,
            }),
          }),
        }),
        prompt: "stop me",
        abortSignal: controller.signal,
        telemetry,
      });
      const [, finished] = await Promise.all([
        (async () => {
          for await (const part of stopped.fullStream) {
            if (part.type === "text-delta") controller.abort();
          }
        })(),
        generateText({
          model: slowModel("done", 5),
          prompt: "finish me",
          telemetry,
        }),
      ]);
      await lemmaTelemetry.flush();

      expect(finished.text).toBe("done");
      const traces = sentTraces(fetchMock);
      const byInput = Object.fromEntries(
        traces.map((trace) => [trace.input, trace]),
      );
      expect(Object.keys(byInput).sort()).toEqual(["finish me", "stop me"]);
      expect(byInput["stop me"].metadata).toEqual({
        [CANCELLED_METADATA_KEY]: true,
      });
      expect(byInput["finish me"]).toMatchObject({ output: "done" });
      expect(byInput["finish me"].metadata).toEqual({});
    });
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
