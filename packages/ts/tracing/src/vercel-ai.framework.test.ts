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
import { createV1ContractTracker } from "../../../../test-support/trace-contract-validator";
import {
  ingestFetchMock as baseIngestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import {
  clientWith,
  lookupTool,
  mockModel,
  mockModelV6,
  scripted,
  sentTraces,
  textResult,
  twoStepResults,
} from "../vercel-ai-test-helpers";
import { Lemma, type TraceContext } from "./client";
import { resetIntegrationClientErrors } from "./integration-client";
import { CANCELLED_METADATA_KEY, vercelAI } from "./vercel-ai";

const v1Contract = createV1ContractTracker();
const ingestFetchMock = () =>
  v1Contract.track(baseIngestFetchMock(), "vercel-ai.framework");

afterEach(() => {
  v1Contract.assertAll();
});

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
      expect(trace).not.toHaveProperty("output");
      expect(trace.spans).toHaveLength(1);
      expect(trace.spans[0]).toMatchObject({
        type: "generation",
        finish_reason: "error",
        llm_output_messages: [{ role: "assistant", content: "partial " }],
        ...failure,
      });
      expect(trace.spans[0]).not.toHaveProperty("output");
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
          trace.spans.map(
            (span: { llm_output_messages?: Array<{ content?: unknown }> }) =>
              span.llm_output_messages?.[0]?.content,
          ),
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
      expect((lemma as unknown as { traces: Map<string, unknown> }).traces.size).toBe(0);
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

  describe("one user turn with several AI SDK calls", () => {
    // The documented pattern: callback-form lemma.trace() around the turn, and
    // a new vercelAI({ trace }) on every AI SDK call in it.
    type Call = (
      text: string,
      prompt: string,
      trace: TraceContext,
    ) => Promise<{ text: string }>;

    const callV7: Call = (text, prompt, trace) =>
      generateText({
        model: mockModel(text),
        prompt,
        telemetry: {
          isEnabled: true,
          functionId: "support-agent",
          integrations: [vercelAI({ trace })],
        },
      });
    const callV6: Call = (text, prompt, trace) =>
      generateTextV6({
        model: mockModelV6(text),
        prompt,
        experimental_telemetry: {
          isEnabled: true,
          functionId: "support-agent",
          integrations: [vercelAI({ trace })],
        },
      });

    type Integration = ReturnType<typeof vercelAI>;
    const clientIntegration = (fetchMock: ReturnType<typeof ingestFetchMock>) =>
      vercelAI({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });
    const callWith = (
      version: string,
      text: string,
      prompt: string,
      integration: Integration,
    ) =>
      version === "AI SDK 7"
        ? generateText({
            model: mockModel(text),
            prompt,
            telemetry: {
              isEnabled: true,
              functionId: "support-agent",
              integrations: [integration],
            },
          })
        : generateTextV6({
            model: mockModelV6(text),
            prompt,
            experimental_telemetry: {
              isEnabled: true,
              functionId: "support-agent",
              integrations: [integration],
            },
          });

    function expectOneTrace(
      fetchMock: ReturnType<typeof ingestFetchMock>,
      output: string,
      generations: string[],
    ) {
      const traces = sentTraces(fetchMock);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        name: "support-agent",
        input: "question",
        output,
      });
      expect(
        traces[0].spans
          .filter((span: { type: string }) => span.type === "generation")
          .map(
            (span: { llm_output_messages?: Array<{ content?: unknown }> }) =>
              span.llm_output_messages?.[0]?.content,
          )
          .sort(),
      ).toEqual(generations);
    }

    for (const [version, call] of [
      ["AI SDK 7", callV7],
      ["AI SDK 6", callV6],
    ] as const) {
      it(`keeps sequential calls in one trace on ${version}`, async () => {
        const fetchMock = ingestFetchMock();
        const lemma = clientWith(fetchMock);

        await lemma.trace(
          { name: "support-agent", input: "question" },
          async (trace) => {
            const plan = await call("plan", "question", trace);
            const answer = await call("answer", plan.text, trace);
            return answer.text;
          },
        );

        expectOneTrace(fetchMock, "answer", ["answer", "plan"]);
      });

      it(`keeps parallel calls in one trace on ${version}`, async () => {
        const fetchMock = ingestFetchMock();
        const lemma = clientWith(fetchMock);

        await lemma.trace(
          { name: "support-agent", input: "question" },
          async (trace) => {
            const [first, second] = await Promise.all([
              call("first", "question", trace),
              call("second", "question", trace),
            ]);
            return `${first.text} ${second.text}`;
          },
        );

        expectOneTrace(fetchMock, "first second", ["first", "second"]);
      });

      it(`sends a separate trace for each plain vercelAI() call in the callback on ${version}`, async () => {
        const fetchMock = ingestFetchMock();
        const lemma = clientWith(fetchMock);
        const integration = clientIntegration(fetchMock);
        const plain = (text: string, prompt: string) =>
          callWith(version, text, prompt, integration);

        await lemma.trace(
          { name: "support-agent", input: "question" },
          async () => {
            const plan = await plain("plan", "question");
            const answer = await plain("answer", plan.text);
            return answer.text;
          },
        );
        await integration.flush();

        const traces = sentTraces(fetchMock);
        expect(traces).toHaveLength(3);
        const root = traces.find(
          (trace: { output?: unknown; spans: unknown[] }) =>
            trace.output === "answer" && trace.spans.length === 0,
        );
        expect(root).toBeDefined();
      });

      it(`ends a bare trace handle after its first call on ${version}`, async () => {
        const fetchMock = ingestFetchMock();
        const lemma = clientWith(fetchMock);
        const lemmaTelemetry = vercelAI({
          trace: lemma.trace("support-agent"),
        });

        await callWith(version, "first", "question", lemmaTelemetry);
        await lemmaTelemetry.flush();
        await callWith(version, "second", "question", lemmaTelemetry);
        await lemmaTelemetry.flush();

        const traces = sentTraces(fetchMock);
        expect(traces).toHaveLength(1);
        expect(
          traces[0].spans.map(
            (span: { llm_output_messages?: Array<{ content?: unknown }> }) =>
              span.llm_output_messages?.[0]?.content,
          ),
        ).toEqual(["first"]);
      });
    }
  });

  describe("per-call identity on one shared AI SDK 7 integration", () => {
    const includeIdentity = { threadId: true, userId: true };

    /** A tool step, then a text step, each a few milliseconds late. */
    function slowTwoStepModel() {
      const results = twoStepResults();
      return new MockLanguageModelV3({
        doGenerate: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          const next = results.shift();
          if (!next) throw new Error("model ran out of results");
          return next;
        },
      });
    }

    function identities(fetchMock: ReturnType<typeof ingestFetchMock>) {
      return sentTraces(fetchMock)
        .map((trace) => [trace.input, trace.thread_id, trace.user_id])
        .sort();
    }

    it("sends concurrent calls with their own runtimeContext threadId and userId", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({
        lemma: clientWith(fetchMock),
        metadata: { threadId: "setup-thread", userId: "setup-user" },
      });
      const ask = (prompt: string, runtimeContext: Record<string, string>) =>
        generateText({
          model: slowTwoStepModel(),
          prompt,
          tools: { lookup: tool(lookupTool) },
          stopWhen: stepCountIs(2),
          runtimeContext,
          telemetry: {
            functionId: "agent",
            includeRuntimeContext: includeIdentity,
            integrations: [lemmaTelemetry],
          },
        });

      await Promise.all([
        ask("question A", { threadId: "thread-A", userId: "user-A" }),
        ask("question B", { threadId: "thread-B" }),
        ask("question C", {}),
      ]);
      await lemmaTelemetry.flush();

      expect(identities(fetchMock)).toEqual([
        ["question A", "thread-A", "user-A"],
        ["question B", "thread-B", "setup-user"],
        ["question C", "setup-thread", "setup-user"],
      ]);
    });

    it("reads custom identity keys from runtimeContext", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({
        lemma: clientWith(fetchMock),
        threadIdKey: "conversationId",
        userIdKey: "customerId",
      });

      await generateText({
        model: mockModel("answer"),
        prompt: "question K",
        runtimeContext: {
          conversationId: "conv-9",
          customerId: "cust-3",
          threadId: "default-key",
        },
        telemetry: {
          functionId: "agent",
          includeRuntimeContext: {
            conversationId: true,
            customerId: true,
            threadId: true,
          },
          integrations: [lemmaTelemetry],
        },
      });
      await lemmaTelemetry.flush();

      expect(identities(fetchMock)).toEqual([
        ["question K", "conv-9", "cust-3"],
      ]);
    });

    it("keeps a failed call's own identity", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({
        lemma: clientWith(fetchMock),
        metadata: { threadId: "setup-thread", userId: "setup-user" },
      });

      await expect(
        generateText({
          model: new MockLanguageModelV3({
            doGenerate: async () => {
              throw new Error("provider down");
            },
          }),
          prompt: "question F",
          maxRetries: 0,
          runtimeContext: { threadId: "thread-F", userId: "user-F" },
          telemetry: {
            functionId: "agent",
            includeRuntimeContext: includeIdentity,
            integrations: [lemmaTelemetry],
          },
        }),
      ).rejects.toThrow("provider down");
      await lemmaTelemetry.flush();

      expect(identities(fetchMock)).toEqual([
        ["question F", "thread-F", "user-F"],
      ]);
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
