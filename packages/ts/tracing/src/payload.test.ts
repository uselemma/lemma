import { describe, expect, it } from "vitest";
import {
  applyPayloadCap,
  applySpanCap,
  encodedByteLength,
  payloadBody,
  serializeWithSpanCap,
  spanMeasuredBytes,
  TRUNCATION_MARKER_KEY,
} from "./payload";

const BUDGET = 4_000;

function payloadWith(
  trace: Record<string, unknown>,
  spans: Record<string, unknown>[],
): Record<string, unknown> & {
  trace: Record<string, unknown> & { spans: unknown[] };
} {
  return {
    schema_version: 1,
    project_id: "10000000-0000-0000-0000-000000000001",
    trace: { id: "trace-1", name: "agent", ...trace, spans },
  };
}

function messages(count: number, chars: number) {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    content: `${index}:`.padEnd(chars, "x"),
  }));
}

describe("applySpanCap", () => {
  it("returns the payload itself when every span is within the budget", () => {
    const payload = payloadWith({ input: "hi" }, [
      {
        id: "s1",
        name: "llm",
        type: "generation",
        llm_input_messages: messages(2, 500),
      },
    ]);

    const result = applySpanCap(payload, BUDGET);

    expect(result.payload).toBe(payload);
    expect(result.capped).toEqual([]);
  });

  it("trims an over-budget generation below the budget, largest messages first", () => {
    const span = {
      id: "s1",
      name: "llm",
      type: "generation",
      llm_input_messages: [
        ...messages(3, 1_000),
        { role: "user", content: "z".repeat(1_500) },
      ],
    };
    const payload = payloadWith({}, [span]);
    const before = JSON.stringify(payload);

    const { payload: capped, capped: report } = applySpanCap(payload, BUDGET);

    const trimmed = capped.trace.spans[0] as typeof span;
    expect(spanMeasuredBytes(trimmed)).toBeLessThanOrEqual(BUDGET);
    expect(trimmed.llm_input_messages).toHaveLength(4);
    expect(trimmed.llm_input_messages[3]!.content).toMatch(
      /^z{256}…\[truncated 1244 chars\]$/,
    );
    expect(trimmed.llm_input_messages[2]).toEqual(span.llm_input_messages[2]);
    expect(report).toEqual([
      {
        id: "s1",
        name: "llm",
        root: false,
        bytes: spanMeasuredBytes(span),
        cappedBytes: spanMeasuredBytes(trimmed),
      },
    ]);
    expect(JSON.stringify(payload)).toBe(before);
  });

  it("measures the root by its own fields, not its spans", () => {
    const spans = [1, 2, 3].map((n) => ({
      id: `s${n}`,
      name: "step",
      type: "span",
      input: "x".repeat(BUDGET / 2),
    }));
    const payload = payloadWith({ input: "small" }, spans);
    expect(encodedByteLength(payload.trace)).toBeGreaterThan(BUDGET);

    expect(applySpanCap(payload, BUDGET).payload).toBe(payload);

    const bigRoot = payloadWith(
      { input: { notes: "x".repeat(BUDGET) } },
      spans,
    );
    const { payload: capped, capped: report } = applySpanCap(bigRoot, BUDGET);

    expect(capped.trace.input).toMatchObject({
      [TRUNCATION_MARKER_KEY]: true,
      kind: "span_cap",
      key_count: 1,
    });
    expect(capped.trace.spans).toBe(spans);
    expect(report).toEqual([
      expect.objectContaining({ id: "trace-1", name: "agent", root: true }),
    ]);
  });

  it("trims only the oversized span of a multi-span trace", () => {
    const small = { id: "s1", name: "lookup", type: "tool", output: "ok" };
    const big = {
      id: "s2",
      name: "read_file",
      type: "tool",
      output: { contents: "y".repeat(BUDGET) },
    };
    const tail = { id: "s3", name: "reply", type: "span", output: "done" };
    const payload = payloadWith({}, [small, big, tail]);

    const { payload: capped, capped: report } = applySpanCap(payload, BUDGET);

    expect(capped.trace.spans[0]).toBe(small);
    expect(capped.trace.spans[2]).toBe(tail);
    expect(capped.trace.spans[1]).toMatchObject({
      id: "s2",
      output: { [TRUNCATION_MARKER_KEY]: true, kind: "span_cap" },
    });
    expect(big.output.contents).toHaveLength(BUDGET);
    expect(report.map((span) => span.id)).toEqual(["s2"]);
  });

  it("re-measures the trimmed span until it is within the budget", () => {
    // A getter over live state can serialize larger in the copy being
    // trimmed than when the span was measured, so the running estimate
    // undercounts.
    let reads = 0;
    const live = {
      toJSON: () => (reads++ === 0 ? "short" : "b".repeat(BUDGET + 1_000)),
    };
    const span = {
      id: "s1",
      name: "step",
      type: "span",
      metadata: { notes: "a".repeat(BUDGET + 500), live },
    };

    const { payload: capped, capped: report } = applySpanCap(
      payloadWith({}, [span]),
      BUDGET,
    );

    const trimmed = capped.trace.spans[0] as Record<string, unknown>;
    expect(spanMeasuredBytes(trimmed)).toBeLessThanOrEqual(BUDGET);
    expect(trimmed.metadata).toMatchObject({
      notes: { [TRUNCATION_MARKER_KEY]: true, kind: "span_cap" },
      live: { [TRUNCATION_MARKER_KEY]: true, kind: "span_cap" },
    });
    expect(report[0]!.cappedBytes).toBe(spanMeasuredBytes(trimmed));
  });

  it("stops when no content field is left to shrink", () => {
    const span = {
      id: "s1",
      name: "n".repeat(BUDGET),
      type: "span",
      output: "ok",
    };

    const { payload: capped, capped: report } = applySpanCap(
      payloadWith({}, [span]),
      BUDGET,
    );

    expect(capped.trace.spans[0]).toEqual(span);
    expect(report).toEqual([
      expect.objectContaining({
        id: "s1",
        bytes: spanMeasuredBytes(span),
        cappedBytes: spanMeasuredBytes(span),
      }),
    ]);
  });

  it.each([
    ["tools", [{ name: "search", parameters: { q: "x".repeat(2_000) } }]],
    ["invocation_parameters", { stop: "x".repeat(2_000) }],
    ["prompt_template_variables", { doc: "x".repeat(2_000) }],
    ["tool_parameters", { type: "object", description: "x".repeat(2_000) }],
  ])("counts %s twice", (key, value) => {
    const span = { id: "s1", name: "step", type: "generation", [key]: value };
    const budget = 3_000;

    expect(spanMeasuredBytes(span)).toBe(
      encodedByteLength(span) + encodedByteLength(value),
    );
    expect(encodedByteLength(span)).toBeLessThan(budget);

    const { payload: capped } = applySpanCap(payloadWith({}, [span]), budget);
    const trimmed = capped.trace.spans[0] as Record<string, unknown>;
    expect(spanMeasuredBytes(trimmed)).toBeLessThanOrEqual(budget);
    expect(JSON.stringify(trimmed)).toContain('"kind":"span_cap"');
  });
});

describe("serializeWithSpanCap", () => {
  it("serializes the payload itself when no span is over the budget", () => {
    const payload = payloadWith({ input: "hi" }, [
      {
        id: "s1",
        name: "step",
        type: "span",
        output: "x".repeat(BUDGET - 500),
      },
    ]);

    const result = serializeWithSpanCap(payload, BUDGET);

    expect(result.payload).toBe(payload);
    expect(result.body).toBe(JSON.stringify(payload));
    expect(result.capped).toEqual([]);
  });

  it("serializes the trimmed payload when a span is over the budget", () => {
    const span = {
      id: "s1",
      name: "read_file",
      type: "tool",
      output: { contents: "y".repeat(BUDGET) },
    };
    const payload = payloadWith({}, [span]);

    const result = serializeWithSpanCap(payload, BUDGET);

    expect(result.capped.map((capped) => capped.id)).toEqual(["s1"]);
    expect(result.payload).not.toBe(payload);
    expect(JSON.parse(result.body)).toEqual(result.payload);
    expect(result.body).toContain('"kind":"span_cap"');
  });

  it("cuts a long message short once, counting the chars it drops", () => {
    const generation = () => ({
      id: "s1",
      name: "llm",
      type: "generation",
      llm_input_messages: messages(6, 100_000),
    });
    const budget = 300_000;
    const markers = (body: string) =>
      (
        JSON.parse(body).trace.spans[0].llm_input_messages as {
          content: string;
        }[]
      ).map(({ content }) => content.slice(content.lastIndexOf("…")));

    const sent = serializeWithSpanCap(payloadWith({}, [generation()]), budget);
    const payloadCapped = applyPayloadCap(
      payloadWith({}, [generation()]),
      budget,
    );

    expect(markers(sent.body)).toEqual([
      "…[truncated 99744 chars]",
      "…[truncated 99744 chars]",
      "…[truncated 34464 chars]",
      "…[truncated 34464 chars]",
      "…[truncated 34464 chars]",
      "…[truncated 34464 chars]",
    ]);
    expect(markers(sent.body)).toEqual(markers(payloadBody(payloadCapped)));
  });
});
