/**
 * Open-trace TTL for the LangChain handler. A root whose end callback never
 * arrives (an abandoned stream, a cancelled run) would otherwise keep its
 * trace and runs in memory, unsent, for the life of the process.
 *
 * Staleness is idle time, not age: last activity is the latest of the
 * trace's open time, its latest run end and the start of any run it still
 * tracks (Python's `last_activity_at`), so a long agent loop that still emits
 * callbacks is not evicted. Tracked runs include ended LLM stubs kept for
 * tool calls; their start precedes their recorded end, so they never make a
 * trace look more recent. Sweeps are interval-gated so frequent start
 * callbacks stay cheap.
 */

const DEFAULT_OPEN_TRACE_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_EVICTION_INTERVAL_MS = 5 * 60 * 1000;

type IdleTrace = { ended: boolean; openedAt: Date; latestEnd?: Date };
type TrackedRun = { owningTraceId: string; startedAt: Date };

export type IdleTraceOptions = {
  /**
   * Send and drop an open trace that stays idle this long (no run starts or
   * ends), such as an abandoned stream. Default: 2 hours. `null` disables.
   */
  openTraceTtlMs?: number | null;
  /** Minimum time between idle-trace sweeps, which run from start callbacks. Default: 5 minutes. */
  evictionIntervalMs?: number;
};

export class IdleTraceSweeper {
  private readonly ttlMs: number | null;
  private readonly intervalMs: number;
  private lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor({
    openTraceTtlMs = DEFAULT_OPEN_TRACE_TTL_MS,
    evictionIntervalMs = DEFAULT_EVICTION_INTERVAL_MS,
  }: IdleTraceOptions) {
    this.ttlMs = openTraceTtlMs;
    this.intervalMs = evictionIntervalMs;
  }

  /**
   * Pass each open trace idle past the TTL to `evict`, with one warning that
   * lists their root run IDs. Runs at most once per interval.
   */
  sweep<T extends IdleTrace>(
    traces: ReadonlyMap<string, T>,
    runs: Iterable<TrackedRun>,
    evict: (rootRunId: string, trace: T) => void,
  ): void {
    if (this.ttlMs === null) return;
    const now = Date.now();
    if (now - this.lastSweepAt < this.intervalMs) return;
    this.lastSweepAt = now;

    const latestRunStart = new Map<string, number>();
    for (const run of runs) {
      const startedAt = run.startedAt.getTime();
      const seen = latestRunStart.get(run.owningTraceId) ?? 0;
      if (startedAt > seen) latestRunStart.set(run.owningTraceId, startedAt);
    }
    const cutoff = now - this.ttlMs;
    const stale = Array.from(traces).filter(([id, trace]) => {
      const lastActivity = Math.max(
        trace.openedAt.getTime(),
        trace.latestEnd?.getTime() ?? 0,
        latestRunStart.get(id) ?? 0,
      );
      return !trace.ended && lastActivity < cutoff;
    });
    if (stale.length === 0) return;
    console.warn(
      `@uselemma/tracing: evicting ${stale.length} stale LangChain trace(s) that never received an end event (openTraceTtlMs=${this.ttlMs}); root run IDs: ${stale.map(([id]) => id).join(", ")}`,
    );
    for (const [rootRunId, trace] of stale) evict(rootRunId, trace);
  }
}
