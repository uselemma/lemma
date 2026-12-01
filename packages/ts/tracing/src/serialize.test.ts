import { describe, expect, it } from "vitest";
import {
  captureWarnings,
  ingestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import { Lemma } from "./client";
import { stringifyTraceJson } from "./serialize";

function parsed(value: unknown) {
  return JSON.parse(stringifyTraceJson(value) ?? "null");
}

function lemmaWith(fetchMock: ReturnType<typeof ingestFetchMock>) {
  return new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
  });
}

class Report {
  toJSON(): never {
    throw new Error("boom in toJSON");
  }
}

/** An own enumerable getter, which `JSON.stringify` reads. */
function lazyRecord() {
  return {
    id: 7,
    get body(): never {
      throw new Error("not loaded");
    },
  };
}

describe("stringifyTraceJson", () => {
  it("writes what JSON.stringify writes for serializable values", () => {
    const shared = { id: 1 };
    const value = {
      text: "hi",
      count: 2,
      ratio: Number.NaN,
      flag: true,
      nothing: null,
      skipped: undefined,
      callback: () => 1,
      when: new Date("2026-01-02T03:04:05.000Z"),
      list: [1, undefined, () => 2, "x"],
      twice: [shared, shared],
      boxed: [new String("s"), new Number(3), new Boolean(false)],
      nested: { deeper: { deepest: ["ok"] } },
    };

    expect(stringifyTraceJson(value)).toBe(JSON.stringify(value));
  });

  it("replaces a BigInt with a placeholder", () => {
    expect(parsed({ orderId: 123n, name: "order" })).toEqual({
      orderId: "[unserializable: BigInt]",
      name: "order",
    });
  });

  it("replaces only the reference that closes a cycle", () => {
    const node: Record<string, unknown> = { name: "root" };
    node.self = node;
    node.children = [{ parent: node, name: "child" }];

    expect(parsed(node)).toEqual({
      name: "root",
      self: "[unserializable: Object]",
      children: [{ parent: "[unserializable: Object]", name: "child" }],
    });
  });

  it("replaces an object whose toJSON throws", () => {
    expect(parsed({ report: new Report(), ok: 1 })).toEqual({
      report: "[unserializable: Report]",
      ok: 1,
    });
  });

  it("replaces an object with a getter that throws", () => {
    expect(parsed([lazyRecord(), "next"])).toEqual([
      "[unserializable: Object]",
      "next",
    ]);
  });

  it("treats a function's toJSON as JSON.stringify does", () => {
    const counted = Object.assign(() => 1, { toJSON: () => 5 });
    const throwing = Object.assign(() => 1, {
      toJSON: () => {
        throw new Error("boom");
      },
    });
    const nested = {
      a: {
        toJSON: () => ({
          toJSON: () => {
            throw new Error("never called");
          },
          x: 1,
        }),
      },
    };

    expect(stringifyTraceJson({ counted, list: [() => 1] })).toBe(
      JSON.stringify({ counted, list: [() => 1] }),
    );
    expect(stringifyTraceJson(nested)).toBe(JSON.stringify(nested));
    expect(parsed({ handler: throwing })).toEqual({
      handler: "[unserializable: Function]",
    });
  });

  it("replaces a boxed BigInt", () => {
    expect(parsed([Object(1n)])).toEqual(["[unserializable: BigInt]"]);
  });

  it("keeps an own __proto__ key as data", () => {
    const value = JSON.parse(
      '{"__proto__": {"polluted": true}, "id": 1}',
      (key, raw) => (key === "id" ? BigInt(raw) : raw),
    );

    expect(stringifyTraceJson(value)).toBe(
      '{"__proto__":{"polluted":true},"id":"[unserializable: BigInt]"}',
    );
  });
});

describe("trace delivery with an unserializable value", () => {
  it.each([
    ["a BigInt", { orderId: 123n }, { orderId: "[unserializable: BigInt]" }],
    ["a throwing toJSON", new Report(), "[unserializable: Report]"],
    ["a throwing getter", lazyRecord(), "[unserializable: Object]"],
  ])("sends the trace and degrades only %s", async (_case, bad, expected) => {
    const warn = captureWarnings();
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);

    await lemma.trace("support-agent", async (trace) => {
      trace.recordGeneration({ name: "llm", input: "hi", output: "hello" });
      trace.recordTool({ name: "lookup", input: { q: 1 }, output: bad });
      return "answer";
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { trace } = jsonBody(fetchMock.mock.calls[0]);
    expect(trace.output).toBe("answer");
    expect(trace.spans[0]).toMatchObject({ name: "llm", output: "hello" });
    expect(trace.spans[1]).toMatchObject({ name: "lookup", output: expected });
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends a circular root output with the cycle replaced", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);
    const response: Record<string, unknown> = { status: 200 };
    response.request = { response };

    await lemma.trace("support-agent", async () => response);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace.output).toEqual({
      status: 200,
      request: { response: "[unserializable: Object]" },
    });
  });

  it("writes a BigInt message field as JSON text, like any non-scalar", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);

    await lemma.trace("support-agent", async (trace) => {
      trace.recordGeneration({
        name: "llm",
        llmInputMessages: [{ role: "user", content: 5n, name: new Report() }],
      });
    });

    const span = jsonBody(fetchMock.mock.calls[0]).trace.spans[0];
    expect(span.attributes).toMatchObject({
      "llm.input_messages.0.message.content": '"[unserializable: BigInt]"',
      "llm.input_messages.0.message.name": '"[unserializable: Report]"',
    });
  });

  it("replaces a BigInt inside a flattened message attribute", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);

    await lemma.trace("support-agent", async (trace) => {
      trace.recordGeneration({
        name: "llm",
        llmInputMessages: [{ role: "user", content: [{ tokens: 5n }] }],
      });
    });

    const span = jsonBody(fetchMock.mock.calls[0]).trace.spans[0];
    expect(span.attributes["llm.input_messages.0.message.content"]).toBe(
      '[{"tokens":"[unserializable: BigInt]"}]',
    );
  });
});
