import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonBody } from "../test-helpers";
import { disableDebugMode } from "./debug-mode";
import { openAIAgents } from "./openai-agents";
import {
  canonicalToolArguments,
  consumeMatchingToolCallId,
  directToolCallId,
  extractPendingToolCalls,
} from "./openai-agents-tool-calls";

describe("openai-agents-tool-calls", () => {
  beforeEach(() => {
    disableDebugMode();
  });

  afterEach(() => {
    disableDebugMode();
    vi.restoreAllMocks();
  });

  describe("unit helpers", () => {
    it("extracts direct tool call ids across OpenAI and Lemma wire field aliases", () => {
      expect(directToolCallId({ call_id: "  call_1  " })).toBe("call_1");
      expect(directToolCallId({ callId: "call_2" })).toBe("call_2");
      expect(directToolCallId({ tool_call_id: "call_3" })).toBe("call_3");
      expect(directToolCallId({ toolCallId: "call_4" })).toBe("call_4");
      expect(directToolCallId({ call_id: "   ", toolCallId: "call_5" })).toBe(
        "call_5",
      );
      expect(directToolCallId({ call_id: "   " })).toBeUndefined();
    });

    it("canonicalizes reordered JSON, shared DAG references, Dates, and non-serializable inputs safely", () => {
      const shared = { x: 1 };
      const timestamp = new Date("2026-08-01T00:00:00.000Z");
      expect(canonicalToolArguments('{"b":2,"a":1}')).toBe(
        canonicalToolArguments({ a: 1, b: 2 }),
      );
      expect(
        canonicalToolArguments({ b: shared, at: timestamp, a: shared }),
      ).toBe(
        canonicalToolArguments(
          JSON.stringify({ a: shared, b: shared, at: timestamp }),
        ),
      );

      const hostile = Object.assign(Object.create(null), { n: 1n });
      expect(() => canonicalToolArguments(hostile)).not.toThrow();
      expect(canonicalToolArguments(hostile)).toBeUndefined();
    });

    it("extracts pending calls and consumes by scope, arguments, and FIFO fallback", () => {
      const pending = extractPendingToolCalls(
        [
          {
            type: "function_call",
            call_id: "call_a",
            name: "lookup",
            arguments: '{"city":"NYC"}',
          },
          {
            type: "function_call",
            call_id: "call_b",
            name: "lookup",
            arguments: '{"city":"SF"}',
          },
        ],
        "resp_1",
        "agent_1",
        1,
      );

      expect(pending).toHaveLength(2);
      expect(
        consumeMatchingToolCallId(pending, {
          toolName: "lookup",
          rawInput: '{"city":"SF"}',
          parentId: "agent_1",
          ancestorIds: [],
          directCallId: undefined,
        }),
      ).toBe("call_b");
      expect(
        consumeMatchingToolCallId(pending, {
          toolName: "lookup",
          rawInput: "",
          parentId: "agent_1",
          ancestorIds: [],
          directCallId: undefined,
        }),
      ).toBe("call_a");
      expect(
        consumeMatchingToolCallId(pending, {
          toolName: "lookup",
          rawInput: '{"city":"NYC"}',
          parentId: "agent_1",
          ancestorIds: [],
          directCallId: undefined,
        }),
      ).toBeUndefined();
    });
  });

  describe("tool_call_id recovery", () => {
    it("recovers call_id for out-of-order parallel same-named function calls with different arguments", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_parallel_calls";
      await processor.onTraceStart({ traceId, name: "weather-agent" });

      await processor.onSpanStart({
        traceId,
        spanId: "agent_1",
        spanData: { type: "agent", name: "weather-agent" },
      });

      const responseSpan = {
        traceId,
        spanId: "resp_1",
        parentId: "agent_1",
        spanData: {
          type: "response",
          _input: [{ role: "user", content: "Compare NYC and SF" }],
          _response: {
            model: "gpt-4.1",
            output: [
              {
                type: "function_call",
                call_id: "call_nyc",
                name: "get_weather",
                arguments: '{"units": "c", "city": "NYC"}',
              },
              {
                type: "function_call",
                call_id: "call_sf",
                name: "get_weather",
                arguments: '{"city": "SF", "units": "c"}',
              },
            ],
          },
        },
      };
      await processor.onSpanStart(responseSpan);
      await processor.onSpanEnd(responseSpan);

      const fnNyc = {
        traceId,
        spanId: "fn_nyc",
        parentId: "agent_1",
        spanData: { type: "function", name: "get_weather", input: "" },
      };
      const fnSf = {
        traceId,
        spanId: "fn_sf",
        parentId: "agent_1",
        spanData: { type: "function", name: "get_weather", input: "" },
      };
      await processor.onSpanStart(fnNyc);
      await processor.onSpanStart(fnSf);

      // SF finishes BEFORE NYC, and NYC has reordered JSON keys.
      fnSf.spanData.input = '{"city":"SF","units":"c"}';
      await processor.onSpanEnd({
        ...fnSf,
        spanData: { ...fnSf.spanData, output: "18C" },
      });
      fnNyc.spanData.input = '{"city":"NYC","units":"c"}';
      await processor.onSpanEnd({
        ...fnNyc,
        spanData: { ...fnNyc.spanData, output: "22C" },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "agent_1",
        spanData: { type: "agent", name: "weather-agent" },
      });
      await processor.onTraceEnd({ traceId, name: "weather-agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_sf"]).toMatchObject({
        type: "tool",
        tool_name: "get_weather",
        tool_call_id: "call_sf",
      });
      expect(byId["fn_nyc"]).toMatchObject({
        type: "tool",
        tool_name: "get_weather",
        tool_call_id: "call_nyc",
      });
    });

    it("assigns distinct call_ids in FIFO order for identical same-named calls and redacted inputs", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_identical_calls";
      await processor.onTraceStart({ traceId, name: "ping-agent" });

      const genSpan = {
        traceId,
        spanId: "gen_1",
        spanData: {
          type: "generation",
          model: "gpt-4o",
          output: [
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_ping_1",
                  type: "function",
                  function: { name: "ping", arguments: "{}" },
                },
                {
                  id: "call_ping_2",
                  type: "function",
                  function: { name: "ping", arguments: "{}" },
                },
              ],
            },
          ],
        },
      };
      await processor.onSpanStart(genSpan);
      await processor.onSpanEnd(genSpan);

      // First has empty input (like traceIncludeSensitiveData: false), second has "{}"
      await processor.onSpanStart({
        traceId,
        spanId: "fn_1",
        spanData: { type: "function", name: "ping", input: "" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_1",
        spanData: { type: "function", name: "ping", input: "", output: "pong" },
      });
      await processor.onSpanStart({
        traceId,
        spanId: "fn_2",
        spanData: { type: "function", name: "ping", input: "" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_2",
        spanData: {
          type: "function",
          name: "ping",
          input: "{}",
          output: "pong",
        },
      });

      await processor.onTraceEnd({ traceId, name: "ping-agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_1"].tool_call_id).toBe("call_ping_1");
      expect(byId["fn_2"].tool_call_id).toBe("call_ping_2");
    });

    it("omits tool_call_id when call_id is blank or missing without shifting later siblings", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_blank_call_id";
      await processor.onTraceStart({ traceId, name: "agent" });

      const respSpan = {
        traceId,
        spanId: "resp_1",
        spanData: {
          type: "response",
          response: {
            model: "gpt-4.1",
            output: [
              {
                type: "function_call",
                call_id: "   ",
                name: "lookup",
                arguments: '{"id":1}',
              },
              {
                type: "function_call",
                call_id: "call_second",
                name: "lookup",
                arguments: '{"id":2}',
              },
            ],
          },
        },
      };
      await processor.onSpanStart(respSpan);
      await processor.onSpanEnd(respSpan);

      await processor.onSpanStart({
        traceId,
        spanId: "fn_first",
        spanData: { type: "function", name: "lookup", input: "" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_first",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"id":1}',
          output: "one",
        },
      });
      await processor.onSpanStart({
        traceId,
        spanId: "fn_second",
        spanData: { type: "function", name: "lookup", input: "" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_second",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"id":2}',
          output: "two",
        },
      });
      await processor.onSpanStart({
        traceId,
        spanId: "fn_unmatched",
        spanData: { type: "function", name: "orphan", input: "{}" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_unmatched",
        spanData: {
          type: "function",
          name: "orphan",
          input: "{}",
          output: "ok",
        },
      });

      await processor.onTraceEnd({ traceId, name: "agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_first"]).not.toHaveProperty("tool_call_id");
      expect(byId["fn_second"].tool_call_id).toBe("call_second");
      expect(byId["fn_unmatched"]).not.toHaveProperty("tool_call_id");
    });

    it("scopes call_id recovery per parent agent when nested sub-agents call same-named tools", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_nested_agents";
      await processor.onTraceStart({ traceId, name: "outer-agent" });

      await processor.onSpanStart({
        traceId,
        spanId: "agent_outer",
        spanData: { type: "agent", name: "outer" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "resp_outer",
        parentId: "agent_outer",
        spanData: {
          type: "response",
          response: {
            model: "gpt-4.1",
            output: [
              {
                type: "function_call",
                call_id: "call_outer",
                name: "lookup",
                arguments: '{"k":"v"}',
              },
            ],
          },
        },
      });
      await processor.onSpanStart({
        traceId,
        spanId: "fn_outer",
        parentId: "agent_outer",
        spanData: { type: "function", name: "lookup", input: "" },
      });

      // Nested sub-agent runs inside fn_outer and also calls "lookup" with identical args
      await processor.onSpanStart({
        traceId,
        spanId: "agent_inner",
        parentId: "fn_outer",
        spanData: { type: "agent", name: "inner" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "resp_inner",
        parentId: "agent_inner",
        spanData: {
          type: "response",
          response: {
            model: "gpt-4.1",
            output: [
              {
                type: "function_call",
                call_id: "call_inner",
                name: "lookup",
                arguments: '{"k":"v"}',
              },
            ],
          },
        },
      });
      await processor.onSpanStart({
        traceId,
        spanId: "fn_inner",
        parentId: "agent_inner",
        spanData: { type: "function", name: "lookup", input: "" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_inner",
        parentId: "agent_inner",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"k":"v"}',
          output: "inner-res",
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "agent_inner",
        parentId: "fn_outer",
        spanData: { type: "agent", name: "inner" },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "fn_outer",
        parentId: "agent_outer",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"k":"v"}',
          output: "outer-res",
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "agent_outer",
        spanData: { type: "agent", name: "outer" },
      });
      await processor.onTraceEnd({ traceId, name: "outer-agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_inner"].tool_call_id).toBe("call_inner");
      expect(byId["fn_outer"].tool_call_id).toBe("call_outer");
    });

    it("extracts call_id from ChatCompletion choices and nested streamed response outputs", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_chat_completion_shapes";
      await processor.onTraceStart({ traceId, name: "chat-agent" });

      // Non-streaming OpenAIChatCompletionsModel: output = [ChatCompletion]
      await processor.onSpanEnd({
        traceId,
        spanId: "gen_choices",
        spanData: {
          type: "generation",
          model: "gpt-4o",
          output: [
            {
              id: "chatcmpl_1",
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_from_choice",
                        type: "function",
                        function: {
                          name: "lookup",
                          arguments: '{"city":"NYC"}',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_choice",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"city":"NYC"}',
          output: "22C",
        },
      });

      // Streamed OpenAIChatCompletionsModel: output = [Response] with nested output
      await processor.onSpanEnd({
        traceId,
        spanId: "gen_nested_response",
        spanData: {
          type: "generation",
          model: "gpt-4o",
          output: [
            {
              id: "resp_streamed",
              output: [
                {
                  type: "function_call",
                  call_id: "call_from_nested_output",
                  name: "lookup",
                  arguments: '{"city":"SF"}',
                },
              ],
            },
          ],
        },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_nested",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"city":"SF"}',
          output: "18C",
        },
      });

      await processor.onTraceEnd({ traceId, name: "chat-agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_choice"].tool_call_id).toBe("call_from_choice");
      expect(byId["fn_nested"].tool_call_id).toBe("call_from_nested_output");
    });

    it("does not steal another sibling agent's pending call_id when a branch has no generation output", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_sibling_isolation";
      await processor.onTraceStart({ traceId, name: "multi-agent" });

      await processor.onSpanStart({
        traceId,
        spanId: "agent_a",
        spanData: { type: "agent", name: "agent-a" },
      });
      await processor.onSpanStart({
        traceId,
        spanId: "agent_b",
        spanData: { type: "agent", name: "agent-b" },
      });

      // Only agent_a's generation emitted a pending function_call.
      await processor.onSpanEnd({
        traceId,
        spanId: "resp_a",
        parentId: "agent_a",
        spanData: {
          type: "response",
          response: {
            model: "gpt-4.1",
            output: [
              {
                type: "function_call",
                call_id: "call_agent_a",
                name: "lookup",
                arguments: '{"city":"NYC"}',
              },
            ],
          },
        },
      });

      // agent_b runs a same-named tool with no generation output captured.
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_b",
        parentId: "agent_b",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"city":"SF"}',
          output: "18C",
        },
      });

      // agent_a's own tool completes afterward and must still receive call_agent_a.
      await processor.onSpanEnd({
        traceId,
        spanId: "fn_a",
        parentId: "agent_a",
        spanData: {
          type: "function",
          name: "lookup",
          input: '{"city":"NYC"}',
          output: "22C",
        },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "agent_a",
        spanData: { type: "agent", name: "agent-a" },
      });
      await processor.onSpanEnd({
        traceId,
        spanId: "agent_b",
        spanData: { type: "agent", name: "agent-b" },
      });
      await processor.onTraceEnd({ traceId, name: "multi-agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_b"]).not.toHaveProperty("tool_call_id");
      expect(byId["fn_a"].tool_call_id).toBe("call_agent_a");
    });

    it("matches live object inputs with shared DAG references and Dates", async () => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const processor = openAIAgents({
        apiKey: "key",
        projectId: "10000000-0000-0000-0000-000000000001",
        fetch: fetchMock as typeof fetch,
      });

      const traceId = "trace_exotic_args";
      await processor.onTraceStart({ traceId, name: "agent" });

      const shared = { x: 1 };
      const timestamp = new Date("2026-08-01T00:00:00.000Z");
      await processor.onSpanEnd({
        traceId,
        spanId: "resp_exotic",
        spanData: {
          type: "response",
          response: {
            model: "gpt-4.1",
            output: [
              {
                type: "function_call",
                call_id: "call_dag",
                name: "compute",
                arguments: JSON.stringify({
                  a: shared,
                  b: shared,
                  at: timestamp,
                }),
              },
              {
                type: "function_call",
                call_id: "call_other",
                name: "compute",
                arguments: '{"a":{"x":2}}',
              },
            ],
          },
        },
      });

      await processor.onSpanEnd({
        traceId,
        spanId: "fn_dag",
        spanData: {
          type: "function",
          name: "compute",
          input: { b: shared, at: timestamp, a: shared },
          output: "ok",
        },
      });

      await processor.onTraceEnd({ traceId, name: "agent" });
      await processor.forceFlush();

      const spans = jsonBody(fetchMock.mock.calls[0]).trace.spans;
      const byId = Object.fromEntries(
        spans.map((s: { id: string }) => [s.id, s]),
      );
      expect(byId["fn_dag"].tool_call_id).toBe("call_dag");
    });
  });
});
