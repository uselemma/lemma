import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureWarnings,
  gate,
  jsonBody,
  settlesWithin,
  withFakeTimers,
} from "../test-helpers";
import { INGEST_MAX_ATTEMPTS } from "./delivery";
import { langChain, langGraph } from "./langchain";

function handler(fetchMock: ReturnType<typeof vi.fn>, options: Record<string, unknown> = {}) {
  return langChain({
    apiKey: "key",
    projectId: "10000000-0000-0000-0000-000000000001",
    fetch: fetchMock as typeof fetch,
    ...options,
  });
}

describe("langChain", () => {
  it("records a LangChain run with generation, retriever, and tool children", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart(
      { id: ["langchain", "chains", "RunnableSequence"] },
      { input: "where is my order?" },
      "chain-1",
      undefined,
      undefined,
      { threadId: "thread-1", userId: "user-1" },
      undefined,
      "support-agent",
    );
    h.handleLLMStart(
      {
        id: ["langchain", "chat_models", "openai", "ChatOpenAI"],
        kwargs: { model: "gpt-4o" },
      },
      ["where is my order?"],
      "llm-1",
      "chain-1",
    );
    await h.handleLLMEnd(
      {
        generations: [[{ text: "I should search docs." }]],
      },
      "llm-1",
    );
    h.handleRetrieverStart(
      { id: ["langchain", "retrievers", "VectorStoreRetriever"] },
      "order",
      "retriever-1",
      "chain-1",
    );
    await h.handleRetrieverEnd(
      [{ pageContent: "Shipping docs" }],
      "retriever-1",
    );
    h.handleToolStart(
      { name: "search_docs" },
      { query: "order" },
      "tool-1",
      "chain-1",
    );
    await h.handleToolEnd([{ title: "Shipping" }], "tool-1");
    await h.handleChainEnd({ answer: "It arrives Friday." }, "chain-1");

    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      input: "where is my order?",
      output: "It arrives Friday.",
      thread_id: "thread-1",
      user_id: "user-1",
      metadata: {
        threadId: "thread-1",
        userId: "user-1",
        langchainRunId: "chain-1",
      },
    });
    expect(body.trace.spans).toMatchObject([
      {
        name: "ChatOpenAI",
        type: "generation",
        input: ["where is my order?"],
        output: "I should search docs.",
        model: "gpt-4o",
        attributes: {
          "llm.provider": "openai",
        },
      },
      {
        name: "VectorStoreRetriever",
        type: "span",
        input: "order",
        output: [{ pageContent: "Shipping docs" }],
      },
      {
        name: "search_docs",
        type: "tool",
        input: { query: "order" },
        output: [{ title: "Shipping" }],
        tool_name: "search_docs",
      },
    ]);
    expect(body.trace.spans[0].duration_ms).toBeGreaterThanOrEqual(0);
    expect(body.trace.spans[2].duration_ms).toBeGreaterThanOrEqual(0);
    expect(body.trace.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("finalizes a standalone chat model as exactly one owned trace", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChatModelStart(
      {
        id: ["langchain_openai", "chat_models", "ChatOpenAI"],
        kwargs: { model: "gpt-4o-mini" },
      },
      [
        [
          { type: "system", content: "Be brief." },
          { type: "human", content: "hello" },
        ],
      ],
      "llm-solo",
      undefined,
      { temperature: 0 },
      undefined,
      { conversation_id: "conv-9", customer_id: "cust-3" },
    );
    await h.handleLLMEnd(
      {
        generations: [
          [
            {
              message: {
                type: "ai",
                content: "hi there",
                tool_calls: [{ id: "call_1", name: "noop", args: {} }],
              },
            },
          ],
        ],
      },
      "llm-solo",
    );
    // Owned LLM ends with tool_calls defer finalize until flush / final answer.
    await h.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "ChatOpenAI",
      input: "hello",
      output: {
        role: "assistant",
        content: "hi there",
        tool_calls: [{ id: "call_1", name: "noop", args: {} }],
      },
      thread_id: "conv-9",
    });
    expect(body.trace.spans).toHaveLength(1);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      model: "gpt-4o-mini",
      attributes: { "llm.provider": "openai" },
      input: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hello" },
      ],
      output: {
        role: "assistant",
        content: "hi there",
        tool_calls: [{ id: "call_1", name: "noop", args: {} }],
      },
    });
  });

  it("emits usage, provider, and provenance from llmOutput.tokenUsage", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleLLMStart(
      {
        id: ["langchain_openai", "chat_models", "ChatOpenAI"],
        kwargs: { model: "gpt-4o" },
      },
      ["hello"],
      "llm-usage",
    );
    await h.handleLLMEnd(
      {
        generations: [[{ text: "hi" }]],
        llmOutput: {
          tokenUsage: {
            promptTokens: 12,
            completionTokens: 3,
            totalTokens: 15,
          },
        },
      },
      "llm-usage",
    );

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      model: "gpt-4o",
      usage: { input_tokens: 12, output_tokens: 3 },
      attributes: {
        "llm.provider": "openai",
        "gen_ai.system": "openai",
        "gen_ai.usage.input_tokens": 12,
        "gen_ai.usage.output_tokens": 3,
        "llm.token_count.prompt": 12,
        "llm.token_count.completion": 3,
        "lemma.sdk.language": "typescript",
        "lemma.sdk.integration": "langchain",
      },
    });
  });

  it("emits explicit zero usage from message usage_metadata", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChatModelStart(
      {
        id: ["langchain_anthropic", "chat_models", "ChatAnthropic"],
        kwargs: { model: "claude-3-5-sonnet" },
      },
      [[{ type: "human", content: "ping" }]],
      "llm-zero",
    );
    await h.handleLLMEnd(
      {
        generations: [
          [
            {
              message: {
                type: "ai",
                content: "pong",
                usage_metadata: {
                  input_tokens: 0,
                  output_tokens: 0,
                  cache_read_input_tokens: 0,
                },
              },
            },
          ],
        ],
      },
      "llm-zero",
    );

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
      },
      attributes: {
        "llm.provider": "anthropic",
        "gen_ai.usage.input_tokens": 0,
        "gen_ai.usage.output_tokens": 0,
      },
    });
  });

  it("stamps invoke result usage when the LLM end event omits it", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleLLMStart(
      { id: ["langchain", "chat_models", "openai", "ChatOpenAI"] },
      ["hi"],
      "llm-result-usage",
    );
    await h.handleLLMEnd(
      { generations: [[{ text: "hello" }]] },
      "llm-result-usage",
    );
    expect(
      h.recordResult({
        usage_metadata: { input_tokens: 9, output_tokens: 3 },
      }),
    ).toBe(1);
    await h.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      usage: { input_tokens: 9, output_tokens: 3 },
    });
  });

  it("stamps response_metadata.model_name onto the generation when start omits model", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChatModelStart(
      {
        id: ["langchain", "chat_models", "fake", "FakeMessagesListChatModel"],
        name: "FakeMessagesListChatModel",
        kwargs: { responses: [{ type: "ai", content: "It arrives Friday." }] },
      },
      [[{ type: "human", content: "where is my order?" }]],
      "llm-fake",
    );
    await h.handleLLMEnd(
      {
        generations: [
          [
            {
              text: "It arrives Friday.",
              message: {
                type: "ai",
                content: "It arrives Friday.",
                response_metadata: { model_name: "gpt-4o-mini" },
              },
            },
          ],
        ],
      },
      "llm-fake",
    );

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      model: "gpt-4o-mini",
      attributes: {
        "llm.model_name": "gpt-4o-mini",
        "gen_ai.request.model": "gpt-4o-mini",
        "ai.model.id": "gpt-4o-mini",
      },
    });
  });

  it("reads ls_model_name from run metadata for non-serializable chat models", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart(
      { name: "agent" },
      {},
      "root",
      undefined,
      undefined,
      { threadId: "t" },
    );
    h.handleChatModelStart(
      {
        lc: 1,
        id: ["langchain_perplexity", "chat_models", "ChatPerplexity"],
      },
      [[{ role: "user", content: "hi" }]],
      "llm",
      "root",
      {},
      undefined,
      { ls_model_name: "sonar-pro", ls_provider: "perplexity" },
    );
    await h.handleLLMEnd(
      { generations: [[{ text: "ok", message: null }]] },
      "llm",
    );
    await h.handleChainEnd({}, "root");

    await h.flush();
    const span = jsonBody(fetchMock.mock.calls[0]).trace.spans.find(
      (s: { type?: string }) => s.type === "generation",
    );
    expect(span).toMatchObject({
      model: "sonar-pro",
      attributes: {
        "llm.model_name": "sonar-pro",
        "llm.provider": "perplexity",
      },
    });
  });

  it("reads ls_identity from run metadata when the class id is unknown", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleLLMStart(
      { lc: 1, id: ["custom_pkg", "llms", "CustomLLM"] },
      ["hello"],
      "llm-meta",
      undefined,
      {},
      undefined,
      { ls_model_name: "custom-7b", ls_provider: "acme" },
    );
    await h.handleLLMEnd({ generations: [[{ text: "hi" }]] }, "llm-meta");

    await h.flush();
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).toMatchObject({
      model: "custom-7b",
      attributes: { "llm.provider": "acme" },
    });
  });

  it("prefers serialized kwargs model over run metadata", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChatModelStart(
      {
        id: ["langchain_openai", "chat_models", "ChatOpenAI"],
        kwargs: { model: "gpt-4o" },
      },
      [[{ type: "human", content: "hi" }]],
      "llm-kw",
      undefined,
      { model: "gpt-4o" },
      undefined,
      { ls_model_name: "sonar-pro" },
    );
    await h.handleLLMEnd({ generations: [[{ text: "ok" }]] }, "llm-kw");

    await h.flush();
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).toMatchObject({
      model: "gpt-4o",
      attributes: { "llm.provider": "openai" },
    });
  });

  it("omits usage when the provider did not supply token counts", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleLLMStart(
      { id: ["langchain", "chat_models", "openai", "ChatOpenAI"] },
      ["hi"],
      "llm-no-usage",
    );
    await h.handleLLMEnd(
      { generations: [[{ text: "hello" }]] },
      "llm-no-usage",
    );

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).not.toHaveProperty("usage");
    expect(body.trace.spans[0].attributes).not.toHaveProperty(
      "gen_ai.usage.input_tokens",
    );
  });

  it("promotes configurable conversation/user identity keys", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, {
      threadIdKey: "conversation_id",
      userIdKey: "customer_id",
    });

    h.handleChainStart(
      { name: "agent" },
      "hi",
      "chain-1",
      undefined,
      ["conversation_id:from-tag"],
      { conversation_id: "conv-meta", customer_id: "cust-meta", userId: "ignored" },
    );
    await h.handleChainEnd("ok", "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.thread_id).toBe("conv-meta");
    expect(body.trace.user_id).toBe("cust-meta");
  });

  it("isolates concurrent roots and does not leak missing-parent events", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "a" }, "one", "chain-a");
    h.handleChainStart({ name: "b" }, "two", "chain-b");
    // Orphan parent id must not steal chain-a's or chain-b's state.
    h.handleLLMStart(
      { id: ["langchain", "chat_models", "openai", "ChatOpenAI"], kwargs: { model: "gpt-4o" } },
      ["orphan"],
      "llm-orphan",
      "missing-parent",
    );
    await h.handleLLMEnd(
      { generations: [[{ text: "orphan-out" }]] },
      "llm-orphan",
    );
    await h.handleChainEnd("out-a", "chain-a");
    await h.handleChainEnd("out-b", "chain-b");

    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const traces = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    const byName = Object.fromEntries(traces.map((t: { name: string }) => [t.name, t]));
    expect(byName.a).toMatchObject({ input: "one", output: "out-a" });
    expect(byName.b).toMatchObject({ input: "two", output: "out-b" });
    expect(byName.a.spans ?? []).toHaveLength(0);
    expect(byName.b.spans ?? []).toHaveLength(0);
    expect(byName.ChatOpenAI).toMatchObject({
      input: "orphan",
      output: "orphan-out",
    });
    expect(byName.ChatOpenAI.spans).toHaveLength(1);
  });

  it("records errors on child spans and root traces", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "support-agent" }, "hello", "chain-1");
    h.handleToolStart({ name: "lookup" }, "hello", "tool-1", "chain-1");
    await h.handleToolError(new Error("lookup failed"), "tool-1");
    await h.handleChainError(new Error("agent failed"), "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "support-agent",
      status: "ERROR",
      error: "agent failed",
    });
    expect(body.trace.spans[0]).toMatchObject({
      name: "lookup",
      type: "tool",
      status: "ERROR",
      error: "lookup failed",
    });
    expect(body.trace.spans[0]).not.toHaveProperty("output");
  });

  it("fails the root even when the exception carries no message", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "support-agent" }, "hello", "chain-1");
    h.handleToolStart({ name: "lookup" }, "hello", "tool-1", "chain-1");
    await h.handleToolError(new RangeError(), "tool-1");
    await h.handleChainError(new Error(), "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({ status: "ERROR", error: "Error" });
    expect(body.trace.spans[0]).toMatchObject({
      name: "lookup",
      status: "ERROR",
      error: "RangeError",
    });
  });

  it("qualifies subclass exceptions with their class name", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "support-agent" }, "hello", "chain-1");
    await h.handleChainError(new TypeError("x is not a function"), "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      status: "ERROR",
      error: "TypeError: x is not a function",
    });
  });

  it("records MCP isError tool ends as error without output", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "support-agent" }, "hello", "chain-1");
    h.handleToolStart(
      { name: "pdf_server_pdf" },
      { query: "YAT" },
      "tool-1",
      "chain-1",
    );
    await h.handleToolEnd(
      {
        content: [
          { type: "text", text: "Internal error: Validation error" },
        ],
        isError: true,
      },
      "tool-1",
    );
    await h.handleChainEnd({ ok: true }, "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      name: "pdf_server_pdf",
      type: "tool",
      status: "ERROR",
      error: "Internal error: Validation error",
    });
    expect(body.trace.spans[0]).not.toHaveProperty("output");
  });

  it("records MCP isError:false payloads with structuredContent.error as span errors", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "support-agent" }, "hello", "chain-1");
    h.handleToolStart(
      { name: "return_delivered_order_items" },
      { order_id: "#W-001" },
      "tool-1",
      "chain-1",
    );
    await h.handleToolEnd(
      {
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: "Error: Payment method not found" }),
          },
        ],
        structuredContent: { error: "Error: Payment method not found" },
      },
      "tool-1",
    );
    await h.handleChainEnd({ ok: true }, "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      name: "return_delivered_order_items",
      type: "tool",
      status: "ERROR",
      error: "Error: Payment method not found",
    });
    expect(body.trace.spans[0]).not.toHaveProperty("output");
  });

  it("records inputs, outputs, errors, and structure", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart(
      { name: "agent" },
      { input: "secret" },
      "chain-1",
      undefined,
      undefined,
      { threadId: "t1", userId: "u1" },
    );
    h.handleLLMStart(
      { id: ["langchain", "chat_models", "openai", "ChatOpenAI"], kwargs: { model: "gpt-4o" } },
      ["secret"],
      "llm-1",
      "chain-1",
    );
    await h.handleLLMEnd({ generations: [[{ text: "secret-out" }]] }, "llm-1");
    h.handleToolStart({ name: "lookup" }, { q: "secret" }, "tool-1", "chain-1");
    await h.handleToolError(new Error("boom"), "tool-1");
    await h.handleChainError(new Error("failed"), "chain-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "agent",
      status: "ERROR",
      thread_id: "t1",
      user_id: "u1",
    });
    expect(body.trace.input).toBe("secret");
    expect(body.trace.error).toBe("failed");
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      model: "gpt-4o",
      input: ["secret"],
      output: "secret-out",
    });
    expect(body.trace.spans[1]).toMatchObject({
      type: "tool",
      status: "ERROR",
      error: "boom",
      input: { q: "secret" },
    });
    expect(body.trace.spans[1]).not.toHaveProperty("output");
  });

  it("normalizes common LangChain message classes and preserves tool calls", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    class HumanMessage {
      constructor(public content: string) {}
      getType() {
        return "human";
      }
    }
    class AIMessage {
      constructor(
        public content: string,
        public tool_calls: unknown[],
      ) {}
      getType() {
        return "ai";
      }
    }
    class SystemMessage {
      constructor(public content: string) {}
      getType() {
        return "system";
      }
    }
    class ToolMessage {
      constructor(
        public content: string,
        public tool_call_id: string,
      ) {}
      getType() {
        return "tool";
      }
    }

    h.handleChatModelStart(
      { name: "ChatAnthropic", id: ["langchain_anthropic", "chat_models", "ChatAnthropic"], kwargs: { model: "claude-3" } },
      [
        [
          new SystemMessage("sys"),
          new HumanMessage("ask"),
          new AIMessage("prior", [{ id: "c0", name: "x", args: {} }]),
          new ToolMessage("tool-result", "c0"),
        ],
      ],
      "llm-1",
    );
    await h.handleLLMEnd(
      {
        generations: [
          [
            {
              message: new AIMessage("done", [
                { id: "c1", name: "search", args: { q: "1" } },
              ]),
            },
          ],
        ],
      },
      "llm-1",
    );
    await h.flush();

    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.spans[0]).toMatchObject({
      attributes: { "llm.provider": "anthropic" },
      model: "claude-3",
      input: [
        { role: "system", content: "sys" },
        { role: "user", content: "ask" },
        {
          role: "assistant",
          content: "prior",
          tool_calls: [{ id: "c0", name: "x", args: {} }],
        },
        { role: "tool", content: "tool-result", tool_call_id: "c0" },
      ],
      output: {
        role: "assistant",
        content: "done",
        tool_calls: [{ id: "c1", name: "search", args: { q: "1" } }],
      },
    });
  });

  it("keeps an owned LLM open for tools when the generation has tool_calls", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChatModelStart(
      { name: "ChatOpenAI", id: ["langchain_openai", "ChatOpenAI"] },
      [[{ type: "human", content: "lookup" }]],
      "llm-1",
    );
    await h.handleLLMEnd(
      {
        generations: [
          [
            {
              message: {
                type: "ai",
                content: "",
                tool_calls: [{ id: "c1", name: "search", args: { q: "1" } }],
              },
            },
          ],
        ],
      },
      "llm-1",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    h.handleToolStart(
      { name: "search" },
      { q: "1" },
      "tool-1",
      "llm-1",
    );
    await h.handleToolEnd({ ok: true }, "tool-1");
    h.handleChatModelStart(
      { name: "ChatOpenAI", id: ["langchain_openai", "ChatOpenAI"] },
      [[{ type: "human", content: "lookup" }]],
      "llm-2",
      "llm-1",
    );
    await h.handleLLMEnd(
      {
        generations: [[{ message: { type: "ai", content: "found it" } }]],
      },
      "llm-2",
    );

    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      input: "lookup",
      output: "found it",
    });
    expect(body.trace.spans.map((s: { type: string }) => s.type)).toEqual([
      "generation",
      "tool",
      "generation",
    ]);
  });

  it("flush leaves open traces open, and shutdown sends them once", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "open" }, "hi", "chain-1");
    h.handleLLMStart(
      { id: ["langchain", "chat_models", "openai", "ChatOpenAI"], kwargs: { model: "gpt-4o" } },
      ["hi"],
      "llm-1",
      "chain-1",
    );
    await h.handleLLMEnd({ generations: [[{ text: "partial" }]] }, "llm-1");

    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    await h.shutdown();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      name: "open",
      input: "hi",
      output: "partial",
    });

    await h.handleChainEnd("late", "chain-1");
    await h.shutdown();
    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("flush on a shared handler sends only ended roots and leaves concurrent runs intact", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "fast" }, "fast question", "chain-fast");
    h.handleChainStart({ name: "slow" }, "slow question", "chain-slow");
    h.handleRetrieverStart({ name: "retrieve" }, "slow question", "ret-slow", "chain-slow");
    await h.handleChainEnd("fast answer", "chain-fast");

    // The fast request's flush must not touch the slow request's open trace.
    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      name: "fast",
      output: "fast answer",
    });

    await h.handleRetrieverEnd([{ pageContent: "doc" }], "ret-slow");
    h.handleToolStart({ name: "answer" }, "doc", "tool-slow", "chain-slow");
    await h.handleToolEnd("slow answer", "tool-slow");
    await h.handleChainEnd("slow answer", "chain-slow");
    await h.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const slow = jsonBody(fetchMock.mock.calls[1]).trace;
    expect(slow).toMatchObject({
      name: "slow",
      input: "slow question",
      output: "slow answer",
    });
    expect(
      slow.spans.map((s: { name: string; ended_at?: string }) => [
        s.name,
        Boolean(s.ended_at),
      ]),
    ).toEqual([
      ["retrieve", true],
      ["answer", true],
    ]);
  });

  it("flush leaves an owned LLM's trace open while a run nested under it is in flight", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);
    const toolCall = {
      generations: [
        [
          {
            message: {
              type: "ai",
              content: "",
              tool_calls: [{ id: "c1", name: "search", args: {} }],
            },
          },
        ],
      ],
    };

    // Request B: an owned LLM returned tool_calls and its tool is running.
    h.handleChatModelStart(
      { name: "ChatOpenAI", id: ["langchain_openai", "ChatOpenAI"] },
      [[{ type: "human", content: "lookup" }]],
      "llm-b",
    );
    await h.handleLLMEnd(toolCall, "llm-b");
    h.handleToolStart({ name: "search" }, {}, "tool-b", "llm-b");
    // Request A ends and flushes.
    h.handleChainStart({ name: "a" }, "hi", "chain-a");
    await h.handleChainEnd("done", "chain-a");
    await h.flush();
    expect(fetchMock.mock.calls.map((c) => jsonBody(c).trace.name)).toEqual([
      "a",
    ]);

    await h.handleToolEnd({ ok: true }, "tool-b");
    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      jsonBody(fetchMock.mock.calls[1]).trace.spans.map(
        (span: { type: string }) => span.type,
      ),
    ).toEqual(["generation", "tool"]);
  });

  it("attaches children with unknown parents as root-level spans of a new owned trace", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleToolStart({ name: "solo-tool" }, { q: 1 }, "tool-1", "ghost-parent");
    await h.handleToolEnd({ ok: true }, "tool-1");

    await h.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.name).toBe("solo-tool");
    expect(body.trace.spans[0]).toMatchObject({
      name: "solo-tool",
      type: "tool",
      output: { ok: true },
    });
    expect(body.trace.spans[0].parent_id ?? null).toBeNull();
  });

  it("flush does not throw when ingest returns 503", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    const h = handler(fetchMock);

    const warn = captureWarnings();

    h.handleChainStart({ name: "support-agent" }, "hi", "chain-1");
    await expect(
      withFakeTimers(async () => {
        await h.handleChainEnd("done", "chain-1");
        await h.flush();
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns from root end callbacks before ingest answers, and flush awaits the sends", async () => {
    const ingest = gate();
    const fetchMock = vi.fn(async () => {
      await ingest.opened;
      return new Response("{}", { status: 201 });
    });
    const h = handler(fetchMock);

    h.handleChainStart({ name: "ok-agent" }, "hi", "chain-1");
    h.handleChainStart({ name: "failing-agent" }, "hi", "chain-2");
    // LangChain awaits these inline, so they must not wait on delivery;
    // returning undefined keeps that checkable.
    expect(h.handleChainEnd("done", "chain-1")).toBeUndefined();
    expect(h.handleChainError(new Error("boom"), "chain-2")).toBeUndefined();

    const flushing = h.flush();
    expect(await settlesWithin(flushing, 50)).toBe(false);
    ingest.open();
    await flushing;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("an overlapping shutdown waits for a send another shutdown started", async () => {
    const ingest = gate();
    const fetchMock = vi.fn(async () => {
      await ingest.opened;
      return new Response("{}", { status: 201 });
    });
    const h = handler(fetchMock);

    h.handleChainStart({ name: "open" }, "hi", "chain-1");
    const first = h.shutdown();
    const second = h.shutdown();
    expect(await settlesWithin(second, 50)).toBe(false);

    ingest.open();
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a trace whose root reuses the run id of a trace not yet sent", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "agent" }, "first", "run-1");
    await h.handleChainEnd("first answer", "run-1");
    h.handleChainStart({ name: "agent" }, "second", "run-1");
    h.handleToolStart({ name: "lookup" }, "q", "tool-1", "run-1");
    // Let the first trace's delayed send run while the second is open.
    await new Promise((resolve) => setImmediate(resolve));
    await h.handleToolEnd("found", "tool-1");
    await h.handleChainEnd("second answer", "run-1");
    await h.flush();

    const traces = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(
      traces.map(
        (t: { input: string; output: string; spans: { name: string }[] }) => ({
          input: t.input,
          output: t.output,
          spans: t.spans.map((span) => span.name),
        }),
      ),
    ).toEqual([
      { input: "first", output: "first answer", spans: [] },
      { input: "second", output: "second answer", spans: ["lookup"] },
    ]);
  });

  it("forwards release onto the ingest payload", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { release: "1.8.3" });

    h.handleChainStart(
      { id: ["langchain", "chains", "RunnableSequence"] },
      { input: "hi" },
      "chain-1",
    );
    await h.handleChainEnd({ answer: "ok" }, "chain-1");

    await h.flush();
    expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
  });

  it("records an explicit marker on successful None/null child chain and tool ends", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { agentName: "ProbeAgent" });

    h.handleChainStart(
      { name: "agent" },
      { messages: [] },
      "root",
      undefined,
      undefined,
      { threadId: "t" },
    );
    h.handleChainStart({ name: "hook" }, {}, "hook", "root");
    await h.handleChainEnd(null, "hook");
    h.handleToolStart({ name: "log_event" }, "evt-1", "tool", "root");
    await h.handleToolEnd(null, "tool");
    h.handleChainStart({ name: "node_with_state" }, {}, "node", "root");
    await h.handleChainEnd({}, "node");
    await h.handleChainEnd({ messages: [] }, "root");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    const spans = Object.fromEntries(
      body.trace.spans.map((span: { name: string }) => [span.name, span]),
    );
    expect(spans.hook).toMatchObject({
      type: "span",
      output: { result: "none" },
    });
    expect(spans.log_event).toMatchObject({
      type: "tool",
      output: { result: "none" },
    });
    expect(spans.node_with_state.output).toEqual({});
    expect(body.trace.output).toEqual({ messages: [] });
  });

  it("does not replace a root None end with a no-output marker", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock);

    h.handleChainStart({ name: "agent" }, { messages: [] }, "root");
    await h.handleChainEnd(null, "root");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace.output ?? null).toBeNull();
  });
});

describe("langChain open-trace TTL", () => {
  const HOUR = 60 * 60 * 1000;
  const MINUTE = 60 * 1000;
  const T0 = new Date("2026-01-01T12:00:00Z").getTime();

  function at(ms: number) {
    vi.setSystemTime(T0 + ms);
  }

  function sentTraceNames(fetchMock: ReturnType<typeof vi.fn>) {
    return fetchMock.mock.calls.map((call) => jsonBody(call).trace.name);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  });

  it("sends and forgets a root idle past openTraceTtlMs from the next start callback", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { evictionIntervalMs: 0 });
    const warn = captureWarnings();

    h.handleChainStart({ name: "stale" }, "left hanging", "stale-1");
    h.handleLLMStart({ name: "ChatOpenAI" }, ["left hanging"], "llm-stale", "stale-1");
    at(HOUR + 30 * MINUTE);
    h.handleChainStart({ name: "fresh" }, "still running", "fresh-1");
    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    at(3 * HOUR);
    h.handleChainStart({ name: "trigger" }, "sweep", "trigger-1");
    await h.flush();

    expect(sentTraceNames(fetchMock)).toEqual(["stale"]);
    const stale = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(stale).toMatchObject({ input: "left hanging", error: null });
    expect(stale.status ?? null).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stale-1"));

    // The evicted run's late end neither resends nor opens a new trace.
    await h.handleLLMEnd({ generations: [[{ text: "late" }]] }, "llm-stale");
    await h.shutdown();
    expect(sentTraceNames(fetchMock).sort()).toEqual(["fresh", "stale", "trigger"]);
  });

  it("sweeps from every start callback", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { evictionIntervalMs: 0 });
    captureWarnings();
    const starts = [
      () => h.handleChainStart({ name: "chain" }, "q", "chain-1"),
      () => h.handleLLMStart({ name: "llm" }, ["q"], "llm-1"),
      () =>
        h.handleChatModelStart(
          { name: "chat" },
          [[{ type: "human", content: "q" }]],
          "chat-1",
        ),
      () => h.handleToolStart({ name: "tool" }, "q", "tool-1"),
      () => h.handleRetrieverStart({ name: "retriever" }, "q", "retriever-1"),
    ];

    starts[0]();
    for (const [i, start] of starts.slice(1).entries()) {
      at((i + 1) * 3 * HOUR);
      start();
      await h.flush();
      expect(fetchMock).toHaveBeenCalledTimes(i + 1);
    }
  });

  it("sweeps at most once per evictionIntervalMs", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, {
      openTraceTtlMs: MINUTE,
      evictionIntervalMs: 5 * MINUTE,
    });
    const warn = captureWarnings();

    h.handleChainStart({ name: "first" }, "one", "first");
    at(2 * MINUTE);
    h.handleChainStart({ name: "second" }, "two", "second");
    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    at(6 * MINUTE);
    h.handleChainStart({ name: "third" }, "three", "third");
    await h.flush();
    expect(sentTraceNames(fetchMock).sort()).toEqual(["first", "second"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("first, second"));
  });

  it("keeps a long run whose child ended or started recently", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { evictionIntervalMs: 0 });

    h.handleChainStart({ name: "ended-child" }, "hi", "long-1");
    h.handleChainStart({ name: "open-child" }, "hi", "long-2");
    at(30 * MINUTE);
    h.handleLLMStart({ name: "ChatOpenAI" }, ["hi"], "llm-1", "long-1");
    at(HOUR + 50 * MINUTE);
    await h.handleLLMEnd({ generations: [[{ text: "still going" }]] }, "llm-1");
    h.handleLLMStart({ name: "ChatOpenAI" }, ["hi"], "llm-2", "long-2");

    // Opened 3 hours ago, but idle for only 70 minutes.
    at(3 * HOUR);
    h.handleChainStart({ name: "other" }, "later", "other-1");
    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    await h.handleChainEnd("done", "long-1");
    await h.flush();
    expect(sentTraceNames(fetchMock)).toEqual(["ended-child"]);
    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      output: "done",
      spans: [expect.objectContaining({ name: "ChatOpenAI" })],
    });
  });

  it("sweeps before a start callback looks up its parent, as the Python handler does", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { evictionIntervalMs: 0 });
    captureWarnings();

    h.handleChainStart({ name: "paused" }, "hi", "root-1");
    at(3 * HOUR);
    h.handleLLMStart({ name: "ChatOpenAI" }, ["resume"], "llm-1", "root-1");
    await h.handleLLMEnd({ generations: [[{ text: "resumed" }]] }, "llm-1");
    await h.flush();

    const traces = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(
      traces.map((t: { name: string; spans: unknown[] }) => [t.name, t.spans.length]),
    ).toEqual([
      ["paused", 0],
      ["ChatOpenAI", 1],
    ]);
  });

  it("never evicts when openTraceTtlMs is null", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, {
      openTraceTtlMs: null,
      evictionIntervalMs: 0,
    });

    h.handleChainStart({ name: "open" }, "hi", "open-1");
    at(7 * 24 * HOUR);
    h.handleChainStart({ name: "later" }, "bye", "later-1");
    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    await h.shutdown();
    expect(sentTraceNames(fetchMock).sort()).toEqual(["later", "open"]);
  });
});

describe("langGraph", () => {
  it("uses LangGraph callback events with a LangGraph default trace name", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = langGraph({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
    });

    h.handleChainStart(
      { name: "StateGraph" },
      { topic: "docs" },
      "graph-1",
    );
    h.handleChainStart(
      { name: "retrieve" },
      { topic: "docs" },
      "node-1",
      "graph-1",
    );
    await h.handleChainEnd({ docs: ["one"] }, "node-1");
    h.handleChainStart(
      { name: "answer" },
      { docs: ["one"] },
      "node-2",
      "graph-1",
    );
    h.handleChatModelStart(
      {
        id: ["langchain", "chat_models", "openai", "ChatOpenAI"],
        kwargs: { model: "gpt-4o" },
      },
      [[{ type: "human", content: "summarize docs" }]],
      "llm-1",
      "node-2",
    );
    await h.handleLLMEnd(
      { generations: [[{ text: "done summary" }]] },
      "llm-1",
    );
    await h.handleChainEnd({ answer: "done" }, "node-2");
    await h.handleChainEnd({ answer: "done" }, "graph-1");

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "langgraph-agent",
      input: { topic: "docs" },
      output: "done",
    });
    expect(body.trace.spans.map((s: { name: string }) => s.name)).toEqual([
      "retrieve",
      "answer",
      "ChatOpenAI",
    ]);
    expect(body.trace.spans[0]).toMatchObject({
      name: "retrieve",
      type: "span",
      input: { topic: "docs" },
      output: { docs: ["one"] },
    });
    expect(body.trace.spans[2]).toMatchObject({
      type: "generation",
      parent_id: body.trace.spans[1].id,
      attributes: { "llm.provider": "openai" },
    });
  });

  it("extracts current-turn input from graph message state", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = langGraph({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      threadIdKey: "thread_id",
    });

    h.handleChainStart(
      { name: "StateGraph" },
      {
        messages: [
          { type: "human", content: "first" },
          { type: "ai", content: "ack" },
          { type: "human", content: "second turn" },
        ],
      },
      "graph-1",
      undefined,
      undefined,
      { thread_id: "tg-1" },
    );
    await h.handleChainEnd(
      {
        messages: [
          { type: "human", content: "second turn" },
          { type: "ai", content: "final answer" },
        ],
      },
      "graph-1",
    );

    await h.flush();
    const body = jsonBody(fetchMock.mock.calls[0]);
    expect(body.trace).toMatchObject({
      name: "langgraph-agent",
      input: "second turn",
      output: "final answer",
      thread_id: "tg-1",
    });
  });

  it("forwards release onto the ingest payload", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = langGraph({
      apiKey: "key",
      projectId: "10000000-0000-0000-0000-000000000001",
      fetch: fetchMock as typeof fetch,
      release: "1.8.3",
    });

    h.handleChainStart({ name: "StateGraph" }, { topic: "docs" }, "graph-1");
    await h.handleChainEnd({ answer: "done" }, "graph-1");

    await h.flush();
    expect(jsonBody(fetchMock.mock.calls[0]).trace.release).toBe("1.8.3");
  });
});
