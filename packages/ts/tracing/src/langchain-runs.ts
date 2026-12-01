type TrackedRun = {
  readonly owningTraceId: string;
  readonly ownsTrace: boolean;
};

/**
 * The LangChain handler's runs by LangChain run id, with the state `flush()`
 * needs: which runs are ended stubs, and how many runs of each trace are still
 * running. Every change goes through this class, so the count can't drift
 * from the runs.
 */
export class RunRegistry<R extends TrackedRun> {
  private readonly runs = new Map<string, R>();
  /**
   * LLM runs that ended with tool_calls, kept so later runs can nest under
   * them. A stub is not running.
   */
  private readonly stubs = new Set<string>();
  private readonly runningByTrace = new Map<string, number>();

  get(runId: string): R | undefined {
    return this.runs.get(runId);
  }

  values(): IterableIterator<R> {
    return this.runs.values();
  }

  set(runId: string, run: R): void {
    this.delete(runId);
    this.runs.set(runId, run);
    this.countRunning(run.owningTraceId, 1);
  }

  delete(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    this.runs.delete(runId);
    if (!this.stubs.delete(runId)) this.countRunning(run.owningTraceId, -1);
  }

  /** Keep an LLM run that ended with tool_calls as a stub that isn't running. */
  markAwaitingTools(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || this.stubs.has(runId)) return;
    this.stubs.add(runId);
    this.countRunning(run.owningTraceId, -1);
  }

  /**
   * The trace's owned LLM root when it ended with tool_calls. An owner's run
   * id is its trace id.
   */
  toolLoopOwner(traceId: string): R | undefined {
    const run = this.runs.get(traceId);
    return run?.ownsTrace && this.stubs.has(traceId) ? run : undefined;
  }

  isRunning(traceId: string): boolean {
    return this.runningByTrace.has(traceId);
  }

  forgetTrace(traceId: string): void {
    for (const [runId, run] of this.runs) {
      if (run.owningTraceId !== traceId) continue;
      this.runs.delete(runId);
      this.stubs.delete(runId);
    }
    this.runningByTrace.delete(traceId);
  }

  clear(): void {
    this.runs.clear();
    this.stubs.clear();
    this.runningByTrace.clear();
  }

  private countRunning(traceId: string, delta: number): void {
    const running = (this.runningByTrace.get(traceId) ?? 0) + delta;
    if (running > 0) this.runningByTrace.set(traceId, running);
    else this.runningByTrace.delete(traceId);
  }
}
