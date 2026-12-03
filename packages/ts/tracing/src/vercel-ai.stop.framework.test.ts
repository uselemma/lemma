/**
 * Drive a vercelAI() run the caller stops, or that fails, through real AI SDK
 * 7 and 6. No network: MockLanguageModelV3 + mocked ingest.
 */
import { generateText, stepCountIs, streamText, tool } from "ai";
import {
  generateText as generateTextV6,
  streamText as streamTextV6,
  tool as toolV6,
} from "ai-v6";
import {
  MockLanguageModelV3 as MockLanguageModelV6,
  simulateReadableStream as simulateReadableStreamV6,
} from "ai-v6/test";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createV1ContractTracker } from "../../../../test-support/trace-contract-validator";
import { ingestFetchMock as baseIngestFetchMock } from "../test-helpers";
import {
  clientWith,
  generateResult,
  mockModel,
  mockModelV6,
  sentTraces,
  textResult,
} from "../vercel-ai-test-helpers";
import { CANCELLED_METADATA_KEY, vercelAI } from "./vercel-ai";

const v1Contract = createV1ContractTracker();
const ingestFetchMock = () =>
  v1Contract.track(baseIngestFetchMock(), "vercel-ai.stop.framework");

afterEach(() => {
  v1Contract.assertAll();
});

describe("vercelAI through real AI SDK", () => {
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
      expect((lemma as unknown as { traces: Map<string, unknown> }).traces.size).toBe(0);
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
      expect((lemma as unknown as { traces: Map<string, unknown> }).traces.size).toBe(0);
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
      expect((lemma as unknown as { traces: Map<string, unknown> }).traces.size).toBe(0);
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
      expect((lemma as unknown as { traces: Map<string, unknown> }).traces.size).toBe(0);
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
      expect((lemma as unknown as { traces: Map<string, unknown> }).traces.size).toBe(0);
    });

    describe("next to an application's own cancelled metadata", () => {
      it("marks an AI SDK 7 stop under lemma.cancelled and keeps the application's key", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({
          lemma: clientWith(fetchMock),
          metadata: { cancelled: false, orderId: "order-1" },
        });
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
          prompt: "q",
          abortSignal: controller.signal,
          telemetry: {
            functionId: "agent",
            integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
          },
        });
        await drainUntilFirstText(stopped.fullStream, controller);
        await lemmaTelemetry.flush();

        const [trace] = sentTraces(fetchMock);
        expect(trace.metadata).toEqual({
          cancelled: false,
          orderId: "order-1",
          "lemma.cancelled": true,
        });
      });

      it("marks an AI SDK 6 stop under lemma.cancelled and keeps the call's key", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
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
          prompt: "q",
          abortSignal: controller.signal,
          experimental_telemetry: {
            isEnabled: true,
            functionId: "agent",
            metadata: { cancelled: "order-2" },
            integrations: [lemmaTelemetry],
          },
        });
        await drainUntilFirstText(stopped.fullStream, controller);
        await lemmaTelemetry.flush();

        const [trace] = sentTraces(fetchMock);
        expect(trace.metadata).toEqual({
          cancelled: "order-2",
          "lemma.cancelled": true,
        });
      });

      it("sends a completed run's own cancelled key as plain metadata", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({
          lemma: clientWith(fetchMock),
          metadata: { cancelled: true },
        });

        await generateText({
          model: mockModel("order cancelled"),
          prompt: "cancel my order",
          telemetry: { functionId: "agent", integrations: [lemmaTelemetry] },
        });
        await lemmaTelemetry.flush();

        const [trace] = sentTraces(fetchMock);
        expect(trace).toMatchObject({ output: "order cancelled" });
        expect(trace.metadata).toEqual({ cancelled: true });
      });
    });

    describe("with the call's signal passed to withAbortSignal() on AI SDK 7", () => {
      /** A provider call that, like fetch, rejects with the signal's reason. */
      function stoppedModel(stop: () => void) {
        return new MockLanguageModelV3({
          doGenerate: async ({ abortSignal }) => {
            stop();
            abortSignal?.throwIfAborted();
            return textResult("unreachable");
          },
        });
      }

      it.each([
        ["a string reason", "Client connection prematurely closed."],
        ["a custom reason", { code: "client-gone" }],
      ])(
        "sends a generateText stopped with %s as cancelled",
        async (_label, reason) => {
          const fetchMock = ingestFetchMock();
          const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
          const controller = new AbortController();

          await expect(
            generateText({
              model: stoppedModel(() => controller.abort(reason)),
              prompt: "q",
              abortSignal: controller.signal,
              maxRetries: 0,
              telemetry: {
                functionId: "agent",
                integrations: [
                  lemmaTelemetry.withAbortSignal(controller.signal),
                ],
              },
            }),
          ).rejects.toBe(reason);
          await lemmaTelemetry.fail(reason);
          await lemmaTelemetry.flush();

          const traces = sentTraces(fetchMock);
          expect(traces).toHaveLength(1);
          expectCancelled(traces[0]);
        },
      );

      it("sends a generateText whose signal was already aborted as cancelled", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
        const controller = new AbortController();
        controller.abort("gone");

        await expect(
          generateText({
            model: stoppedModel(() => {}),
            prompt: "q",
            abortSignal: controller.signal,
            maxRetries: 0,
            telemetry: {
              functionId: "agent",
              integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
            },
          }),
        ).rejects.toBe("gone");
        await lemmaTelemetry.flush();

        const traces = sentTraces(fetchMock);
        expect(traces).toHaveLength(1);
        expectCancelled(traces[0]);
      });

      it("sends a stream whose body fails after a stop with a custom reason as cancelled", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
        const controller = new AbortController();
        const reason = { code: "client-gone" };

        const stopped = streamText({
          model: new MockLanguageModelV3({
            doStream: async ({ abortSignal }) => ({
              stream: new ReadableStream({
                async start(stream) {
                  stream.enqueue({ type: "stream-start", warnings: [] });
                  stream.enqueue({ type: "text-start", id: "t1" });
                  stream.enqueue({ type: "text-delta", id: "t1", delta: "a" });
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  // Like a fetch body, the stream errors with the reason.
                  stream.error(abortSignal?.reason);
                },
              }),
            }),
          }),
          prompt: "q",
          abortSignal: controller.signal,
          onError: () => {},
          telemetry: {
            functionId: "agent",
            integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
          },
        });
        await expect(
          (async () => {
            for await (const part of stopped.fullStream) {
              if (part.type === "text-delta") controller.abort(reason);
            }
          })(),
        ).rejects.toBe(reason);
        await lemmaTelemetry.flush();

        const traces = sentTraces(fetchMock);
        expect(traces).toHaveLength(1);
        expectCancelled(traces[0]);
      });

      it.each([
        ["a string reason", "stopped"],
        ["no reason", undefined],
      ])(
        "sends a generateText stopped during a tool with %s as one cancelled trace",
        async (_label, reason) => {
          const fetchMock = ingestFetchMock();
          const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
          const controller = new AbortController();
          const results = [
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
              { input: 1, output: 1 },
            ),
            textResult("unreachable"),
          ];

          await expect(
            generateText({
              model: new MockLanguageModelV3({
                doGenerate: async () => results.shift()!,
              }),
              prompt: "stop during the tool",
              abortSignal: controller.signal,
              tools: {
                lookup: tool({
                  inputSchema: z.object({ q: z.string() }),
                  // Ignores the signal, so the AI SDK reports the stop to
                  // onError only after the stopped run was sent.
                  execute: async () => {
                    controller.abort(reason);
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    return { status: "shipped" };
                  },
                }),
              },
              stopWhen: stepCountIs(2),
              telemetry: {
                functionId: "agent",
                integrations: [
                  lemmaTelemetry.withAbortSignal(controller.signal),
                ],
              },
            }),
          ).rejects.toBeDefined();
          await lemmaTelemetry.flush();

          const traces = sentTraces(fetchMock);
          expect(traces).toHaveLength(1);
          expect(traces[0].input).toBe("stop during the tool");
          expectCancelled(traces[0]);
        },
      );

      it("sends a generateText whose provider reports the stop after the run was sent as one cancelled trace", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
        const controller = new AbortController();

        await expect(
          generateText({
            model: new MockLanguageModelV3({
              doGenerate: async ({ abortSignal }) => {
                controller.abort("stopped");
                await new Promise((resolve) => setTimeout(resolve, 10));
                abortSignal?.throwIfAborted();
                return textResult("unreachable");
              },
            }),
            prompt: "q",
            abortSignal: controller.signal,
            telemetry: {
              functionId: "agent",
              integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
            },
          }),
        ).rejects.toBe("stopped");
        await lemmaTelemetry.flush();

        const traces = sentTraces(fetchMock);
        expect(traces).toHaveLength(1);
        expectCancelled(traces[0]);
      });

      it("sends an AI SDK 6 stream stopped through withAbortSignal() as one cancelled trace", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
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
            integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
          },
        });
        await drainUntilFirstText(stopped.fullStream, controller);
        await lemmaTelemetry.flush();

        const traces = sentTraces(fetchMock);
        expect(traces).toHaveLength(1);
        expectCancelled(traces[0]);
      });

      it("still sends a failure that isn't a stop as ERROR", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
        const controller = new AbortController();

        await expect(
          generateText({
            model: new MockLanguageModelV3({
              doGenerate: async () => {
                throw new Error("provider down");
              },
            }),
            prompt: "q",
            abortSignal: controller.signal,
            maxRetries: 0,
            telemetry: {
              functionId: "agent",
              integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
            },
          }),
        ).rejects.toThrow("provider down");
        await lemmaTelemetry.flush();

        const [trace] = sentTraces(fetchMock);
        expect(trace).toMatchObject({
          status: "ERROR",
          error: "provider down",
        });
        expect(trace.metadata).not.toHaveProperty(CANCELLED_METADATA_KEY);
      });

      it("sends a stop whose reason is a TimeoutError as ERROR", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
        const controller = new AbortController();
        const timeout = new DOMException("deadline passed", "TimeoutError");

        await expect(
          generateText({
            model: stoppedModel(() => controller.abort(timeout)),
            prompt: "q",
            abortSignal: controller.signal,
            maxRetries: 0,
            telemetry: {
              functionId: "agent",
              integrations: [lemmaTelemetry.withAbortSignal(controller.signal)],
            },
          }),
        ).rejects.toBe(timeout);
        await lemmaTelemetry.flush();

        const [trace] = sentTraces(fetchMock);
        expect(trace.status).toBe("ERROR");
        expect(trace.error).toContain("deadline passed");
        expect(trace.metadata).not.toHaveProperty(CANCELLED_METADATA_KEY);
      });

      it("cancels only the call whose signal aborted on a shared integration", async () => {
        const fetchMock = ingestFetchMock();
        const lemmaTelemetry = vercelAI({ lemma: clientWith(fetchMock) });
        const stop = new AbortController();
        const keep = new AbortController();

        const [stopped, finished] = await Promise.allSettled([
          generateText({
            model: stoppedModel(() => stop.abort("stopped")),
            prompt: "stop me",
            abortSignal: stop.signal,
            maxRetries: 0,
            telemetry: {
              functionId: "agent",
              integrations: [lemmaTelemetry.withAbortSignal(stop.signal)],
            },
          }),
          generateText({
            model: new MockLanguageModelV3({
              doGenerate: async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                return textResult("done");
              },
            }),
            prompt: "finish me",
            abortSignal: keep.signal,
            telemetry: {
              functionId: "agent",
              integrations: [lemmaTelemetry.withAbortSignal(keep.signal)],
            },
          }),
        ]);
        await lemmaTelemetry.flush();

        expect(stopped.status).toBe("rejected");
        expect(finished.status).toBe("fulfilled");
        const byInput = Object.fromEntries(
          sentTraces(fetchMock).map((trace) => [trace.input, trace]),
        );
        expect(Object.keys(byInput).sort()).toEqual(["finish me", "stop me"]);
        expectCancelled(byInput["stop me"]);
        expect(byInput["finish me"]).toMatchObject({ output: "done" });
        expect(byInput["finish me"].metadata).toEqual({});
      });
    });
  });
});
