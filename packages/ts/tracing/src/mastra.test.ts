import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureWarnings, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma } from "./client";
import { disableDebugMode } from "./debug-mode";
import { resetIntegrationClientErrors } from "./integration-client";
import {
  LemmaMastraExporter,
  mastra,
  type MastraExportedSpan,
  type MastraTracingEvent,
} from "./mastra";

function span(partial: Partial<MastraExportedSpan> & Pick<MastraExportedSpan, "id" | "name" | "type">): MastraExportedSpan {
  return {
    traceId: "trace_mastra_1",
    isRootSpan: false,
    isEvent: false,
    startTime: "2026-06-29T10:00:00.000Z",
    endTime: "2026-06-29T10:00:00.100Z",
    ...partial,
  };
}

async function emit(
  exporter: LemmaMastraExporter,
  type: MastraTracingEvent["type"],
  exportedSpan: MastraExportedSpan,
) {
  await exporter.exportTracingEvent({ type, exportedSpan });
  if (exportedSpan.isRootSpan) await exporter.flush();
}

describe("mastra / LemmaMastraExporter", () => {
  beforeEach(() => {
    disableDebugMode();
    resetIntegrationClientErrors();
  });

  afterEach(() => {
    disableDebugMode();
    vi.restoreAllMocks();
  });

  it("records deep nesting, full-message generations, and tools under one trace", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      agentName: "support-agent",
    });

    const messages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "where is my order?" },
    ];

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_1",
        name: "model-generation",
        type: "model_generation",
        parentSpanId: "root_1",
        startTime: "2026-06-29T10:00:00.000Z",
        endTime: "2026-06-29T10:00:00.200Z",
        input: messages,
        output: { role: "assistant", content: "It arrives Friday." },
        attributes: {
          model: "gpt-4o",
          provider: "openai",
          parameters: { temperature: 0.2 },
        },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "step_1",
        name: "model-step",
        type: "model_step",
        parentSpanId: "gen_1",
        startTime: "2026-06-29T10:00:00.010Z",
        endTime: "2026-06-29T10:00:00.080Z",
        input: messages,
        output: { role: "assistant", content: "calling tool" },
        attributes: { model: "gpt-4o", provider: "openai" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_1",
        name: "search_docs",
        type: "tool_call",
        parentSpanId: "gen_1",
        startTime: "2026-06-29T10:00:00.090Z",
        endTime: "2026-06-29T10:00:00.150Z",
        input: { query: "order" },
        output: [{ title: "Shipping" }],
        entityId: "search_docs",
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_1",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        startTime: "2026-06-29T10:00:00.000Z",
        endTime: "2026-06-29T10:00:00.220Z",
        input: "where is my order?",
        output: "It arrives Friday.",
        metadata: { threadId: "thread-1", userId: "user-1" },
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      id: "trace_mastra_1",
      name: "support-agent",
      input: "where is my order?",
      output: "It arrives Friday.",
      thread_id: "thread-1",
      user_id: "user-1",
      duration_ms: 220,
    });
    expect(body.trace.spans).toMatchObject([
      {
        id: "gen_1",
        name: "model-generation",
        type: "generation",
        input: messages,
        output: { role: "assistant", content: "It arrives Friday." },
        model: "gpt-4o",
        attributes: {
          "llm.provider": "openai",
          "llm.input_messages.0.message.role": "system",
          "llm.input_messages.1.message.role": "user",
          "mastra.span_type": "model_generation",
        },
      },
      {
        id: "step_1",
        parent_id: "gen_1",
        type: "generation",
        name: "model-step",
      },
      {
        id: "tool_1",
        parent_id: "gen_1",
        type: "tool",
        tool_name: "search_docs",
        input: { query: "order" },
        output: [{ title: "Shipping" }],
      },
    ]);
    expect(
      Date.parse(body.trace.spans[0].ended_at) -
        Date.parse(body.trace.spans[0].started_at),
    ).toBe(200);
    expect(
      Date.parse(body.trace.spans[2].ended_at) -
        Date.parse(body.trace.spans[2].started_at),
    ).toBe(60);
  });

  it("records root and child errors without inventing outputs", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = new LemmaMastraExporter({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_err",
        name: "lookup",
        type: "tool_call",
        parentSpanId: "root_err",
        input: { id: "1843" },
        errorInfo: { message: "order not found" },
        entityId: "lookup",
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_err",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "find my order",
        errorInfo: { message: "agent failed" },
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      status: "ERROR",
      error: "agent failed",
      input: "find my order",
    });
    expect(body.trace).not.toHaveProperty("output");
    expect(body.trace.spans[0]).toMatchObject({
      type: "tool",
      status: "ERROR",
      error: "order not found",
      input: { id: "1843" },
    });
    expect(body.trace.spans[0]).not.toHaveProperty("output");
  });

  it("keeps the failure when errorInfo carries no message", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = new LemmaMastraExporter({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_bare_err",
        name: "lookup",
        type: "tool_call",
        parentSpanId: "root_bare_err",
        input: { id: "1843" },
        errorInfo: { message: "", category: "USER" },
        entityId: "lookup",
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_bare_err",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "find my order",
        errorInfo: { message: "" },
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({ status: "ERROR", error: "Error" });
    expect(body.trace).not.toHaveProperty("output");
    expect(body.trace.spans[0]).toMatchObject({
      status: "ERROR",
      error: "USER error (no message)",
    });
  });

  it("attaches orphan children directly under the trace root", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "orphan_tool",
        name: "search",
        type: "tool_call",
        // Parent was an internal span Mastra never exported.
        parentSpanId: "hidden_internal",
        input: { q: "x" },
        output: { ok: true },
        entityName: "search",
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_orphan",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      id: "orphan_tool",
      type: "tool",
    });
    expect(body.trace.spans[0].parent_id).toBeUndefined();
  });

  it("resolves threadId and userId from requestContext resourceId fallback", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_ctx",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
        requestContext: {
          threadId: "mem-thread",
          resourceId: "resource-user",
        },
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      thread_id: "mem-thread",
      user_id: "resource-user",
    });
  });

  it("records inputs and outputs on the root and its spans", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_priv",
        name: "model-generation",
        type: "model_generation",
        parentSpanId: "root_priv",
        input: [{ role: "user", content: "secret" }],
        output: { role: "assistant", content: "secret-out" },
        attributes: { model: "gpt-4o", provider: "openai" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_priv",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "secret",
        output: "secret-out",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.input).toBe("secret");
    expect(body.trace.output).toBe("secret-out");
    expect(body.trace.spans[0].input).toEqual([
      { role: "user", content: "secret" },
    ]);
    expect(body.trace.spans[0].output).toEqual({
      role: "assistant",
      content: "secret-out",
    });
    expect(body.trace.spans[0].model).toBe("gpt-4o");
  });

  it("buffers event spans on span_started and ignores span_updated", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_started",
      span({
        id: "event_1",
        name: "chunk",
        type: "model_chunk",
        parentSpanId: "root_event",
        isEvent: true,
        endTime: undefined,
        input: { text: "hi" },
      }),
    );
    await emit(
      exporter,
      "span_updated",
      span({
        id: "root_event",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_event",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toHaveLength(1);
    expect(body.trace.spans[0]).toMatchObject({
      id: "event_1",
      type: "span",
      name: "chunk",
    });
  });

  it("dedupes event spans that arrive on both span_started and span_ended", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_started",
      span({
        id: "event_dup",
        name: "chunk",
        type: "model_chunk",
        parentSpanId: "root_dup",
        isEvent: true,
        endTime: undefined,
        output: { text: "partial" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "event_dup",
        name: "chunk",
        type: "model_chunk",
        parentSpanId: "root_dup",
        isEvent: true,
        output: { text: "final" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_dup",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toHaveLength(1);
    expect(body.trace.spans[0]).toMatchObject({
      id: "event_dup",
      output: { text: "final" },
    });
  });

  it("marks soft MCP tool errors as ERROR without inventing output", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "mcp_1",
        name: "lookup",
        type: "mcp_tool_call",
        parentSpanId: "root_mcp",
        input: { id: "1843" },
        output: {
          isError: true,
          content: [{ type: "text", text: "order not found" }],
        },
        entityId: "lookup",
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_mcp",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "find my order",
        output: "failed",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "tool",
      status: "ERROR",
      error: "order not found",
      input: { id: "1843" },
    });
    expect(body.trace.spans[0]).not.toHaveProperty("output");
  });

  it("extracts the latest user message as root input and preserves Mastra wall times", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_messages",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        startTime: "2026-06-29T10:00:00.000Z",
        endTime: "2026-06-29T10:00:02.500Z",
        input: {
          messages: [
            { role: "system", content: "You are helpful." },
            { role: "user", content: "first turn" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "Where is my order #1843?" },
          ],
        },
        output: "It arrives Friday.",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      input: "Where is my order #1843?",
      output: "It arrives Friday.",
      duration_ms: 2500,
      started_at: "2026-06-29T10:00:00.000Z",
      ended_at: "2026-06-29T10:00:02.500Z",
    });
  });

  it("sets llmInputMessages from Mastra { messages } generation input and text output", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const messages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "where is my order?" },
    ];

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_wrapped",
        name: "llm: 'gpt-4o'",
        type: "model_generation",
        parentSpanId: "root_wrapped",
        input: { messages },
        output: { text: "It arrives Friday.", usage: { totalTokens: 12 } },
        attributes: { model: "gpt-4o", provider: "openai" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_wrapped",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: { messages },
        output: "It arrives Friday.",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.input).toBe("where is my order?");
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      input: { messages },
      attributes: {
        "llm.input_messages.0.message.role": "system",
        "llm.input_messages.0.message.content": "You are helpful.",
        "llm.input_messages.1.message.role": "user",
        "llm.input_messages.1.message.content": "where is my order?",
        "llm.output_messages.0.message.role": "assistant",
        "llm.output_messages.0.message.content": "It arrives Friday.",
      },
    });
    // totalTokens alone is not enough — do not invent an input/output split.
    expect(body.trace.spans[0]).not.toHaveProperty("usage");
  });

  it("extracts Mastra usage when input/output tokens are present", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_usage",
        name: "llm: 'gpt-4o'",
        type: "model_generation",
        parentSpanId: "root_usage",
        input: [{ role: "user", content: "hi" }],
        output: {
          text: "hello",
          usage: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 2 },
        },
        attributes: { model: "gpt-4o", provider: "openai" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_usage",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 2,
      },
      attributes: {
        "llm.provider": "openai",
        "lemma.sdk.integration": "mastra",
        "gen_ai.usage.input_tokens": 10,
        "gen_ai.usage.output_tokens": 4,
      },
    });
  });

  it("stamps generate result usage when the exported span omits it", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_result_usage",
        name: "llm: 'gpt-4o'",
        type: "model_generation",
        parentSpanId: "root_result_usage",
        input: [{ role: "user", content: "hi" }],
        output: { text: "hello" },
        attributes: { model: "gpt-4o", provider: "openai" },
      }),
    );
    exporter.recordResult({ usage: { inputTokens: 10, outputTokens: 4 } });
    await exporter.exportTracingEvent({
      type: "span_ended",
      exportedSpan: span({
        id: "root_result_usage",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    });
    await exporter.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      usage: { input_tokens: 10, output_tokens: 4 },
    });
  });

  it("omits usage when the exported span and generate result have no token facts", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_no_usage",
        name: "llm: 'gpt-4o'",
        type: "model_generation",
        parentSpanId: "root_no_usage",
        output: { text: "hello", usage: { totalTokens: 12 } },
        attributes: { model: "gpt-4o" },
      }),
    );
    exporter.recordResult({ usage: { totalTokens: 12 } });
    await exporter.exportTracingEvent({
      type: "span_ended",
      exportedSpan: span({
        id: "root_no_usage",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    });
    await exporter.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).not.toHaveProperty("usage");
  });

  it("resolves toolName from entityId/entityName and tool: span names", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_entity",
        name: "tool: 'search_docs'",
        type: "tool_call",
        parentSpanId: "root_tool_id",
        entityId: "search_docs",
        entityName: "Search Docs",
        input: { query: "order" },
        output: { ok: true },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_name_only",
        name: "tool: 'lookup'",
        type: "tool_call",
        parentSpanId: "root_tool_id",
        entityName: "lookup",
        input: { id: "1" },
        output: { ok: true },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_parsed",
        name: "tool: 'parse_me'",
        type: "tool_call",
        parentSpanId: "root_tool_id",
        input: {},
        output: { ok: true },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_tool_id",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toMatchObject([
      { id: "tool_entity", tool_name: "search_docs" },
      { id: "tool_name_only", tool_name: "lookup" },
      { id: "tool_parsed", tool_name: "parse_me" },
    ]);
  });

  it("resolves the trace name from entityId, entityName, or the run span name", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    const roots = [
      {
        expected: "slack-agent",
        traceId: "trace_entity_id",
        id: "root_entity_id",
        name: "agent run: 'slack-agent'",
        type: "agent_run",
        entityId: "slack-agent",
        entityName: "Slack Agent",
      },
      {
        expected: "Behavior Issue Explorer",
        traceId: "trace_entity_name",
        id: "root_entity_name",
        name: "agent run: 'slack-agent'",
        type: "agent_run",
        entityName: "Behavior Issue Explorer",
      },
      {
        expected: "slack-agent",
        traceId: "trace_agent_span_name",
        id: "root_agent_span_name",
        name: "agent run: 'slack-agent'",
        type: "agent_run",
      },
      {
        expected: "learn-agent-investigation",
        traceId: "trace_workflow_span_name",
        id: "root_workflow_span_name",
        name: "workflow run: 'learn-agent-investigation'",
        type: "workflow_run",
      },
      {
        expected: "agent-run",
        traceId: "trace_unparseable",
        id: "root_unparseable",
        name: "agent-run",
        type: "agent_run",
      },
    ];

    for (const { expected: _expected, ...root } of roots) {
      await emit(
        exporter,
        "span_ended",
        span({ isRootSpan: true, input: "hi", output: "hello", ...root }),
      );
    }

    expect(fetchMock).toHaveBeenCalledTimes(roots.length);
    roots.forEach(({ expected }, index) => {
      expect(jsonBody(fetchMock.mock.calls[index]).trace.name).toBe(expected);
    });
  });

  it("lets the agentName option override the resolved trace name", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      agentName: "support-agent",
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_override",
        name: "agent run: 'slack-agent'",
        type: "agent_run",
        isRootSpan: true,
        entityId: "slack-agent",
        input: "hi",
        output: "hello",
      }),
    );

    expect(jsonBody(fetchMock.mock.calls[0]).trace.name).toBe("support-agent");
  });

  it("marks attributes.success false tool spans as ERROR with output message", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_soft",
        name: "tool: 'validate'",
        type: "tool_call",
        parentSpanId: "root_soft",
        entityId: "validate",
        input: { value: "" },
        output: { message: "value is required" },
        attributes: { success: false },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_soft_validation",
        name: "tool: 'ship'",
        type: "tool_call",
        parentSpanId: "root_soft",
        entityId: "ship",
        input: { qty: -1 },
        // Mastra ValidationError shape from validateToolInput/Output.
        output: {
          error: true,
          message:
            "Tool input validation failed for ship. Please fix the following errors and try again:\n- qty: Number must be greater than 0",
          validationErrors: { errors: [], fields: {} },
        },
        attributes: { success: false },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_soft_mcp",
        name: "tool: 'lookup'",
        type: "mcp_tool_call",
        parentSpanId: "root_soft",
        entityId: "lookup",
        input: { id: "1843" },
        output: {
          isError: true,
          content: [{ type: "text", text: "order not found" }],
        },
        attributes: { success: false },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "tool_soft_empty",
        name: "tool: 'empty'",
        type: "tool_call",
        parentSpanId: "root_soft",
        entityId: "empty",
        input: {},
        attributes: { success: false },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_soft",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "validate this",
        output: "failed",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      id: "tool_soft",
      type: "tool",
      status: "ERROR",
      error: "value is required",
      input: { value: "" },
    });
    expect(body.trace.spans[0]).not.toHaveProperty("output");
    expect(body.trace.spans[1]).toMatchObject({
      id: "tool_soft_validation",
      type: "tool",
      status: "ERROR",
      error:
        "Tool input validation failed for ship. Please fix the following errors and try again:\n- qty: Number must be greater than 0",
    });
    expect(body.trace.spans[1]).not.toHaveProperty("output");
    expect(body.trace.spans[2]).toMatchObject({
      id: "tool_soft_mcp",
      type: "tool",
      status: "ERROR",
      error: "order not found",
    });
    expect(body.trace.spans[2]).not.toHaveProperty("output");
    expect(body.trace.spans[3]).toMatchObject({
      id: "tool_soft_empty",
      type: "tool",
      status: "ERROR",
      error: "Tool failed",
    });
  });

  it("extracts latest user message from a bare root message array", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_bare",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "second turn" },
        ],
        output: "done",
      }),
    );

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.input).toBe("second turn");
  });

  it("awaits outstanding deliveries on flush/shutdown", async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await exporter.exportTracingEvent({
      type: "span_ended",
      exportedSpan: span({
        id: "root_flush",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    });

    const flushPromise = exporter.flush();
    let flushed = false;
    void flushPromise.then(() => {
      flushed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resolveFetch).toBeTypeOf("function");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(flushed).toBe(false);

    resolveFetch?.(new Response("{}", { status: 201 }));
    await flushPromise;
    expect(flushed).toBe(true);
    await exporter.shutdown();
  });

  describe("when a trace can't be sent", () => {
    const root = (id: string) =>
      span({
        id,
        traceId: `trace_${id}`,
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("logs a missing API key once and keeps the host process running", async () => {
      vi.stubEnv("LEMMA_API_KEY", "");
      vi.stubEnv("LEMMA_PROJECT_ID", "");
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnings = captureWarnings();

      // A throw inside the delivery macrotask is an uncaughtException, and
      // flush() would never settle.
      await emit(new LemmaMastraExporter(), "span_ended", root("root_1"));
      const second = mastra();
      await emit(second, "span_ended", root("root_2"));
      await second.shutdown();

      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toContain(
        "LemmaMastraExporter can't send traces: Missing LEMMA_API_KEY. Set LEMMA_API_KEY and LEMMA_PROJECT_ID",
      );
      expect(warnings).not.toHaveBeenCalled();
    });

    it("names a missing project ID", async () => {
      vi.stubEnv("LEMMA_PROJECT_ID", "");
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      await emit(mastra({ apiKey: "key" }), "span_ended", root("root_project"));

      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toContain(
        "can't send traces: Missing LEMMA_PROJECT_ID.",
      );
    });

    it("reports a trace it fails to build as dropped", async () => {
      const warnings = captureWarnings();
      const lemma = new Lemma({ apiKey: "key", projectId: LEMMA_PROJECT_ID });
      vi.spyOn(lemma, "trace").mockImplementation(() => {
        throw new TypeError("crypto is not defined");
      });
      const exporter = mastra({ lemma });

      await emit(exporter, "span_ended", root("root_build"));

      expect(warnings).toHaveBeenCalledTimes(1);
      expect(warnings.mock.calls[0][0]).toContain(
        "dropped trace trace_root_build before sending: TypeError: crypto is not defined.",
      );
    });
  });

  it("forwards release onto the ingest payload", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      release: "1.8.3",
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_release",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
  });

  it("copies model_name from attributes onto the generation span", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_model_name",
        name: "model-generation",
        type: "model_generation",
        parentSpanId: "root_model_name",
        input: [{ role: "user", content: "hi" }],
        output: { role: "assistant", content: "hello" },
        attributes: { model_name: "gpt-4o-mini", provider: "openai" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_model_name",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "hello",
      }),
    );

    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).toMatchObject({
      type: "generation",
      model: "gpt-4o-mini",
      attributes: {
        "llm.model_name": "gpt-4o-mini",
        "gen_ai.request.model": "gpt-4o-mini",
        "ai.model.id": "gpt-4o-mini",
      },
    });
  });

  it("does not treat string generation output as a model id", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const exporter = mastra({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await emit(
      exporter,
      "span_ended",
      span({
        id: "gen_string_output",
        name: "model-generation",
        type: "model_generation",
        parentSpanId: "root_string_output",
        input: [{ role: "user", content: "hi" }],
        output: "It arrives Friday.",
        attributes: { provider: "openai" },
      }),
    );
    await emit(
      exporter,
      "span_ended",
      span({
        id: "root_string_output",
        name: "agent-run",
        type: "agent_run",
        isRootSpan: true,
        input: "hi",
        output: "It arrives Friday.",
      }),
    );

    const generation = jsonBody(fetchMock.mock.calls[0]).trace.spans[0];
    expect(generation.type).toBe("generation");
    expect(generation).not.toHaveProperty("model");
    expect(generation.attributes).not.toHaveProperty("llm.model_name");
    expect(generation.attributes).not.toHaveProperty("gen_ai.request.model");
    expect(generation.attributes).not.toHaveProperty("ai.model.id");
  });
});
