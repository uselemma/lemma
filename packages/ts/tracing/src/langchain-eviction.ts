/**
 * Open-trace TTL for the LangChain handler. A root whose end callback never
 * arrives (an abandoned stream, a cancelled run) would otherwise keep its
 * trace and runs in memory, unsent, for the life of the process.
 *
 * Staleness is idle time, not age: last activity is the latest of the trace's
 * open time, its latest child end, and the start of any run still in flight,
 * so a long agent loop that still emits callbacks is not evicted. Sweeps are
 * interval-gated so frequent start callbacks stay cheap.
 */

export const DEFAULT_OPEN_TRACE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_EVICTION_INTERVAL_MS = 5 * 60 * 1000;

type OpenTrace = { openedAt: Date; latestEnd?: Date; ended: boolean };
type RunActivity = { owningTraceId: string; startedAt: Date };

export class StaleTraceSweeper {
  private lastSweepAt: number | undefined;

  /** `ttlMs: null` disables eviction. */
  constructor(
    readonly ttlMs: number | null,
    private readonly intervalMs: number,
  ) {}

  /**
   * Open traces idle past the TTL. Empty when eviction is disabled or the
   * last sweep ran less than one interval ago.
   */
  takeStale<T extends OpenTrace>(
    traces: ReadonlyMap<string, T>,
    runs: Iterable<RunActivity>,
  ): Array<[string, T]> {
    if (this.ttlMs === null) return [];
    const now = Date.now();
    if (
      this.lastSweepAt !== undefined &&
      now - this.lastSweepAt < this.intervalMs
    ) {
      return [];
    }
    this.lastSweepAt = now;

    const latestRunStart = new Map<string, number>();
    for (const run of runs) {
      const startedAt = run.startedAt.getTime();
      const seen = latestRunStart.get(run.owningTraceId) ?? 0;
      if (startedAt > seen) latestRunStart.set(run.owningTraceId, startedAt);
    }
    const cutoff = now - this.ttlMs;
    return Array.from(traces).filter(([id, trace]) => {
      const lastActivity = Math.max(
        trace.openedAt.getTime(),
        trace.latestEnd?.getTime() ?? 0,
        latestRunStart.get(id) ?? 0,
      );
      return !trace.ended && lastActivity < cutoff;
    });
  }
}
