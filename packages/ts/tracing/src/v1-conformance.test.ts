import { gunzipSync } from "node:zlib";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { generateText, stepCountIs, streamText, tool as aiTool } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  assertValidV1TraceBehavior,
  assertValidV1TracePayload,
  checkBehavioralInvariants,
} from "../../../../test-support/trace-contract-validator";
import {
  INGEST_SPAN_LIMIT_BYTES,
  ingestedSpanBytes,
  ingestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
  spanLimitIngestFetchMock,
} from "../test-helpers";
import { Lemma, TraceContext } from "./client";
import {
  codingAgentTurnTrace,
  completeCodingAgentTurn,
  recordCodingAgentToolResult,
  recordCodingAgentToolStart,
  startCodingAgentTurn,
} from "./coding-agent";
import { langChain } from "./langchain";
import { LemmaMastraExporter } from "./mastra";
import { disableDebugMode, enableDebugMode } from "./debug-mode";
import {
  normalizeMessageList,
  normalizeMessages,
  normalizeMessagesWithReport,
} from "./messages";
import { openAIAgents } from "./openai-agents";
import { DEDUP_MARKER_KEY, TRUNCATION_MARKER_KEY } from "./payload";
import { applyTurnJournal, assembleTurn, attachTurn, startTurn } from "./turn";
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
            model: "text-embedding-3-large",
            provider: "openai",
            invocationParameters: { dimensions: 3072 },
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
            model: "rerank-v3.5",
            provider: "cohere",
            rerankerInputDocuments: [
              { id: "doc-1", content: "Order #123 ships Friday.", score: 0.94 },
              { id: "doc-2", content: "Returns policy.", score: 0.42 },
            ],
            rerankerOutputDocuments: [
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
            durationMs: 120,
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
      assertValidV1TraceBehavior(payload, "manual all-7-span-types");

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

      expect(payload.trace.spans[0]).toMatchObject({
        type: "embedding",
        model: "text-embedding-3-large",
        provider: "openai",
        invocation_parameters: { dimensions: 3072 },
        usage: { input_tokens: 8 },
      });
      expect(payload.trace.spans[2]).toMatchObject({
        type: "reranker",
        model: "rerank-v3.5",
        provider: "cohere",
        reranker_input_documents: [
          { id: "doc-1", content: "Order #123 ships Friday.", score: 0.94 },
          { id: "doc-2", content: "Returns policy.", score: 0.42 },
        ],
        reranker_output_documents: [
          { id: "doc-1", content: "Order #123 ships Friday.", score: 0.99 },
        ],
      });

      const generation = payload.trace.spans[4];
      expect(generation).toMatchObject({
        provider: "openai",
        model: "gpt-4o",
        finish_reason: "tool_calls",
        duration_ms: 120,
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

    it("clamps time_to_first_token_ms to duration_ms and enforces behavioral validator invariants", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await lemma.trace({ name: "ttft-clamp", input: "hi" }, (trace) => {
        trace.recordGeneration({
          name: "clamped-by-duration",
          model: "gpt-4o",
          provider: "openai",
          durationMs: 100,
          timeToFirstTokenMs: 500,
          llmInputMessages: [{ role: "user", content: "hi" }],
          llmOutputMessages: [{ role: "assistant", content: "hello" }],
        });
        trace.recordGeneration({
          name: "clamped-by-timestamps",
          model: "gpt-4o",
          provider: "openai",
          startedAt: "2026-04-10T10:00:00.000Z",
          endedAt: "2026-04-10T10:00:00.080Z",
          timeToFirstTokenMs: 250,
          llmInputMessages: [{ role: "user", content: "hi" }],
          llmOutputMessages: [{ role: "assistant", content: "hello" }],
        });
        return "hello";
      });

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "manual ttft clamp");
      expect(payload.trace.spans[0].time_to_first_token_ms).toBe(100);
      expect(payload.trace.spans[1].time_to_first_token_ms).toBe(80);

      // Verify behavioral validator detects each class of violation
      const badOrder = {
        schema_version: 1,
        trace: {
          name: "bad",
          started_at: "2026-04-10T10:00:00.000Z",
          ended_at: "2026-04-10T10:00:01.000Z",
          spans: [
            {
              id: "child",
              parent_id: "parent",
              name: "child",
              type: "tool",
              tool_call_id: "tc_1",
              status: "ERROR",
              error: "boom",
              started_at: "2026-04-10T09:59:59.000Z",
              ended_at: "2026-04-10T10:00:02.000Z",
            },
            {
              id: "parent",
              name: "parent",
              type: "generation",
              started_at: "2026-04-10T10:00:00.100Z",
              ended_at: "2026-04-10T10:00:00.200Z",
              duration_ms: 100,
              time_to_first_token_ms: 250,
              llm_input_messages: [
                {
                  role: "tool",
                  tool_call_id: "tc_1",
                  content: "boom",
                  is_error: false,
                },
              ],
              llm_output_messages: [
                {
                  role: "assistant",
                  content: "",
                  tool_calls: [{ id: "tc_other", name: "x", arguments: "{}" }],
                },
              ],
            },
          ],
        },
      };
      const issues = checkBehavioralInvariants(badOrder);
      expect(issues.some((i) => i.includes("before its parent"))).toBe(true);
      expect(issues.some((i) => i.includes("child starts"))).toBe(true);
      expect(issues.some((i) => i.includes("child ends"))).toBe(true);
      expect(issues.some((i) => i.includes("exceeds span duration"))).toBe(true);
      expect(
        issues.some((i) => i.includes("must set is_error: true")),
      ).toBe(true);
      expect(
        issues.some((i) => i.includes("does not match any assistant tool_calls")),
      ).toBe(true);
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
      assertValidV1TraceBehavior(decompressed, "manual gzip");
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
      assertValidV1TraceBehavior(payload, "manual beforeSend mutated");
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
      assertValidV1TraceBehavior(payload, "manual maxPayloadBytes");
      expect(payload.schema_version).toBe(1);
      expect(payload.trace.spans[0].tool_call_id).toBe("call_big");
      expect(JSON.stringify(payload)).toContain(TRUNCATION_MARKER_KEY);
    });

    it.each([
      ["the default client", {}],
      ["maxPayloadBytes: 4 MiB", { maxPayloadBytes: 4 * 1024 * 1024 }],
    ])(
      "delivers a long-context generation that ingest stores past its 5 MiB span limit (%s)",
      async (_label, options) => {
        const fetchMock = spanLimitIngestFetchMock();
        const lemma = new Lemma({
          apiKey: "key",
          projectId: LEMMA_PROJECT_ID,
          fetch: fetchMock as typeof fetch,
          ...options,
        });
        // Each message is under the string cap; together they are 2.5 MiB,
        // which ingest stores twice for a generation without `input`.
        const history = Array.from({ length: 44 }, (_, index) => ({
          role: index % 2 ? "assistant" : "user",
          content: `${index}:`.padEnd(60_000, "x"),
        }));
        const context = new TraceContext({
          id: "trace-long-context",
          name: "long-context-agent",
          input: "summarize",
        });
        context.recordGeneration({
          name: "long-context-generation",
          model: "test-model",
          llmInputMessages: history,
          llmOutputMessages: [{ role: "assistant", content: "summary" }],
        });

        await lemma.ingest(context, { startedAt: new Date() });

        const payload = ingestBody(fetchMock);
        assertValidV1TracePayload(payload, "long-context generation");
        const generation = payload.trace.spans.find(
          (span: { type?: string }) => span.type === "generation",
        );
        expect(generation.name).toBe("long-context-generation");
        expect(
          ingestedSpanBytes(generation, "generation"),
        ).toBeLessThanOrEqual(INGEST_SPAN_LIMIT_BYTES);
        // Equal-size messages trim in order, so the latest stay whole.
        const messages = generation.llm_input_messages;
        expect(messages).toHaveLength(44);
        expect(messages[0].content).toMatch(/…\[truncated \d+ chars\]$/);
        expect(messages[43]).toEqual(history[43]);
      },
    );

    it("logs trimmed spans only in debug mode, without a warning", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchMock = spanLimitIngestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });
      const output = Array.from({ length: 40 }, () => "y".repeat(60_000));

      enableDebugMode();
      try {
        await lemma.trace({ id: "trace-big-tool", name: "agent" }, (trace) => {
          trace.recordTool({ name: "read_files", input: {}, output });
          return "done";
        });
      } finally {
        disableDebugMode();
      }

      expect(await fetchMock.mock.results[0]!.value).toHaveProperty(
        "status",
        201,
      );
      expect(warn).not.toHaveBeenCalled();
      const trimmed = log.mock.calls.find((call) =>
        String(call[0]).includes("trimmed spans over the span size budget"),
      );
      expect(trimmed?.[1]).toMatchObject({
        traceId: "trace-big-tool",
        spans: [{ name: "read_files", root: false }],
      });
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
      assertValidV1TraceBehavior(payload, "manual deduplicateSpanInputs");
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
      assertValidV1TraceBehavior(payload, "manual error precedence");
      expect(payload.trace.status).toBe("ERROR");
      expect(payload.trace.error).toBe("root blew up");
      expect(payload.trace).not.toHaveProperty("output");
      expect(payload.trace.spans[0].status).toBe("ERROR");
      expect(payload.trace.spans[0]).not.toHaveProperty("output");
    });

    it("records deferred tool results with deferred_result, the call id, and no input", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await lemma.trace(
        { name: "support-agent", input: "[background result] search finished" },
        async (trace) => {
          trace.recordToolResult({
            name: "search_codebase",
            toolCallId: "call_search_1",
            output: { matches: 3 },
          });
          trace.recordToolResult({
            name: "search_docs",
            toolCallId: "call_docs_1",
            error: "search timed out",
          });
          const parent = trace.startSpan({ name: "handle-result" });
          parent.recordToolResult({
            name: "ask_expert",
            toolCallId: "call_ask_1",
            output: "answer",
          });
          parent.end();
          // Neither can be a deferred result on the wire: each goes out as an
          // ordinary tool span so ingest keeps the trace.
          trace.recordToolResult({
            name: "no_call_id",
            toolCallId: "  ",
            output: "answer",
          });
          trace.recordToolResult({ name: "no_result", toolCallId: "call_empty_1" });
          trace.recordTool({
            name: "ordinary_tool",
            toolCallId: "call_ordinary_1",
            input: { q: "x" },
            output: "ok",
          });
          return "done";
        },
      );

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "manual deferred tool result");
      assertValidV1TraceBehavior(payload, "manual deferred tool result");
      const byName = Object.fromEntries(
        payload.trace.spans.map((span: { name: string }) => [span.name, span]),
      );

      expect(byName.search_codebase).toMatchObject({
        type: "tool",
        tool_name: "search_codebase",
        tool_call_id: "call_search_1",
        deferred_result: true,
        output: { matches: 3 },
      });
      expect(byName.search_codebase).not.toHaveProperty("input");

      expect(byName.search_docs).toMatchObject({
        deferred_result: true,
        status: "ERROR",
        error: "search timed out",
      });
      expect(byName.search_docs).not.toHaveProperty("output");

      expect(byName.ask_expert).toMatchObject({
        deferred_result: true,
        parent_id: byName["handle-result"].id,
      });

      for (const name of ["no_call_id", "no_result", "ordinary_tool"]) {
        expect(byName[name].type).toBe("tool");
        expect(byName[name]).not.toHaveProperty("deferred_result");
      }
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

    it("reports the items it dropped, the roles it defaulted, and the tool-call IDs it made up", () => {
      const { messages, report } = normalizeMessagesWithReport([
        { role: "bot", content: "hi" },
        null,
        "plain text",
        { role: "tool", content: "42" },
        { role: "assistant", tool_calls: [{ name: "lookup", arguments: "{}" }] },
        { choices: [{ finish_reason: "stop" }] },
        { type: "reasoning", summary: [] },
        { output: [{ output: [{ output: [{ output: [{ output: ["deep"] }] }] }] }] },
      ]);

      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "user",
        "tool",
        "assistant",
      ]);
      expect(report).toEqual({
        droppedItems: 4,
        defaultedRoles: 2,
        madeUpToolCallIds: 2,
      });
    });

    it("reports nothing for messages that already carry roles and tool-call IDs", () => {
      const { report } = normalizeMessagesWithReport([
        { role: "system", content: "Be brief." },
        { role: "user", content: "Where is my order?" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_a", name: "lookup", arguments: "{}" }],
        },
        { role: "tool", tool_call_id: "call_a", name: "lookup", content: "{}" },
      ]);

      expect(report).toEqual({
        droppedItems: 0,
        defaultedRoles: 0,
        madeUpToolCallIds: 0,
      });
    });

    it("returns a message list's report only when asked for and only when normalizing changed it", () => {
      const changed = [{ role: "bot", content: "hi" }, null];
      const clean = [{ role: "user", content: "hi" }];
      const messages = normalizeMessages(changed);

      expect(normalizeMessageList("not a list", {}, true)).toBeUndefined();
      expect(normalizeMessageList(changed, {}, false)).toStrictEqual({
        messages,
      });
      expect(normalizeMessageList(clean, {}, true)).toStrictEqual({
        messages: normalizeMessages(clean),
      });
      expect(normalizeMessageList(changed, {}, true)).toStrictEqual({
        messages,
        report: { droppedItems: 1, defaultedRoles: 1, madeUpToolCallIds: 0 },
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
      // Omit msToFirstChunk, usage, and content on onStepEnd so this also verifies
      // onLanguageModelCallEnd fields are preserved when onStepEnd does not repeat them.
      integration.onStepEnd?.({
        callId: "call-v1",
        stepNumber: 0,
        model: { provider: "openai", modelId: "gpt-4o" },
        finishReason: "tool-calls",
        performance: { responseTimeMs: 80, stepTimeMs: 110 },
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
      assertValidV1TraceBehavior(payload, "vercel-ai multi-step");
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
        parent_id: generations[0].id,
        tool_call_id: "tc_1",
      });
      expect(tools[0].status).not.toBe("ERROR");
      expect(tools[1]).toMatchObject({
        parent_id: generations[0].id,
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
      expect(generations[0].usage).toEqual({
        input_tokens: 30,
        output_tokens: 15,
      });
      expect(generations[0].llm_output_messages).toEqual([
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "Need both orders." }],
          tool_calls: [
            { id: "tc_1", name: "lookup_order", arguments: '{"id":"1"}' },
            { id: "tc_2", name: "lookup_order", arguments: '{"id":"2"}' },
          ],
        },
      ]);
      expect(generations[1].finish_reason).toBe("stop");
      expect(generations[1].time_to_first_token_ms).toBe(14);
    });

    it("emits a schema-valid, behavior-valid v1 trace through real AI SDK multi-step generateText() and streamText()", async () => {
      const fetchMock = ingestFetchMock();
      const lemmaTelemetry = vercelAI({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      let generateCall = 0;
      const genResult = await generateText({
        model: new MockLanguageModelV3({
          doGenerate: async () => {
            generateCall += 1;
            if (generateCall === 1) {
              return {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "tc_real_1",
                    toolName: "ping",
                    input: '{"host":"api.lemma.ai"}',
                  },
                ],
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: {
                    total: 12,
                    noCache: 12,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 6, text: 6, reasoning: 0 },
                },
                warnings: [],
              };
            }
            return {
              content: [{ type: "text", text: "Ping returned pong:api.lemma.ai" }],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 24,
                  noCache: 24,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 8, text: 8, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
        prompt: "Ping api.lemma.ai",
        tools: {
          ping: aiTool({
            description: "Ping a host",
            inputSchema: z.object({ host: z.string() }),
            execute: async ({ host }) => `pong:${host}`,
          }),
        },
        stopWhen: stepCountIs(3),
        telemetry: {
          functionId: "real-ai-sdk-multi-step",
          integrations: [lemmaTelemetry],
        },
      });
      await lemmaTelemetry.flush();

      expect(genResult.text).toBe("Ping returned pong:api.lemma.ai");
      const genPayload = ingestBody(fetchMock, 0);
      assertValidV1TracePayload(genPayload, "vercel-ai real multi-step generateText");
      assertValidV1TraceBehavior(genPayload, "vercel-ai real multi-step generateText");

      const genSteps = genPayload.trace.spans.filter(
        (s: { type: string }) => s.type === "generation",
      );
      const genTools = genPayload.trace.spans.filter(
        (s: { type: string }) => s.type === "tool",
      );
      expect(genSteps).toHaveLength(2);
      expect(genTools).toHaveLength(1);
      expect(genTools[0]).toMatchObject({
        parent_id: genSteps[0].id,
        tool_call_id: "tc_real_1",
        name: "ping",
      });
      expect(genSteps[0].llm_output_messages[0].tool_calls).toEqual([
        {
          id: "tc_real_1",
          name: "ping",
          arguments: '{"host":"api.lemma.ai"}',
        },
      ]);
      expect(
        genSteps[1].llm_input_messages.some(
          (m: { role: string; tool_call_id?: string }) =>
            m.role === "tool" && m.tool_call_id === "tc_real_1",
        ),
      ).toBe(true);

      // Also verify real streamText() with streaming chunks
      const streamResult = streamText({
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunkDelayInMs: 5,
              chunks: [
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "Hello " },
                { type: "text-delta", id: "t1", delta: "stream" },
                { type: "text-end", id: "t1" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: {
                      total: 9,
                      noCache: 9,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: { total: 2, text: 2, reasoning: 0 },
                  },
                },
              ],
            }),
          }),
        }),
        prompt: "Stream a greeting",
        telemetry: {
          functionId: "real-ai-sdk-stream",
          integrations: [lemmaTelemetry],
        },
      });
      expect(await streamResult.text).toBe("Hello stream");
      await lemmaTelemetry.flush();

      const streamPayload = ingestBody(fetchMock, 1);
      assertValidV1TracePayload(streamPayload, "vercel-ai real streamText");
      assertValidV1TraceBehavior(streamPayload, "vercel-ai real streamText");
      const streamGen = streamPayload.trace.spans.find(
        (s: { type: string }) => s.type === "generation",
      );
      expect(streamGen).toBeDefined();
      expect(streamGen.usage).toMatchObject({ input_tokens: 9, output_tokens: 2 });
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
      assertValidV1TraceBehavior(payload, "openai-agents conformance");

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

    it("infers non-OpenAI providers from model/metadata and falls back to openai", async () => {
      const fetchMock = ingestFetchMock();
      const processor = openAIAgents({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_oa_providers";
      await processor.onTraceStart({ traceId, name: "multi-provider-agent" });

      await processor.onSpanEnd({
        traceId,
        spanId: "gen_claude",
        spanData: {
          type: "generation",
          model: "claude-sonnet-4-6",
          input: [{ role: "user", content: "hi" }],
          output: [{ role: "assistant", content: "hello" }],
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "gen_gemini",
        spanData: {
          type: "generation",
          model: "litellm/google/gemini-2.5-pro",
          input: [{ role: "user", content: "hi" }],
          output: [{ role: "assistant", content: "hello" }],
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "gen_bedrock",
        spanData: {
          type: "response",
          provider: "bedrock",
          _input: [{ role: "user", content: "hi" }],
          _response: {
            model: "custom-model",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok" }],
              },
            ],
          },
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "gen_unknown",
        spanData: {
          type: "generation",
          model: "internal-ft-model",
          input: [{ role: "user", content: "hi" }],
          output: [{ role: "assistant", content: "hello" }],
        },
      });

      await processor.onTraceEnd({ traceId, name: "multi-provider-agent" });
      await processor.forceFlush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "openai-agents provider inference");
      assertValidV1TraceBehavior(payload, "openai-agents provider inference");

      const byId = Object.fromEntries(
        payload.trace.spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId.gen_claude.provider).toBe("anthropic");
      expect(byId.gen_gemini.provider).toBe("google");
      expect(byId.gen_bedrock.provider).toBe("bedrock");
      expect(byId.gen_unknown.provider).toBe("openai");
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
      assertValidV1TraceBehavior(payload, "langchain conformance");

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
        invocation_parameters: { model: "gpt-4o", temperature: 0.1 },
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
      expect(generations[0].invocation_parameters).not.toHaveProperty("tools");
      expect(generations[0].invocation_parameters).not.toHaveProperty(
        "invocation_params",
      );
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

    it("measures live streaming TTFT ignoring empty chunks, handles parallel same-name tools, closes unfinished spans, and does not misclassify LLM JSON output as error", async () => {
      const fetchMock = ingestFetchMock();
      const handler = langChain({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      await handler.handleChainStart(
        { id: ["agent"], lc: 1, type: "not_implemented" },
        { input: "Check orders 1 and 2" },
        "chain-stream",
      );

      // Streaming LLM emitting empty chunks first, then real tokens, then parallel same-name tool calls
      await handler.handleChatModelStart(
        { id: ["ChatOpenAI"], lc: 1, type: "not_implemented" },
        [[new HumanMessage("Check orders 1 and 2")]],
        "llm-stream-1",
        "chain-stream",
        { invocation_params: { model: "gpt-4o" } },
      );
      await handler.handleLLMNewToken("", undefined, "llm-stream-1");
      await new Promise((resolve) => setTimeout(resolve, 10));
      await handler.handleLLMNewToken("Checking", undefined, "llm-stream-1");
      await handler.handleLLMNewToken(" orders", undefined, "llm-stream-1");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await handler.handleLLMEnd(
        {
          generations: [
            [
              {
                text: "Checking orders",
                generationInfo: { finish_reason: "tool_calls" },
                message: new AIMessage({
                  content: "Checking orders",
                  tool_calls: [
                    { id: "call_p1", name: "lookup_order", args: { id: "1" } },
                    { id: "call_p2", name: "lookup_order", args: { id: "2" } },
                  ],
                }),
              },
            ],
          ],
          llmOutput: { model_name: "gpt-4o" },
        },
        "llm-stream-1",
        "chain-stream",
      );

      // Parallel same-name tool calls (one ok, one error)
      await handler.handleToolStart(
        { id: ["lookup_order"], lc: 1, type: "not_implemented" },
        '{"id":"1"}',
        "tool-p1",
        "chain-stream",
        undefined,
        undefined,
        "lookup_order",
        "call_p1",
      );
      await handler.handleToolStart(
        { id: ["lookup_order"], lc: 1, type: "not_implemented" },
        '{"id":"2"}',
        "tool-p2",
        "chain-stream",
        undefined,
        undefined,
        "lookup_order",
        "call_p2",
      );
      await handler.handleToolEnd('{"status":"shipped"}', "tool-p1", "chain-stream");
      await handler.handleToolError(new Error("Order 2 missing"), "tool-p2", "chain-stream");

      // Second LLM returns JSON containing {"error": ...} — must NOT be misclassified as ERROR
      await handler.handleChatModelStart(
        { id: ["ChatOpenAI"], lc: 1, type: "not_implemented" },
        [
          [
            new HumanMessage("Check orders 1 and 2"),
            new AIMessage({
              content: "Checking orders",
              tool_calls: [
                { id: "call_p1", name: "lookup_order", args: { id: "1" } },
                { id: "call_p2", name: "lookup_order", args: { id: "2" } },
              ],
            }),
            new ToolMessage({
              content: '{"status":"shipped"}',
              tool_call_id: "call_p1",
              name: "lookup_order",
            }),
            new ToolMessage({
              content: "Order 2 missing",
              tool_call_id: "call_p2",
              name: "lookup_order",
              status: "error",
            }),
          ],
        ],
        "llm-stream-2",
        "chain-stream",
        { invocation_params: { model: "gpt-4o" } },
      );
      await handler.handleLLMEnd(
        {
          generations: [
            [
              {
                text: '{"error":"order 2 missing"}',
                generationInfo: { finish_reason: "stop" },
                message: new AIMessage('{"error":"order 2 missing"}'),
              },
            ],
          ],
          llmOutput: { model_name: "gpt-4o" },
        },
        "llm-stream-2",
        "chain-stream",
      );

      // Start child chain, retriever, and tool that never emit their end event before root ends
      await handler.handleChainStart(
        { id: ["SubChain"], lc: 1, type: "not_implemented" },
        { step: "dangling" },
        "sub-chain-open",
        "chain-stream",
      );
      await handler.handleRetrieverStart(
        { id: ["VectorStoreRetriever"], lc: 1, type: "not_implemented" },
        "dangling query",
        "ret-open",
        "chain-stream",
      );
      await handler.handleToolStart(
        { id: ["dangling_tool"], lc: 1, type: "not_implemented" },
        "{}",
        "tool-open",
        "chain-stream",
      );

      await handler.handleChainError(new Error("aborted"), "chain-stream");
      await handler.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "langchain streaming + parallel + cleanup");
      assertValidV1TraceBehavior(payload, "langchain streaming + parallel + cleanup");

      const generations = payload.trace.spans.filter(
        (s: { type: string }) => s.type === "generation",
      );
      expect(generations).toHaveLength(2);
      expect(generations[0].time_to_first_token_ms).toBeTypeOf("number");
      expect(generations[0].time_to_first_token_ms).toBeGreaterThan(0);
      expect(generations[0].time_to_first_token_ms).toBeLessThanOrEqual(
        generations[0].duration_ms,
      );

      // Normal LLM JSON output containing {"error": ...} must not be marked ERROR
      expect(generations[1].status).not.toBe("ERROR");
      expect(generations[1]).not.toHaveProperty("error");

      // Parallel same-name tool calls have distinct tool_call_id and accurate error flags
      const toolByCallId = Object.fromEntries(
        payload.trace.spans
          .filter((s: { type: string; tool_call_id?: string }) => s.type === "tool" && s.tool_call_id)
          .map((s: { tool_call_id: string }) => [s.tool_call_id, s]),
      );
      expect(toolByCallId["call_p1"]).toMatchObject({ tool_call_id: "call_p1" });
      expect(toolByCallId["call_p1"].status).not.toBe("ERROR");
      expect(toolByCallId["call_p2"]).toMatchObject({
        tool_call_id: "call_p2",
        status: "ERROR",
      });
      const replayed = generations[1].llm_input_messages.filter(
        (m: { role: string }) => m.role === "tool",
      );
      expect(replayed).toEqual([
        {
          role: "tool",
          tool_call_id: "call_p1",
          name: "lookup_order",
          content: '{"status":"shipped"}',
          is_error: false,
        },
        {
          role: "tool",
          tool_call_id: "call_p2",
          name: "lookup_order",
          content: "Order 2 missing",
          is_error: true,
        },
      ]);

      // Unfinished chain, retriever, and tool spans were closed with ended_at + ERROR
      for (const name of ["SubChain", "VectorStoreRetriever", "dangling_tool"]) {
        const span = payload.trace.spans.find(
          (s: { name: string }) => s.name === name,
        );
        expect(span).toBeDefined();
        expect(span.ended_at).toBeTypeOf("string");
        expect(span.status).toBe("ERROR");
        expect(span.error).toBe("aborted");
      }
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
      assertValidV1TraceBehavior(payload, "mastra conformance");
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

    it("sorts nested multi-level parent-child spans parent-before-child and extends root bounds", async () => {
      const fetchMock = ingestFetchMock();
      const exporter = new LemmaMastraExporter({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const t0 = new Date("2026-04-10T10:00:00.000Z"); // child starts BEFORE root!
      const t1 = new Date("2026-04-10T10:00:00.100Z"); // root starts
      const t2 = new Date("2026-04-10T10:00:00.200Z"); // model_generation starts
      const t3 = new Date("2026-04-10T10:00:00.300Z"); // tool_call starts
      const t4 = new Date("2026-04-10T10:00:00.500Z"); // tool_call ends
      const t5 = new Date("2026-04-10T10:00:00.600Z"); // model_generation ends
      const t6 = new Date("2026-04-10T10:00:00.800Z"); // root ends (before workflow finishes)
      const t7 = new Date("2026-04-10T10:00:01.000Z"); // workflow_step ends AFTER root!

      // Mastra delivers span_ended in reverse (innermost child first, parent last)
      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "tool-leaf",
          traceId: "mastra-nested",
          parentSpanId: "gen-mid",
          name: "lookup",
          type: "tool_call",
          isRootSpan: false,
          startTime: t3,
          endTime: t4,
          input: { id: "1" },
          output: { ok: true },
          attributes: { toolId: "lookup", toolCallId: "tc_nested" },
        },
      } as never);

      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "gen-mid",
          traceId: "mastra-nested",
          parentSpanId: "wf-parent",
          name: "gpt-4o",
          type: "model_generation",
          isRootSpan: false,
          startTime: t2,
          endTime: t5,
          input: [{ role: "user", content: "Lookup 1" }],
          output: {
            toolCalls: [
              { toolCallId: "tc_nested", toolName: "lookup", args: { id: "1" } },
            ],
          },
          attributes: {
            model: "gpt-4o",
            provider: "openai",
            finishReason: "tool-calls",
          },
        },
      } as never);

      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "wf-parent",
          traceId: "mastra-nested",
          parentSpanId: "root-nested",
          name: "order-workflow",
          type: "workflow_step",
          isRootSpan: false,
          startTime: t0,
          endTime: t7,
          input: "Lookup 1",
          output: { ok: true },
        },
      } as never);

      await exporter.exportTracingEvent({
        type: "span_ended",
        exportedSpan: {
          id: "root-nested",
          traceId: "mastra-nested",
          name: "nested-agent",
          type: "agent_run",
          isRootSpan: true,
          startTime: t1,
          endTime: t6,
          input: "Lookup 1",
          output: "Found order 1",
        },
      } as never);
      await exporter.flush();

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "mastra nested ordering");
      assertValidV1TraceBehavior(payload, "mastra nested ordering");

      expect(payload.trace.spans.map((s: { id: string }) => s.id)).toEqual([
        "wf-parent",
        "gen-mid",
        "tool-leaf",
      ]);
      expect(payload.trace.started_at).toBe(t0.toISOString());
      expect(payload.trace.ended_at).toBe(t7.toISOString());
    });
  });

  describe("coding-agent conformance", () => {
    it("emits a schema-valid v1 trace for codingAgentTurnTrace with succeeded & failed tool calls and chronological ordering", async () => {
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
        generationStartedAt: "2026-04-10T10:00:00.200Z",
        generationEndedAt: "2026-04-10T10:00:04.800Z",
      });

      const trace = codingAgentTurnTrace(completed);
      await lemma.ingest(trace.context, {
        startedAt: new Date(trace.startedAt),
        endedAt: new Date(trace.endedAt),
      });

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "coding-agent conformance");
      assertValidV1TraceBehavior(payload, "coding-agent conformance");

      // Generation started before tools, so it is emitted first in chronological order
      expect(payload.trace.spans.map((s: { type: string }) => s.type)).toEqual([
        "generation",
        "tool",
        "tool",
      ]);
      const generation = payload.trace.spans[0];
      expect(generation).toMatchObject({
        type: "generation",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        started_at: "2026-04-10T10:00:00.200Z",
        ended_at: "2026-04-10T10:00:04.800Z",
        llm_input_messages: [{ role: "user", content: "Fix tests" }],
        llm_output_messages: [{ role: "assistant", content: "Fixed the test." }],
      });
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

    it("propagates coding-agent turn error with status ERROR and omitted output", async () => {
      const fetchMock = ingestFetchMock();
      const lemma = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const open = startCodingAgentTurn({
        harness: "hermes",
        sessionId: "sess-err",
        turnId: "turn-err",
        prompt: "Deploy now",
        startedAt: "2026-04-10T10:00:00.000Z",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
      });
      const completed = completeCodingAgentTurn(open, {
        error: "Rate limit exceeded",
        endedAt: "2026-04-10T10:00:02.000Z",
        generationStartedAt: "2026-04-10T10:00:00.100Z",
        generationEndedAt: "2026-04-10T10:00:01.900Z",
      });

      const trace = codingAgentTurnTrace(completed);
      await lemma.ingest(trace.context, {
        startedAt: new Date(trace.startedAt),
        endedAt: new Date(trace.endedAt),
      });

      const payload = ingestBody(fetchMock);
      assertValidV1TracePayload(payload, "coding-agent error turn");
      assertValidV1TraceBehavior(payload, "coding-agent error turn");
      expect(payload.trace.status).toBe("ERROR");
      expect(payload.trace.error).toBe("Rate limit exceeded");
      expect(payload.trace).not.toHaveProperty("output");
      expect(payload.trace.spans[0]).toMatchObject({
        type: "generation",
        status: "ERROR",
        error: "Rate limit exceeded",
      });
      expect(payload.trace.spans[0]).not.toHaveProperty("llm_output_messages");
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
      assertValidV1TraceBehavior(payload, "vercel-ai strip tool-result");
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
        trace.recordTool({
          name: "trimmed_tool",
          toolCallId: "tc_ws",
          input: {},
          output: "ok",
        });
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
      assertValidV1TraceBehavior(payload, "url and tool name sanitization");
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
      assertValidV1TraceBehavior(payload, "immutability and distinct Dates");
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
      assertValidV1TraceBehavior(payload, "langchain constructor messages");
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

  describe("cross-process turn journal (turn.ts) and TraceContext span-tree normalization", () => {
    it("emits valid v1 payloads for startTurn/attachTurn/applyTurnJournal and assembleTurn with out-of-order parent", async () => {
      const fetchMock = ingestFetchMock();
      const host = new Lemma({
        apiKey: "key",
        projectId: LEMMA_PROJECT_ID,
        fetch: fetchMock as typeof fetch,
      });

      const turn = startTurn(host, {
        id: "trace-turn-conformance",
        name: "agent-turn",
        input: "fix the bug",
        threadId: "thread-1",
        userId: "user-1",
        startedAt: "2026-09-03T00:00:00.000Z",
      });
      const sandbox = turn.startSpan({
        id: "sandbox-1",
        name: "e2b-sandbox",
        startedAt: "2026-09-03T00:00:00.500Z",
      });

      const local = attachTurn(JSON.stringify(turn.export({ parentSpanId: sandbox.id })));
      local.recordTool({
        id: "tool-1",
        name: "search",
        toolCallId: "call_turn_1",
        input: { q: "bug" },
        output: { hits: 1 },
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      const gen = local.startGeneration({
        id: "gen-1",
        name: "answer",
        model: "gpt-4o",
        provider: "openai",
        llmInputMessages: [{ role: "user", content: "fix the bug" }],
        startedAt: "2026-09-03T00:00:02.000Z",
      });
      gen.end({
        output: "patched",
        llmOutputMessages: [{ role: "assistant", content: "patched" }],
        endedAt: "2026-09-03T00:00:03.000Z",
      });

      turn.apply(local.records());
      sandbox.end({ output: { ok: true }, endedAt: "2026-09-03T00:00:03.500Z" });
      await turn.end({ output: "patched", endedAt: "2026-09-03T00:00:04.000Z" });

      const stitchedPayload = ingestBody(fetchMock, 0);
      assertValidV1TracePayload(stitchedPayload, "turn.ts startTurn+attachTurn");
      assertValidV1TraceBehavior(stitchedPayload, "turn.ts startTurn+attachTurn");

      // assembleTurn applies child journal before parent span is recorded on context;
      // toPayload() must still emit parent before children.
      const token = {
        version: 1 as const,
        traceId: "trace-turn-assemble",
        parentSpanId: "sandbox-1",
        threadId: "thread-1",
        startedAt: "2026-09-03T00:00:00.000Z",
        name: "agent-turn",
      };
      const assembled = assembleTurn(token, local.records(), {
        name: "agent-turn",
        input: "fix the bug",
        output: "patched",
      });
      assembled.context.recordSpan({
        id: "sandbox-1",
        name: "e2b-sandbox",
        startedAt: "2026-09-03T00:00:00.500Z",
        endedAt: "2026-09-03T00:00:03.500Z",
      });
      applyTurnJournal(assembled.context, local.records());
      await host.ingest(assembled.context, {
        startedAt: assembled.startedAt,
        endedAt: new Date("2026-09-03T00:00:04.000Z"),
      });

      const assembledPayload = ingestBody(fetchMock, 1);
      assertValidV1TracePayload(assembledPayload, "turn.ts assembleTurn out-of-order parent");
      assertValidV1TraceBehavior(assembledPayload, "turn.ts assembleTurn out-of-order parent");
      expect(assembledPayload.trace.spans.map((s: { id: string }) => s.id)).toEqual([
        "sandbox-1",
        "tool-1",
        "gen-1",
      ]);
    });

    it("normalizes dangling, self-referential, cyclic, and out-of-order parent_id references in toPayload() without mutating context.spans", () => {
      const ctx = new TraceContext({
        id: "trace-tree-ts",
        name: "tree-norm",
        input: "hi",
      });
      // Child recorded before its parent
      ctx.recordTool({
        id: "child-1",
        parentId: "parent-1",
        name: "lookup",
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      // Dangling parent_id
      ctx.recordSpan({
        id: "orphan-1",
        parentId: "missing-parent",
        name: "orphan",
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      // Self-referential parent_id
      ctx.recordSpan({
        id: "self-1",
        parentId: "self-1",
        name: "self-loop",
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      // Two-node cycle + descendant whose valid parent must be preserved
      ctx.recordSpan({
        id: "cyc-a",
        parentId: "cyc-b",
        name: "cycle-a",
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      ctx.recordSpan({
        id: "cyc-b",
        parentId: "cyc-a",
        name: "cycle-b",
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      ctx.recordSpan({
        id: "cyc-leaf",
        parentId: "cyc-b",
        name: "cycle-leaf",
        startedAt: "2026-09-03T00:00:01.000Z",
        endedAt: "2026-09-03T00:00:02.000Z",
      });
      // Parent recorded last
      ctx.recordSpan({
        id: "parent-1",
        name: "parent",
        startedAt: "2026-09-03T00:00:00.500Z",
        endedAt: "2026-09-03T00:00:03.000Z",
      });

      const payload = ctx.toPayload(
        LEMMA_PROJECT_ID,
        new Date("2026-09-03T00:00:00.000Z"),
        new Date("2026-09-03T00:00:04.000Z"),
      );
      assertValidV1TracePayload(payload, "TraceContext.toPayload tree normalization");
      assertValidV1TraceBehavior(payload, "TraceContext.toPayload tree normalization");

      const spans = payload.trace.spans;
      const ids = spans.map((s) => s.id);
      const byId = Object.fromEntries(spans.map((s) => [s.id, s]));

      expect(ids.indexOf("parent-1")).toBeLessThan(ids.indexOf("child-1"));
      expect(byId["child-1"].parent_id).toBe("parent-1");
      expect(byId["orphan-1"].parent_id).toBeUndefined();
      expect(byId["self-1"].parent_id).toBeUndefined();
      // Cycle broken on cyc-a (min index on cycle); cyc-b keeps cyc-a; cyc-leaf keeps cyc-b
      expect(byId["cyc-a"].parent_id).toBeUndefined();
      expect(byId["cyc-b"].parent_id).toBe("cyc-a");
      expect(byId["cyc-leaf"].parent_id).toBe("cyc-b");
      expect(ids.indexOf("cyc-a")).toBeLessThan(ids.indexOf("cyc-b"));
      expect(ids.indexOf("cyc-b")).toBeLessThan(ids.indexOf("cyc-leaf"));

      // Confirm toPayload() did not mutate internal spans: adding the missing parent
      // afterwards restores orphan-1's parent_id on a subsequent toPayload() call.
      ctx.recordSpan({
        id: "missing-parent",
        name: "late-parent",
        startedAt: "2026-09-03T00:00:00.500Z",
        endedAt: "2026-09-03T00:00:03.000Z",
      });
      const secondPayload = ctx.toPayload(
        LEMMA_PROJECT_ID,
        new Date("2026-09-03T00:00:00.000Z"),
        new Date("2026-09-03T00:00:04.000Z"),
      );
      assertValidV1TracePayload(secondPayload, "TraceContext.toPayload non-mutating second call");
      assertValidV1TraceBehavior(secondPayload, "TraceContext.toPayload non-mutating second call");
      const secondIds = secondPayload.trace.spans.map((s) => s.id);
      const secondById = Object.fromEntries(
        secondPayload.trace.spans.map((s) => [s.id, s]),
      );
      expect(secondById["orphan-1"].parent_id).toBe("missing-parent");
      expect(secondIds.indexOf("missing-parent")).toBeLessThan(
        secondIds.indexOf("orphan-1"),
      );
    });
  });
});
