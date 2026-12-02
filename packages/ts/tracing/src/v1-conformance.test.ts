import { gunzipSync } from "node:zlib";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { generateText, tool as aiTool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { assertValidV1TracePayload } from "../../../test-support/trace-contract-validator";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma } from "./client";
import {
  codingAgentTurnTrace,
  completeCodingAgentTurn,
  recordCodingAgentToolResult,
  recordCodingAgentToolStart,
  startCodingAgentTurn,
} from "./coding-agent";
import { langChain } from "./langchain";
import { LemmaMastraExporter } from "./mastra";
import { normalizeMessages } from "./messages";
import { openAIAgents } from "./openai-agents";
import { DEDUP_MARKER_KEY, TRUNCATION_MARKER_KEY } from "./payload";
import { vercelAI } from "./vercel-ai";

function ingestBody(fetchMock: ReturnType<typeof vi.fn>, callIndex = 0) {
  return jsonBody(fetchMock.mock.calls[callIndex] as unknown[]);
}

describe("Canonical v1 Trace Contract Conformance (Ajv 2020-12 + invariants)", () => {
  describe("manual Lemma SDK", () => {
    it("emits a valid v1 envelope with all 7 closed span types, environment, tags, usage, and no flattened aliases", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        release: "2.4.0",
        environment: "staging",
        tags: ["checkout", "canary", "checkout"],
      });

      await lemma.trace(
        {
          name: "support-agent",
          input: "Where is order #123?",
          threadId: "thread-1",
          userId: "user-1",
          tags: ["vip"],
        },
        async (trace) => {
          trace.recordEmbedding({
            name: "embed-query",
            input: "Where is order #123?",
            embeddingModel: "text-embedding-3-large",
            embeddingDimensions: 3072,
            provider: "openai",
            usage: { inputTokens: 8 },
          });

          trace.recordRetrieval({
            name: "vector-search",
            input: "Where is order #123?",
            retrievalDocuments: [
              {
                id: "doc-1",
                content: "Order #123 ships Friday.",
                score: 0.94,
                metadata: { source: "orders" },
              },
            ],
          });

          trace.recordReranker({
            name: "cohere-rerank",
            input: "Where is order #123?",
            rerankerModel: "rerank-v3.5",
            rerankerTopK: 1,
            retrievalDocuments: [
              { id: "doc-1", content: "Order #123 ships Friday.", score: 0.99 },
            ],
          });

          trace.recordGuardrail({
            name: "pii-check",
            input: "Where is order #123?",
            guardrailTriggered: false,
          });

          const gen = trace.startGeneration({
            name: "plan-response",
            model: "gpt-4o",
            provider: "openai",
            invocationParameters: { temperature: 0.2, max_tokens: 512 },
            tools: [
              {
                name: "lookup_order",
                description: "Look up an order by id",
                parameters: {
                  type: "object",
                  properties: { id: { type: "string" } },
                },
              },
            ],
            promptTemplate: "Answer concisely for {{customer}}",
            promptTemplateVariables: { customer: "Ada" },
            promptTemplateVersion: "v3",
            inputMimeType: "application/json",
            outputMimeType: "application/json",
          });
          gen.end({
            llmInputMessages: [
              { role: "system", content: "You are a support assistant." },
              { role: "user", content: "Where is order #123?" },
            ],
            llmOutputMessages: [
              {
                role: "assistant",
                content: [
                  { type: "reasoning", text: "Need to look up order #123." },
                  { type: "text", text: "Let me check your order." },
                ],
                tool_calls: [
                  {
                    id: "call_ord_1",
                    name: "lookup_order",
                    arguments: '{"id":"123"}',
                  },
                ],
              },
            ],
            finishReason: "tool_calls",
            timeToFirstTokenMs: 42.5,
            usage: {
              inputTokens: 120,
              outputTokens: 35,
              cacheReadInputTokens: 0,
              reasoningOutputTokens: 10,
              audioInputTokens: 0,
              audioOutputTokens: 0,
            },
          });

          const tool = trace.startTool({
            name: "lookup_order",
            toolName: "lookup_order",
            toolCallId: "call_ord_1",
            userFacingMessage: "Checking order #123",
            input: { id: "123" },
          });
          tool.end({
            output: { status: "shipped", eta: "Friday" },
          });

          const helper = trace.startSpan({
            name: "format-reply",
            input: { status: "shipped" },
          });
          helper.end({ output: "Order #123 arrives Friday." });

          return "Order #123 arrives Friday.";
        },
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "manual all-7-span-types");

      expect(payload.schema_version).toBe(1);
      expect(payload.trace.release).toBe("2.4.0");
      expect(payload.trace.environment).toBe("staging");
      expect(payload.trace.tags).toEqual(["checkout", "canary", "vip"]);
      expect(payload.trace.spans.map((s: { type: string }) => s.type)).toEqual([
        "embedding",
        "retrieval",
        "reranker",
        "guardrail",
        "generation",
        "tool",
        "span",
      ]);

      const generation = payload.trace.spans[4];
      expect(generation).toMatchObject({
        provider: "openai",
        model: "gpt-4o",
        finish_reason: "tool_calls",
        time_to_first_token_ms: 42.5,
        prompt_template: "Answer concisely for {{customer}}",
        prompt_template_version: "v3",
        usage: {
          input_tokens: 120,
          output_tokens: 35,
          cache_read_input_tokens: 0,
          reasoning_output_tokens: 10,
          audio_input_tokens: 0,
          audio_output_tokens: 0,
        },
      });
      expect(generation).not.toHaveProperty("input");
      expect(generation).not.toHaveProperty("output");
      expect(generation.attributes).toEqual({
        "lemma.sdk.integration": "manual",
        "lemma.sdk.language": "typescript",
      });
    });

    it("supports gzip transport (Content-Encoding: gzip) producing a valid v1 payload", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        gzip: true,
      });

      await lemma.trace({ name: "gzip-test", input: "hello" }, async (trace) => {
        trace.recordSpan({ name: "work", input: "hello", output: "world" });
        return "world";
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      const headers = new Headers(init.headers);
      expect(headers.get("content-encoding")).toBe("gzip");
      expect(headers.get("content-type")).toBe("application/json");
      expect(init.body).toBeInstanceOf(Uint8Array);

      const decompressed = JSON.parse(
        gunzipSync(Buffer.from(init.body as Uint8Array)).toString("utf8"),
      );
      assertValidV1TracePayload(decompressed, "manual gzip");
      expect(decompressed.schema_version).toBe(1);
      expect(decompressed.trace.output).toBe("world");
    });

    it("supports beforeSend mutation and null drop", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        beforeSend(payload) {
          if (payload.trace.name === "drop-me") return null;
          return {
            ...payload,
            trace: {
              ...payload.trace,
              environment: "mutated-env",
            },
          };
        },
      });

      await lemma.trace({ name: "drop-me", input: "x" }, () => "y");
      expect(fetchMock).not.toHaveBeenCalled();

      await lemma.trace({ name: "keep-me", input: "x" }, () => "y");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "manual beforeSend mutated");
      expect(payload.trace.environment).toBe("mutated-env");
    });

    it("enforces maxPayloadBytes with schema-valid __lemma_truncated__ sentinels", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        maxPayloadBytes: 2_000,
      });

      const bigBlob = "x".repeat(5_000);
      await lemma.trace({ name: "capped", input: "small" }, (trace) => {
        trace.recordTool({
          name: "read_file",
          toolCallId: "call_big",
          input: { path: "big.txt", payload: bigBlob },
          output: { contents: bigBlob },
        });
        return "done";
      });

      const rawBody = String(
        (fetchMock.mock.calls[0][1] as RequestInit).body,
      );
      expect(new TextEncoder().encode(rawBody).byteLength).toBeLessThanOrEqual(
        2_000,
      );
      const payload = JSON.parse(rawBody);
      assertValidV1TracePayload(payload, "manual maxPayloadBytes");
      expect(payload.schema_version).toBe(1);
      expect(payload.trace.spans[0].tool_call_id).toBe("call_big");
      expect(JSON.stringify(payload)).toContain(TRUNCATION_MARKER_KEY);
    });

    it("enforces deduplicateSpanInputs with schema-valid __lemma_deduplicated__ sentinels", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        deduplicateSpanInputs: true,
      });

      const sharedInput = {
        query: "repeated query ".repeat(30),
        filters: ["alpha", "beta", "gamma"],
      };
      await lemma.trace({ name: "dedup", input: "start" }, (trace) => {
        const parent = trace.startSpan({
          id: "parent-1",
          name: "workflow",
          input: sharedInput,
        });
        parent.startTool({
          id: "tool-2",
          name: "search",
          input: { ...sharedInput },
        }).end({ output: "res-2" });
        parent.end({ output: "res-1" });
        return "ok";
      });

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "manual deduplicateSpanInputs");
      expect(payload.trace.spans[0].input).toEqual(sharedInput);
      expect(payload.trace.spans[1].input).toEqual({
        [DEDUP_MARKER_KEY]: true,
        identical_to: "parent.input",
        parent_id: "parent-1",
      });
    });

    it("enforces error/status precedence (omits output on error and never emits error: null)", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await expect(
        lemma.trace({ name: "failing", input: "run" }, (trace) => {
          trace.recordTool({
            name: "broken_tool",
            toolCallId: "call_err",
            input: { x: 1 },
            output: "should-be-dropped",
            error: "tool blew up",
          });
          throw new Error("root blew up");
        }),
      ).rejects.toThrow("root blew up");

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "manual error precedence");
      expect(payload.trace.status).toBe("ERROR");
      expect(payload.trace.error).toBe("root blew up");
      expect(payload.trace).not.toHaveProperty("output");
      expect(payload.trace.spans[0].status).toBe("ERROR");
      expect(payload.trace.spans[0]).not.toHaveProperty("output");
    });
  });

  describe("shared canonical message normalizer", () => {
    it("normalizes AI SDK tool-call, N-packed tool-result splitting, error variants, reasoning, and strips data: URIs", () => {
      const messages = normalizeMessages(
        [
          {
            role: "user",
            content: [
              { type: "text", text: "Inspect this image and file" },
              {
                type: "image",
                image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
              },
              {
                type: "file",
                data: "https://example.com/report.pdf",
                mediaType: "application/pdf",
                filename: "report.pdf",
              },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "Calling two tools in parallel." },
              { type: "text", text: "Checking now." },
              {
                type: "tool-call",
                toolCallId: "tc_ok",
                toolName: "lookup_order",
                input: { id: "1" },
              },
              {
                type: "tool-call",
                toolCallId: "tc_fail",
                toolName: "charge_card",
                input: { amount: 50 },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "tc_ok",
                toolName: "lookup_order",
                output: { type: "json", value: { status: "shipped" } },
              },
              {
                type: "tool-result",
                toolCallId: "tc_fail",
                toolName: "charge_card",
                output: { type: "error-text", value: "Card declined" },
              },
            ],
          },
        ],
        {
          failedToolCallIds: new Set(["tc_fail"]),
        },
      );

      expect(messages).toHaveLength(4);
      // User message has external url preserved and data: URI replaced by byte_length
      expect(messages[0]).toEqual({
        role: "user",
        content: [
          { type: "text", text: "Inspect this image and file" },
          {
            type: "image",
            mime_type: "image/png",
            byte_length: 16,
          },
          {
            type: "file",
            mime_type: "application/pdf",
            filename: "report.pdf",
          },
        ],
      });
      // Assistant message carries reasoning + text + canonical string-encoded tool_calls
      expect(messages[1]).toEqual({
        role: "assistant",
        content: [
          { type: "reasoning", text: "Calling two tools in parallel." },
          { type: "text", text: "Checking now." },
        ],
        tool_calls: [
          { id: "tc_ok", name: "lookup_order", arguments: '{"id":"1"}' },
          { id: "tc_fail", name: "charge_card", arguments: '{"amount":50}' },
        ],
      });
      // Packed tool message split 1-to-1 into two canonical tool result messages
      expect(messages[2]).toEqual({
        role: "tool",
        tool_call_id: "tc_ok",
        name: "lookup_order",
        content: '{"status":"shipped"}',
        is_error: false,
      });
      expect(messages[3]).toEqual({
        role: "tool",
        tool_call_id: "tc_fail",
        name: "charge_card",
        content: "Card declined",
        is_error: true,
      });
    });
  });

  describe("vercelAI integration conformance", () => {
    it("emits a schema-valid v1 trace for multi-step tool calls, parallel tool results, soft error, finish_reason, and ttft", async () => {
      const fetchMock = ingestFetchMock();
      const integration = vercelAI({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        environment: "test",
        tags: ["vercel-ai"],
      });

      integration.onStart?.({
        callId: "call-v1",
        functionId: "support-agent",
        model: { provider: "openai", modelId: "gpt-4o" },
        system: "Be concise.",
        prompt: "Check order 1 and 2",
      });

      // Step 0: requests two tool calls
      integration.onStepStart?.({
        callId: "call-v1",
        provider: "openai",
        modelId: "gpt-4o",
        stepNumber: 0,
        messages: [{ role: "user", content: "Check order 1 and 2" }],
        tools: [{ name: "lookup_order", description: "Lookup order" }],
      } as never);
      integration.onLanguageModelCallEnd?.({
        callId: "call-v1",
        provider: "openai",
        modelId: "gpt-4o",
        finishReason: "tool-calls",
        performance: { responseTimeMs: 80, msToFirstChunk: 22 },
        usage: { inputTokens: 30, outputTokens: 15 },
        content: [
          { type: "reasoning", text: "Need both orders." },
          {
            type: "tool-call",
            toolCallId: "tc_1",
            toolName: "lookup_order",
            input: { id: "1" },
          },
          {
            type: "tool-call",
            toolCallId: "tc_2",
            toolName: "lookup_order",
            input: { id: "2" },
          },
        ],
      } as never);
      integration.onToolExecutionEnd?.({
        callId: "call-v1",
        toolCall: {
          toolName: "lookup_order",
          toolCallId: "tc_1",
          input: { id: "1" },
        },
        toolExecutionMs: 12,
        toolOutput: { type: "tool-result", output: { status: "shipped" } },
      } as never);
      integration.onToolExecutionEnd?.({
        callId: "call-v1",
        toolCall: {
          toolName: "lookup_order",
          toolCallId: "tc_2",
          input: { id: "2" },
        },
        toolExecutionMs: 9,
        toolOutput: {
          type: "tool-result",
          output: { isError: true, content: [{ type: "text", text: "Not found" }] },
        },
      } as never);
      integration.onStepEnd?.({
        callId: "call-v1",
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        finishReason: "tool-calls",
        performance: { responseTimeMs: 80, stepTimeMs: 110, msToFirstChunk: 22 },
      } as never);

      // Step 1: replays packed tool results and answers
      integration.onStepStart?.({
        callId: "call-v1",
        provider: "openai",
        modelId: "gpt-4o",
        stepNumber: 1,
        messages: [
          { role: "user", content: "Check order 1 and 2" },
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "tc_1",
                toolName: "lookup_order",
                input: { id: "1" },
              },
              {
                type: "tool-call",
                toolCallId: "tc_2",
                toolName: "lookup_order",
                input: { id: "2" },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "tc_1",
                toolName: "lookup_order",
                output: { status: "shipped" },
              },
              {
                type: "tool-result",
                toolCallId: "tc_2",
                toolName: "lookup_order",
                output: "Not found",
              },
            ],
          },
        ],
      } as never);
      integration.onStepEnd?.({
        callId: "call-v1",
        stepNumber: 1,
        model: { provider: "openai", modelId: "gpt-4o" },
        text: "Order 1 shipped; order 2 was not found.",
        finishReason: "stop",
        usage: { inputTokens: 60, outputTokens: 12 },
        performance: { responseTimeMs: 45, stepTimeMs: 45, msToFirstChunk: 14 },
      } as never);

      await integration.onEnd?.({
        callId: "call-v1",
        text: "Order 1 shipped; order 2 was not found.",
      });
      await integration.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "vercel-ai multi-step");
      expect(payload.trace.environment).toBe("test");
      expect(payload.trace.tags).toEqual(["vercel-ai"]);

      const generations = payload.trace.spans.filter(
        (s: { type: string }) => s.type === "generation",
      );
      const tools = payload.trace.spans.filter(
        (s: { type: string }) => s.type === "tool",
      );
      expect(generations).toHaveLength(2);
      expect(tools).toHaveLength(2);
      expect(tools[0]).toMatchObject({
        tool_call_id: "tc_1",
      });
      expect(tools[0].status).not.toBe("ERROR");
      expect(tools[1]).toMatchObject({
        tool_call_id: "tc_2",
        status: "ERROR",
      });
      expect(tools[1]).not.toHaveProperty("output");

      // Step 1 input messages split the packed tool message and marked tc_2 is_error: true
      const step1Tools = generations[1].llm_input_messages.filter(
        (m: { role: string }) => m.role === "tool",
      );
      expect(step1Tools).toEqual([
        {
          role: "tool",
          tool_call_id: "tc_1",
          name: "lookup_order",
          content: '{"status":"shipped"}',
          is_error: false,
        },
        {
          role: "tool",
          tool_call_id: "tc_2",
          name: "lookup_order",
          content: "Not found",
          is_error: true,
        },
      ]);
      expect(generations[0].finish_reason).toBe("tool_calls");
      expect(generations[0].time_to_first_token_ms).toBe(22);
      expect(generations[1].finish_reason).toBe("stop");
      expect(generations[1].time_to_first_token_ms).toBe(14);
    });

    it("emits a schema-valid v1 trace through real AI SDK generateText()", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await generateText({
        model: new MockLanguageModelV3({
          doGenerate: async () => ({
            content: [{ type: "text", text: "Hello from AI SDK" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 10,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 4, text: 4, reasoning: 0 },
            },
            warnings: [],
          }),
        }),
        prompt: "Say hello",
        tools: {
          ping: aiTool({
            description: "Ping",
            inputSchema: z.object({ host: z.string() }),
            execute: async ({ host }) => `pong:${host}`,
          }),
        },
        telemetry: {
          functionId: "real-ai-sdk",
          integrations: [lemmaTelemetry],
        },
      });
      await lemmaTelemetry.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "vercel-ai real generateText");
    });
  });

  describe("openAIAgents integration conformance", () => {
    it("emits a schema-valid v1 trace with Responses items, parallel tool_call_id recovery, failed tool is_error, and guardrail", async () => {
      const fetchMock = ingestFetchMock();
      const processor = openAIAgents({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_oa_conformance";
      await processor.onTraceStart({ traceId, name: "order-agent" });

      await processor.onSpanStart({
        traceId,
        spanId: "guard_1",
        spanData: { type: "guardrail", name: "input_safety" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "guard_1",
        spanData: { type: "guardrail", name: "input_safety", triggered: true },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "resp_1",
        spanData: {
          type: "response",
          _input: [{ role: "user", content: "Check A and B" }],
          _response: {
            model: "gpt-4.1",
            status: "completed",
            temperature: 0,
            tools: [{ type: "function", name: "lookup", description: "Lookup" }],
            usage: { input_tokens: 20, output_tokens: 15 },
            output: [
              {
                type: "reasoning",
                summary: [{ type: "summary_text", text: "Call lookup twice." }],
              },
              {
                type: "function_call",
                call_id: "call_a",
                name: "lookup",
                arguments: '{"key":"A"}',
              },
              {
                type: "function_call",
                call_id: "call_b",
                name: "lookup",
                arguments: '{"key":"B"}',
              },
            ],
          },
        },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "fn_b",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"key":"B"}',
          output: '{"error":"not found"}',
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_a",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"key":"A"}',
          output: '{"ok":true}',
        },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "resp_2",
        spanData: {
          type: "response",
          _input: [
            { role: "user", content: "Check A and B" },
            {
              type: "function_call",
              call_id: "call_a",
              name: "lookup",
              arguments: '{"key":"A"}',
            },
            {
              type: "function_call",
              call_id: "call_b",
              name: "lookup",
              arguments: '{"key":"B"}',
            },
            { type: "function_call_output", call_id: "call_a", output: '{"ok":true}' },
            {
              type: "function_call_output",
              call_id: "call_b",
              output: '{"error":"not found"}',
            },
          ],
          _response: {
            model: "gpt-4.1",
            status: "completed",
            usage: { input_tokens: 40, output_tokens: 10 },
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "A succeeded, B failed." }],
              },
            ],
          },
        },
      });

      await processor.onTraceEnd({ traceId, name: "order-agent" });
      await processor.forceFlush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "openai-agents conformance");

      const byId = Object.fromEntries(
        payload.trace.spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId.guard_1).toMatchObject({
        type: "guardrail",
        guardrail_triggered: true,
      });
      expect(byId.fn_a).toMatchObject({
        type: "tool",
        tool_call_id: "call_a",
      });
      expect(byId.fn_a.status).not.toBe("ERROR");
      expect(byId.fn_b).toMatchObject({
        type: "tool",
        tool_call_id: "call_b",
        status: "ERROR",
      });
      expect(byId.fn_b).not.toHaveProperty("output");
      expect(byId.resp_1).toMatchObject({
        finish_reason: "tool_calls",
        provider: "openai",
        invocation_parameters: { temperature: 0 },
        tools: [{ name: "lookup", description: "Lookup" }],
      });

      const replayedTools = byId.resp_2.llm_input_messages.filter(
        (m: { role: string }) => m.role === "tool",
      );
      expect(replayedTools).toEqual([
        {
          role: "tool",
          tool_call_id: "call_a",
          name: "lookup",
          content: '{"ok":true}',
          is_error: false,
        },
        {
          role: "tool",
          tool_call_id: "call_b",
          name: "lookup",
          content: '{"error":"not found"}',
          is_error: true,
        },
      ]);
    });
  });

  describe("langchain integration conformance", () => {
    it("emits a schema-valid v1 trace with canonical tool_calls, ToolMessage is_error, retriever -> retrieval_documents, tools, and finish_reason", async () => {
      const fetchMock = ingestFetchMock();
      const handler = langChain({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await handler.handleChainStart(
        { id: ["agent"], lc: 1, type: "not_implemented" },
        { input: "Find policy and refund" },
        "chain-1",
      );

      await handler.handleRetrieverStart(
        { id: ["VectorStoreRetriever"], lc: 1, type: "not_implemented" },
        "refund policy",
        "ret-1",
        "chain-1",
      );
      await handler.handleRetrieverEnd(
        [
          {
            pageContent: "Refunds within 30 days.",
            metadata: { id: "pol-1", score: 0.91, section: "billing" },
          },
        ],
        "ret-1",
        "chain-1",
      );

      await handler.handleChatModelStart(
        { id: ["ChatOpenAI"], lc: 1, type: "not_implemented" },
        [[new HumanMessage("Find policy and refund")]],
        "llm-1",
        "chain-1",
        {
          invocation_params: {
            model: "gpt-4o",
            temperature: 0.1,
            tools: [
              {
                type: "function",
                function: {
                  name: "issue_refund",
                  description: "Refund an order",
                },
              },
            ],
          },
        },
      );
      await handler.handleLLMEnd(
        {
          generations: [
            [
              {
                text: "",
                generationInfo: { finish_reason: "tool_calls" },
                message: new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      id: "call_ref_1",
                      name: "issue_refund",
                      args: { orderId: "123" },
                    },
                  ],
                }),
              },
            ],
          ],
          llmOutput: {
            model_name: "gpt-4o",
            tokenUsage: { promptTokens: 25, completionTokens: 11 },
          },
        },
        "llm-1",
        "chain-1",
      );

      await handler.handleToolStart(
        { id: ["issue_refund"], lc: 1, type: "not_implemented" },
        '{"orderId":"123"}',
        "tool-1",
        "chain-1",
        undefined,
        undefined,
        "issue_refund",
        "call_ref_1",
      );
      await handler.handleToolError(
        new Error("Refund gateway offline"),
        "tool-1",
        "chain-1",
      );

      await handler.handleChatModelStart(
        { id: ["ChatOpenAI"], lc: 1, type: "not_implemented" },
        [
          [
            new HumanMessage("Find policy and refund"),
            new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "call_ref_1",
                  name: "issue_refund",
                  args: { orderId: "123" },
                },
              ],
            }),
            new ToolMessage({
              content: "Refund gateway offline",
              tool_call_id: "call_ref_1",
              status: "error",
            }),
          ],
        ],
        "llm-2",
        "chain-1",
        { invocation_params: { model: "gpt-4o" } },
      );
      await handler.handleLLMEnd(
        {
          generations: [
            [
              {
                text: "Refund failed because the gateway is offline.",
                generationInfo: { finish_reason: "stop" },
                message: new AIMessage(
                  "Refund failed because the gateway is offline.",
                ),
              },
            ],
          ],
          llmOutput: {
            model_name: "gpt-4o",
            tokenUsage: { promptTokens: 55, completionTokens: 14 },
          },
        },
        "llm-2",
        "chain-1",
      );

      await handler.handleChainEnd(
        { output: "Refund failed because the gateway is offline." },
        "chain-1",
      );
      await handler.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "langchain conformance");

      const retrieval = payload.trace.spans.find(
        (s: { type: string }) => s.type === "retrieval",
      );
      const generations = payload.trace.spans.filter(
        (s: { type: string }) => s.type === "generation",
      );
      const tool = payload.trace.spans.find(
        (s: { type: string }) => s.type === "tool",
      );
      expect(retrieval).toMatchObject({
        type: "retrieval",
        retrieval_documents: [
          {
            id: "pol-1",
            content: "Refunds within 30 days.",
            score: 0.91,
          },
        ],
      });
      expect(generations[0]).toMatchObject({
        type: "generation",
        finish_reason: "tool_calls",
        tools: [{ name: "issue_refund", description: "Refund an order" }],
        llm_output_messages: [
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_ref_1",
                name: "issue_refund",
                arguments: '{"orderId":"123"}',
              },
            ],
          },
        ],
      });
      expect(tool).toMatchObject({
        type: "tool",
        tool_call_id: "call_ref_1",
        status: "ERROR",
      });
      expect(tool).not.toHaveProperty("output");
      expect(generations[1].llm_input_messages[2]).toEqual({
        role: "tool",
        tool_call_id: "call_ref_1",
        name: "issue_refund",
        content: "Refund gateway offline",
        is_error: true,
      });
      expect(generations[1].finish_reason).toBe("stop");
    });
  });

  describe("mastra integration conformance", () => {
    it("emits a schema-valid v1 trace with canonical messages, failed tool is_error, finish_reason, and tags", async () => {
      const fetchMock = ingestFetchMock();
      const exporter = new LemmaMastraExporter({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const start = new Date("2026-04-10T10:00:00.000Z");
      const mid = new Date("2026-04-10T10:00:01.000Z");
      const end = new Date("2026-04-10T10:00:02.000Z");

      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "tool-fail",
          traceId: "mastra-v1",
          parentSpanId: "root-1",
          name: "charge",
          type: "tool_call",
          isRootSpan: false,
          startTime: start,
          endTime: mid,
          input: { amount: 20 },
          errorInfo: { message: "insufficient funds" },
          attributes: { toolId: "charge", toolCallId: "tc_charge" },
        },
      } as never);

      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "gen-1",
          traceId: "mastra-v1",
          parentSpanId: "root-1",
          name: "gpt-4o",
          type: "model_generation",
          isRootSpan: false,
          startTime: mid,
          endTime: end,
          input: [
            { role: "user", content: "Charge $20" },
            {
              role: "tool",
              tool_call_id: "tc_charge",
              content: "insufficient funds",
            },
          ],
          output: { text: "Payment could not be completed." },
          attributes: {
            model: "gpt-4o",
            provider: "openai",
            finishReason: "stop",
            usage: { inputTokens: 30, outputTokens: 8 },
          },
        },
      } as never);

      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "root-1",
          traceId: "mastra-v1",
          name: "billing-agent",
          type: "agent_run",
          isRootSpan: true,
          startTime: start,
          endTime: end,
          input: "Charge $20",
          output: "Payment could not be completed.",
          tags: ["billing", "prod"],
        },
      } as never);
      await exporter.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "mastra conformance");
      expect(payload.trace.tags).toEqual(["billing", "prod"]);

      const gen = payload.trace.spans.find(
        (s: { id: string }) => s.id === "gen-1",
      );
      expect(gen).toMatchObject({
        type: "generation",
        provider: "openai",
        finish_reason: "stop",
      });
      expect(gen.llm_input_messages[1]).toEqual({
        role: "tool",
        tool_call_id: "tc_charge",
        name: "charge",
        content: "insufficient funds",
        is_error: true,
      });
    });
  });

  describe("coding-agent conformance", () => {
    it("emits a schema-valid v1 trace for codingAgentTurnTrace with succeeded & failed tool calls", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      let open = startCodingAgentTurn({
        harness: "claude-code",
        sessionId: "sess-1",
        turnId: "turn-1",
        prompt: "Fix tests",
        startedAt: "2026-04-10T10:00:00.000Z",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
      });
      open = recordCodingAgentToolStart(open, {
        toolUseId: "toolu_1",
        toolName: "Bash",
        input: { command: "pnpm test" },
        startedAt: "2026-04-10T10:00:01.000Z",
      });
      open = recordCodingAgentToolResult(open, {
        toolUseId: "toolu_1",
        toolName: "Bash",
        error: "exit 1",
        endedAt: "2026-04-10T10:00:02.000Z",
      });
      open = recordCodingAgentToolStart(open, {
        toolUseId: "toolu_2",
        toolName: "Edit",
        input: { path: "src/app.ts" },
        startedAt: "2026-04-10T10:00:03.000Z",
      });
      open = recordCodingAgentToolResult(open, {
        toolUseId: "toolu_2",
        toolName: "Edit",
        output: { ok: true },
        endedAt: "2026-04-10T10:00:04.000Z",
      });
      const completed = completeCodingAgentTurn(open, {
        response: "Fixed the test.",
        endedAt: "2026-04-10T10:00:05.000Z",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        usage: { inputTokens: 100, outputTokens: 25, cacheReadInputTokens: 40 },
      });

      const trace = codingAgentTurnTrace(completed);
      await lemma.ingest(trace.context, {
        startedAt: new Date(trace.startedAt),
        endedAt: new Date(trace.endedAt),
      });

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "coding-agent conformance");
      const toolSpans = payload.trace.spans.filter(
        (s: { type: string }) => s.type === "tool",
      );
      expect(toolSpans[0]).toMatchObject({
        tool_call_id: "toolu_1",
        status: "ERROR",
      });
      expect(toolSpans[0]).not.toHaveProperty("output");
      expect(toolSpans[1]).toMatchObject({
        tool_call_id: "toolu_2",
      });
      expect(toolSpans[1].status).not.toBe("ERROR");
    });
  });

  describe("edge-case regressions", () => {
    it("prefers call_id over item id (fc_...) on OpenAI Responses function_call items", () => {
      const messages = normalizeMessages([
        {
          type: "function_call",
          id: "fc_item_999",
          call_id: "call_actual_1",
          name: "lookup_order",
          arguments: '{"id":"42"}',
        },
        {
          type: "function_call_output",
          call_id: "call_actual_1",
          output: '{"status":"shipped"}',
        },
      ]);

      expect(messages).toEqual([
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_actual_1",
              name: "lookup_order",
              arguments: '{"id":"42"}',
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_actual_1",
          name: "lookup_order",
          content: '{"status":"shipped"}',
          is_error: false,
        },
      ]);
    });

    it("strips tool-result/tool-error parts from Vercel AI assistant step content and keeps sibling toolCalls", async () => {
      const fetchMock = ingestFetchMock();
      const integration = vercelAI({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      integration.onStart?.({
        callId: "call-strip",
        functionId: "agent",
        model: { provider: "openai", modelId: "gpt-4o" },
        prompt: "Lookup",
      });
      integration.onStepStart?.({
        callId: "call-strip",
        provider: "openai",
        modelId: "gpt-4o",
        stepNumber: 0,
        messages: [{ role: "user", content: "Lookup" }],
      } as never);
      integration.onStepEnd?.({
        callId: "call-strip",
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        content: [
          { type: "text", text: "Checking..." },
          {
            type: "tool-call",
            toolCallId: "tc_1",
            toolName: "lookup",
            input: { id: "1" },
          },
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "lookup",
            output: { secret: "should-not-leak-as-assistant-text" },
          },
        ],
      } as never);
      await integration.onEnd?.({ callId: "call-strip", text: "Done" });
      await integration.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "vercel-ai strip tool-result");
      expect(payload.trace.spans[0].llm_output_messages).toEqual([
        {
          role: "assistant",
          content: "Checking...",
          tool_calls: [
            { id: "tc_1", name: "lookup", arguments: '{"id":"1"}' },
          ],
        },
      ]);
    });

    it("percent-encodes or drops RFC-3986-invalid external image URLs and trims toolNamesByCallId", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const normalized = normalizeMessages(
        [
          {
            role: "user",
            content: [
              { type: "image", image: "https://example.com/café.png" },
              { type: "image", image: "https://example.com/bad|pipe.png" },
              {
                type: "image",
                image: "data:image/png;charset=utf-8;base64,iVBORw0KGgo=",
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "tc_ws",
            content: "ok",
          },
        ],
        {
          toolNamesByCallId: new Map([["tc_ws", "  trimmed_tool  "]]),
        },
      );

      await lemma.trace({ name: "url-sanitization", input: "img" }, (trace) => {
        trace.recordGeneration({
          name: "gen",
          model: "gpt-4o",
          llmInputMessages: normalized,
          llmOutputMessages: [{ role: "assistant", content: "seen" }],
        });
        return "seen";
      });

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "url and tool name sanitization");
      expect(normalized[0]).toEqual({
        role: "user",
        content: [
          { type: "image", url: "https://example.com/caf%C3%A9.png" },
          { type: "image", byte_length: 24 },
          { type: "image", mime_type: "image/png", byte_length: 8 },
        ],
      });
      expect(normalized[1]).toMatchObject({
        role: "tool",
        name: "trimmed_tool",
      });
    });

    it("does not mutate caller metadata under maxPayloadBytes or falsely dedup distinct Dates", async () => {
      const fetchMock = ingestFetchMock();
      const sharedMeta = { note: "z".repeat(4_000) };
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
        maxPayloadBytes: 2_000,
        deduplicateSpanInputs: true,
      });

      await lemma.trace({ name: "immutability", input: "x" }, (trace) => {
        const parent = trace.startSpan({
          id: "p1",
          name: "parent",
          input: { at: new Date("2026-01-01T00:00:00.000Z") },
          metadata: sharedMeta,
        });
        parent
          .startSpan({
            id: "c1",
            name: "child",
            input: { at: new Date("2026-12-31T00:00:00.000Z") },
            metadata: sharedMeta,
          })
          .end({ output: "ok" });
        parent.end({ output: "ok" });
        return "ok";
      });

      expect(typeof sharedMeta.note).toBe("string");
      expect(sharedMeta.note.length).toBe(4_000);
      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "immutability and distinct Dates");
      expect(payload.trace.spans[1].input).toEqual({
        at: "2026-12-31T00:00:00.000Z",
      });
    });

    it("handles serialized LangChain constructor messages and Mastra reasoning without duplicating tool_calls", async () => {
      const fetchMock = ingestFetchMock();
      const handler = langChain({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await handler.handleChatModelStart(
        { id: ["langchain_openai", "AzureChatOpenAI"], lc: 1, type: "not_implemented" },
        [
          [
            {
              lc: 1,
              type: "constructor",
              id: ["langchain_core", "messages", "AIMessage"],
              kwargs: {
                content: "",
                tool_calls: [{ id: "tc_lc", name: "fetch", args: { q: 1 } }],
              },
            } as never,
            {
              lc: 1,
              type: "constructor",
              id: ["langchain_core", "messages", "ToolMessage"],
              kwargs: {
                tool_call_id: "tc_lc",
                name: "fetch",
                content: '{"error":"timeout"}',
              },
            } as never,
          ],
        ],
        "llm-lc-ctor",
      );
      await handler.handleLLMEnd(
        {
          generations: [[{ text: "Failed", message: new AIMessage("Failed") }]],
          llmOutput: { model_name: "gpt-4o" },
        },
        "llm-lc-ctor",
      );
      await handler.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "langchain constructor messages");
      expect(payload.trace.spans[0].provider).toBe("azure");
      expect(payload.trace.spans[0].llm_input_messages).toEqual([
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "tc_lc", name: "fetch", arguments: '{"q":1}' }],
        },
        {
          role: "tool",
          tool_call_id: "tc_lc",
          name: "fetch",
          content: '{"error":"timeout"}',
          is_error: true,
        },
      ]);
    });
  });
});
