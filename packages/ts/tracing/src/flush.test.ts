import { describe, expect, it, vi } from "vitest";
import { LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma, TraceContext, TraceHandle } from "./client";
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
