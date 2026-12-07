import { describe, expect, it, vi } from "vitest";
import {
  captureWarnings,
  exitListenersAddedSince,
  withoutProcessGlobal,
} from "../test-helpers";
import { disableDebugMode, enableDebugMode } from "./debug-mode";
import {
  DROPPED_TRACE_WARNING_WINDOW_MS,
  reportDroppedTrace,
  reportPendingDroppedTraces,
  resetDroppedTraceWarnings,
} from "./dropped-traces";

const CAUSE = "after 3 attempts: ingest returned 503";
const NEXT =
  "Drops in the next 60s are counted, not logged; set LEMMA_DEBUG=1 to log each one.";
const FIRST = `@uselemma/tracing: dropped trace trace-1 ${CAUSE}. ${NEXT}`;

function pending(count: number) {
  return `@uselemma/tracing: ${count} more ${count === 1 ? "trace" : "traces"} dropped since the last warning; set LEMMA_DEBUG=1 to log each one.`;
}

function drop(traceId: string) {
  reportDroppedTrace(traceId, CAUSE);
}

describe("dropped-trace warnings", () => {
  it("warns once, with the trace ID, on the first drop", () => {
    const warn = captureWarnings();
    drop("trace-1");

    expect(warn.mock.calls).toEqual([
      [`@uselemma/tracing: dropped trace trace-1 ${CAUSE}. ${NEXT}`],
    ]);
  });

  it("counts drops inside the window without writing lines", () => {
    vi.useFakeTimers();
    const warn = captureWarnings();
    drop("trace-1");
    for (let i = 2; i <= 50; i += 1) {
      vi.advanceTimersByTime(1_000);
      drop(`trace-${i}`);
    }

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reports the count on the first drop after the window", () => {
    vi.useFakeTimers();
    const warn = captureWarnings();
    drop("trace-1");
    drop("trace-2");
    drop("trace-3");
    vi.advanceTimersByTime(DROPPED_TRACE_WARNING_WINDOW_MS);
    drop("trace-4");

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[0]).toBe(
      `@uselemma/tracing: dropped trace trace-4 ${CAUSE}. 2 more dropped since the last warning. ${NEXT}`,
    );
  });

  it("starts a new window and count at each warning", () => {
    vi.useFakeTimers();
    const warn = captureWarnings();
    drop("trace-1");
    drop("trace-2");
    vi.advanceTimersByTime(DROPPED_TRACE_WARNING_WINDOW_MS);
    drop("trace-3");
    vi.advanceTimersByTime(DROPPED_TRACE_WARNING_WINDOW_MS - 1);
    drop("trace-4");
    vi.advanceTimersByTime(1);
    drop("trace-5");

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      `@uselemma/tracing: dropped trace trace-1 ${CAUSE}. ${NEXT}`,
      `@uselemma/tracing: dropped trace trace-3 ${CAUSE}. 1 more dropped since the last warning. ${NEXT}`,
      `@uselemma/tracing: dropped trace trace-5 ${CAUSE}. 1 more dropped since the last warning. ${NEXT}`,
    ]);
  });

  it("logs every drop in debug mode", () => {
    const warn = captureWarnings();
    enableDebugMode();
    try {
      drop("trace-1");
      drop("trace-2");
      drop("trace-3");
    } finally {
      disableDebugMode();
    }

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      `@uselemma/tracing: dropped trace trace-1 ${CAUSE}.`,
      `@uselemma/tracing: dropped trace trace-2 ${CAUSE}.`,
      `@uselemma/tracing: dropped trace trace-3 ${CAUSE}.`,
    ]);
  });

  it("reports drops counted before debug mode on its first line, once", () => {
    vi.useFakeTimers();
    const warn = captureWarnings();
    drop("trace-1");
    drop("trace-2");
    drop("trace-3");
    enableDebugMode();
    try {
      drop("trace-4");
      drop("trace-5");
    } finally {
      disableDebugMode();
    }
    vi.advanceTimersByTime(DROPPED_TRACE_WARNING_WINDOW_MS);
    drop("trace-6");

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      `@uselemma/tracing: dropped trace trace-1 ${CAUSE}. ${NEXT}`,
      `@uselemma/tracing: dropped trace trace-4 ${CAUSE}. 2 more dropped since the last warning.`,
      `@uselemma/tracing: dropped trace trace-5 ${CAUSE}.`,
      `@uselemma/tracing: dropped trace trace-6 ${CAUSE}. ${NEXT}`,
    ]);
  });

  it("reports the counted drops once, from one listener, when the process exits", () => {
    const warn = captureWarnings();
    const before = process.listeners("exit");
    drop("trace-1");
    drop("trace-2");
    drop("trace-3");
    drop("trace-4");

    const added = exitListenersAddedSince(before);
    expect(added).toHaveLength(1);
    added[0]!();
    added[0]!();
    expect(warn.mock.calls.map((call) => call[0])).toEqual([FIRST, pending(3)]);
  });

  it("names one counted drop in the singular", () => {
    const warn = captureWarnings();
    drop("trace-1");
    drop("trace-2");
    reportPendingDroppedTraces({ force: true });

    expect(warn.mock.calls[1]?.[0]).toBe(pending(1));
  });

  it("waits out the window before a flush reports the counted drops", () => {
    vi.useFakeTimers();
    const warn = captureWarnings();
    drop("trace-1");
    drop("trace-2");
    vi.advanceTimersByTime(DROPPED_TRACE_WARNING_WINDOW_MS - 1);
    reportPendingDroppedTraces({ force: false });
    expect(warn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    reportPendingDroppedTraces({ force: false });
    reportPendingDroppedTraces({ force: false });
    // The flush's warning opens a new window, as a drop's would.
    drop("trace-3");
    vi.advanceTimersByTime(DROPPED_TRACE_WARNING_WINDOW_MS);
    drop("trace-4");

    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      FIRST,
      pending(1),
      `@uselemma/tracing: dropped trace trace-4 ${CAUSE}. 1 more dropped since the last warning. ${NEXT}`,
    ]);
  });

  it("prints nothing for a flush or exit with no counted drops", () => {
    const warn = captureWarnings();
    reportPendingDroppedTraces({ force: true });
    drop("trace-1");
    reportPendingDroppedTraces({ force: true });

    expect(warn.mock.calls.map((call) => call[0])).toEqual([FIRST]);
  });

  it("registers no exit listener on a runtime without process", () => {
    const warn = captureWarnings();
    const before = process.listenerCount("exit");
    withoutProcessGlobal(() => {
      drop("trace-1");
      drop("trace-2");
    });

    expect(process.listenerCount("exit")).toBe(before);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("removes the exit listener on reset", () => {
    captureWarnings();
    const before = process.listeners("exit");
    drop("trace-1");
    drop("trace-2");
    expect(exitListenersAddedSince(before)).toHaveLength(1);

    resetDroppedTraceWarnings();

    expect(exitListenersAddedSince(before)).toHaveLength(0);
  });
});
