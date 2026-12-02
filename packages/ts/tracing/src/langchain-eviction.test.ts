import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureWarnings, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { langChain } from "./langchain";

function handler(
  fetchMock: ReturnType<typeof vi.fn>,
  options: Record<string, unknown> = {},
) {
  return langChain({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
    ...options,
  });
}

type Handler = ReturnType<typeof langChain>;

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
    expect(stale).toMatchObject({ input: "left hanging" });
    expect(stale.error).toBeUndefined();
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

  it("keeps a long run whose child ended recently", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { evictionIntervalMs: 0 });

    h.handleChainStart({ name: "long" }, "hi", "long-1");
    at(30 * MINUTE);
    h.handleLLMStart({ name: "ChatOpenAI" }, ["hi"], "llm-1", "long-1");
    at(HOUR + 50 * MINUTE);
    await h.handleLLMEnd({ generations: [[{ text: "still going" }]] }, "llm-1");

    // Opened 3 hours ago, but idle for only 70 minutes.
    at(3 * HOUR);
    h.handleChainStart({ name: "other" }, "later", "other-1");
    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    await h.handleChainEnd("done", "long-1");
    await h.flush();
    expect(sentTraceNames(fetchMock)).toEqual(["long"]);
    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      output: "done",
      spans: [expect.objectContaining({ name: "ChatOpenAI" })],
    });
  });

  it("keeps a long run whose child is still running", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const h = handler(fetchMock, { evictionIntervalMs: 0 });

    h.handleChainStart({ name: "long" }, "hi", "long-1");
    at(HOUR + 50 * MINUTE);
    h.handleLLMStart({ name: "ChatOpenAI" }, ["hi"], "llm-1", "long-1");

    at(3 * HOUR);
    h.handleChainStart({ name: "other" }, "later", "other-1");
    await h.handleLLMEnd({ generations: [[{ text: "done" }]] }, "llm-1");
    await h.handleChainEnd("done", "long-1");
    await h.flush();

    expect(sentTraceNames(fetchMock)).toEqual(["long"]);
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans).toHaveLength(1);
  });

  // A root chain records no span of its own; the other kinds record one.
  it.each([
    ["chain", 0, (h: Handler) => h.handleChainStart({ name: "child" }, "q", "child-1", "root-1")],
    ["llm", 1, (h: Handler) => h.handleLLMStart({ name: "child" }, ["q"], "child-1", "root-1")],
    [
      "chat model",
      1,
      (h: Handler) =>
        h.handleChatModelStart(
          { name: "child" },
          [[{ type: "human", content: "q" }]],
          "child-1",
          "root-1",
        ),
    ],
    ["tool", 1, (h: Handler) => h.handleToolStart({ name: "child" }, "q", "child-1", "root-1")],
    ["retriever", 1, (h: Handler) => h.handleRetrieverStart({ name: "child" }, "q", "child-1", "root-1")],
  ] as const)(
    "a %s start sweeps before it looks up its parent, as the Python handler does",
    async (_kind, childSpans, startChild) => {
      const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
      const h = handler(fetchMock, { evictionIntervalMs: 0 });
      captureWarnings();

      h.handleChainStart({ name: "paused" }, "hi", "root-1");
      at(3 * HOUR);
      startChild(h);
      await h.shutdown();

      const traces = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
      expect(
        traces.map((t: { name: string; spans: unknown[] }) => [
          t.name,
          t.spans.length,
        ]),
      ).toEqual([
        ["paused", 0],
        ["child", childSpans],
      ]);
    },
  );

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
