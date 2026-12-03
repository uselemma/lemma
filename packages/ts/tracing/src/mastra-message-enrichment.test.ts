import { describe, expect, it } from "vitest";
import { enrichMastraInputMessages } from "./mastra-message-enrichment";
import { normalizeMessages } from "./messages";

describe("enrichMastraInputMessages", () => {
  it("recovers tool_call_id and name from a single [tool-result: <name>] placeholder", () => {
    const raw = [
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: "[tool: weather]" },
      { role: "tool", content: "[tool-result: weather]" },
    ];
    const enriched = enrichMastraInputMessages(raw, [
      { id: "call_weather_1", name: "weather" },
    ]);
    expect(enriched[2]).toEqual({
      role: "tool",
      tool_call_id: "call_weather_1",
      name: "weather",
      content: "[tool-result: weather]",
    });
  });

  it("splits joined multi-tool placeholders and links failed tools via failedToolCallIds", () => {
    const raw = [
      { role: "user", content: "Run both" },
      { role: "assistant", content: "[tool: lookup][tool: failing]" },
      { role: "tool", content: "[tool-result: lookup][tool-result: failing]" },
    ];
    const enriched = enrichMastraInputMessages(raw, [
      { id: "call_ok_1", name: "lookup" },
      { id: "call_err_2", name: "failing" },
    ]);
    const canonical = normalizeMessages(enriched, {
      failedToolCallIds: new Set(["call_err_2"]),
      toolNamesByCallId: new Map([
        ["call_ok_1", "lookup"],
        ["call_err_2", "failing"],
      ]),
    });
    expect(canonical.filter((m) => m.role === "tool")).toEqual([
      {
        role: "tool",
        tool_call_id: "call_ok_1",
        name: "lookup",
        content: "[tool-result: lookup]",
        is_error: false,
      },
      {
        role: "tool",
        tool_call_id: "call_err_2",
        name: "failing",
        content: "[tool-result: failing]",
        is_error: true,
      },
    ]);
  });

  it("handles 3-step runs scoped to preceding tools without claiming future step tools", () => {
    const step1Tools = [{ id: "call_step0", name: "fetch" }];
    const step2Tools = [
      { id: "call_step0", name: "fetch" },
      { id: "call_step1", name: "transform" },
    ];

    const step1Input = enrichMastraInputMessages(
      [{ role: "tool", content: '{"preview":1}' }],
      step1Tools,
    );
    expect(step1Input).toEqual([
      {
        role: "tool",
        tool_call_id: "call_step0",
        name: "fetch",
        content: '{"preview":1}',
      },
    ]);

    const step2Input = enrichMastraInputMessages(
      [
        { role: "tool", content: '{"preview":1}' },
        { role: "tool", content: '{"preview":2}' },
      ],
      step2Tools,
    );
    expect(step2Input).toEqual([
      {
        role: "tool",
        tool_call_id: "call_step0",
        name: "fetch",
        content: '{"preview":1}',
      },
      {
        role: "tool",
        tool_call_id: "call_step1",
        name: "transform",
        content: '{"preview":2}',
      },
    ]);
  });

  it("leaves messages with explicit tool_call_id or structured array content untouched", () => {
    const explicit = {
      role: "tool",
      tool_call_id: "call_explicit",
      name: "calc",
      content: "42",
    };
    const structured = {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "call_parts", result: "ok" }],
    };
    const enriched = enrichMastraInputMessages(
      [explicit, structured],
      [{ id: "call_other", name: "other" }],
    );
    expect(enriched[0]).toBe(explicit);
    expect(enriched[1]).toBe(structured);
  });
});
