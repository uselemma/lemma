import { describe, expect, it, vi } from "vitest";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma, type TraceContext } from "./client";
import { disableDebugMode, enableDebugMode } from "./debug-mode";

function streamingClient() {
  const fetchMock = ingestFetchMock();
  const lemma = new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
  });
  const sent = () => jsonBody(fetchMock.mock.calls[0]).trace;
  return { lemma, fetchMock, sent };
}

/** A token stream that records one generation per chunk it produces. */
function tokenStream(trace: TraceContext, tokens: string[]) {
  let index = 0;
  return new ReadableStream<string>({
    pull(controller) {
      const token = tokens[index];
      index += 1;
      if (token === undefined) {
        trace.output(tokens.join(""));
        controller.close();
        return;
      }
      trace.recordGeneration({ name: `token-${index}`, output: token });
      controller.enqueue(token);
    },
  });
}

async function readAll<T>(stream: ReadableStream<T>): Promise<T[]> {
  const chunks: T[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe("callback trace that returns a stream", () => {
  it("sends a returned ReadableStream's trace once the caller has read it", async () => {
    const { lemma, fetchMock, sent } = streamingClient();

    const stream = await lemma.trace("chat", async (trace) =>
      tokenStream(trace, ["Hel", "lo"]),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await readAll(stream)).toEqual(["Hel", "lo"]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ name: "chat", output: "Hello" });
    expect(sent().spans.map((span: { name: string }) => span.name)).toEqual([
      "token-1",
      "token-2",
    ]);
  });

  it("records a stream that fails mid-way as a failed trace", async () => {
    const { lemma, fetchMock, sent } = streamingClient();

    const stream = await lemma.trace("chat", async () => {
      let pulls = 0;
      return new ReadableStream<string>({
        pull(controller) {
          pulls += 1;
          if (pulls > 1) throw new Error("upstream reset");
          controller.enqueue("partial");
        },
      });
    });

    await expect(readAll(stream)).rejects.toThrow("upstream reset");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ status: "ERROR", error: "upstream reset" });
  });

  it("sends the trace when the caller cancels the stream", async () => {
    const { lemma, fetchMock, sent } = streamingClient();
    const cancelled = vi.fn();

    const stream = await lemma.trace("chat", async () => {
      return new ReadableStream<string>({
        pull(controller) {
          controller.enqueue("token");
        },
        cancel: cancelled,
      });
    });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel("client disconnected");

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(cancelled).toHaveBeenCalledWith("client disconnected");
    expect(sent().status).toBeUndefined();
  });

  it("sends a returned async generator's trace when iteration ends early", async () => {
    const { lemma, fetchMock, sent } = streamingClient();

    const events = await lemma.trace("agent", async (trace) => {
      return (async function* () {
        for (const step of ["plan", "act", "answer"]) {
          trace.recordTool({ name: step });
          yield step;
        }
      })();
    });
    expect(Object.prototype.toString.call(events)).toBe(
      "[object AsyncGenerator]",
    );
    for await (const step of events) {
      if (step === "act") break;
    }

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent().spans.map((span: { name: string }) => span.name)).toEqual([
      "plan",
      "act",
    ]);
  });

  it("sends a returned async generator's trace when it is read with next()", async () => {
    const { lemma, fetchMock, sent } = streamingClient();

    const events = await lemma.trace("agent", async (trace) => {
      return (async function* () {
        trace.recordTool({ name: "plan" });
        yield "plan";
        return "done";
      })();
    });
    expect(await events.next()).toEqual({ value: "plan", done: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await events.next()).toEqual({ value: "done", done: true });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent().spans).toHaveLength(1);
  });

  it("records a returned async generator that throws as a failed trace", async () => {
    const { lemma, fetchMock, sent } = streamingClient();

    const events = await lemma.trace("agent", async () => {
      return (async function* () {
        yield "plan";
        throw new Error("tool crashed");
      })();
    });

    await expect(async () => {
      for await (const _event of events) {
        // Read every event.
      }
    }).rejects.toThrow("tool crashed");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ status: "ERROR", error: "tool crashed" });
  });

  it("sends a returned async generator's trace when it is closed before its first read", async () => {
    const { lemma, fetchMock } = streamingClient();
    let closed = false;

    const events = await lemma.trace("agent", async () => {
      return (async function* () {
        try {
          yield "plan";
        } finally {
          closed = true;
        }
      })();
    });
    await events.return(undefined);

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(closed).toBe(false);
  });

  it("sends a returned async generator's trace when a stream over it is cancelled before any read", async () => {
    const { lemma, fetchMock } = streamingClient();

    const events = await lemma.trace("agent", async () =>
      (async function* () {
        yield "plan";
      })(),
    );
    await ReadableStream.from(events).cancel("client disconnected");

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it.each([
    [
      "a proxy whose traps throw",
      () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error("trap");
            },
          },
        ),
    ],
    [
      "a ReadableStream subclass",
      () => new (class TokenStream extends ReadableStream<string> {})(),
    ],
    [
      "a locked ReadableStream",
      () => {
        const stream = new ReadableStream<string>();
        stream.getReader();
        return stream;
      },
    ],
    [
      "an async iterable object",
      () => ({
        async *[Symbol.asyncIterator]() {
          yield "token";
        },
      }),
    ],
  ])("returns %s as is and sends its trace on return", async (_case, make) => {
    const { lemma, fetchMock } = streamingClient();
    const value = make();

    const returned = await lemma.trace("chat", async () => value);

    expect(returned).toBe(value);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("logs in debug mode that the trace waits for the stream", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { lemma } = streamingClient();
    enableDebugMode();
    try {
      await lemma.trace("chat", async (trace) => tokenStream(trace, []));
    } finally {
      disableDebugMode();
    }

    expect(log.mock.calls.map((call) => call[0])).toContain(
      "[LEMMA:client] trace stays open until the returned stream ends",
    );
  });
});
