import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureWarnings,
  ingestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
  timed,
  withFakeTimers,
} from "../test-helpers";
import { Lemma, TraceContext } from "./client";
import { INGEST_MAX_ATTEMPTS, INGEST_REQUEST_TIMEOUT_MS } from "./delivery";
import {
  DEBUG_VERIFY_REMOVED_MESSAGE,
  disableDebugMode,
  enableDebugMode,
  resetDebugVerifyNotice,
} from "./debug-mode";

describe("Lemma", () => {
  it("posts a completed trace with one-off generation and tool events", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test/",
      fetch: fetchMock as typeof fetch,
    });

    const result = await lemma.trace(
      {
        name: "support-agent",
        durationMs: 1234,
        input: "where is my order?",
        threadId: "thread-1",
        userId: "user-1",
      },
      async (trace) => {
        trace.recordTool({
          name: "search_docs",
          input: { query: "order" },
          output: { status: "shipped" },
          durationMs: 25,
          toolParameters: { query: "string" },
        });
        trace.recordGeneration({
          name: "draft-reply",
          input: "prompt",
          output: "answer",
          model: "gpt-4o",
          durationMs: 40,
          llmInvocationParameters: { temperature: 0.2 },
          llmInputMessages: [{ role: "user", content: "where is my order?" }],
        });
        return "it arrives Friday";
      },
    );

    expect(result).toBe("it arrives Friday");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.test/traces/ingest",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer key",
          "Content-Type": "application/json",
        }),
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.schema_version).toBe(1);
    expect(body.project_id).toBe("10000000-0000-0000-0000-000000000001");
    expect(body.trace).toMatchObject({
      name: "support-agent",
      input: "where is my order?",
      output: "it arrives Friday",
      thread_id: "thread-1",
      user_id: "user-1",
      duration_ms: 1234,
    });
    expect(body.trace.spans).toMatchObject([
      {
        name: "search_docs",
        type: "tool",
        input: { query: "order" },
        output: { status: "shipped" },
        duration_ms: 25,
        tool_parameters: { query: "string" },
        attributes: {
          "lemma.sdk.language": "typescript",
          "lemma.sdk.integration": "manual",
        },
      },
      {
        name: "draft-reply",
        type: "generation",
        model: "gpt-4o",
        duration_ms: 40,
        invocation_parameters: { temperature: 0.2 },
        llm_input_messages: [{ role: "user", content: "where is my order?" }],
        attributes: {
          "lemma.sdk.language": "typescript",
          "lemma.sdk.integration": "manual",
        },
      },
    ]);
  });

  describe("callback trace root output", () => {
    function outputClient() {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });
      const sentOutput = () => jsonBody(fetchMock.mock.calls[0]).trace.output;
      return { lemma, sentOutput };
    }

    it("keeps trace.output() over a different return value", async () => {
      const { lemma, sentOutput } = outputClient();

      const result = await lemma.trace("support-agent", async (trace) => {
        trace.output("final answer");
        return { messageId: 42 };
      });

      expect(result).toEqual({ messageId: 42 });
      expect(sentOutput()).toBe("final answer");
    });

    it("keeps trace.output() when the callback returns nothing", async () => {
      const { lemma, sentOutput } = outputClient();

      await lemma.trace("support-agent", async (trace) => {
        trace.output("final answer");
      });

      expect(sentOutput()).toBe("final answer");
    });

    it("keeps an output set to undefined over the return value", async () => {
      const { lemma, sentOutput } = outputClient();

      await lemma.trace("support-agent", async (trace) => {
        trace.output(undefined);
        return "returned";
      });

      expect(sentOutput()).toBeUndefined();
    });

    it("keeps the output option over the return value", async () => {
      const { lemma, sentOutput } = outputClient();

      await lemma.trace(
        { name: "support-agent", output: "from options" },
        async () => "returned",
      );

      expect(sentOutput()).toBe("from options");
    });

    it("records the return value when output was never set", async () => {
      const { lemma, sentOutput } = outputClient();

      await lemma.trace("support-agent", async () => "returned");

      expect(sentOutput()).toBe("returned");
    });
  });

  it("logs the first change to a trace after it was sent, in debug mode", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchMock = ingestFetchMock();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
    });
    let context: TraceContext | undefined;
    enableDebugMode();
    try {
      await lemma.trace("chat", async (trace) => {
        context = trace;
        return "answer";
      });
      context?.recordTool({ name: "late-tool" });
      context?.recordTool({ name: "later-tool" });
    } finally {
      disableDebugMode();
    }

    const late = log.mock.calls.filter(
      (call) =>
        call[0] ===
        "[LEMMA:client] trace changed after its final payload was built; not delivered",
    );
    expect(late).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans).toEqual([]);
  });

  it("emits wire usage and clean provenance from recordGeneration", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      trace.recordGeneration({
        name: "draft-reply",
        model: "gpt-4o",
        llmProvider: "openai",
        output: "answer",
        durationMs: 40,
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 40,
          reasoningOutputTokens: 5,
        },
      });
      return "ok";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      model: "gpt-4o",
      provider: "openai",
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 40,
        reasoning_output_tokens: 5,
      },
      attributes: {
        "lemma.sdk.language": "typescript",
        "lemma.sdk.integration": "manual",
      },
    });
    expect(body.trace.spans[0].attributes).not.toHaveProperty("llm.model_name");
    expect(body.trace.spans[0].attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
  });

  it("omits usage when absent and emits zeros when explicitly provided", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      trace.recordGeneration({
        name: "no-usage",
        model: "gpt-4o",
        llmProvider: "openai",
        output: "a",
      });
      trace.recordGeneration({
        name: "zero-usage",
        model: "gpt-4o",
        llmProvider: "openai",
        output: "b",
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      return "ok";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).not.toHaveProperty("usage");
    expect(body.trace.spans[0].attributes).not.toHaveProperty(
      "gen_ai.usage.input_tokens",
    );
    expect(body.trace.spans[1]).toMatchObject({
      provider: "openai",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(body.trace.spans[1].attributes).not.toHaveProperty(
      "gen_ai.usage.input_tokens",
    );
  });

  it("keeps recordGeneration usage on toPayload", () => {
    const startedAt = new Date("2026-08-15T12:00:00.000Z");
    const endedAt = new Date("2026-08-15T12:00:01.000Z");
    const trace = new TraceContext({ name: "manual-usage" });
    trace.recordGeneration({
      name: "answer",
      model: "gpt-4o",
      usage: { inputTokens: 11, outputTokens: 4 },
    });
    expect(trace.applyGenerationUsage({ usage: { inputTokens: 99 } })).toBe(0);
    const payload = trace.toPayload(
      "10000000-0000-0000-0000-000000000001",
      startedAt,
      endedAt,
    );
    expect(payload.trace.spans[0]).toMatchObject({
      usage: { input_tokens: 11, output_tokens: 4 },
    });
  });

  it("supports live span handles", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const span = trace.startSpan({ name: "retrieve", input: "q" });
      span.end({
        output: ["doc"],
        durationMs: 250,
      });
      return "ok";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      name: "retrieve",
      type: "span",
      input: "q",
      output: ["doc"],
      duration_ms: 250,
    });
    expect(body.trace.spans[0].id).toEqual(expect.any(String));
  });

  it("keeps failures whose value carries no readable message", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    // A subclass field declaration leaves an own `message` of undefined, and a
    // blank string carries no message at all — both still failed.
    class ApiError extends Error {}
    const shadowed = new ApiError("upstream failed");
    Object.defineProperty(shadowed, "message", { value: undefined });

    const trace = lemma.trace({ name: "support-agent" });
    trace.recordTool({ name: "lookup", error: shadowed });
    trace.recordSpan({ name: "blank", error: "   " });
    trace.fail("   ");
    await trace.end();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({ status: "ERROR", error: "Error" });
    expect(body.trace.spans[0]).toMatchObject({
      status: "ERROR",
      error: "ApiError",
    });
    expect(body.trace.spans[1]).toMatchObject({
      status: "ERROR",
      error: "Error",
    });
  });

  it("honors explicit root startedAt and endedAt on trace handles", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace({
      name: "support-agent",
      input: "hi",
      startedAt: "2026-06-29T10:00:00.000Z",
      durationMs: 1500,
    });
    await trace.end({
      output: "hello",
      endedAt: "2026-06-29T10:00:01.500Z",
    });

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(body.trace).toMatchObject({
      started_at: "2026-06-29T10:00:00.000Z",
      ended_at: "2026-06-29T10:00:01.500Z",
      duration_ms: 1500,
      output: "hello",
    });
  });

  it("supports trace handles with nested span methods", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace({ name: "support-agent", input: "hi" });
    const span = trace.startSpan("parent span");
    span.recordTool("tool call");
    span.recordGeneration({ name: "answer", model: "gpt-4o", output: "hello" });
    span.end({ output: "done" });
    await trace.end({ output: "hello", durationMs: 321 });

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(body.trace.id).toBe(trace.id);
    expect(body.trace.output).toBe("hello");
    expect(body.trace.duration_ms).toBe(321);
    expect(body.trace.spans).toMatchObject([
      {
        id: span.id,
        name: "parent span",
        type: "span",
        output: "done",
      },
      {
        parent_id: span.id,
        name: "tool call",
        type: "tool",
      },
      {
        parent_id: span.id,
        name: "answer",
        type: "generation",
        model: "gpt-4o",
      },
    ]);
    expect(body.trace.spans[1]).not.toHaveProperty("duration_ms");
    expect(body.trace.spans[2]).not.toHaveProperty("duration_ms");
  });

  it("supports live tool and generation handles", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const tool = trace.startTool({
        name: "search_docs",
        input: { query: "order" },
      });
      tool.end({ output: [{ title: "Shipping" }], durationMs: 25 });

      const generation = trace.startGeneration({
        name: "answer",
        model: "gpt-4o",
        input: "prompt",
      });
      generation.end({ output: "It arrives Friday.", durationMs: 40 });

      return "ok";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toMatchObject([
      {
        id: expect.any(String),
        name: "search_docs",
        type: "tool",
        input: { query: "order" },
        output: [{ title: "Shipping" }],
        duration_ms: 25,
      },
      {
        id: expect.any(String),
        name: "answer",
        type: "generation",
        model: "gpt-4o",
        input: "prompt",
        output: "It arrives Friday.",
        duration_ms: 40,
      },
    ]);
  });

  it("records an explicit user-facing tool message without changing its raw input", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const input = {
        message: "Your order arrives Friday.",
        sendAsVoiceNote: false,
      };
      trace.recordTool({
        name: "send_whatsapp",
        input,
        output: { delivered: true },
        userFacingMessage: input.message,
      });
      trace.recordTool({ name: "write_audit_log", input: { orderId: "123" } });
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      name: "send_whatsapp",
      input: {
        message: "Your order arrives Friday.",
        sendAsVoiceNote: false,
      },
      user_facing_message: "Your order arrives Friday.",
    });
    expect(body.trace.spans[1]).not.toHaveProperty("user_facing_message");
  });

  it("preserves a user-facing message on a live tool handle", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const tool = trace.startTool({
        name: "send_message",
        input: { body: "I found it." },
        userFacingMessage: "I found it.",
      });
      tool.end({ output: { delivered: true } });
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0].user_facing_message).toBe("I found it.");
  });

  it("supports no-argument trace handles with nested shorthand observations", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace();
    const span = trace.startSpan("parent span");
    span.recordTool("tool call");
    await trace.end();

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(body.trace).toMatchObject({
      id: trace.id,
      name: "trace",
    });
    expect(body.trace.spans).toMatchObject([
      {
        id: span.id,
        name: "parent span",
        type: "span",
      },
      {
        parent_id: span.id,
        name: "tool call",
        type: "tool",
      },
    ]);
    expect(body.trace.spans[0]).not.toHaveProperty("duration_ms");
    expect(body.trace.spans[1]).not.toHaveProperty("duration_ms");
  });

  it("does not send a trace handle until it is ended", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace({ name: "support-agent" });
    const span = trace.startSpan("parent span");
    span.recordTool("tool call");
    span.end();

    // Recording spans must not stream partial snapshots; nothing is sent until
    // the trace is explicitly ended.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();

    await trace.end({ output: "done" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.id).toBe(trace.id);
    expect(body.trace.output).toBe("done");
    expect(body.trace.spans).toHaveLength(2);
  });

  it("does not resend a trace when end() is called more than once", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace({ name: "support-agent" });
    trace.startSpan("parent span").end();

    await trace.end({ output: "done" });
    await trace.end({ output: "ignored" });

    // A second end() is a no-op: the append-only ingest API would otherwise
    // duplicate every span on the re-send.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace.output).toBe("done");
  });

  it("gives each callback trace its own id and root when one options object is reused", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock,
    });
    const metadata = { channel: "web" };
    const options = { threadId: "thread-1", metadata };
    const turns = ["turn 1", "turn 2", "turn 3"];

    const traceIds: string[] = [];
    for (const turn of turns) {
      await lemma.trace(options, async (trace) => {
        traceIds.push(trace.id);
        trace.input(turn);
        return `reply to ${turn}`;
      });
    }

    const sent = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(new Set(sent.map((trace) => trace.id)).size).toBe(3);
    expect(sent.map((trace) => trace.id)).toEqual(traceIds);
    expect(
      sent.map((trace) => ({ input: trace.input, output: trace.output })),
    ).toEqual(
      turns.map((turn) => ({ input: turn, output: `reply to ${turn}` })),
    );
    expect(sent.every((trace) => trace.thread_id === "thread-1")).toBe(true);
    expect(options).toStrictEqual({ threadId: "thread-1", metadata });
    expect(options.metadata).toBe(metadata);
    expect(metadata).toStrictEqual({ channel: "web" });
  });

  it("gives each trace handle its own id and root when one options object is reused", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock,
    });
    const options = { threadId: "thread-1" };
    const turns = ["turn 1", "turn 2", "turn 3"];

    // All three are open at once, as with concurrent requests.
    const handles = turns.map((turn) => {
      const handle = lemma.trace(options);
      handle.input(turn);
      handle.userId(`user-${turn}`);
      return handle;
    });
    expect(new Set(handles.map((handle) => handle.id)).size).toBe(3);
    await Promise.all(
      handles.map((handle, index) => handle.end(`reply to ${turns[index]}`)),
    );

    const sent = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    const byId = new Map(sent.map((trace) => [trace.id, trace]));
    expect(byId.size).toBe(3);
    handles.forEach((handle, index) => {
      expect(byId.get(handle.id)).toMatchObject({
        name: "trace",
        input: turns[index],
        output: `reply to ${turns[index]}`,
        thread_id: "thread-1",
        user_id: `user-${turns[index]}`,
      });
    });
    expect(options).toStrictEqual({ threadId: "thread-1" });
  });

  it("keeps an explicit trace id on a reused options object", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock,
    });
    const options = { id: "trace-explicit", name: "support-agent" };

    const handle = lemma.trace(options);
    await handle.end("done");
    await lemma.trace(options, async (trace) => {
      expect(trace.id).toBe("trace-explicit");
      return "done";
    });

    expect(handle.id).toBe("trace-explicit");
    expect(
      fetchMock.mock.calls.map((call) => jsonBody(call).trace.id),
    ).toEqual(["trace-explicit", "trace-explicit"]);
    expect(options).toStrictEqual({
      id: "trace-explicit",
      name: "support-agent",
    });
  });

  it("releases ended trace handles from the client registry", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace({ name: "support-agent" });
    expect(
      (lemma as unknown as { traces: Map<string, unknown> }).traces.has(
        trace.id,
      ),
    ).toBe(true);

    await trace.end({ output: "done" });

    expect(
      (lemma as unknown as { traces: Map<string, unknown> }).traces.has(
        trace.id,
      ),
    ).toBe(false);

    // Detached helpers must not keep working against an ended, unregistered
    // handle — that would imply the registry still retained it.
    const span = lemma.startSpan({ traceId: trace.id, name: "after-end" });
    expect(span.id).toBe("");
    expect(warn).toHaveBeenCalledWith(
      `@uselemma/tracing: unknown trace id "${trace.id}"; skipping span`,
    );
  });

  it("supports client-level detached observations by trace id", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace();
    const span = lemma.startSpan({ traceId: trace.id });
    lemma.recordTool({
      traceId: trace.id,
      parentSpanId: span.id,
      name: "tool call",
    });
    span.end();
    await trace.end();

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(body.trace.name).toBe("trace");
    expect(body.trace.spans).toMatchObject([
      {
        id: span.id,
        name: "span",
        type: "span",
      },
      {
        parent_id: span.id,
        name: "tool call",
        type: "tool",
      },
    ]);
  });

  it("warns and no-ops detached observations without a trace id", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    // @ts-expect-error the traceId key is required
    const span = lemma.recordSpan({ name: "orphan" });
    // @ts-expect-error the traceId key is required
    lemma.recordTool({ name: "orphan tool" });
    // @ts-expect-error the traceId key is required
    lemma.recordGeneration({ name: "orphan generation" });
    const unset = lemma.startSpan({ traceId: undefined, name: "unset" });

    expect(span.id).toBe("");
    expect(unset.id).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "@uselemma/tracing: span handle requires traceId; skipping span",
    );
    expect(warn).toHaveBeenCalledWith(
      "@uselemma/tracing: tool handle requires traceId; skipping tool",
    );
    expect(warn).toHaveBeenCalledWith(
      "@uselemma/tracing: generation handle requires traceId; skipping generation",
    );
  });

  it("warns and no-ops detached observations for unknown trace ids", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const span = lemma.startSpan({ traceId: "missing-trace", name: "orphan" });

    expect(span.id).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '@uselemma/tracing: unknown trace id "missing-trace"; skipping span',
    );
  });

  it("records detached child observations under parentId when parentSpanId is unset", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const trace = lemma.trace();
    const parent = lemma.startSpan({ traceId: trace.id, name: "parent" });
    const span = lemma.startSpan({
      traceId: trace.id,
      parentId: parent.id,
      name: "child span",
    });
    span.end();
    lemma.recordTool({
      traceId: trace.id,
      parentId: parent.id,
      name: "child tool",
    });
    lemma.recordGeneration({
      traceId: trace.id,
      parentId: parent.id,
      parentSpanId: null,
      name: "child generation",
    });
    lemma.recordTool({
      traceId: trace.id,
      parentId: "other-span",
      parentSpanId: parent.id,
      name: "both parents",
    });
    parent.end();
    await trace.end();

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(span.id).not.toBe("");
    expect(
      body.trace.spans.map((s: { name: string; parent_id?: string | null }) => [
        s.name,
        s.parent_id,
      ]),
    ).toEqual([
      ["parent", null],
      ["child span", parent.id],
      ["child tool", parent.id],
      ["child generation", parent.id],
      ["both parents", parent.id],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("flushes failed traces and rethrows the original error", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      lemma.trace("support-agent", async (trace) => {
        trace.recordTool({ name: "lookup", error: new Error("missing") });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.status).toBe("ERROR");
    expect(body.trace.error).toBe("boom");
    expect(body.trace.spans[0]).toMatchObject({
      name: "lookup",
      type: "tool",
      status: "ERROR",
      error: "missing",
    });
  });

  it("fails open when automatic trace ingest returns a non-2xx", async () => {
    captureWarnings();
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      withFakeTimers(() => lemma.trace("support-agent", async () => "ok")),
    ).resolves.toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
  });

  it("rethrows the original error when the failed trace cannot be delivered", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const agentError = new Error("tool timed out");
    captureWarnings();

    await expect(
      withFakeTimers(() =>
        lemma.trace("support-agent", async () => {
          throw agentError;
        }),
      ),
    ).rejects.toBe(agentError);

    // The failed trace was still attempted, and recorded the agent's error.
    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.status).toBe("ERROR");
    expect(body.trace.error).toBe("tool timed out");
  });

  it("rethrows the original error when trace delivery rejects at the transport", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const agentError = new Error("premature termination");
    captureWarnings();

    await expect(
      withFakeTimers(() =>
        lemma.trace("support-agent", async () => {
          throw agentError;
        }),
      ),
    ).rejects.toBe(agentError);
  });

  it("does not resend a successful run as a failed one when ingest fails", async () => {
    // A transport failure must not fabricate an error status on the trace.
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    captureWarnings();
    await expect(
      withFakeTimers(() => lemma.trace("support-agent", async () => "ok")),
    ).resolves.toBe("ok");

    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    for (const call of fetchMock.mock.calls) {
      const body = jsonBody(call);
      expect(body.trace.status).toBeUndefined();
      expect(body.trace.error).toBeUndefined();
      expect(body.trace.output).toBe("ok");
    }
  });

  it("fails open when automatic trace ingest fetch rejects", async () => {
    captureWarnings();
    const fetchMock = vi.fn(async () => {
      throw new Error("network down");
    });
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      withFakeTimers(() => lemma.trace("support-agent", async () => "ok")),
    ).resolves.toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
  });

  it("preserves the callback error when ingest also fails", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    captureWarnings();
    await expect(
      withFakeTimers(() =>
        lemma.trace("support-agent", async () => {
          throw new Error("boom");
        }),
      ),
    ).rejects.toThrow("boom");
  });

  it("resolves TraceHandle.end when ingest fails", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const warn = captureWarnings();
    const trace = lemma.trace({ name: "support-agent" });
    await expect(
      withFakeTimers(() => trace.end({ output: "ok" })),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("ingest sends a self-built trace once, merging by default", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test/",
      fetch: fetchMock as typeof fetch,
    });

    const startedAt = new Date("2026-01-01T00:00:00.000Z");
    const context = new TraceContext({
      id: "trace-1",
      name: "cursor-agent-turn",
      input: "do the thing",
      threadId: "conv-1",
    });
    context.recordTool({ name: "search_docs", durationMs: 25 });
    context.output("done");

    await lemma.ingest(context, { startedAt });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.test/traces/ingest",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer key" }),
      }),
    );
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.project_id).toBe("10000000-0000-0000-0000-000000000001");
    expect(body.trace).toMatchObject({
      id: "trace-1",
      name: "cursor-agent-turn",
      input: "do the thing",
      thread_id: "conv-1",
      output: "done",
      started_at: "2026-01-01T00:00:00.000Z",
    });
    expect(body.trace.spans).toMatchObject([
      { name: "search_docs", type: "tool" },
    ]);
  });

  it("ingest sends each call as its own complete delivery", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const startedAt = new Date("2026-01-01T00:00:00.000Z");

    const context = new TraceContext({ id: "trace-1", name: "turn" });
    context.recordGeneration({ name: "draft", model: "gpt-4o" });
    context.recordTool({ name: "lookup" });
    await lemma.ingest(context, { startedAt });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.id).toBe("trace-1");
    expect(body.trace.started_at).toBe("2026-01-01T00:00:00.000Z");
    expect(body.trace.spans).toMatchObject([
      { name: "draft", type: "generation" },
      { name: "lookup", type: "tool" },
    ]);
  });

  it("ingest throws on a non-2xx response so the caller can retry", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const context = new TraceContext({ id: "trace-1", name: "t" });
    context.recordTool({ name: "lookup" });

    await expect(
      lemma.ingest(context, { startedAt: new Date() }),
    ).rejects.toThrow("failed to ingest trace: ingest returned 503: nope");
    // Producers keep their own retry backlog, so ingest() sends once.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A transport failure must not fabricate an error status on the trace.
    expect(jsonBody(fetchMock.mock.calls[0]).trace.status).toBeUndefined();
  });

  it("ingest throws on a network error so the caller can retry", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const context = new TraceContext({ id: "trace-1", name: "t" });
    await expect(
      lemma.ingest(context, { startedAt: new Date() }),
    ).rejects.toThrow("socket hang up");
    expect(jsonBody(fetchMock.mock.calls[0])).toMatchObject({
      trace: { id: "trace-1", name: "t" },
    });
    expect(jsonBody(fetchMock.mock.calls[0]).trace.status).toBeUndefined();
  });

  it("debug mode logs sanitized span summaries as spans arrive", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test/",
      fetch: fetchMock as typeof fetch,
    });

    enableDebugMode();
    try {
      await lemma.trace(
        { name: "support-agent", input: "secret trace input" },
        async (trace) => {
          trace.recordTool({
            name: "search_docs",
            input: { query: "secret query" },
            output: { status: "secret status" },
            durationMs: 25,
          });
          trace.recordGeneration({
            name: "draft-reply",
            input: "secret prompt",
            output: "secret answer",
            model: "gpt-test",
            durationMs: 40,
          });
          const liveSpanCalls = spy.mock.calls.filter(
            ([message]) => message === "[LEMMA:client] span recorded",
          );
          expect(liveSpanCalls).toHaveLength(2);
          expect(liveSpanCalls[0]?.[1]).toMatchObject({
            span: {
              name: "search_docs",
              type: "tool",
              durationMs: 25,
              hasInput: true,
              hasOutput: true,
              hasError: false,
            },
          });
          expect(liveSpanCalls[1]?.[1]).toMatchObject({
            span: {
              name: "draft-reply",
              type: "generation",
              durationMs: 40,
              model: "gpt-test",
              hasInput: true,
              hasOutput: true,
              hasError: false,
            },
          });
          expect(
            spy.mock.calls.some(
              ([message]) => message === "[LEMMA:client] sending trace",
            ),
          ).toBe(false);
          return "secret result";
        },
      );

      const sendingTraceCall = spy.mock.calls.find(
        ([message]) => message === "[LEMMA:client] sending trace",
      );
      expect(sendingTraceCall?.[1]).toMatchObject({
        name: "support-agent",
        spanCount: 2,
      });
      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).not.toContain("secret query");
      expect(logged).not.toContain("secret prompt");
      expect(logged).not.toContain("secret answer");
      expect(logged).not.toContain("secret result");
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("debug mode logs each span moved under the trace root without changing the payload", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = new TraceContext({ id: "trace-tree", name: "tree" });
    const times = {
      startedAt: "2026-09-03T00:00:01.000Z",
      endedAt: "2026-09-03T00:00:02.000Z",
    };
    ctx.recordSpan({ id: "kept", name: "kept", ...times });
    ctx.recordSpan({ id: "child", parentId: "kept", name: "child", ...times });
    ctx.recordSpan({ id: "orphan", parentId: "gone", name: "orphan", ...times });
    ctx.recordSpan({ id: "self", parentId: "self", name: "self", ...times });
    ctx.recordSpan({ id: "cyc-a", parentId: "cyc-b", name: "a", ...times });
    ctx.recordSpan({ id: "cyc-b", parentId: "cyc-a", name: "b", ...times });
    const build = () =>
      ctx.toPayload(
        LEMMA_PROJECT_ID,
        new Date("2026-09-03T00:00:00.000Z"),
        new Date("2026-09-03T00:00:03.000Z"),
      );
    const moved = () =>
      spy.mock.calls
        .filter(
          ([message]) => message === "[LEMMA:client] span moved under the trace root",
        )
        .map(([, data]) => data);

    try {
      const quiet = build();
      expect(moved()).toEqual([]);

      enableDebugMode();
      const debugged = build();

      expect(debugged).toEqual(quiet);
      expect(moved()).toEqual([
        {
          traceId: "trace-tree",
          spanId: "orphan",
          name: "orphan",
          parentId: "gone",
          reason: "missing",
        },
        {
          traceId: "trace-tree",
          spanId: "self",
          name: "self",
          parentId: "self",
          reason: "self",
        },
        {
          traceId: "trace-tree",
          spanId: "cyc-a",
          name: "a",
          parentId: "cyc-b",
          reason: "cycle",
        },
      ]);
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("debug mode logs what normalizing a generation's messages dropped or filled in, without changing the payload", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const times = {
      startedAt: "2026-09-03T00:00:01.000Z",
      endedAt: "2026-09-03T00:00:02.000Z",
    };
    const record = () => {
      const ctx = new TraceContext({ id: "trace-messages", name: "messages" });
      ctx.recordGeneration({
        id: "gen-recorded",
        name: "recorded",
        llmInputMessages: [{ role: "bot", content: "hi" }, null],
        llmOutputMessages: ["done"],
        ...times,
      });
      ctx.recordGeneration({
        id: "gen-clean",
        name: "clean",
        llmInputMessages: [{ role: "user", content: "hi" }],
        ...times,
      });
      const started = ctx.startGeneration({
        id: "gen-started",
        name: "started",
        llmInputMessages: [{ role: "tool", content: "42" }],
        startedAt: times.startedAt,
      });
      started.end({ endedAt: times.endedAt });
      return ctx.toPayload(
        LEMMA_PROJECT_ID,
        new Date("2026-09-03T00:00:00.000Z"),
        new Date("2026-09-03T00:00:03.000Z"),
      );
    };
    const normalized = () =>
      spy.mock.calls
        .filter(
          ([message]) =>
            message === "[LEMMA:client] generation messages normalized",
        )
        .map(([, data]) => data);

    try {
      const quiet = record();
      expect(normalized()).toEqual([]);

      enableDebugMode();
      const debugged = record();

      expect(debugged).toEqual(quiet);
      expect(normalized()).toEqual([
        {
          traceId: "trace-messages",
          spanId: "gen-recorded",
          name: "recorded",
          llmInputMessages: {
            droppedItems: 1,
            defaultedRoles: 1,
            madeUpToolCallIds: 0,
          },
          llmOutputMessages: {
            droppedItems: 0,
            defaultedRoles: 1,
            madeUpToolCallIds: 0,
          },
        },
        {
          traceId: "trace-messages",
          spanId: "gen-started",
          name: "started",
          llmInputMessages: {
            droppedItems: 0,
            defaultedRoles: 0,
            madeUpToolCallIds: 1,
          },
        },
      ]);
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("debug mode logs live span handles when they start and end", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test/",
      fetch: fetchMock as typeof fetch,
    });

    enableDebugMode();
    try {
      await lemma.trace("support-agent", async (trace) => {
        const span = trace.startTool({
          name: "search_docs",
          input: { query: "secret query" },
        });
        expect(spy.mock.calls.at(-1)).toMatchObject([
          "[LEMMA:client] span started",
          {
            span: {
              id: span.id,
              name: "search_docs",
              type: "tool",
              hasInput: true,
              hasOutput: false,
              hasError: false,
            },
          },
        ]);

        span.end({ output: { status: "secret status" }, durationMs: 25 });
        expect(spy.mock.calls.at(-1)).toMatchObject([
          "[LEMMA:client] span ended",
          {
            span: {
              id: span.id,
              name: "search_docs",
              type: "tool",
              durationMs: 25,
              hasInput: true,
              hasOutput: true,
              hasError: false,
            },
          },
        ]);
        return "ok";
      });

      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).not.toContain("secret query");
      expect(logged).not.toContain("secret status");
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("logs init config once when debug mode is enabled", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    enableDebugMode();
    try {
      const lemma = new Lemma({
        apiKey: "sk_test_12345678",
        projectId: "10000000-0000-0000-0000-000000000001",
        baseUrl: "http://localhost:8000",
      });
      // Second construct on a different instance still logs (per-instance banner).
      new Lemma({
        apiKey: "sk_test_12345678",
        projectId: "10000000-0000-0000-0000-000000000001",
      });
      // Same instance does not re-log.
      (
        lemma as unknown as { logInitConfigOnce: () => void }
      ).logInitConfigOnce();

      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[0]?.[1]).toMatchObject({
        baseUrl: "http://localhost:8000",
        projectId: "10000000-0000-0000-0000-000000000001",
        apiKey: "...5678",
        ingestPath: "/traces/ingest",
        expectedSuccessStatus: 201,
        warnings: expect.arrayContaining([
          "baseUrl is not production (https://api.uselemma.ai)",
        ]),
      });
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("logs ingest failure hints and response headers in debug mode", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    enableDebugMode();
    const fetchMock = vi.fn(
      async () =>
        new Response("rate limited", {
          status: 429,
          headers: { "cf-ray": "ray-429", server: "cloudflare" },
        }),
    );
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    captureWarnings();

    try {
      await expect(
        withFakeTimers(() =>
          lemma.trace({ name: "support-agent" }, async () => "ok"),
        ),
      ).resolves.toBe("ok");

      const failedLog = spy.mock.calls.find((call) =>
        String(call[0]).includes("trace ingest failed"),
      );
      expect(failedLog?.[1]).toMatchObject({
        status: 429,
        hint: "ingest rate limit exceeded; lower the trace rate if it persists",
        "cf-ray": "ray-429",
        server: "cloudflare",
        projectId: "10000000-0000-0000-0000-000000000001",
      });
      const retryLog = spy.mock.calls.find((call) =>
        String(call[0]).includes("retrying trace ingest"),
      );
      expect(retryLog?.[1]).toMatchObject({
        attempt: 1,
        maxAttempts: INGEST_MAX_ATTEMPTS,
      });
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("logs trace ingest failed when fetch rejects", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    enableDebugMode();
    const fetchMock = vi.fn(async () => {
      throw new Error("network down");
    });
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });
    captureWarnings();

    try {
      await expect(
        withFakeTimers(() =>
          lemma.trace({ name: "support-agent" }, async () => "ok"),
        ),
      ).resolves.toBe("ok");

      const failedLog = spy.mock.calls.find((call) =>
        String(call[0]).includes("trace ingest failed"),
      );
      expect(failedLog?.[1]).toMatchObject({
        error: "network down",
        projectId: "10000000-0000-0000-0000-000000000001",
      });
    } finally {
      disableDebugMode();
      spy.mockRestore();
    }
  });

  it("debugSmokeTest returns structured delivery diagnostics", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("{}", {
          status: 201,
          headers: { "cf-ray": "ray-smoke", server: "cloudflare" },
        }),
    );
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    const result = await lemma.debugSmokeTest();

    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({
      baseUrl: "https://api.example.test",
      projectId: "10000000-0000-0000-0000-000000000001",
      apiKeySuffix: "...5678",
    });
    expect(result.ingest).toMatchObject({
      status: 201,
      projectId: "10000000-0000-0000-0000-000000000001",
      responseHeaders: { "cf-ray": "ray-smoke", server: "cloudflare" },
    });
    expect(result.hints).toContain(
      `ingest returned 201; confirm it arrived on your project's Traces page in the Lemma dashboard (trace lemma-debug-smoke-test, ID ${result.ingest?.traceId})`,
    );
  });

  it("debugSmokeTest is ok after a 201 without requesting ingest-status", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response("{}", { status: 201, headers: { "cf-ray": "ray-smoke" } }),
    );
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    const result = await lemma.debugSmokeTest();

    expect(result.ok).toBe(true);
    expect(result.ingestStatus).toBeUndefined();
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://api.example.test/traces/ingest",
    ]);
  });

  it("debugSmokeTest is not ok on a 2xx other than 201", async () => {
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: (async () =>
        new Response("{}", {
          status: 202,
          headers: { "cf-ray": "ray-smoke" },
        })) as typeof fetch,
    });

    const result = await lemma.debugSmokeTest();

    expect(result.ok).toBe(false);
    expect(result.ingest).toMatchObject({
      status: 202,
      warnings: ["expected status 201, got 202"],
    });
    expect(
      result.hints.some((hint) => hint.startsWith("ingest returned 201")),
    ).toBe(false);
  });

  it("debugSmokeTest names what ingest rejected in a 400", async () => {
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: (async () =>
        new Response(JSON.stringify({ detail: "span.name is required" }), {
          status: 400,
        })) as typeof fetch,
    });

    const result = await lemma.debugSmokeTest();

    expect(result.ok).toBe(false);
    expect(result.hints).toContain("span.name is required");
  });

  it("debugSmokeTest names a wrong project ID and repeats what ingest said", async () => {
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: (async () =>
        new Response(JSON.stringify({ detail: "Project not found" }), {
          status: 404,
        })) as typeof fetch,
    });

    const result = await lemma.debugSmokeTest();

    expect(result.ok).toBe(false);
    expect(result.hints).toContain(
      "check LEMMA_PROJECT_ID, and that the API key can access that project",
    );
    expect(result.hints).toContain("ingest said: Project not found");
  });

  it("debugSmokeTest names a network error's cause", async () => {
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: (async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(
            new Error("connect ECONNREFUSED 127.0.0.1:443"),
            {
              code: "ECONNREFUSED",
            },
          ),
        });
      }) as typeof fetch,
    });

    const result = await lemma.debugSmokeTest();

    expect(result.ok).toBe(false);
    expect(result.hints).toContain(
      "ingest request failed (network error): TypeError: fetch failed (connect ECONNREFUSED 127.0.0.1:443)",
    );
  });

  it("debugSmokeTest keeps a rejection's status when its body stalls", async () => {
    const stalledBody = new ReadableStream<Uint8Array>({ start() {} });
    const lemma = new Lemma({
      apiKey: "sk_test_12345678",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: (async () =>
        new Response(stalledBody, { status: 400 })) as typeof fetch,
    });

    const { result, elapsedMs } = await timed(() => lemma.debugSmokeTest());

    expect(result.ok).toBe(false);
    expect(result.ingest).toMatchObject({ status: 400 });
    expect(result.hints).toContain("ingest rejected the payload as invalid");
    expect(elapsedMs).toBeLessThanOrEqual(INGEST_REQUEST_TIMEOUT_MS);
  });

  it("LEMMA_DEBUG_VERIFY sends only the ingest request and logs a one-time note", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    enableDebugMode();
    resetDebugVerifyNotice();
    process.env["LEMMA_DEBUG_VERIFY"] = "true";
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 201 }),
    );
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    try {
      await lemma.trace({ name: "verify-path" }, async () => "ok");
      expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
        "https://api.example.test/traces/ingest",
      ]);

      await lemma.trace({ name: "verify-path" }, async () => "ok");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const notes = spy.mock.calls.filter(
        (call) => call[0] === `[LEMMA:verify] ${DEBUG_VERIFY_REMOVED_MESSAGE}`,
      );
      expect(notes).toHaveLength(1);
    } finally {
      disableDebugMode();
      resetDebugVerifyNotice();
      delete process.env["LEMMA_DEBUG_VERIFY"];
      spy.mockRestore();
    }
  });

  it("LEMMA_DEBUG_VERIFY alone (debug mode off) logs nothing and sends one request", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    resetDebugVerifyNotice();
    process.env["LEMMA_DEBUG_VERIFY"] = "true";
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 201 }),
    );
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    try {
      await lemma.trace({ name: "no-verify" }, async () => "ok");
      expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
        "https://api.example.test/traces/ingest",
      ]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      resetDebugVerifyNotice();
      delete process.env["LEMMA_DEBUG_VERIFY"];
      spy.mockRestore();
    }
  });

  describe("release", () => {
    const previousRelease = process.env.LEMMA_RELEASE;

    afterEach(() => {
      if (previousRelease === undefined) {
        delete process.env.LEMMA_RELEASE;
      } else {
        process.env.LEMMA_RELEASE = previousRelease;
      }
    });

    function client(options: ConstructorParameters<typeof Lemma>[0] = {}) {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const lemma = new Lemma({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
        ...options,
      });
      return { lemma, fetchMock };
    }

    async function sendTrace(lemma: Lemma) {
      await lemma.trace({ name: "support-agent" }, async () => "ok");
    }

    it("stamps constructor release on every ingest payload", async () => {
      const { lemma, fetchMock } = client({ release: "1.8.3" });
      await sendTrace(lemma);
      await sendTrace(lemma);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
      expect(jsonBody(fetchMock.mock.calls[1]).trace.release).toBe("1.8.3");
    });

    it("uses LEMMA_RELEASE when the constructor omits release", async () => {
      process.env.LEMMA_RELEASE = "env-1.0.0";
      const { lemma, fetchMock } = client();
      await sendTrace(lemma);
      expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("env-1.0.0");
    });

    it("lets an explicit constructor release win over LEMMA_RELEASE", async () => {
      process.env.LEMMA_RELEASE = "env-1.0.0";
      const { lemma, fetchMock } = client({ release: "1.8.3" });
      await sendTrace(lemma);
      expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
    });

    it("omits the field for empty, whitespace, and invalid values", async () => {
      for (const release of [
        "",
        "   ",
        "v1\n2",
        "v1\t2",
        "v1\r2",
        "a".repeat(201),
      ]) {
        const { lemma, fetchMock } = client({ release });
        await sendTrace(lemma);
        expect(jsonBody(fetchMock.mock.calls[0])).not.toHaveProperty(
          "trace.release",
        );
      }
    });

    it("does not fall back to LEMMA_RELEASE when an explicit empty release is passed", async () => {
      process.env.LEMMA_RELEASE = "env-1.0.0";
      const { lemma, fetchMock } = client({ release: "" });
      await sendTrace(lemma);
      expect(jsonBody(fetchMock.mock.calls[0])).not.toHaveProperty(
        "trace.release",
      );
    });

    it("trims constructor and env values before stamping", async () => {
      const trimmed = client({ release: "  1.8.3  " });
      await sendTrace(trimmed.lemma);
      expect(jsonBody(trimmed.fetchMock.mock.calls[0]).trace.release).toBe(
        "1.8.3",
      );

      process.env.LEMMA_RELEASE = "  env-1.0.0  ";
      const fromEnv = client();
      await sendTrace(fromEnv.lemma);
      expect(jsonBody(fromEnv.fetchMock.mock.calls[0]).trace.release).toBe(
        "env-1.0.0",
      );
    });

    it("stamps release on ingest() payloads", async () => {
      const { lemma, fetchMock } = client({ release: "1.8.3" });
      const context = new TraceContext({ id: "trace-1", name: "turn" });
      await lemma.ingest(context, { startedAt: new Date() });
      expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
    });
  });

  describe("baseUrl", () => {
    const previousBaseUrl = process.env.LEMMA_BASE_URL;

    afterEach(() => {
      if (previousBaseUrl === undefined) {
        delete process.env.LEMMA_BASE_URL;
      } else {
        process.env.LEMMA_BASE_URL = previousBaseUrl;
      }
    });

    async function sendTrace(
      options: ConstructorParameters<typeof Lemma>[0] = {},
    ) {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const lemma = new Lemma({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
        ...options,
      });
      await lemma.trace({ name: "support-agent" }, async () => "ok");
      return fetchMock;
    }

    it("sends to production when neither baseUrl nor LEMMA_BASE_URL is set", async () => {
      delete process.env.LEMMA_BASE_URL;
      expect(await sendTrace()).toHaveBeenCalledWith(
        "https://api.uselemma.ai/traces/ingest",
        expect.anything(),
      );
    });

    it("uses LEMMA_BASE_URL when the constructor omits baseUrl", async () => {
      process.env.LEMMA_BASE_URL = "https://dev.api.example.test/";
      expect(await sendTrace()).toHaveBeenCalledWith(
        "https://dev.api.example.test/traces/ingest",
        expect.anything(),
      );
    });

    it("lets an explicit baseUrl win over LEMMA_BASE_URL", async () => {
      process.env.LEMMA_BASE_URL = "https://dev.api.example.test";
      expect(
        await sendTrace({ baseUrl: "https://api.example.test" }),
      ).toHaveBeenCalledWith(
        "https://api.example.test/traces/ingest",
        expect.anything(),
      );
    });

    it("sends to production when LEMMA_BASE_URL is empty", async () => {
      for (const value of ["", "   "]) {
        process.env.LEMMA_BASE_URL = value;
        expect(await sendTrace()).toHaveBeenCalledWith(
          "https://api.uselemma.ai/traces/ingest",
          expect.anything(),
        );
      }
    });
  });
});
