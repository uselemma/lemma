import { describe, expect, it, vi } from "vitest";
import {
  captureWarnings,
  ingestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
} from "../test-helpers";
import {
  CANCELLED_METADATA_KEY,
  Lemma,
  startBackgroundTrace,
  TraceContext,
  TraceHandle,
} from "./client";
import { SHUTDOWN_TIMEOUT_MS } from "./delivery";
import { DROPPED_TRACE_WARNING_WINDOW_MS } from "./dropped-traces";
import { startTurn } from "./turn";

/** An ingest fetch whose responses wait until `respond()` is called. */
function heldFetch(status = 201) {
  const waiting: Array<() => void> = [];
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        waiting.push(() => resolve(new Response("{}", { status })));
      }),
  );
  const respond = () => {
    for (const release of waiting.splice(0)) release();
  };
  const lemma = new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
  });
  return { lemma, fetchMock, respond };
}

/** Whether `promise` has settled after pending callbacks run. */
async function settled(promise: Promise<unknown>) {
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
}

describe("Lemma.flush()", () => {
  it("resolves at once when nothing is being sent", async () => {
    const { lemma } = heldFetch();

    expect(await settled(lemma.flush())).toBe(true);
  });

  it("waits for a trace handle's end() that nobody awaits", async () => {
    const { lemma, fetchMock, respond } = heldFetch();
    void lemma.trace("support-agent").end({ output: "ok" });

    const flushed = lemma.flush();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await settled(flushed)).toBe(false);

    respond();
    expect(await settled(flushed)).toBe(true);
  });

  it("waits for a callback trace whose returned stream is still being read", async () => {
    const { lemma, fetchMock, respond } = heldFetch();
    const stream = await lemma.trace("chat", async () =>
      ReadableStream.from(["Hel", "lo"]),
    );

    const flushed = lemma.flush();
    expect(await settled(flushed)).toBe(false);

    for await (const _chunk of stream) {
      // The caller, such as the runtime sending the response, reads it.
    }
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await settled(flushed)).toBe(false);
    respond();
    expect(await settled(flushed)).toBe(true);
  });

  it("waits for an ingest() in flight", async () => {
    const { lemma, respond } = heldFetch();
    const ingested = lemma.ingest(new TraceContext({ name: "queued" }), {
      startedAt: new Date(),
    });

    const flushed = lemma.flush();
    expect(await settled(flushed)).toBe(false);
    respond();
    await ingested;
    expect(await settled(flushed)).toBe(true);
  });

  it("is released when the caller cancels a returned stream", async () => {
    const { lemma, fetchMock, respond } = heldFetch();
    const stream = await lemma.trace("chat", async () =>
      ReadableStream.from(["Hel", "lo"]),
    );

    const flushed = lemma.flush();
    await stream.cancel("client disconnected");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    respond();
    expect(await settled(flushed)).toBe(true);
  });

  it("is released when a returned async generator is closed before its first read", async () => {
    const { lemma, fetchMock, respond } = heldFetch();
    const events = await lemma.trace("agent", async () =>
      (async function* () {
        yield "plan";
      })(),
    );

    const flushed = lemma.flush();
    await events.return(undefined);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    respond();
    expect(await settled(flushed)).toBe(true);
  });

  it("does not wait for a trace handle that hasn't ended", async () => {
    const { lemma } = heldFetch();
    lemma.trace("support-agent");

    expect(await settled(lemma.flush())).toBe(true);
  });

  it("resolves when a send it waits for fails", async () => {
    const { lemma, respond } = heldFetch(503);
    const turn = startTurn(lemma, { name: "agent-turn" });
    void turn.end({ output: "ok" });

    const flushed = lemma.flush();
    expect(await settled(flushed)).toBe(false);
    respond();

    await expect(flushed).resolves.toBeUndefined();
  });

  it("reports drops counted since the last warning once its window has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const warn = captureWarnings();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: (async () =>
        new Response('{"detail":"invalid"}', { status: 400 })) as typeof fetch,
    });
    for (const id of ["trace-1", "trace-2", "trace-3"]) {
      void lemma.trace({ id, name: "agent" }).end();
    }

    await lemma.flush();
    expect(warn).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + DROPPED_TRACE_WARNING_WINDOW_MS);
    await lemma.flush();
    await lemma.flush();

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      "@uselemma/tracing: dropped trace trace-1 after 1 attempt: ingest returned 400 (invalid). Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.",
      "@uselemma/tracing: 2 more traces dropped since the last warning; set LEMMA_DEBUG=1 to log each one.",
    ]);
  });
});

/** A client whose ingest answers 201 at once, and the traces it sent. */
function sentTraces() {
  const fetchMock = ingestFetchMock();
  const lemma = new Lemma({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock,
  });
  const traces = () => fetchMock.mock.calls.map((call) => jsonBody(call).trace);
  return { lemma, fetchMock, traces };
}

describe("Lemma.shutdown()", () => {
  it("sends an open trace handle as cancelled, with its open spans closed", async () => {
    const { lemma, traces } = sentTraces();
    const trace = lemma.trace({
      name: "support-agent",
      input: "refund?",
      metadata: { plan: "pro" },
    });
    trace.recordTool({ name: "lookup_order", output: "found" });
    const tool = trace.startTool({ name: "issue_refund" });

    await lemma.shutdown();

    const [sent] = traces();
    expect(traces()).toHaveLength(1);
    expect(sent.metadata).toEqual({
      plan: "pro",
      [CANCELLED_METADATA_KEY]: true,
    });
    expect(sent).not.toHaveProperty("status");
    expect(sent).not.toHaveProperty("error");
    const open = sent.spans.find((span: { id: string }) => span.id === tool.id);
    expect(open.ended_at).toEqual(expect.any(String));
    expect(open).not.toHaveProperty("status");
    expect(open).not.toHaveProperty("error");
    expect(trace.isEnded).toBe(true);
  });

  it("sends a handle that called fail() as failed, not cancelled", async () => {
    const { lemma, traces } = sentTraces();
    lemma.trace("support-agent").fail(new Error("tool crashed"));

    await lemma.shutdown();

    const [sent] = traces();
    expect(sent.status).toBe("ERROR");
    expect(sent.error).toContain("tool crashed");
    expect(sent.metadata ?? {}).not.toHaveProperty(CANCELLED_METADATA_KEY);
  });

  it("also ends a framework integration's handle on this client", async () => {
    const { lemma, traces } = sentTraces();
    startBackgroundTrace(lemma, { name: "langgraph-agent" });

    await lemma.shutdown();

    expect(traces()).toEqual([
      expect.objectContaining({
        name: "langgraph-agent",
        metadata: { [CANCELLED_METADATA_KEY]: true },
      }),
    ]);
  });

  it("waits for the sends it starts", async () => {
    const { lemma, fetchMock, respond } = heldFetch();
    lemma.trace("support-agent");

    const shutDown = lemma.shutdown();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await settled(shutDown)).toBe(false);

    respond();
    expect(await settled(shutDown)).toBe(true);
  });

  it("returns at its deadline while a returned stream is unread", async () => {
    vi.useFakeTimers();
    try {
      const { lemma } = sentTraces();
      await lemma.trace("chat", async () => ReadableStream.from(["Hel", "lo"]));

      let done = false;
      void lemma.shutdown().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs the dropped traces counted since the last warning at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const warn = captureWarnings();
    const lemma = new Lemma({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: (async () =>
        new Response('{"detail":"invalid"}', { status: 400 })) as typeof fetch,
    });
    for (const id of ["trace-1", "trace-2", "trace-3"]) {
      void lemma.trace({ id, name: "agent" }).end();
    }
    await lemma.flush();
    expect(warn).toHaveBeenCalledTimes(1);

    await lemma.shutdown();

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      "@uselemma/tracing: dropped trace trace-1 after 1 attempt: ingest returned 400 (invalid). Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.",
      "@uselemma/tracing: 2 more traces dropped since the last warning; set LEMMA_DEBUG=1 to log each one.",
    ]);
  });

  it("is safe to call again, and the client keeps sending afterwards", async () => {
    const { lemma, traces } = sentTraces();
    lemma.trace("before-shutdown");

    await lemma.shutdown();
    await lemma.shutdown();
    expect(traces()).toHaveLength(1);

    await lemma.trace("after-shutdown").end({ output: "ok" });
    await lemma.shutdown();

    expect(traces()).toHaveLength(2);
    expect(traces()[1]).toMatchObject({ name: "after-shutdown", output: "ok" });
    expect(traces()[1]).not.toHaveProperty("metadata");
  });
});

describe("TraceHandle.end()", () => {
  it("rejects, rather than throws, when its send throws synchronously", async () => {
    const handle = new TraceHandle({ name: "agent" }, () => {
      throw new Error("send broke");
    });

    let ended: Promise<void> | undefined;
    expect(() => {
      ended = handle.end();
    }).not.toThrow();
    await expect(ended).rejects.toThrow("send broke");
  });
});
