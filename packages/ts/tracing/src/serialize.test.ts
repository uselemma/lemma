import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  captureWarnings,
  ingestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import { Lemma } from "./client";
import { stringifyTraceJson, TRACE_STRING_MAX_LENGTH } from "./serialize";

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

describe("binary values", () => {
  it.each([
    ["a Uint8Array", new Uint8Array(2048)],
    ["a Buffer", Buffer.alloc(2048)],
    ["an ArrayBuffer", new ArrayBuffer(2048)],
    ["a SharedArrayBuffer", new SharedArrayBuffer(2048)],
    [
      "an ArrayBuffer from another realm",
      runInNewContext("new ArrayBuffer(2048)"),
    ],
    ["a DataView", new DataView(new ArrayBuffer(2048))],
    ["a Float64Array", new Float64Array(256)],
    ["a Blob", new Blob([new Uint8Array(2048)])],
  ])("replaces %s with its size", (_case, bytes) => {
    expect(parsed({ image: bytes, type: "image" })).toEqual({
      image: "[binary 2048 bytes]",
      type: "image",
    });
  });

  it("replaces only a value whose type can't be read, as a span output and as the root output", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const badTag = {
      get [Symbol.toStringTag](): string {
        throw new Error("no tag");
      },
    };

    await lemma.trace("support-agent", async (trace) => {
      trace.recordTool({ name: "lookup", output: revoked.proxy });
      trace.recordTool({ name: "fetch", output: badTag });
      trace.output(revoked.proxy);
    });

    const { trace } = jsonBody(fetchMock.mock.calls[0]);
    expect(trace.output).toBe("[unserializable: Object]");
    expect(trace.spans).toMatchObject([
      { name: "lookup", output: "[unserializable: Object]" },
      { name: "fetch", output: "[unserializable: Object]" },
    ]);
  });

  it("writes a binary message field as JSON text, like any non-scalar", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);

    await lemma.trace("vision-agent", async (trace) => {
      trace.recordGeneration({
        name: "describe",
        llmInputMessages: [{ role: "user", image: new Uint8Array(16) }],
      });
    });

    const span = jsonBody(fetchMock.mock.calls[0]).trace.spans[0];
    expect(span.attributes["llm.input_messages.0.message.image"]).toBe(
      '"[binary 16 bytes]"',
    );
  });

  it("doesn't trust a spoofed ArrayBuffer tag", () => {
    expect(
      parsed({ [Symbol.toStringTag]: "ArrayBuffer", byteLength: "lots" }),
    ).toEqual({ byteLength: "lots" });
  });

  it("measures a view by its own bytes, not its whole buffer", () => {
    const view = new Uint8Array(new ArrayBuffer(4096), 1024, 16);

    expect(parsed([view])).toEqual(["[binary 16 bytes]"]);
  });

  it("replaces binary data a toJSON returns with its size", () => {
    const image = { toJSON: () => new Uint8Array(2048) };

    expect(parsed({ image })).toEqual({ image: "[binary 2048 bytes]" });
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

describe("long strings", () => {
  it("keeps a string at the cap whole", () => {
    const atCap = "x".repeat(TRACE_STRING_MAX_LENGTH);

    expect(parsed({ text: atCap }).text).toBe(atCap);
  });

  it("cuts a longer string at the cap and says how much it dropped", () => {
    const text = "x".repeat(TRACE_STRING_MAX_LENGTH + 10);

    expect(parsed([text])[0]).toBe(
      `${"x".repeat(TRACE_STRING_MAX_LENGTH)}…[truncated 10 chars]`,
    );
  });

  it("doesn't split a surrogate pair at the cap", () => {
    const text = `${"x".repeat(TRACE_STRING_MAX_LENGTH - 1)}😀tail`;

    expect(parsed([text])[0]).toBe(
      `${"x".repeat(TRACE_STRING_MAX_LENGTH - 1)}…[truncated 6 chars]`,
    );
  });

  it("caps a huge tool output and keeps the trace small", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);

    await lemma.trace("file-agent", async (trace) => {
      trace.recordTool({
        name: "read_file",
        output: "x".repeat(20 * 1024 ** 2),
      });
    });

    const body = String((fetchMock.mock.calls[0][1] as RequestInit).body);
    expect(body.length).toBeLessThan(TRACE_STRING_MAX_LENGTH + 4096);
    expect(JSON.parse(body).trace.spans[0].output).toMatch(
      /…\[truncated 20905984 chars\]$/,
    );
  });
});

describe("trace delivery with binary values", () => {
  it("sends an image input as its size in the span and its message attribute", async () => {
    const fetchMock = ingestFetchMock();
    const lemma = lemmaWith(fetchMock);
    const image = new Uint8Array(64 * 1024).fill(137);
    const messages = [{ role: "user", content: [{ type: "image", image }] }];

    await lemma.trace("vision-agent", async (trace) => {
      trace.recordGeneration({
        name: "describe",
        input: messages,
        llmInputMessages: messages,
        output: "a cat",
      });
      trace.recordTool({ name: "download", output: Buffer.from(image) });
    });

    const body = String((fetchMock.mock.calls[0][1] as RequestInit).body);
    expect(body.length).toBeLessThan(4096);
    const [generation, tool] = JSON.parse(body).trace.spans;
    expect(generation.input).toEqual([
      {
        role: "user",
        content: [{ type: "image", image: "[binary 65536 bytes]" }],
      },
    ]);
    expect(generation.attributes["llm.input_messages.0.message.content"]).toBe(
      '[{"type":"image","image":"[binary 65536 bytes]"}]',
    );
    expect(tool.output).toBe("[binary 65536 bytes]");
  });
});
