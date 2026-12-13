import { describe, expect, it, vi } from "vitest";
import {
  captureWarnings,
  exitListenersAddedSince,
  timed,
  withFakeTimers,
} from "../test-helpers";
import { Lemma, TraceContext } from "./client";
import { disableDebugMode, enableDebugMode } from "./debug-mode";
import { DROPPED_TRACE_WARNING_WINDOW_MS } from "./dropped-traces";
import { langChain } from "./langchain";
import { mastra } from "./mastra";
import { openAIAgents } from "./openai-agents";
import { vercelAI } from "./vercel-ai";
import {
  AWAITED_INGEST_TOTAL_TIMEOUT_MS,
  INGEST_MAX_ATTEMPTS,
  INGEST_REQUEST_TIMEOUT_MS,
  IngestError,
} from "./delivery";

describe("automatic trace delivery", () => {
  function lemmaWith(fetchMock: unknown) {
    return new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });
  }

  it("delivers after a transient 5xx and a network error, resending the same payload", async () => {
    const warn = captureWarnings();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValue(new Response("{}", { status: 201 }));
    const lemma = lemmaWith(fetchMock);

    await expect(
      withFakeTimers(() => lemma.trace("support-agent", async () => "ok")),
    ).resolves.toBe("ok");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const bodies = fetchMock.mock.calls.map(
      (call) => (call[1] as RequestInit).body,
    );
    expect(new Set(bodies).size).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once when every attempt fails", async () => {
    const warn = captureWarnings();
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const trace = lemmaWith(fetchMock).trace({
      id: "trace-1",
      name: "support-agent",
    });

    await withFakeTimers(() => trace.end({ output: "ok" }));

    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      `@uselemma/tracing: dropped trace trace-1 after ${INGEST_MAX_ATTEMPTS} attempts: ingest returned 503: nope. Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.`,
    );
  });

  it("does not retry a rejected request, and names the fix", async () => {
    const warn = captureWarnings();
    const fetchMock = vi.fn(
      async () => new Response("bad key", { status: 401 }),
    );
    const trace = lemmaWith(fetchMock).trace({
      id: "trace-1",
      name: "support-agent",
    });

    await withFakeTimers(() => trace.end({ output: "ok" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      "@uselemma/tracing: dropped trace trace-1 after 1 attempt: ingest returned 401 (check LEMMA_API_KEY): bad key. Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.",
    );
  });

  it("times out a stalled send and retries it, even when fetch ignores the abort", async () => {
    const warn = captureWarnings();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal as AbortSignal);
      return signals.length === 1
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response("{}", { status: 201 }));
    });
    const lemma = lemmaWith(fetchMock);

    await expect(
      withFakeTimers(() => lemma.trace("support-agent", async () => "ok")),
    ).resolves.toBe("ok");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns the callback's result within the awaited ceiling while ingest hangs", async () => {
    const warn = captureWarnings();
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const lemma = lemmaWith(fetchMock);

    const { result, elapsedMs } = await timed(() =>
      lemma.trace("support-agent", async () => "ok"),
    );

    expect(result).toBe("ok");
    expect(elapsedMs).toBeLessThanOrEqual(AWAITED_INGEST_TOTAL_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("rethrows the callback's own error within the awaited ceiling while ingest hangs", async () => {
    captureWarnings();
    const lemma = lemmaWith(vi.fn(() => new Promise<Response>(() => {})));

    const { result, elapsedMs } = await timed(() =>
      lemma
        .trace("support-agent", async () => {
          throw new Error("agent failed");
        })
        .catch((error: unknown) => error),
    );

    expect(String(result)).toContain("agent failed");
    expect(elapsedMs).toBeLessThanOrEqual(AWAITED_INGEST_TOTAL_TIMEOUT_MS);
  });

  it("returns an awaited trace handle end() within the awaited ceiling while ingest hangs", async () => {
    captureWarnings();
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const trace = lemmaWith(fetchMock).trace("support-agent");

    const { elapsedMs } = await timed(() => trace.end({ output: "ok" }));

    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(elapsedMs).toBeLessThanOrEqual(AWAITED_INGEST_TOTAL_TIMEOUT_MS);
  });

  it("keeps the awaited ceiling for a caller's handle that vercelAI() ends", async () => {
    captureWarnings();
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const trace = lemmaWith(fetchMock).trace("support-agent");
    const integration = vercelAI({ trace });

    const { elapsedMs } = await timed(async () => {
      await integration.onEnd?.({ text: "hi" });
      await integration.flush();
    });

    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(elapsedMs).toBeLessThanOrEqual(AWAITED_INGEST_TOTAL_TIMEOUT_MS);
  });

  const settings = {
    apiKey: "key",
    projectId: "10000000-0000-0000-0000-000000000001",
  };

  it.each([
    [
      "OpenAI Agents",
      async (fetch: typeof globalThis.fetch) => {
        const processor = openAIAgents({ ...settings, fetch });
        await processor.onTraceStart({ traceId: "trace_1", name: "agent" });
        await processor.onTraceEnd({ traceId: "trace_1", name: "agent" });
        await processor.forceFlush();
      },
    ],
    [
      "the Vercel AI SDK",
      async (fetch: typeof globalThis.fetch) => {
        const integration = vercelAI({ ...settings, fetch });
        integration.onStart?.({
          functionId: "agent",
          model: { provider: "openai", modelId: "gpt-4o" },
          prompt: "hi",
        });
        await integration.onEnd?.({ text: "hi" });
        await integration.flush();
      },
    ],
    [
      "LangChain",
      async (fetch: typeof globalThis.fetch) => {
        const handler = langChain({ ...settings, fetch });
        handler.handleChainStart({ id: ["chain"] }, { input: "hi" }, "run-1");
        await handler.handleChainEnd({ output: "ok" }, "run-1");
        await handler.flush();
      },
    ],
    [
      "Mastra",
      async (fetch: typeof globalThis.fetch) => {
        const exporter = mastra({ ...settings, fetch });
        await exporter.exportTracingEvent({
          type: "span_ended",
          exportedSpan: {
            id: "root",
            traceId: "trace_1",
            name: "agent",
            type: "agent_run",
            isRootSpan: true,
            isEvent: false,
            startTime: "2026-06-29T10:00:00.000Z",
            endTime: "2026-06-29T10:00:00.100Z",
          },
        });
        await exporter.flush();
      },
    ],
  ])(
    "keeps the background budget for a trace %s starts and ends",
    async (_name, run) => {
      captureWarnings();
      const fetchMock = vi.fn(() => new Promise<Response>(() => {}));

      const { elapsedMs } = await timed(() => run(fetchMock as typeof fetch));

      expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
      expect(elapsedMs).toBeGreaterThanOrEqual(
        INGEST_MAX_ATTEMPTS * INGEST_REQUEST_TIMEOUT_MS,
      );
    },
  );

  it("waits out a 429 Retry-After longer than the backoff cap", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("slow down", {
          status: 429,
          headers: { "retry-after": "5" },
        }),
      )
      .mockResolvedValue(new Response("{}", { status: 201 }));
    const lemma = lemmaWith(fetchMock);

    vi.useFakeTimers();
    try {
      const pending = lemma.trace("support-agent", async () => "ok");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(pending).resolves.toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports every rate-limited drop of a long thread by the time it exits", async () => {
    const warn = captureWarnings();
    const exitListeners = process.listeners("exit");
    const rateLimited = (turn: number) =>
      (turn >= 61 && turn <= 86) || turn >= 177;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { trace } = JSON.parse(String(init.body)) as {
        trace: { id: string };
      };
      return rateLimited(Number(trace.id.replace("turn-", "")))
        ? new Response('{"detail":"Rate limit exceeded"}', { status: 429 })
        : new Response("{}", { status: 201 });
    });
    const lemma = lemmaWith(fetchMock);
    const runTurn = async (turn: number) => {
      vi.setSystemTime(startedAt + (turn - 1) * 2_000);
      const pending = lemma.trace(
        { id: `turn-${turn}`, threadId: "thread-1" },
        async () => "ok",
      );
      await vi.runAllTimersAsync();
      await pending;
    };
    const cause = `after ${INGEST_MAX_ATTEMPTS} attempts: ingest returned 429 (ingest rate limit exceeded; lower the trace rate if it persists)`;
    const next =
      "Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.";

    vi.useFakeTimers();
    const startedAt = Date.now();
    try {
      // 200 turns two seconds apart: 50 dropped, 26 of them in the first
      // burst and 24 in a last burst shorter than the window.
      for (let turn = 1; turn <= 200; turn += 1) await runTurn(turn);
      await lemma.flush();
    } finally {
      vi.useRealTimers();
    }
    // The last burst's 23 later drops fall in the window its warning opened,
    // so the flush leaves them to the exit.
    for (const listener of exitListenersAddedSince(exitListeners)) listener();

    expect(fetchMock).toHaveBeenCalledTimes(150 + 50 * INGEST_MAX_ATTEMPTS);
    expect(lemma.droppedTraceCount()).toBe(50);
    // 2 warnings, plus 25 and 23 counted.
    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      `@uselemma/tracing: dropped trace turn-61 ${cause}. ${next}`,
      `@uselemma/tracing: dropped trace turn-177 ${cause}. 25 more dropped since the last warning. ${next}`,
      "@uselemma/tracing: 23 more traces dropped since the last warning; set LEMMA_DEBUG=1 to log each one.",
    ]);
  });

  it("counts each client's dropped traces, its integrations' included", async () => {
    captureWarnings();
    const rejecting = () =>
      vi.fn(async () => new Response('{"detail":"invalid"}', { status: 400 }));
    const lemma = lemmaWith(rejecting());
    const other = lemmaWith(rejecting());
    vi.spyOn(TraceContext.prototype, "toPayload").mockImplementationOnce(() => {
      throw new Error("unserializable output");
    });

    await lemma.trace("before-sending", async () => "ok");
    await lemma.trace("callback", async () => "ok");
    await lemma.trace("handle").end("ok");
    const integration = vercelAI({ lemma });
    integration.onStart?.({
      functionId: "agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hi",
    });
    await integration.onEnd?.({ text: "hi" });
    await integration.flush();
    await other.trace("callback", async () => "ok");

    expect(lemma.droppedTraceCount()).toBe(4);
    expect(other.droppedTraceCount()).toBe(1);
  });

  it("doesn't count ingest() failures, beforeSend drops or delivered traces", async () => {
    captureWarnings();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: (async (_url: string, init: RequestInit) =>
        String(init.body).includes('"name":"delivered"')
          ? new Response("{}", { status: 201 })
          : new Response('{"detail":"invalid"}', {
              status: 400,
            })) as unknown as typeof fetch,
      beforeSend: (payload) =>
        payload.trace.name === "redacted" ? null : payload,
    });

    await expect(
      lemma.ingest(new TraceContext({ name: "assembled" }), {
        startedAt: new Date(),
      }),
    ).rejects.toBeInstanceOf(IngestError);
    await lemma.trace("redacted", async () => "ok");
    await lemma.trace("delivered", async () => "ok");

    expect(lemma.droppedTraceCount()).toBe(0);
  });

  it.each([
    [
      "vercelAI()",
      (fetch: typeof globalThis.fetch) => {
        const integration = vercelAI({ ...settings, fetch });
        return {
          send: async () => {
            integration.onStart?.({
              functionId: "agent",
              model: { provider: "openai", modelId: "gpt-4o" },
              prompt: "hi",
            });
            await integration.onEnd?.({ text: "hi" });
          },
          flush: integration.flush,
          shutdown: integration.shutdown,
        };
      },
    ],
    [
      "langChain()",
      (fetch: typeof globalThis.fetch) => {
        const handler = langChain({ ...settings, fetch });
        return {
          send: async (run: number) => {
            handler.handleChainStart(
              { id: ["chain"] },
              { input: "hi" },
              `run-${run}`,
            );
            await handler.handleChainEnd({ output: "ok" }, `run-${run}`);
          },
          flush: () => handler.flush(),
          shutdown: () => handler.shutdown(),
        };
      },
    ],
    [
      "openAIAgents()",
      (fetch: typeof globalThis.fetch) => {
        const processor = openAIAgents({ ...settings, fetch });
        return {
          send: async (run: number) => {
            const trace = { traceId: `trace_${run}`, name: "agent" };
            await processor.onTraceStart(trace);
            await processor.onTraceEnd(trace);
          },
          flush: processor.forceFlush,
          shutdown: processor.shutdown,
        };
      },
    ],
    [
      "mastra()",
      (fetch: typeof globalThis.fetch) => {
        const exporter = mastra({ ...settings, fetch });
        return {
          send: (run: number) =>
            exporter.exportTracingEvent({
              type: "span_ended",
              exportedSpan: {
                id: `root-${run}`,
                traceId: `trace_${run}`,
                name: "agent",
                type: "agent_run",
                isRootSpan: true,
                isEvent: false,
                startTime: "2026-06-29T10:00:00.000Z",
                endTime: "2026-06-29T10:00:00.100Z",
              },
            }),
          flush: () => exporter.flush(),
          shutdown: () => exporter.shutdown(),
        };
      },
    ],
  ])(
    "reports %s drops: its flush after the window, its shutdown at once",
    async (_name, create) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const warn = captureWarnings();
      const fetchMock = vi.fn(
        async () => new Response('{"detail":"invalid"}', { status: 400 }),
      );
      const integration = create(fetchMock as typeof fetch);
      // Each flush also waits for the send before it to be dropped.
      const sendAndFlush = async (run: number) => {
        await integration.send(run);
        await integration.flush();
      };
      const pending =
        "@uselemma/tracing: 1 more trace dropped since the last warning; set LEMMA_DEBUG=1 to log each one.";

      await sendAndFlush(1);
      await sendAndFlush(2);
      expect(warn).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + DROPPED_TRACE_WARNING_WINDOW_MS);
      await integration.flush();
      // Counted in the window the flush's warning opened.
      await sendAndFlush(3);
      await integration.shutdown();

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls.map((call) => call[0])).toEqual([
        expect.stringContaining(
          "after 1 attempt: ingest returned 400 (invalid).",
        ),
        pending,
        pending,
      ]);
    },
  );

  it("warns when the payload cannot be built, without sending", async () => {
    const warn = captureWarnings();
    vi.spyOn(TraceContext.prototype, "toPayload").mockImplementation(() => {
      throw new Error("unserializable output");
    });
    const fetchMock = vi.fn();
    const trace = lemmaWith(fetchMock).trace({
      id: "trace-1",
      name: "support-agent",
    });

    await trace.end({ output: "ok" });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toBe(
      "@uselemma/tracing: dropped trace trace-1 before sending: unserializable output. Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.",
    );
  });

  it("keeps a failing post-send check out of the caller and the drop warnings", async () => {
    const warn = captureWarnings();
    vi.spyOn(
      Lemma.prototype as unknown as { afterTraceSent: () => Promise<void> },
      "afterTraceSent",
    ).mockRejectedValue(new Error("check broke"));
    const lemma = lemmaWith(
      vi.fn(async () => new Response("{}", { status: 201 })),
    );

    await expect(
      lemma.trace({ id: "trace-1", name: "support-agent" }).end(),
    ).resolves.toBeUndefined();
    await expect(
      lemma.ingest(new TraceContext({ id: "trace-2", name: "t" }), {
        startedAt: new Date(),
      }),
    ).resolves.toBeUndefined();

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      "@uselemma/tracing: trace trace-1 was delivered, but its post-send check failed: check broke",
      "@uselemma/tracing: trace trace-2 was delivered, but its post-send check failed: check broke",
    ]);
  });

  it("logs a payload that cannot be built in debug mode", async () => {
    captureWarnings();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(TraceContext.prototype, "toPayload").mockImplementation(() => {
      throw new Error("unserializable output");
    });
    enableDebugMode();
    try {
      await lemmaWith(vi.fn()).trace({ id: "trace-1", name: "agent" }).end();
    } finally {
      disableDebugMode();
    }

    const failed = log.mock.calls.find((call) =>
      String(call[0]).includes("trace ingest failed"),
    );
    expect(failed?.[1]).toMatchObject({
      traceId: "trace-1",
      error: "unserializable output",
    });
  });

  it.each([
    [422, "schema", false],
    [413, "too large", false],
    [503, "busy", true],
    [429, "slow down", true],
  ])(
    "ingest() throws an IngestError with status %i and its retryability",
    async (status, body, retryable) => {
      const lemma = lemmaWith(
        vi.fn(async () => new Response(body, { status })),
      );

      const error = await lemma
        .ingest(new TraceContext({ id: "trace-1", name: "t" }), {
          startedAt: new Date(),
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(IngestError);
      expect(error).toMatchObject({
        name: "IngestError",
        status,
        retryable,
        body,
      });
    },
  );

  it("ingest() throws a network error as it is, not as an IngestError", async () => {
    const lemma = lemmaWith(
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );

    const error = await lemma
      .ingest(new TraceContext({ id: "trace-1", name: "t" }), {
        startedAt: new Date(),
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(IngestError);
  });

  it("warns with ingest's detail when it rejects a trace with a 400", async () => {
    const warn = captureWarnings();
    const lemma = lemmaWith(
      vi.fn(
        async () =>
          new Response(JSON.stringify({ detail: "span.name is required" }), {
            status: 400,
          }),
      ),
    );

    await lemma.trace({ id: "trace-1", name: "agent" }).end();

    expect(warn.mock.calls[0]?.[0]).toContain(
      "dropped trace trace-1 after 1 attempt: ingest returned 400 (span.name is required).",
    );
  });

  it("ingest() sends once and throws when the send times out", async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const lemma = lemmaWith(fetchMock);
    const context = new TraceContext({ id: "trace-1", name: "t" });

    await expect(
      withFakeTimers(() => lemma.ingest(context, { startedAt: new Date() })),
    ).rejects.toThrow(
      `ingest request timed out after ${INGEST_REQUEST_TIMEOUT_MS}ms`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
