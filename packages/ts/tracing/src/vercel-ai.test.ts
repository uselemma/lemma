import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureWarnings, jsonBody, withFakeTimers } from "../test-helpers";
import { Lemma } from "./client";
import { disableDebugMode, enableDebugMode } from "./debug-mode";
import { INGEST_MAX_ATTEMPTS } from "./delivery";
import { resetIntegrationClientErrors } from "./integration-client";
import { CANCELLED_METADATA_KEY, vercelAI } from "./vercel-ai";

describe("vercelAI", () => {
  it("creates and ends an AI SDK v7 trace without lemma.trace", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      callId: "call-1",
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "where is my order?",
    });

    integration.onStepStart?.({
      functionId: "support-agent",
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      stepNumber: 0,
      messages: [{ role: "user", content: "where is my order?" }],
    } as never);

    integration.onStepEnd?.({
      callId: "call-1",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "It arrives Friday.",
      performance: { responseTimeMs: 100, stepTimeMs: 100 },
    } as never);

    await integration.onEnd?.({ callId: "call-1", text: "It arrives Friday." });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      input: "where is my order?",
      output: "It arrives Friday.",
    });
    expect(body.trace.spans).toMatchObject([
      {
        name: "vercel-ai-generation",
        type: "generation",
        input: [{ role: "user", content: "where is my order?" }],
        output: "It arrives Friday.",
        model: "gpt-4o",
      },
    ]);
  });

  it("logs trace handle created, not trace started, for a managed run in debug mode", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    enableDebugMode();
    try {
      const integration = vercelAI({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });
      integration.onStart?.({
        callId: "call-debug",
        functionId: "support-agent",
        model: { provider: "openai", modelId: "gpt-4o" },
        prompt: "hi",
      });
      await integration.onEnd?.({ callId: "call-debug", text: "hello" });
      await integration.flush();

      const lines = logSpy.mock.calls.map(([line]) => line);
      expect(lines).toContain("[LEMMA:client] trace handle created");
      expect(lines).not.toContain("[LEMMA:client] trace started");
      expect(lines).toContain("[LEMMA:client] trace sent");
    } finally {
      disableDebugMode();
      logSpy.mockRestore();
    }
  });

  it("uses vercelAI agentName for managed traces", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      agentName: "docs-agent",
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onLanguageModelCallStart?.({
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      messages: [{ role: "user", content: "hello" }],
    } as never);

    integration.onLanguageModelCallEnd?.({
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      content: [{ type: "text", text: "hi" }],
      performance: { responseTimeMs: 10 },
    } as never);

    await integration.onEnd?.({ callId: "call-1", text: "hi" });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "docs-agent",
      input: "hello",
      output: "hi",
    });
  });

  it("emits usage from language-model end when present", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      agentName: "docs-agent",
    });

    integration.onLanguageModelCallStart?.({
      callId: "call-usage",
      provider: "openai",
      modelId: "gpt-4o",
      messages: [{ role: "user", content: "hello" }],
    } as never);

    integration.onLanguageModelCallEnd?.({
      callId: "call-usage",
      provider: "openai",
      modelId: "gpt-4o",
      content: [{ type: "text", text: "hi" }],
      performance: { responseTimeMs: 10 },
      usage: {
        inputTokens: 15,
        outputTokens: 4,
        // AI SDK 7 nested details (top-level reasoningTokens/cachedInputTokens deprecated).
        inputTokenDetails: {
          cacheReadTokens: 5,
          cacheWriteTokens: 2,
        },
        outputTokenDetails: {
          reasoningTokens: 2,
        },
      },
    } as never);

    await integration.onEnd?.({ callId: "call-usage", text: "hi" });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      usage: {
        input_tokens: 15,
        output_tokens: 4,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 2,
        reasoning_output_tokens: 2,
      },
      attributes: {
        "llm.provider": "openai",
        "lemma.sdk.integration": "vercel-ai",
        "gen_ai.usage.input_tokens": 15,
        "gen_ai.usage.output_tokens": 4,
        "gen_ai.usage.cache_read.input_tokens": 5,
        "gen_ai.usage.cache_creation.input_tokens": 2,
        "gen_ai.usage.reasoning.output_tokens": 2,
      },
    });
  });

  it("stamps generateText usage when the finish event omits it", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
    });
    expect(
      integration.recordResult({
        usage: { inputTokens: 15, outputTokens: 4 },
        totalUsage: { inputTokens: 15, outputTokens: 4 },
      }),
    ).toBe(1);
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      usage: { input_tokens: 15, output_tokens: 4 },
    });
  });

  it("zips per-step usage and does not copy the same total onto every span", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    integration.onStepStart?.({
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      messages: [{ role: "user", content: "hello" }],
    });
    integration.onStepFinish?.({
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "step one",
    });
    integration.onStepStart?.({
      stepNumber: 1,
      model: { provider: "openai", modelId: "gpt-4o" },
      messages: [{ role: "user", content: "hello" }],
    });
    integration.onStepFinish?.({
      stepNumber: 1,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "step two",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "step two",
    });
    integration.recordResult({
      totalUsage: { inputTokens: 30, outputTokens: 9 },
      steps: [
        { usage: { inputTokens: 10, outputTokens: 3 } },
        { usage: { inputTokens: 20, outputTokens: 6 } },
      ],
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    const generations = body.trace.spans.filter(
      (span: { type?: string }) => span.type === "generation",
    );
    expect(generations).toHaveLength(2);
    expect(generations[0].usage).toEqual({
      input_tokens: 10,
      output_tokens: 3,
    });
    expect(generations[1].usage).toEqual({
      input_tokens: 20,
      output_tokens: 6,
    });
  });

  it("omits usage when the event and result have no token facts", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
    });
    expect(integration.recordResult({ totalTokens: 12, steps: [] })).toBe(0);
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).not.toHaveProperty("usage");
    expect(body.trace.spans[0].attributes).not.toHaveProperty(
      "gen_ai.usage.input_tokens",
    );
  });

  it("creates and ends an AI SDK v6 trace without lemma.trace", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      input: "hello",
      output: "hi",
    });
    expect(body.trace.spans).toMatchObject([
      {
        name: "vercel-ai-generation",
        type: "generation",
        input: [{ role: "user", content: "hello" }],
        output: "hi",
      },
    ]);
  });

  it("nests current AI SDK tool callbacks under the live generation", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "find docs",
    });
    integration.onStepStart?.({
      functionId: "support-agent",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      messages: [{ role: "user", content: "find docs" }],
      tools: { search_docs: { description: "Search docs" } },
    });
    integration.onToolCallStart?.({
      toolCall: {
        toolName: "search_docs",
        toolCallId: "tool-1",
        input: { query: "docs" },
      },
    } as never);
    integration.onToolCallFinish?.({
      toolCall: {
        toolName: "search_docs",
        toolCallId: "tool-1",
        input: { query: "docs" },
      },
      durationMs: 25,
      success: true,
      output: [{ title: "Docs" }],
    } as never);
    integration.onStepFinish?.({
      functionId: "support-agent",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Found docs.",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Found docs.",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    const [generation, tool] = body.trace.spans;
    expect(generation).toMatchObject({
      name: "vercel-ai-generation",
      type: "generation",
      input: [{ role: "user", content: "find docs" }],
      output: "Found docs.",
    });
    expect(tool).toMatchObject({
      parent_id: generation.id,
      name: "search_docs",
      type: "tool",
      input: { query: "docs" },
      output: [{ title: "Docs" }],
    });
  });

  it("records AI SDK v7 step timing and nests tools under the generating step", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStepStart?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        stepNumber: 0,
        messages: [{ role: "user", content: "where is my order?" }],
        tools: [{ type: "function", name: "search_docs" }],
      } as never);

      integration.onLanguageModelCallStart?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        messages: [{ role: "user", content: "where is my order?" }],
        tools: [{ type: "function", name: "search_docs" }],
      } as never);

      integration.onLanguageModelCallEnd?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        content: [{ type: "text", text: "I should search docs." }],
        performance: { responseTimeMs: 100 },
      } as never);

      integration.onToolExecutionStart?.({
        callId: "call-1",
        toolCall: {
          toolName: "search_docs",
          toolCallId: "tool-1",
          input: { query: "order" },
        },
      } as never);

      integration.onToolExecutionEnd?.({
        callId: "call-1",
        toolCall: {
          toolName: "search_docs",
          toolCallId: "tool-1",
          input: { query: "order" },
        },
        toolExecutionMs: 25,
        toolOutput: { type: "tool-result", output: [{ title: "Shipping" }] },
        messages: [{ role: "user", content: "where is my order?" }],
      } as never);

      integration.onStepEnd?.({
        callId: "call-1",
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "I should search docs.",
        performance: {
          responseTimeMs: 100,
          stepTimeMs: 150,
          toolExecutionMs: { "tool-1": 25 },
        },
        toolCalls: [
          {
            toolName: "search_docs",
            toolCallId: "tool-1",
            input: { query: "order" },
          },
        ],
      } as never);

      return "It arrives Friday.";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    const [generation, tool] = body.trace.spans;
    expect(generation).toMatchObject({
      name: "vercel-ai-generation",
      type: "generation",
      input: [{ role: "user", content: "where is my order?" }],
      output: "I should search docs.",
      model: "gpt-4o",
      duration_ms: 150,
    });
    expect(
      Date.parse(generation.ended_at) - Date.parse(generation.started_at),
    ).toBe(150);
    expect(tool).toMatchObject({
      parent_id: generation.id,
      name: "search_docs",
      type: "tool",
      input: { query: "order" },
      output: [{ title: "Shipping" }],
      duration_ms: 25,
    });
    expect(Date.parse(tool.ended_at) - Date.parse(tool.started_at)).toBe(25);
  });

  it("records AI SDK model calls and tool executions", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onLanguageModelCallStart?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        messages: [{ role: "user", content: "where is my order?" }],
        tools: [{ type: "function", name: "search_docs" }],
      } as never);

      integration.onLanguageModelCallEnd?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        content: [{ type: "text", text: "It arrives Friday." }],
        performance: { responseTimeMs: 125 },
      } as never);

      integration.onToolExecutionEnd?.({
        callId: "call-1",
        toolCall: {
          toolName: "search_docs",
          toolCallId: "tool-1",
          input: { query: "order" },
        },
        toolExecutionMs: 25,
        toolOutput: { type: "tool-result", output: [{ title: "Shipping" }] },
        messages: [{ role: "user", content: "where is my order?" }],
      } as never);

      return "It arrives Friday.";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toMatchObject([
      {
        name: "vercel-ai-generation",
        type: "generation",
        input: [{ role: "user", content: "where is my order?" }],
        output: "It arrives Friday.",
        model: "gpt-4o",
        duration_ms: 125,
        attributes: {
          "llm.provider": "openai",
          "llm.input_messages.0.message.role": "user",
          "llm.input_messages.0.message.content": "where is my order?",
          "llm.output_messages.0.message.role": "assistant",
          "llm.output_messages.0.message.content": "It arrives Friday.",
          "llm.tools": JSON.stringify([
            { type: "function", name: "search_docs" },
          ]),
        },
      },
      {
        name: "search_docs",
        type: "tool",
        input: { query: "order" },
        output: [{ title: "Shipping" }],
        duration_ms: 25,
      },
    ]);
  });

  it("records inputs and outputs on generations and tools", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onLanguageModelCallStart?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        messages: [{ role: "user", content: "secret" }],
      } as never);

      integration.onLanguageModelCallEnd?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        content: [{ type: "text", text: "secret answer" }],
        performance: { responseTimeMs: 10 },
      } as never);

      integration.onToolExecutionEnd?.({
        callId: "call-1",
        toolCall: {
          toolName: "lookup",
          toolCallId: "tool-1",
          input: { secret: "tool input" },
        },
        toolExecutionMs: 5,
        toolOutput: { type: "tool-result", output: { secret: "tool output" } },
        messages: [{ role: "user", content: "secret" }],
      } as never);

      return "ok";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0].input).toEqual([
      { role: "user", content: "secret" },
    ]);
    expect(body.trace.spans[0].output).toBeDefined();
    expect(body.trace.spans[0].attributes).toHaveProperty(
      "llm.input_messages.0.message.content",
    );
    expect(body.trace.spans[0].attributes).toHaveProperty(
      "llm.output_messages.0.message.content",
    );
    expect(body.trace.spans[1].input).toEqual({ secret: "tool input" });
    expect(body.trace.spans[1].output).toEqual({ secret: "tool output" });
  });

  it("records AI SDK v6 step and tool callbacks", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStart?.({
        model: { provider: "openai", modelId: "gpt-4o" },
        prompt: "where is my order?",
      });

      integration.onStepStart?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        messages: [{ role: "user", content: "where is my order?" }],
        tools: { search_docs: { description: "Search docs" } },
      });

      integration.onStepFinish?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "It arrives Friday.",
      });

      integration.onToolCallFinish?.({
        toolCall: {
          toolName: "search_docs",
          toolCallId: "tool-1",
          input: { query: "order" },
        },
        durationMs: 25,
        success: true,
        output: [{ title: "Shipping" }],
      } as never);

      return "It arrives Friday.";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toMatchObject([
      {
        name: "vercel-ai-generation",
        type: "generation",
        input: [{ role: "user", content: "where is my order?" }],
        output: "It arrives Friday.",
        model: "gpt-4o",
        attributes: {
          "llm.provider": "openai",
          "llm.input_messages.0.message.content": "where is my order?",
          "llm.output_messages.0.message.content": "It arrives Friday.",
          "llm.tools": JSON.stringify({
            search_docs: { description: "Search docs" },
          }),
        },
      },
      {
        name: "search_docs",
        type: "tool",
        input: { query: "order" },
        output: [{ title: "Shipping" }],
        duration_ms: 25,
      },
    ]);
  });

  it("falls back to AI SDK v6 finish callbacks when step callbacks are absent", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStart?.({
        model: { provider: "openai", modelId: "gpt-4o" },
        prompt: "hello",
      });

      integration.onFinish?.({
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "hi",
      });

      return "hi";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toMatchObject([
      {
        name: "vercel-ai-generation",
        type: "generation",
        input: [{ role: "user", content: "hello" }],
        output: "hi",
        model: "gpt-4o",
      },
    ]);
  });

  it("ends an explicit trace handle from AI SDK v7 onEnd", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });
    const trace = lemma.trace({ name: "support-agent", input: "hello" });
    const integration = vercelAI({ trace });

    await integration.onEnd?.({ text: "hi" });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      input: "hello",
      output: "hi",
    });
  });

  it("ends an explicit trace handle from AI SDK v6 onFinish", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });
    const trace = lemma.trace({ name: "support-agent", input: "hello" });
    const integration = vercelAI({ trace });

    integration.onStart?.({
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    await integration.onFinish?.({
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls.at(-1)!);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      input: "hello",
      output: "hi",
    });
  });

  it("records MCP isError tool results as error without output", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStepStart?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        messages: [{ role: "user", content: "search pdf" }],
      });
      integration.onToolCallFinish?.({
        toolCall: {
          toolName: "pdf_server_pdf",
          toolCallId: "tool-1",
          input: { query: "YAT" },
        },
        durationMs: 40,
        success: true,
        output: {
          content: [
            {
              text: "Internal error: Validation error: request: Missing required argument",
              type: "text",
            },
          ],
          isError: true,
        },
      } as never);
      integration.onStepFinish?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "I hit an error.",
      });

      return "I hit an error.";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    const tool = body.trace.spans.find(
      (span: { type?: string }) => span.type === "tool",
    );
    expect(tool).toMatchObject({
      name: "pdf_server_pdf",
      type: "tool",
      status: "ERROR",
      error:
        "Internal error: Validation error: request: Missing required argument",
    });
    expect(tool).not.toHaveProperty("output");
  });

  it("records MCP isError:false payloads with structuredContent.error as span errors", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStepStart?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        messages: [{ role: "user", content: "return the camera" }],
      });
      integration.onToolCallFinish?.({
        toolCall: {
          toolName: "return_delivered_order_items",
          toolCallId: "tool-1",
          input: { order_id: "#W-001" },
        },
        durationMs: 40,
        success: true,
        output: {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "Error: Payment method not found",
              }),
            },
          ],
          structuredContent: { error: "Error: Payment method not found" },
        },
      } as never);
      integration.onStepFinish?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "The return could not be completed.",
      });

      return "The return could not be completed.";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    const tool = body.trace.spans.find(
      (span: { type?: string }) => span.type === "tool",
    );
    expect(tool).toMatchObject({
      name: "return_delivered_order_items",
      type: "tool",
      status: "ERROR",
      error: "Error: Payment method not found",
    });
    expect(tool).not.toHaveProperty("output");
  });

  it("keeps v6 tool timing inside the parent generation window", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStepStart?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        messages: [{ role: "user", content: "find docs" }],
      });
      // Step can finish before trailing tool callbacks in AI SDK v6.
      integration.onStepFinish?.({
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "Found docs.",
      });
      integration.onToolCallFinish?.({
        toolCall: {
          toolName: "search_docs",
          toolCallId: "tool-1",
          input: { query: "docs" },
        },
        durationMs: 25,
        success: true,
        output: [{ title: "Docs" }],
      } as never);

      return "Found docs.";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    const generation = body.trace.spans.find(
      (span: { type?: string }) => span.type === "generation",
    );
    const tool = body.trace.spans.find(
      (span: { type?: string }) => span.type === "tool",
    );
    expect(tool).toMatchObject({
      parent_id: generation.id,
      duration_ms: 25,
    });
    expect(Date.parse(tool.ended_at)).toBeGreaterThanOrEqual(
      Date.parse(tool.started_at),
    );
    expect(Date.parse(tool.ended_at) - Date.parse(tool.started_at)).toBe(25);
    expect(Date.parse(generation.ended_at)).toBeGreaterThanOrEqual(
      Date.parse(tool.ended_at),
    );
  });

  it("records v7 tool-error without inventing an output", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await lemma.trace("support-agent", async (trace) => {
      const integration = vercelAI({ trace });

      integration.onStepStart?.({
        callId: "call-1",
        provider: "openai",
        modelId: "gpt-4o",
        stepNumber: 0,
        messages: [{ role: "user", content: "lookup" }],
      } as never);
      integration.onToolExecutionEnd?.({
        callId: "call-1",
        toolCall: {
          toolName: "lookup",
          toolCallId: "tool-1",
          input: { id: "1" },
        },
        toolExecutionMs: 10,
        toolOutput: {
          type: "tool-error",
          error: "lookup failed",
        },
      } as never);
      integration.onStepEnd?.({
        callId: "call-1",
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "failed",
        performance: { stepTimeMs: 50, responseTimeMs: 40 },
      } as never);

      return "failed";
    });

    const body = jsonBody(fetchMock.mock.calls[0]);
    const tool = body.trace.spans.find(
      (span: { type?: string }) => span.type === "tool",
    );
    expect(tool).toMatchObject({
      name: "lookup",
      status: "ERROR",
      error: "lookup failed",
    });
    expect(tool).not.toHaveProperty("output");
  });

  it("promotes threadId and userId from telemetry metadata", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      messages: [
        { role: "system", content: "Be helpful." },
        { role: "user", content: "older turn" },
        { role: "assistant", content: "prior answer" },
        { role: "user", content: "current turn" },
      ],
      metadata: {
        threadId: "thread-42",
        userId: "user-7",
      },
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "done",
      metadata: {
        threadId: "thread-42",
        userId: "user-7",
      },
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      input: "current turn",
      output: "done",
      thread_id: "thread-42",
      user_id: "user-7",
    });
    expect(body.trace.spans[0]).toMatchObject({
      attributes: {
        "llm.input_messages.0.message.role": "system",
        "llm.input_messages.3.message.content": "current turn",
      },
    });
  });

  it("keeps an AI SDK 6 call's own threadId and userId when fail() ends it", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      metadata: { threadId: "setup-thread", userId: "setup-user" },
    });

    integration.onStart?.({
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "q",
      metadata: { threadId: "thread-42", userId: "user-7" },
    });
    await integration.fail(new Error("boom"));
    await integration.flush();

    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      status: "ERROR",
      thread_id: "thread-42",
      user_id: "user-7",
    });
  });

  it("normalizes v6 system + prompt into generation messages", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "You are concise.",
      prompt: "Summarize shipping.",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Ships Friday.",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.input).toBe("Summarize shipping.");
    expect(body.trace.spans[0]).toMatchObject({
      input: [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Summarize shipping." },
      ],
      attributes: {
        "llm.input_messages.0.message.role": "system",
        "llm.input_messages.1.message.content": "Summarize shipping.",
      },
    });
  });

  it("prepends v6 system onto generation messages when messages is also set", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "Follow the playbook.",
      messages: [{ role: "user", content: "where is my order?" }],
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "It arrives Friday.",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.input).toBe("where is my order?");
    expect(body.trace.spans[0]).toMatchObject({
      input: [
        { role: "system", content: "Follow the playbook." },
        { role: "user", content: "where is my order?" },
      ],
      attributes: {
        "llm.input_messages.0.message.role": "system",
        "llm.input_messages.0.message.content": "Follow the playbook.",
        "llm.input_messages.1.message.content": "where is my order?",
      },
    });
  });

  it("prepends onStart system onto v7 step generations that only receive messages", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      callId: "call-1",
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "Follow the playbook.",
      messages: [{ role: "user", content: "where is my order?" }],
    });
    integration.onStepStart?.({
      functionId: "support-agent",
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      stepNumber: 0,
      messages: [{ role: "user", content: "where is my order?" }],
    } as never);
    integration.onStepEnd?.({
      callId: "call-1",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "It arrives Friday.",
      performance: { responseTimeMs: 100, stepTimeMs: 100 },
    } as never);
    await integration.onEnd?.({ callId: "call-1", text: "It arrives Friday." });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      input: [
        { role: "system", content: "Follow the playbook." },
        { role: "user", content: "where is my order?" },
      ],
      attributes: {
        "llm.input_messages.0.message.role": "system",
        "llm.input_messages.0.message.content": "Follow the playbook.",
      },
    });
  });

  it("records a later step's instructions instead of the onStart system", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      callId: "call-1",
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "Follow the playbook.",
      messages: [{ role: "user", content: "where is my order?" }],
    });
    integration.onStepStart?.({
      functionId: "support-agent",
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      stepNumber: 0,
      messages: [{ role: "user", content: "where is my order?" }],
    } as never);
    integration.onStepEnd?.({
      callId: "call-1",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Looking up.",
      performance: { responseTimeMs: 40, stepTimeMs: 40 },
      toolCalls: [{ toolCallId: "tool-1", toolName: "lookup" }],
    } as never);
    integration.onStepStart?.({
      functionId: "support-agent",
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      stepNumber: 1,
      instructions: "Use the lookup result. Be brief.",
      messages: [
        { role: "user", content: "where is my order?" },
        { role: "assistant", content: "Looking up." },
      ],
    } as never);
    integration.onStepEnd?.({
      callId: "call-1",
      stepNumber: 1,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "It arrives Friday.",
      performance: { responseTimeMs: 50, stepTimeMs: 50 },
    } as never);
    await integration.onEnd?.({ callId: "call-1", text: "It arrives Friday." });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans).toHaveLength(2);
    expect(body.trace.spans[0]).toMatchObject({
      input: [
        { role: "system", content: "Follow the playbook." },
        { role: "user", content: "where is my order?" },
      ],
    });
    expect(body.trace.spans[1]).toMatchObject({
      input: [
        { role: "system", content: "Use the lookup result. Be brief." },
        { role: "user", content: "where is my order?" },
        { role: "assistant", content: "Looking up." },
      ],
      attributes: {
        "llm.input_messages.0.message.role": "system",
        "llm.input_messages.0.message.content":
          "Use the lookup result. Be brief.",
      },
    });
  });

  it("prepends onStart instructions onto v7 step generations", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      callId: "call-1",
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      instructions: "Be brief.",
      messages: [{ role: "user", content: "status?" }],
    });
    integration.onStepStart?.({
      functionId: "support-agent",
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      stepNumber: 0,
      messages: [{ role: "user", content: "status?" }],
    } as never);
    integration.onStepEnd?.({
      callId: "call-1",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Shipped.",
      performance: { responseTimeMs: 20, stepTimeMs: 20 },
    } as never);
    await integration.onEnd?.({ callId: "call-1", text: "Shipped." });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      input: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "status?" },
      ],
      attributes: {
        "llm.input_messages.0.message.content": "Be brief.",
      },
    });
  });

  it("does not prepend onStart system when later messages already start with a different system", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      callId: "call-1",
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "Old playbook.",
      messages: [{ role: "user", content: "hello" }],
    });
    integration.onStepStart?.({
      functionId: "support-agent",
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      stepNumber: 0,
      messages: [
        { role: "system", content: "New playbook." },
        { role: "user", content: "hello" },
      ],
    } as never);
    integration.onStepEnd?.({
      callId: "call-1",
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
      performance: { responseTimeMs: 10, stepTimeMs: 10 },
    } as never);
    await integration.onEnd?.({ callId: "call-1", text: "hi" });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0].input).toEqual([
      { role: "system", content: "New playbook." },
      { role: "user", content: "hello" },
    ]);
    expect(body.trace.spans[0].attributes).toMatchObject({
      "llm.input_messages.0.message.content": "New playbook.",
    });
  });

  it("records a v6 step system that differs from onStart", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "Follow the playbook.",
      messages: [{ role: "user", content: "hello" }],
    });
    integration.onStepStart?.({
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      system: "Use special instructions for this step.",
      messages: [{ role: "user", content: "hello" }],
    });
    integration.onStepFinish?.({
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "done",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "done",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      input: [
        { role: "system", content: "Use special instructions for this step." },
        { role: "user", content: "hello" },
      ],
      attributes: {
        "llm.input_messages.0.message.content":
          "Use special instructions for this step.",
      },
    });
  });

  it("preserves structured assistant content on generations", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onLanguageModelCallStart?.({
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      messages: [{ role: "user", content: "call tool" }],
    } as never);
    integration.onLanguageModelCallEnd?.({
      callId: "call-1",
      provider: "openai",
      modelId: "gpt-4o",
      content: [
        { type: "text", text: "Looking up." },
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "lookup",
          input: { id: "1" },
        },
      ],
      performance: { responseTimeMs: 12 },
    } as never);
    await integration.onEnd?.({
      callId: "call-1",
      content: [
        { type: "text", text: "Looking up." },
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "lookup",
          input: { id: "1" },
        },
      ],
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0].output).toEqual([
      { type: "text", text: "Looking up." },
      {
        type: "tool-call",
        toolCallId: "tool-1",
        toolName: "lookup",
        input: { id: "1" },
      },
    ]);
  });

  it("warns once when AI SDK 6 runs overlap and resets for sequential reuse", async () => {
    const warnings = captureWarnings();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });
    const model = { provider: "openai", modelId: "gpt-4o" };

    integration.onStart?.({ model, prompt: "first" });
    integration.onStart?.({ model, prompt: "overlap" });
    integration.onStart?.({ model, prompt: "overlap again" });
    await integration.onFinish?.({ model, text: "one" });
    await integration.flush();

    integration.onStart?.({ model, prompt: "second" });
    await integration.onFinish?.({ model, text: "two" });
    await integration.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(jsonBody(fetchMock.mock.calls[0]).trace.input).toBe("first");
    expect(jsonBody(fetchMock.mock.calls[1]).trace.input).toBe("second");
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings.mock.calls[0][0]).toContain(
      "AI SDK 6 sends no call ID, so the two runs' spans get mixed into one trace",
    );
  });

  it("fail() ends the owned trace with a root error", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "abort me",
    });
    await integration.fail(new Error("aborted by caller"));

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      input: "abort me",
      status: "ERROR",
      error: "aborted by caller",
    });
    expect(body.trace).not.toHaveProperty("output");
  });

  it("fail() before telemetry still ingests a root error trace", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      agentName: "support-agent",
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    await integration.fail(new Error("threw before callbacks"));

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      status: "ERROR",
      error: "threw before callbacks",
    });
  });

  it("ignores duplicate terminal events", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
    });
    await integration.flush();
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi again",
    });
    await integration.onEnd?.({ text: "hi again" });
    await integration.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("awaits outstanding deliveries on flush/shutdown", async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    const finishPromise = integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "hi",
    });
    await finishPromise;

    const flushPromise = integration.flush();
    let flushed = false;
    void flushPromise.then(() => {
      flushed = true;
    });

    // Delivery waits one macrotask for a caller's recordResult().
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolveFetch).toBeTypeOf("function");
    await Promise.resolve();
    expect(flushed).toBe(false);

    resolveFetch?.(new Response("{}", { status: 201 }));
    await flushPromise;
    expect(flushed).toBe(true);

    await integration.shutdown();
  });

  describe("caller-side calls on a shared AI SDK 7 integration", () => {
    const model = { provider: "openai", modelId: "gpt-4o" };

    function shared() {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const integration = vercelAI({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });
      const traces = () =>
        fetchMock.mock.calls.map((call) => jsonBody(call as unknown[]).trace);
      return { integration, traces };
    }

    function run(
      integration: ReturnType<typeof vercelAI>,
      callId: string,
      question: string,
    ) {
      integration.onStart?.({ callId, model, prompt: question } as never);
      integration.onStepStart?.({
        callId,
        ...model,
        stepNumber: 0,
        messages: [{ role: "user", content: question }],
      } as never);
    }

    function finish(
      integration: ReturnType<typeof vercelAI>,
      callId: string,
      answer: string,
    ) {
      integration.onStepEnd?.({
        callId,
        stepNumber: 0,
        model,
        text: answer,
        usage: { inputTokens: 1, outputTokens: 1 },
      } as never);
      return integration.onEnd?.({ callId, text: answer } as never);
    }

    it("sends a fail() no run reported as its own trace, leaving other runs intact", async () => {
      const { integration, traces } = shared();

      run(integration, "call-a", "question A");
      await finish(integration, "call-a", "answer A");
      await integration.flush();
      run(integration, "call-b", "question B");
      await integration.fail(new Error("A's post-processing failed"));
      await finish(integration, "call-b", "answer B");
      await integration.flush();

      const [a, failure, b] = traces();
      expect(a).toMatchObject({ input: "question A", output: "answer A" });
      expect(failure).toMatchObject({
        status: "ERROR",
        error: "A's post-processing failed",
      });
      expect(b).toMatchObject({ input: "question B", output: "answer B" });
      expect(b.status).toBeUndefined();
    });

    it("routes fail() with an error AI SDK 7 reported to that run only", async () => {
      const { integration, traces } = shared();
      const error = new Error("provider down");

      run(integration, "call-a", "question A");
      run(integration, "call-b", "question B");
      integration.onError?.({ callId: "call-a", error });
      await integration.fail(error);
      await finish(integration, "call-b", "answer B");
      await integration.flush();

      expect(traces()).toHaveLength(2);
      const [a, b] = traces();
      expect(a).toMatchObject({ input: "question A", status: "ERROR" });
      expect(b).toMatchObject({ input: "question B", output: "answer B" });
      expect(b.status).toBeUndefined();
    });

    it("stamps a result's usage on the run its callId names while others run", async () => {
      const { integration, traces } = shared();

      run(integration, "call-a", "question A");
      run(integration, "call-b", "question B");
      for (const callId of ["call-a", "call-b"]) {
        integration.onStepEnd?.({
          callId,
          stepNumber: 0,
          model,
          text: "answer",
        } as never);
      }
      const stamped = integration.recordResult({
        steps: [{ callId: "call-a" }],
        usage: { inputTokens: 111, outputTokens: 222 },
      });
      for (const callId of ["call-a", "call-b"]) {
        await integration.onEnd?.({ callId, text: "answer" } as never);
      }
      await integration.flush();

      const byInput = Object.fromEntries(
        traces().map((trace) => [trace.input, trace.spans[0].usage]),
      );
      expect(stamped).toBe(1);
      expect(byInput["question A"]).toMatchObject({
        input_tokens: 111,
        output_tokens: 222,
      });
      expect(byInput["question B"]).toBeUndefined();
    });

    it("ignores a fail() that repeats a stop or timeout another run already recorded", async () => {
      const { integration, traces } = shared();
      const stopA = new Error("user left A");
      const timeoutB = new DOMException("timed out", "TimeoutError");

      run(integration, "call-a", "question A");
      run(integration, "call-b", "question B");
      run(integration, "call-c", "question C");
      integration.onAbort?.({ callId: "call-a", reason: stopA });
      integration.onAbort?.({ callId: "call-b", reason: timeoutB });
      await integration.flush();
      await integration.fail(stopA);
      await integration.fail(timeoutB);
      await finish(integration, "call-c", "answer C");
      await integration.flush();

      const byInput = Object.fromEntries(
        traces().map((trace) => [trace.input, trace]),
      );
      expect(traces()).toHaveLength(3);
      expect(byInput["question A"].metadata).toEqual({
        [CANCELLED_METADATA_KEY]: true,
      });
      expect(byInput["question B"]).toMatchObject({ status: "ERROR" });
      expect(byInput["question C"]).toMatchObject({ output: "answer C" });
    });

    it("stamps a result's usage only on the run its callId names", async () => {
      const { integration, traces } = shared();

      run(integration, "call-a", "question A");
      await finish(integration, "call-a", "answer A");
      await integration.flush();
      run(integration, "call-b", "question B");
      integration.onStepEnd?.({
        callId: "call-b",
        stepNumber: 0,
        model,
        text: "answer B",
      } as never);
      const stamped = integration.recordResult({
        steps: [{ callId: "call-a" }],
        usage: { inputTokens: 111, outputTokens: 222 },
      });
      await integration.onEnd?.({ callId: "call-b", text: "answer B" } as never);
      await integration.flush();

      expect(stamped).toBe(0);
      expect(traces()[1].spans[0].usage).toBeUndefined();
    });
  });

  it("keeps interleaved AI SDK 7 runs on one integration in separate traces", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });
    const model = { provider: "openai", modelId: "gpt-4o" };
    const runs = [
      { callId: "call-a", question: "question A", answer: "answer A" },
      { callId: "call-b", question: "question B", answer: "answer B" },
    ];

    for (const { callId, question } of runs) {
      integration.onStart?.({ callId, model, prompt: question } as never);
      integration.onStepStart?.({
        callId,
        ...model,
        stepNumber: 0,
        messages: [{ role: "user", content: question }],
      } as never);
      integration.onLanguageModelCallStart?.({ callId, ...model } as never);
    }
    for (const { callId, answer } of [...runs].reverse()) {
      integration.onLanguageModelCallEnd?.({
        callId,
        ...model,
        content: [{ type: "text", text: answer }],
        performance: {},
      } as never);
      integration.onStepEnd?.({ callId, stepNumber: 0, model, text: answer } as never);
      await integration.onEnd?.({ callId, text: answer } as never);
    }
    await integration.flush();

    const traces = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(
      traces
        .map((trace) => [
          trace.input,
          trace.output,
          trace.spans.map((span: { output?: unknown }) => span.output),
        ])
        .sort(),
    ).toEqual([
      ["question A", "answer A", ["answer A"]],
      ["question B", "answer B", ["answer B"]],
    ]);
  });

  it("does not throw for trailing tool callbacks during ending", async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "find docs",
    });
    integration.onStepStart?.({
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      messages: [{ role: "user", content: "find docs" }],
    });
    integration.onStepFinish?.({
      stepNumber: 0,
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Found docs.",
    });

    const finishPromise = integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "Found docs.",
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(() =>
      integration.onToolCallFinish?.({
        toolCall: {
          toolName: "search_docs",
          toolCallId: "tool-1",
          input: { query: "docs" },
        },
        durationMs: 25,
        success: true,
        output: [{ title: "Docs" }],
      } as never),
    ).not.toThrow();

    const flushPromise = integration.flush();
    // Delivery waits one macrotask for a caller's recordResult().
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolveFetch).toBeTypeOf("function");
    resolveFetch?.(new Response("{}", { status: 201 }));
    await finishPromise;
    await flushPromise;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("records the full root error message", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "the failing prompt",
    });
    await integration.fail(new RangeError("context window exceeded"));

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      status: "ERROR",
      error: "RangeError: context window exceeded",
      input: "the failing prompt",
    });
  });

  it("records real root wall-clock bounds", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "timing",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "ok",
    });
    await integration.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.duration_ms).toBeGreaterThanOrEqual(15);
    expect(Date.parse(body.trace.ended_at)).toBeGreaterThan(
      Date.parse(body.trace.started_at),
    );
  });

  it("forwards release onto the ingest payload", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      release: "1.8.3",
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "where is my order?",
    });
    await integration.onEnd?.({ text: "It arrives Friday." });
    await integration.flush();

    expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
  });

  it("flush does not throw when ingest returns 503", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "hello",
    });
    const warn = captureWarnings();
    await expect(
      withFakeTimers(async () => {
        await integration.onEnd?.({ text: "hi" });
        await integration.flush();
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe('finishReason "error"', () => {
    const model = { provider: "openai", modelId: "gpt-4o" };
    const finishError = 'Model call ended with finishReason "error"';

    function integrationWithIngest() {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const integration = vercelAI({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });
      return { fetchMock, integration };
    }

    function startStep(integration: ReturnType<typeof vercelAI>) {
      integration.onStepStart?.({
        callId: "call-1",
        ...model,
        stepNumber: 0,
        messages: [{ role: "user", content: "q" }],
      } as never);
    }

    it("keeps a model call's partial output on its failed generation", async () => {
      const { fetchMock, integration } = integrationWithIngest();

      integration.onLanguageModelCallStart?.({
        callId: "call-1",
        ...model,
      } as never);
      integration.onLanguageModelCallEnd?.({
        callId: "call-1",
        ...model,
        content: [{ type: "text", text: "partial" }],
        finishReason: "error",
        performance: {},
      } as never);
      await integration.onEnd?.({ callId: "call-1", text: "partial", finishReason: "error" });
      await integration.flush();

      const trace = jsonBody(fetchMock.mock.calls[0]).trace;
      const failure = {
        status: "ERROR",
        error: finishError,
        output: "partial",
      };
      expect(trace).toMatchObject(failure);
      expect(trace.spans[0]).toMatchObject(failure);
    });

    it("drops the output when the step also carries a thrown error", async () => {
      const { fetchMock, integration } = integrationWithIngest();

      startStep(integration);
      integration.onStepEnd?.({
        callId: "call-1",
        stepNumber: 0,
        model,
        text: "partial",
        finishReason: "error",
        error: new Error("socket hang up"),
      } as never);
      await integration.onEnd?.({ callId: "call-1", text: "partial" });
      await integration.flush();

      const [generation] = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      expect(generation).toMatchObject({
        status: "ERROR",
        error: "socket hang up",
      });
      expect(generation).not.toHaveProperty("output");
    });

    it("lets fail() during delivery replace it and clear the root output", async () => {
      const { fetchMock, integration } = integrationWithIngest();

      startStep(integration);
      integration.onStepEnd?.({
        callId: "call-1",
        stepNumber: 0,
        model,
        text: "partial",
        finishReason: "error",
      } as never);
      await integration.onEnd?.({
        callId: "call-1",
        text: "partial",
        finishReason: "error",
      });
      await integration.fail(new Error("app gave up"));
      await integration.flush();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const trace = jsonBody(fetchMock.mock.calls[0]).trace;
      expect(trace).toMatchObject({ status: "ERROR", error: "app gave up" });
      expect(trace.output).toBeUndefined();
    });
  });

  describe("stopped and failed runs", () => {
    const model = { provider: "openai", modelId: "gpt-4o" };

    function integrationWithIngest() {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const integration = vercelAI({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });
      const traces = () =>
        fetchMock.mock.calls.map((call) => jsonBody(call as unknown[]).trace);
      return { integration, traces };
    }

    function step(
      integration: ReturnType<typeof vercelAI>,
      stepNumber: number,
      text?: string,
    ) {
      integration.onStepStart?.({
        callId: "call-1",
        ...model,
        stepNumber,
        messages: [{ role: "user", content: "q" }],
      } as never);
      if (text === undefined) return;
      integration.onStepEnd?.({
        callId: "call-1",
        stepNumber,
        model,
        text,
      } as never);
    }

    it("ends a stopped run's open spans when the run ended, not at delivery", async () => {
      const { integration, traces } = integrationWithIngest();

      integration.onStart?.({ callId: "call-1", ...model, prompt: "q" } as never);
      step(integration, 0);
      integration.onAbort?.({ callId: "call-1", steps: [] });
      const busyUntil = Date.now() + 30;
      while (Date.now() < busyUntil) {
        // Work on the event loop before the delivery macrotask.
      }
      await integration.flush();

      const [trace] = traces();
      expect(trace.spans[0].ended_at).toBe(trace.ended_at);
    });

    it("keeps the last finished step as a stopped run's output", async () => {
      const { integration, traces } = integrationWithIngest();

      integration.onStart?.({ callId: "call-1", ...model, prompt: "q" } as never);
      step(integration, 0, "first part");
      step(integration, 1);
      integration.onAbort?.({ callId: "call-1", steps: [] });
      await integration.flush();

      const [trace] = traces();
      expect(trace.output).toBe("first part");
      expect(trace.metadata).toEqual({ [CANCELLED_METADATA_KEY]: true });
      expect(trace.spans.map((span: { output?: unknown }) => span.output)).toEqual([
        "first part",
        undefined,
      ]);
    });

    it("drops a tool end that arrives after a stopped run was sent", async () => {
      const { integration, traces } = integrationWithIngest();
      const toolCall = { toolCallId: "tc1", toolName: "lookup", input: {} };

      integration.onStart?.({ callId: "call-1", ...model, prompt: "q" } as never);
      step(integration, 0);
      integration.onToolExecutionStart?.({ callId: "call-1", toolCall } as never);
      integration.onAbort?.({ callId: "call-1", steps: [] });
      await integration.flush();
      integration.onToolExecutionEnd?.({
        callId: "call-1",
        toolCall,
        toolOutput: { type: "tool-result", output: "late" },
      } as never);
      await integration.shutdown();

      expect(traces()).toHaveLength(1);
      expect(traces()[0].spans.map((span: { type: string }) => span.type)).toEqual([
        "generation",
        "tool",
      ]);
    });

    it("treats fail() with an AbortError as a stop, not a failure", async () => {
      const { integration, traces } = integrationWithIngest();

      integration.onStart?.({ model, prompt: "q" } as never);
      await integration.fail(new DOMException("aborted", "AbortError"));

      const [trace] = traces();
      expect(trace.status).toBeUndefined();
      expect(trace.metadata).toEqual({ [CANCELLED_METADATA_KEY]: true });
    });

    it("cancels an AI SDK 6 run when its abort signal fires, and only that run", async () => {
      const { integration, traces } = integrationWithIngest();
      const controller = new AbortController();

      integration.onStart?.({
        model,
        prompt: "q",
        abortSignal: controller.signal,
      } as never);
      controller.abort();
      await integration.flush();
      integration.onStart?.({
        model,
        prompt: "next",
        abortSignal: controller.signal,
      } as never);
      integration.onFinish?.({ model, text: "done" } as never);
      await integration.flush();

      const [stopped, finished] = traces();
      expect(stopped.metadata).toEqual({ [CANCELLED_METADATA_KEY]: true });
      expect(finished).toMatchObject({ input: "next", output: "done" });
      expect(finished.metadata).toEqual({});
    });

    it("keeps a stopped run cancelled when fail() echoes a custom abort reason", async () => {
      const { integration, traces } = integrationWithIngest();
      const controller = new AbortController();
      const reason = new Error("user pressed Stop");

      integration.onStart?.({
        model,
        prompt: "q",
        abortSignal: controller.signal,
      } as never);
      controller.abort(reason);
      await integration.fail(reason);

      const [trace] = traces();
      expect(trace.status).toBeUndefined();
      expect(trace.metadata).toEqual({ [CANCELLED_METADATA_KEY]: true });
    });

    it("ignores a fail() that echoes a stop after the stopped run was sent", async () => {
      const { integration, traces } = integrationWithIngest();
      const controller = new AbortController();
      const reason = "user pressed Stop";

      integration.onStart?.({
        model,
        prompt: "q",
        abortSignal: controller.signal,
      } as never);
      controller.abort(reason);
      await integration.flush();
      await new Promise((resolve) => setImmediate(resolve));
      await integration.fail(reason);
      await integration.flush();

      expect(traces()).toHaveLength(1);
      expect(traces()[0].metadata).toEqual({ [CANCELLED_METADATA_KEY]: true });
    });

    it("stops an AI SDK 6 run that started already aborted when the next run starts", async () => {
      const { integration, traces } = integrationWithIngest();
      const stopped = new AbortController();
      stopped.abort();

      integration.onStart?.({
        model,
        prompt: "first",
        abortSignal: stopped.signal,
      } as never);
      integration.onStart?.({ model, prompt: "second" } as never);
      integration.onFinish?.({ model, text: "second answer" } as never);
      await integration.flush();

      const [first, second] = traces();
      expect(first).toMatchObject({
        input: "first",
        metadata: { [CANCELLED_METADATA_KEY]: true },
      });
      expect(second).toMatchObject({ input: "second", output: "second answer" });
    });

    it("sends nothing for a stop fail() reports after the only run was sent", async () => {
      const { integration, traces } = integrationWithIngest();

      integration.onStart?.({ callId: "call-1", ...model, prompt: "q" } as never);
      await integration.onEnd?.({ callId: "call-1", text: "a" } as never);
      await integration.flush();
      await integration.fail(new DOMException("aborted", "AbortError"));
      await integration.flush();

      expect(traces()).toHaveLength(1);
      expect(traces()[0].metadata).toEqual({});
    });

    it("ends a trace handle passed in when onAbort is the only event", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const lemma = new Lemma({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });
      const handle = lemma.trace("agent");
      const integration = vercelAI({ trace: handle });

      integration.onAbort?.({ callId: "call-1", steps: [] });
      await integration.flush();

      expect(handle.isEnded).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("ends a trace handle passed in when fail() reports a stop before any event", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const lemma = new Lemma({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });
      const handle = lemma.trace("agent");
      const integration = vercelAI({ trace: handle });

      await integration.fail(new DOMException("aborted", "AbortError"));

      expect(handle.isEnded).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(lemma.traces.size).toBe(0);
    });

    it("sends each sequential run as its own trace without a flush in between", async () => {
      const { integration, traces } = integrationWithIngest();

      for (const question of ["first", "second"]) {
        integration.onStart?.({ model, prompt: question } as never);
        integration.onFinish?.({ model, text: `${question} answer` } as never);
      }
      await integration.flush();

      expect(
        traces().map((trace: { input: unknown; output: unknown }) => [
          trace.input,
          trace.output,
        ]),
      ).toEqual([
        ["first", "first answer"],
        ["second", "second answer"],
      ]);
    });

    it("fails the root of a callback-form lemma.trace() from onError", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const lemma = new Lemma({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      await lemma.trace("agent", async (trace) => {
        const integration = vercelAI({ trace });
        integration.onStart?.({ model, prompt: "q" } as never);
        integration.onError?.({ callId: "call-1", error: new Error("boom") });
      });

      expect(jsonBody(fetchMock.mock.calls[0] as unknown[]).trace).toMatchObject({
        status: "ERROR",
        error: "boom",
      });
    });

    it("records an onError failure on the open generation and the root", async () => {
      const { integration, traces } = integrationWithIngest();

      step(integration, 0);
      integration.onError?.({ callId: "call-1", error: new Error("boom") });
      await integration.flush();

      const [trace] = traces();
      expect(trace).toMatchObject({ status: "ERROR", error: "boom" });
      expect(trace.spans[0]).toMatchObject({ status: "ERROR", error: "boom" });
      expect(trace.spans[0].ended_at).toBeDefined();
    });
  });

  describe("without credentials", () => {
    const model = { provider: "openai", modelId: "gpt-4o" };
    const toolCall = { toolCallId: "tc1", toolName: "lookup", input: {} };

    beforeEach(() => {
      resetIntegrationClientErrors();
      vi.stubEnv("LEMMA_API_KEY", "");
      vi.stubEnv("LEMMA_PROJECT_ID", "");
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function runV7(integration: ReturnType<typeof vercelAI>) {
      const callId = "call-1";
      await integration.onStart?.({ callId, ...model, prompt: "q" } as never);
      await integration.onStepStart?.({
        callId,
        ...model,
        stepNumber: 0,
        messages: [{ role: "user", content: "q" }],
      } as never);
      await integration.onLanguageModelCallStart?.({
        callId,
        ...model,
      } as never);
      await integration.onToolExecutionStart?.({ callId, toolCall } as never);
      await integration.onToolExecutionEnd?.({
        callId,
        toolCall,
        toolOutput: { type: "tool-result", output: "ok" },
      } as never);
      await integration.onLanguageModelCallEnd?.({
        callId,
        ...model,
        content: [],
        performance: {},
      } as never);
      await integration.onStepEnd?.({ callId, stepNumber: 0, model } as never);
      await integration.onEnd?.({ callId, text: "a" } as never);
    }

    async function runV6(integration: ReturnType<typeof vercelAI>) {
      await integration.onStart?.({ model, prompt: "q" } as never);
      await integration.onStepStart?.({ stepNumber: 0, model } as never);
      await integration.onToolCallStart?.({ toolCall } as never);
      await integration.onToolCallFinish?.({
        toolCall,
        success: true,
        output: "ok",
      } as never);
      await integration.onStepFinish?.({ stepNumber: 0, model } as never);
      await integration.onFinish?.({ model, text: "a" } as never);
    }

    it("runs every AI SDK 7 and 6 callback without throwing and stays reusable", async () => {
      const integration = vercelAI();

      for (const run of [runV7, runV6, runV7]) {
        await expect(run(integration)).resolves.toBeUndefined();
        expect(integration.recordResult({ usage: { inputTokens: 1 } })).toBe(0);
        await expect(integration.flush()).resolves.toBeUndefined();
      }
      await expect(integration.shutdown()).resolves.toBeUndefined();
      expect(console.error).toHaveBeenCalledTimes(1);
    });

    it("keeps fail() from replacing the app's own error", async () => {
      const integration = vercelAI();

      await expect(
        integration.fail(new Error("provider down")),
      ).resolves.toBeUndefined();
      await expect(runV6(integration)).resolves.toBeUndefined();
      await expect(
        integration.fail(new Error("provider down")),
      ).resolves.toBeUndefined();
    });
  });

  it("records tool_call_id across v7 and v6 tool callbacks and omits blank ids", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const integration = vercelAI({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    integration.onStart?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      prompt: "check tools",
    });
    integration.onToolExecutionStart?.({
      toolCall: { toolCallId: "call_v7_started", toolName: "lookup", input: { id: 1 } },
    });
    integration.onToolExecutionEnd?.({
      toolCall: { toolCallId: "call_v7_started", toolName: "lookup", input: { id: 1 } },
      toolOutput: { type: "tool-result", output: "ok" },
    });
    integration.onToolExecutionEnd?.({
      toolCall: { toolCallId: "call_v7_fallback", toolName: "fallback", input: {} },
      toolOutput: { type: "tool-result", output: "ok" },
    });
    integration.onToolCallStart?.({
      toolCall: { toolCallId: "call_v6_started", toolName: "v6_lookup", input: {} },
    });
    integration.onToolCallFinish?.({
      toolCall: { toolCallId: "call_v6_started", toolName: "v6_lookup", input: {} },
      success: true,
      output: "ok",
    });
    integration.onToolCallFinish?.({
      toolCall: { toolCallId: "call_v6_fallback", toolName: "v6_fallback", input: {} },
      success: true,
      output: "ok",
    });
    integration.onToolCallFinish?.({
      toolCall: { toolCallId: "   ", toolName: "blank_id", input: {} },
      success: true,
      output: "ok",
    });
    await integration.onFinish?.({
      functionId: "support-agent",
      model: { provider: "openai", modelId: "gpt-4o" },
      text: "done",
    });
    await integration.flush();

    const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
    const byName = Object.fromEntries(
      spans.map((s: { name: string }) => [s.name, s]),
    );
    expect(byName["lookup"]).toMatchObject({
      type: "tool",
      tool_call_id: "call_v7_started",
    });
    expect(byName["fallback"]).toMatchObject({
      type: "tool",
      tool_call_id: "call_v7_fallback",
    });
    expect(byName["v6_lookup"]).toMatchObject({
      type: "tool",
      tool_call_id: "call_v6_started",
    });
    expect(byName["v6_fallback"]).toMatchObject({
      type: "tool",
      tool_call_id: "call_v6_fallback",
    });
    expect(byName["blank_id"]).not.toHaveProperty("tool_call_id");
  });
});
