import { isDebugModeEnabled } from "./debug-mode";

/**
 * Window for repeat dropped-trace warnings. The first drop warns with its
 * trace ID; drops inside the window are counted, and the next drop after it
 * warns with that count. Keeps host-app logs readable and bounded during an
 * outage or a bad key, while the first drop stays visible.
 */
export const DROPPED_TRACE_WARNING_WINDOW_MS = 60_000;

const PREFIX = "@uselemma/tracing:";
const WINDOW_SECONDS = DROPPED_TRACE_WARNING_WINDOW_MS / 1_000;

// Process-wide, so several clients in one app share one budget of lines.
let lastWarnedAt: number | null = null;
let suppressed = 0;
/** Reports the counted drops at process exit; set by the first one. */
let exitListener: (() => void) | undefined;

/**
 * Warn about a trace that automatic delivery gave up on. `cause` completes
 * "dropped trace <id> …", for example "after 3 attempts: ingest returned 503".
 * Debug mode logs every drop, and its first line carries the drops still
 * counted from before it was turned on: it prints no window warning that
 * would report them.
 */
export function reportDroppedTrace(traceId: string, cause: string): void {
  const line = `${PREFIX} dropped trace ${traceId} ${cause}.`;
  if (isDebugModeEnabled()) {
    console.warn(`${line}${takeSuppressed()}`);
    return;
  }
  const now = Date.now();
  if (
    lastWarnedAt !== null &&
    now - lastWarnedAt < DROPPED_TRACE_WARNING_WINDOW_MS
  ) {
    suppressed += 1;
    reportCountedDropsAtExit();
    return;
  }
  console.warn(
    `${line}${takeSuppressed()} Drops in the next ${WINDOW_SECONDS}s are counted, not logged; set LEMMA_DEBUG=1 to log each one.`,
  );
  lastWarnedAt = now;
}

/**
 * Warn with the drops counted since the last warning, if there are any. A
 * flush waits out the window, as a drop would, and its warning opens a new
 * one. `force` warns at once, for a client shutting down and for process
 * exit, after which no later drop reports the count.
 *
 * @internal
 */
export function reportPendingDroppedTraces(options: { force: boolean }): void {
  if (suppressed === 0) return;
  const now = Date.now();
  if (
    !options.force &&
    lastWarnedAt !== null &&
    now - lastWarnedAt < DROPPED_TRACE_WARNING_WINDOW_MS
  ) {
    return;
  }
  const count = suppressed;
  suppressed = 0;
  lastWarnedAt = now;
  console.warn(
    `${PREFIX} ${count} more ${count === 1 ? "trace" : "traces"} dropped since the last warning; set LEMMA_DEBUG=1 to log each one.`,
  );
}

/** The count of drops not yet logged, as a sentence; resets the count. */
function takeSuppressed(): string {
  const since =
    suppressed > 0 ? ` ${suppressed} more dropped since the last warning.` : "";
  suppressed = 0;
  return since;
}

/**
 * A process that exits inside the window would lose its count, so the first
 * counted drop registers one exit listener. Workers and browsers have no
 * `process` to exit; their count waits for a later drop or flush.
 */
function reportCountedDropsAtExit(): void {
  if (exitListener) return;
  const host = nodeProcess();
  if (!host) return;
  exitListener = () => reportPendingDroppedTraces({ force: true });
  host.once("exit", exitListener);
}

/** `process`, where it is Node's event emitter. */
function nodeProcess(): NodeJS.Process | undefined {
  return typeof process !== "undefined" && typeof process.once === "function"
    ? process
    : undefined;
}

/**
 * Forget earlier drops and remove the exit listener; used by tests that
 * share one process.
 */
export function resetDroppedTraceWarnings(): void {
  lastWarnedAt = null;
  suppressed = 0;
  if (exitListener) nodeProcess()?.removeListener("exit", exitListener);
  exitListener = undefined;
}
