type TrackedRun = {
  owningTraceId: string;
  ownsTrace: boolean;
  /**
   * LLM ended with tool_calls: the run stays as an ended stub so later tools /
   * generations can nest under it. A stub is not running.
   */
  awaitingTools?: boolean;
};

/**
 * The LangChain handler's runs by LangChain run id, with the per-trace state
 * `flush()` needs: how many runs of each trace are still running, and which
 * owned LLM roots ended with tool_calls. Every change goes through this class,
 * so the counts can't drift from the runs.
 */
export class RunRegistry<R extends TrackedRun> {
  private readonly runs = new Map<string, R>();
  private readonly runningByTrace = new Map<string, number>();
  private readonly toolLoopOwners = new Set<string>();

  get(runId: string): R | undefined {
    return this.runs.get(runId);
  }

  values(): IterableIterator<R> {
    return this.runs.values();
  }

  set(runId: string, run: R): void {
    this.delete(runId);
    this.runs.set(runId, run);
    if (!run.awaitingTools) this.countRunning(run.owningTraceId, 1);
  }

  delete(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    this.runs.delete(runId);
    if (run.awaitingTools) {
      if (run.ownsTrace) this.toolLoopOwners.delete(run.owningTraceId);
    } else {
      this.countRunning(run.owningTraceId, -1);
    }
  }

  /** Keep an LLM run that ended with tool_calls as a stub that isn't running. */
  markAwaitingTools(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.awaitingTools) return;
    run.awaitingTools = true;
    this.countRunning(run.owningTraceId, -1);
    if (run.ownsTrace) this.toolLoopOwners.add(run.owningTraceId);
  }

  /** Trace ids of owned LLM roots awaiting tools with none of their runs still running. */
  idleToolLoopOwners(): string[] {
    return Array.from(this.toolLoopOwners).filter(
      (traceId) => !this.runningByTrace.has(traceId),
    );
  }

  forgetTrace(traceId: string): void {
    for (const [runId, run] of this.runs) {
      if (run.owningTraceId === traceId) this.runs.delete(runId);
    }
    this.runningByTrace.delete(traceId);
    this.toolLoopOwners.delete(traceId);
  }

  clear(): void {
    this.runs.clear();
    this.runningByTrace.clear();
    this.toolLoopOwners.clear();
  }

  private countRunning(traceId: string, delta: number): void {
    const running = (this.runningByTrace.get(traceId) ?? 0) + delta;
    if (running > 0) this.runningByTrace.set(traceId, running);
    else this.runningByTrace.delete(traceId);
  }
}
