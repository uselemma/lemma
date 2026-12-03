import {
  type Lemma,
  type SpanHandle,
  startBackgroundTrace,
  type TraceContext,
  type TraceEndOptions,
  type TraceHandle,
} from "./client";
import { describeError } from "./error-message";
import { normalizeMessages, type NormalizeMessagesOptions } from "./messages";
import { scheduleMacrotask } from "./schedule";
import { normalizeToolCallId } from "./tool-call-id";
import {
  addMs,
  eventIdentity,
  eventMetadata,
  eventOutput,
  eventTraceInput,
  eventUsage,
  finishReasonError,
  generationOutcome,
  errorName,
  type Identity,
  isCallerStop,
  isV7StepEnd,
  isV7StepStart,
  type MaybePromise,
  resolveDurationMs,
  resolveSystemForMessages,
  readIdentity,
  rootTraceInput,
  type RunEvent,
  type RunStartEvent,
  siblingSystem,
  subtractMs,
  type TerminalEvent,
  toolOutput,
  traceName,
  v6Input,
  v6NormalizedMessages,
  v6ToolOutput,
  type VercelAIModelCallEndEvent,
  type VercelAIModelCallStartEvent,
  type VercelAIStepEndEvent,
  type VercelAIStepStartEvent,
  type VercelAIToolExecutionEndEvent,
  type VercelAIToolExecutionStartEvent,
  type VercelAIV6FinishEvent,
  type VercelAIStartEvent,
  type VercelAIV6StepFinishEvent,
  type VercelAIV6StepStartEvent,
  type VercelAIV6ToolCallFinishEvent,
  type VercelAIIntegrationOptions,
  withIntegrationAttrs,
  withSystemMessage,
} from "./vercel-ai-events";

/**
 * Trace metadata key set to `true` on a run the caller stopped. A stopped run
 * keeps its status unset so it doesn't count as an agent failure. Namespaced
 * so an application's own `cancelled` metadata is never read as the marker.
 */
export const CANCELLED_METADATA_KEY = "lemma.cancelled";

type StoredModelCall = {
  event: VercelAIModelCallStartEvent;
  startedAt: Date;
  handle?: SpanHandle;
  stepNumber?: number;
};

type StoredV6Step = {
  event: VercelAIV6StepStartEvent | VercelAIStartEvent;
  startedAt: Date;
  handle?: SpanHandle;
};

type StoredV7Step = {
  event: VercelAIStepStartEvent;
  startedAt: Date;
  handle: SpanHandle;
  modelCallEnd?: VercelAIModelCallEndEvent;
  maxChildEndedAt?: Date;
};

type StoredToolExecution = {
  handle: SpanHandle;
  startedAt: Date;
  parentId?: string;
};

type EndableTrace = {
  end: (options: TraceEndOptions) => MaybePromise<void>;
};

/** How a run ended. */
type RunOutcome =
  | { kind: "completed"; event: TerminalEvent }
  | { kind: "failed"; error: unknown }
  | { kind: "cancelled"; reason: unknown };

type RunState =
  | { phase: "active" }
  | {
      phase: "ending";
      outcome: RunOutcome;
      ownedTrace: EndableTrace | undefined;
      timing: { endedAt: Date; durationMs?: number };
    }
  | { phase: "sent"; sending: Promise<void> };

/**
 * How the call's abort signal ends a run: a timeout fails it, any other
 * reason is the caller's stop.
 */
function signalOutcome(reason: unknown): RunOutcome {
  return errorName(reason) === "TimeoutError"
    ? { kind: "failed", error: reason }
    : { kind: "cancelled", reason };
}

/** The failure's error or the stop's reason, which fail() may repeat. */
function outcomeValue(outcome: RunOutcome): unknown {
  if (outcome.kind === "failed") return outcome.error;
  return outcome.kind === "cancelled" ? outcome.reason : undefined;
}

/**
 * Whether a later outcome replaces the one a run ended with while its
 * delivery is pending: a failure replaces a completion (the caller's own code
 * failed after the AI SDK finished) or an earlier failure, and a stop replaces
 * the failure AI SDK 7 streamText reported to onError before onAbort with the
 * same reason. Anything after a stop echoes it.
 */
function replaces(current: RunOutcome, next: RunOutcome): boolean {
  if (current.kind === "cancelled") return false;
  if (next.kind === "failed") return true;
  return (
    next.kind === "cancelled" &&
    current.kind === "failed" &&
    current.error === next.reason
  );
}

/** What a run needs from the integration that owns it. */
export type RunContext = {
  options: VercelAIIntegrationOptions;
  getLemma: () => Lemma | undefined;
  /** Registers a delivery so the integration's flush() awaits it. */
  trackPending: (delivery: Promise<void>) => void;
  /** Called once when delivery starts; the integration forgets the run. */
  release: () => void;
  /**
   * Called with every failure's error and stop's reason this run sees, so a
   * later fail() with the same value finds this run.
   */
  claim: (value: unknown) => void;
};

/** The trace handle passed in, when it is one this integration ends. */
export function endableTrace(
  options: VercelAIIntegrationOptions,
): (TraceContext & EndableTrace) | undefined {
  const trace = options.trace as (TraceContext & { end?: unknown }) | undefined;
  return trace && typeof trace.end === "function"
    ? (trace as TraceContext & EndableTrace)
    : undefined;
}

/**
 * One AI SDK operation (`generateText`, `streamText` or an agent call) and
 * the Lemma trace it becomes. A run is `active` until a terminal event, a
 * stop or a failure settles its outcome, `ending` until its trace is handed
 * to the client, then `sent`.
 */
export class VercelAIRun {
  private readonly startedAt = new Date();
  /** The operation's start event; its system prompt backs later steps. */
  private startEvent: StoredV6Step | undefined;
  /** AI SDK 7 model call in flight; one at a time per operation. */
  private openModelCall: StoredModelCall | undefined;
  private readonly v7Steps = new Map<number, StoredV7Step>();
  private readonly v6Steps = new Map<number, StoredV6Step>();
  private readonly generationSpanIdsByToolCallId = new Map<string, string>();
  private readonly generationHandlesById = new Map<string, SpanHandle>();
  private readonly generationStartedAtById = new Map<string, Date>();
  private readonly toolExecutions = new Map<string, StoredToolExecution>();
  private readonly failedToolCallIds = new Set<string>();
  private readonly toolNamesByCallId = new Map<string, string>();
  /** The generation a tool without a known parent nests under. */
  private latestGenerationId: string | undefined;
  private latestV7StepNumber: number | undefined;
  private latestSpanEndedAt: Date | undefined;
  private managedTrace: TraceHandle | undefined;
  private recordedV6Step = false;
  /** The managed trace's metadata object; the cancelled marker goes here. */
  private runMetadata: Record<string, unknown> | undefined;
  /** The latest finished step: a stopped run's partial output. */
  private lastStep: TerminalEvent | undefined;
  private signal: AbortSignal | undefined;
  private stopWatchingAbort: (() => void) | undefined;
  private state: RunState = { phase: "active" };
  /**
   * The integration's threadId and userId, replaced key by key by the latest
   * event that carries the call's own: only some events carry them.
   */
  private identity: Identity;

  constructor(private readonly ctx: RunContext) {
    this.identity = readIdentity([ctx.options.metadata], ctx.options);
  }

  get phase(): RunState["phase"] {
    return this.state.phase;
  }

  private get options() {
    return this.ctx.options;
  }

  private get messageNormalizerOptions(): NormalizeMessagesOptions {
    return {
      failedToolCallIds: this.failedToolCallIds,
      toolNamesByCallId: this.toolNamesByCallId,
    };
  }

  /** The caller's trace, or the one this run started. */
  private get rootTrace(): TraceContext | undefined {
    return this.options.trace ?? this.managedTrace;
  }

  /** `signal` is the call's, from withAbortSignal(); AI SDK 6 sends its own. */
  start(event: VercelAIStartEvent, signal?: AbortSignal) {
    this.watchAbort(event.abortSignal ?? signal);
    this.startEvent = { event, startedAt: new Date() };
    this.resolveTrace(event);
  }

  stepStart(event: VercelAIStepStartEvent | VercelAIV6StepStartEvent) {
    if (isV7StepStart(event)) {
      this.startV7Generation(event);
      return;
    }
    // A repeated start for the same step number adds nothing.
    if (this.v6Steps.has(event.stepNumber)) return;
    const stored = this.startV6Generation(event);
    if (stored) this.v6Steps.set(event.stepNumber, stored);
  }

  stepEnd(event: VercelAIStepEndEvent | VercelAIV6StepFinishEvent) {
    this.lastStep = event;
    if (isV7StepEnd(event)) {
      this.endV7Generation(event);
      return;
    }
    this.recordedV6Step = true;
    const stored = this.v6Steps.get(event.stepNumber);
    this.v6Steps.delete(event.stepNumber);
    this.recordV6Generation(event, stored);
  }

  modelCallStart(event: VercelAIModelCallStartEvent) {
    const trace = this.resolveTrace(event);
    if (!trace) return;
    // A step generation, or an earlier model call, already covers this call.
    if (this.latestGenerationId) {
      this.openModelCall = {
        event,
        startedAt: new Date(),
        stepNumber: this.latestV7StepNumber,
      };
      return;
    }

    const startedAt = new Date();
    const llmInputMessages = Array.isArray(event.messages)
      ? normalizeMessages(event.messages, this.messageNormalizerOptions)
      : undefined;
    const handle = trace.startGeneration({
      name: this.generationName({
        callId: event.callId,
        provider: event.provider,
        modelId: event.modelId,
        content: [],
        performance: {},
      }),
      metadata: this.options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.modelId,
      startedAt,
      provider: event.provider,
      llmInputMessages,
      tools: event.tools,
    });

    this.openModelCall = { event, startedAt, handle };
    this.latestGenerationId = handle.id;
    this.trackGeneration(handle, startedAt);
  }

  modelCallEnd(event: VercelAIModelCallEndEvent) {
    const stored = this.openModelCall;
    this.openModelCall = undefined;
    if (!stored?.handle) {
      const stepNumber = stored?.stepNumber ?? this.latestV7StepNumber;
      const activeStep =
        stepNumber !== undefined ? this.v7Steps.get(stepNumber) : undefined;
      if (activeStep) {
        activeStep.modelCallEnd = event;
        if (Array.isArray(event.content)) {
          for (const part of event.content) {
            if (!part || typeof part !== "object" || Array.isArray(part)) {
              continue;
            }
            const record = part as Record<string, unknown>;
            if (
              record.type !== "tool-call" &&
              record.type !== "tool_use" &&
              record.type !== "function_call"
            ) {
              continue;
            }
            const callId = normalizeToolCallId(
              record.toolCallId ?? record.tool_call_id ?? record.call_id ?? record.id,
            );
            if (callId) {
              this.generationSpanIdsByToolCallId.set(
                callId,
                activeStep.handle.id,
              );
              const name =
                typeof record.toolName === "string"
                  ? record.toolName
                  : typeof record.name === "string"
                    ? record.name
                    : undefined;
              if (name) this.toolNamesByCallId.set(callId, name);
            }
          }
        }
      }
      return;
    }

    const endedAt = new Date();
    const durationMs = resolveDurationMs(
      stored.startedAt,
      endedAt,
      event.performance.responseTimeMs,
    );
    const spanEndedAt = addMs(stored.startedAt, durationMs);
    this.noteSpanEndedAt(spanEndedAt);
    stored.handle.end({
      model: event.modelId,
      durationMs,
      endedAt: spanEndedAt,
      provider: event.provider,
      usage: eventUsage(event),
      ...generationOutcome(event, this.messageNormalizerOptions),
    });
  }

  toolStart(event: VercelAIToolExecutionStartEvent) {
    const trace = this.resolveTrace();
    if (!trace) return;

    const toolCallId = normalizeToolCallId(event.toolCall.toolCallId);
    if (toolCallId && event.toolCall.toolName) {
      this.toolNamesByCallId.set(toolCallId, event.toolCall.toolName);
    }

    const parentId = this.resolveToolParentId(toolCallId);
    const startedAt = new Date();
    const handle = trace.startTool({
      name: this.toolSpanName({
        ...event,
        toolExecutionMs: undefined,
        toolOutput: { type: "tool-result" },
      }),
      parentId,
      input: event.toolCall.input,
      metadata: this.options.metadata,
      attributes: withIntegrationAttrs(),
      startedAt,
      toolName: event.toolCall.toolName,
      toolCallId,
    });

    if (toolCallId) {
      this.toolExecutions.set(toolCallId, {
        handle,
        startedAt,
        parentId,
      });
    }
  }

  /** AI SDK 7 tool end. */
  toolEnd(event: VercelAIToolExecutionEndEvent) {
    this.endTool(event, {
      name: this.toolSpanName(event),
      reportedMs: event.toolExecutionMs,
      outcome: toolOutput(event),
    });
  }

  /** AI SDK 6 tool end. */
  v6ToolEnd(event: VercelAIV6ToolCallFinishEvent) {
    this.endTool(event, {
      name: this.toolSpanName(event),
      reportedMs: event.durationMs,
      outcome: v6ToolOutput(event),
    });
  }

  /** AI SDK 6 terminal event. */
  finish(event: VercelAIV6FinishEvent) {
    if (this.phase === "active" && !this.recordedV6Step) {
      // No step events: the start event is the only generation's input.
      this.recordV6Generation(event, this.startEvent);
    }
    this.end(event);
  }

  /** AI SDK terminal event; one that carries an error fails the run. */
  end(event: TerminalEvent) {
    this.settle(
      event.error != null
        ? { kind: "failed", error: event.error }
        : { kind: "completed", event },
    );
  }

  /** The call's abort signal fired. */
  abort(reason: unknown) {
    this.settle(signalOutcome(reason));
  }

  /** A thrown error: a failure, or a stop when it is the caller's abort. */
  stop(error: unknown) {
    this.settle(
      isCallerStop(error)
        ? { kind: "cancelled", reason: error }
        : { kind: "failed", error },
    );
  }

  /**
   * Stop an AI SDK 6 run whose signal was already aborted, which gets no
   * terminal event.
   */
  stopIfAborted() {
    if (this.phase === "active" && this.signal?.aborted) {
      this.abort(this.signal.reason);
    }
  }

  /** End an unfinished run for shutdown, closing its open spans. */
  close() {
    if (this.phase !== "active") return;
    this.closeOpenSpans({ endedAt: new Date() });
    this.end({});
  }

  /** Send the ended run's trace now; resolves at once for an active run. */
  deliver(): Promise<void> {
    const { state } = this;
    if (state.phase === "active") return Promise.resolve();
    if (state.phase === "sent") return state.sending;
    if (state.ownedTrace) {
      this.closeSpansFor(state.outcome, state.timing.endedAt);
    }
    this.ctx.release();
    const sending = Promise.resolve(state.ownedTrace?.end(state.timing));
    this.state = { phase: "sent", sending };
    return sending;
  }

  /**
   * Record how the run ended. The first outcome ends an active run and
   * schedules its delivery a macrotask later, so a caller's recordResult()
   * can still stamp usage on its generations; see replaces() for what may
   * follow while delivery is pending.
   */
  private settle(reported: RunOutcome) {
    const { state } = this;
    const next = state.phase === "active" ? this.bySignal(reported) : reported;
    // Claimed last, the reported value is the one a caller's catch repeats.
    this.ctx.claim(outcomeValue(next));
    this.ctx.claim(outcomeValue(reported));
    if (state.phase === "sent") return;
    if (state.phase === "ending") {
      if (!replaces(state.outcome, next)) return;
      const replaced = state.outcome;
      state.outcome = next;
      this.writeOutcome(next, replaced);
      return;
    }

    this.stopWatchingAbort?.();
    // A handle passed in is ended here; a callback-form context is ended by
    // its own lemma.trace() callback.
    const endable = endableTrace(this.options);
    const terminalEvent = next.kind === "completed" ? next.event : undefined;
    this.noteIdentity(terminalEvent);
    const ownedTrace: EndableTrace | undefined = this.options.trace
      ? endable
      : (this.managedTrace ?? this.startManagedTrace(terminalEvent));
    const now = new Date();
    const endedAt =
      this.latestSpanEndedAt && this.latestSpanEndedAt > now
        ? this.latestSpanEndedAt
        : now;
    // A trace this run ends closes its open spans at delivery, by the final
    // outcome; a callback-form context can be sent as soon as its callback
    // returns, so its spans close now.
    if (!ownedTrace) this.closeSpansFor(next, endedAt);
    if (this.rootTrace) this.applyIdentity(this.rootTrace);

    const durationMs = Math.max(
      0,
      endedAt.getTime() - this.startedAt.getTime(),
    );
    this.state = {
      phase: "ending",
      outcome: next,
      ownedTrace,
      // Explicit handles already own startedAt from construction; only pass
      // durationMs for managed traces started with this run's startedAt.
      timing: endable ? { endedAt } : { durationMs, endedAt },
    };
    this.writeOutcome(next);
    this.ctx.trackPending(
      new Promise<void>((resolve) => scheduleMacrotask(resolve)).then(() =>
        this.deliver(),
      ),
    );
  }

  /**
   * Write an outcome to the root. Written at once rather than at delivery: a
   * callback-form context is sent when its callback returns, and a failed
   * stream never throws there. Output is written only to a trace this run
   * ends.
   */
  private writeOutcome(outcome: RunOutcome, replaced?: RunOutcome) {
    const root = this.rootTrace;
    if (!root || this.state.phase !== "ending") return;
    const owned = this.state.ownedTrace !== undefined;
    switch (outcome.kind) {
      case "completed": {
        const { event } = outcome;
        const failure = finishReasonError(event);
        if (failure) {
          root.fail(failure);
          return;
        }
        const output = eventOutput(event);
        if (owned && output !== undefined) root.output(output);
        return;
      }
      case "failed":
        root.fail(describeError(outcome.error));
        root.output(undefined);
        return;
      case "cancelled":
        if (replaced?.kind === "failed") root.fail(undefined);
        if (owned) root.output(eventOutput(this.lastStep ?? {}));
        if (this.runMetadata) this.runMetadata[CANCELLED_METADATA_KEY] = true;
        return;
    }
  }

  recordResult(result: unknown): number {
    return this.rootTrace?.applyGenerationUsage(result) ?? 0;
  }

  /**
   * AI SDK 6 sends no abort callback, and AI SDK 7 never passes the signal to
   * telemetry, so the run listens to it.
   */
  private watchAbort(signal: AbortSignal | undefined) {
    if (!signal) return;
    this.signal = signal;
    if (signal.aborted) {
      // The AI SDK still sends this run's start events; stop it once they are
      // in. AI SDK 6 then sends no terminal event, and a failure AI SDK 7
      // reports first is resolved by bySignal().
      let live = true;
      scheduleMacrotask(() => {
        if (live) this.abort(signal.reason);
      });
      this.stopWatchingAbort = () => {
        live = false;
      };
      return;
    }
    const onAbort = () => this.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    this.stopWatchingAbort = () => signal.removeEventListener("abort", onAbort);
  }

  /**
   * A failure reported once the call's signal has aborted is the signal's
   * outcome, whatever value its reason is: AI SDK 7 rethrows the reason, and
   * reports it before the scheduled stop of a signal aborted at start.
   */
  private bySignal(reported: RunOutcome): RunOutcome {
    return reported.kind === "failed" && this.signal?.aborted
      ? signalOutcome(this.signal.reason)
      : reported;
  }

  /**
   * A stop or failure ends the spans still open, at the time the run ended
   * rather than when it is delivered; a completion leaves them.
   */
  private closeSpansFor(outcome: RunOutcome, endedAt: Date) {
    if (outcome.kind === "completed") return;
    const error =
      outcome.kind === "failed" ? describeError(outcome.error) : undefined;
    this.closeOpenSpans({ error, endedAt });
  }

  /** End spans still open when a run stops early, so none is sent open. */
  private closeOpenSpans({
    error,
    endedAt,
  }: {
    error?: string;
    endedAt: Date;
  }) {
    const generations = [
      ...[...this.v7Steps.values()].map((step) => step.handle),
      ...[...this.v6Steps.values()].map((step) => step.handle),
      this.openModelCall?.handle,
    ];
    for (const handle of generations) handle?.end({ error, endedAt });
    for (const tool of this.toolExecutions.values()) {
      tool.handle.end({ endedAt });
    }
  }

  private noteSpanEndedAt(endedAt: Date) {
    if (!this.latestSpanEndedAt || endedAt > this.latestSpanEndedAt) {
      this.latestSpanEndedAt = endedAt;
    }
  }

  private trackGeneration(handle: SpanHandle, startedAt?: Date) {
    this.generationHandlesById.set(handle.id, handle);
    if (startedAt) this.generationStartedAtById.set(handle.id, startedAt);
  }

  private coverParent(parentId: string | undefined, endedAt: Date) {
    this.noteSpanEndedAt(endedAt);
    if (!parentId) return;
    this.generationHandlesById.get(parentId)?.ensureEndedAt(endedAt);
    for (const step of this.v7Steps.values()) {
      if (step.handle.id === parentId) {
        if (!step.maxChildEndedAt || endedAt > step.maxChildEndedAt) {
          step.maxChildEndedAt = endedAt;
        }
        break;
      }
    }
  }

  private noteIdentity(event: RunEvent | undefined) {
    const own = eventIdentity(event, this.options);
    this.identity = {
      threadId: own.threadId ?? this.identity.threadId,
      userId: own.userId ?? this.identity.userId,
    };
  }

  private applyIdentity(trace: TraceContext) {
    const { threadId, userId } = this.identity;
    if (threadId) trace.threadId(threadId);
    if (userId) trace.userId(userId);
  }

  private generationName(
    event:
      | VercelAIModelCallEndEvent
      | VercelAIV6StepFinishEvent
      | VercelAIV6FinishEvent,
  ) {
    return typeof this.options.generationName === "function"
      ? this.options.generationName(event)
      : (this.options.generationName ?? "vercel-ai-generation");
  }

  private toolSpanName(
    event: VercelAIToolExecutionEndEvent | VercelAIV6ToolCallFinishEvent,
  ) {
    return typeof this.options.toolName === "function"
      ? this.options.toolName(event)
      : (this.options.toolName ?? event.toolCall.toolName);
  }

  /** Start the run's managed trace; undefined when there is no client. */
  private startManagedTrace(event: RunEvent | undefined, input?: unknown) {
    const metadata = eventMetadata(event);
    this.runMetadata = { ...this.options.metadata, ...(metadata ?? {}) };
    const lemma = this.ctx.getLemma();
    this.managedTrace = lemma
      ? startBackgroundTrace(lemma, {
          name: traceName(this.options.agentName, event),
          input,
          metadata: this.runMetadata,
          threadId: this.identity.threadId,
          userId: this.identity.userId,
          startedAt: this.startedAt,
        })
      : undefined;
    return this.managedTrace;
  }

  private resolveTrace(event?: RunStartEvent): TraceContext | undefined {
    // Trailing AI SDK callbacks can arrive once the run has ended; they
    // attach to its trace.
    if (this.phase !== "active") return this.rootTrace;

    this.noteIdentity(event);
    if (this.options.trace) {
      this.applyIdentity(this.options.trace);
      return this.options.trace;
    }
    if (!this.managedTrace) {
      return this.startManagedTrace(
        event,
        rootTraceInput(eventTraceInput(event)),
      );
    }
    this.applyIdentity(this.managedTrace);
    const rawInput = eventTraceInput(event);
    if (rawInput !== undefined) {
      // Keep root input as the latest known current-turn value.
      this.managedTrace.input(rootTraceInput(rawInput));
    }
    return this.managedTrace;
  }

  private fallbackSystem() {
    return siblingSystem(this.startEvent?.event);
  }

  private recordV6Generation(
    event: VercelAIV6StepFinishEvent | VercelAIV6FinishEvent,
    stored: StoredV6Step | undefined,
  ) {
    const trace = this.resolveTrace(stored?.event);
    if (!trace) return;

    const startedAt = stored?.startedAt ?? new Date();
    const endedAt = new Date();
    const fallbackSystem = this.fallbackSystem();
    const rawMessages = stored?.event
      ? v6NormalizedMessages(stored.event, fallbackSystem)
      : undefined;
    const llmInputMessages = rawMessages
      ? normalizeMessages(rawMessages, this.messageNormalizerOptions)
      : undefined;
    const fallbackInput =
      !llmInputMessages && stored?.event
        ? v6Input(stored.event, fallbackSystem)
        : undefined;
    const generation = {
      name: this.generationName(event),
      ...(fallbackInput !== undefined ? { input: fallbackInput } : {}),
      metadata: this.options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.model.modelId,
      startedAt,
      endedAt,
      durationMs: resolveDurationMs(startedAt, endedAt, undefined),
      provider: event.model.provider,
      ...(llmInputMessages ? { llmInputMessages } : {}),
      tools: stored?.event.tools,
      usage: eventUsage(event),
      ...generationOutcome(event, this.messageNormalizerOptions),
    };

    if (stored?.handle) {
      this.noteSpanEndedAt(endedAt);
      stored.handle.end(generation);
      this.latestGenerationId = stored.handle.id;
      this.trackGeneration(stored.handle, startedAt);
      return;
    }

    const id = crypto.randomUUID();
    this.noteSpanEndedAt(endedAt);
    trace.recordGeneration({ id, ...generation });
    this.latestGenerationId = id;
    this.generationStartedAtById.set(id, startedAt);
  }

  private startV7Generation(event: VercelAIStepStartEvent) {
    const trace = this.resolveTrace(event);
    if (!trace) return;

    const startedAt = new Date();
    const rawMessages = withSystemMessage(
      resolveSystemForMessages(event, event.messages, this.fallbackSystem()),
      event.messages,
    );
    const llmInputMessages = rawMessages
      ? normalizeMessages(rawMessages, this.messageNormalizerOptions)
      : undefined;
    const handle = trace.startGeneration({
      name: this.generationName({
        callId: event.callId,
        provider: event.provider,
        modelId: event.modelId,
        content: [],
        performance: {},
      }),
      metadata: this.options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.modelId,
      startedAt,
      provider: event.provider,
      ...(llmInputMessages ? { llmInputMessages } : {}),
      tools: event.tools,
    });

    this.v7Steps.set(event.stepNumber, { event, startedAt, handle });
    this.latestV7StepNumber = event.stepNumber;
    this.latestGenerationId = handle.id;
    this.trackGeneration(handle, startedAt);
  }

  private startV6Generation(
    event: VercelAIV6StepStartEvent,
  ): StoredV6Step | undefined {
    const trace = this.resolveTrace(event);
    if (!trace) return undefined;
    const startedAt = new Date();
    const fallbackSystem = this.fallbackSystem();
    const rawMessages = v6NormalizedMessages(event, fallbackSystem);
    const llmInputMessages = rawMessages
      ? normalizeMessages(rawMessages, this.messageNormalizerOptions)
      : undefined;
    const fallbackInput = !llmInputMessages
      ? v6Input(event, fallbackSystem)
      : undefined;
    const handle = trace.startGeneration({
      name: this.generationName({
        stepNumber: event.stepNumber,
        model: event.model,
      }),
      ...(fallbackInput !== undefined ? { input: fallbackInput } : {}),
      metadata: this.options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.model.modelId,
      startedAt,
      provider: event.model.provider,
      ...(llmInputMessages ? { llmInputMessages } : {}),
      tools: event.tools,
    });

    this.latestGenerationId = handle.id;
    this.trackGeneration(handle, startedAt);
    return { event, startedAt, handle };
  }

  private endV7Generation(event: VercelAIStepEndEvent) {
    const stored = this.v7Steps.get(event.stepNumber);
    this.v7Steps.delete(event.stepNumber);
    if (this.latestV7StepNumber === event.stepNumber) {
      this.latestV7StepNumber = undefined;
    }
    // The second delivery of a step (onStepEnd, then onStepFinish) ends here.
    if (!stored) return;

    const modelCallEnd = stored.modelCallEnd;
    const endedAt = new Date();
    const rawDurationMs = resolveDurationMs(
      stored.startedAt,
      endedAt,
      event.performance?.stepTimeMs ??
        event.performance?.responseTimeMs ??
        modelCallEnd?.performance?.responseTimeMs,
    );
    const rawEndedAt = addMs(stored.startedAt, rawDurationMs);
    const effectiveEndedAt =
      stored.maxChildEndedAt && stored.maxChildEndedAt > rawEndedAt
        ? stored.maxChildEndedAt
        : rawEndedAt;
    const durationMs = Math.max(
      rawDurationMs,
      effectiveEndedAt.getTime() - stored.startedAt.getTime(),
    );
    this.noteSpanEndedAt(effectiveEndedAt);

    for (const toolCall of event.toolCalls ?? []) {
      const normalizedCallId = normalizeToolCallId(toolCall.toolCallId);
      if (normalizedCallId) {
        this.generationSpanIdsByToolCallId.set(
          normalizedCallId,
          stored.handle.id,
        );
        if (toolCall.toolName) {
          this.toolNamesByCallId.set(normalizedCallId, toolCall.toolName);
        }
      }
    }

    const mergedPerformance =
      modelCallEnd?.performance || event.performance
        ? {
            ...(modelCallEnd?.performance ?? {}),
            ...(event.performance ?? {}),
          }
        : undefined;
    const mergedOutcomeEvent = {
      ...event,
      content:
        Array.isArray(event.content) && event.content.length > 0
          ? event.content
          : modelCallEnd?.content,
      finishReason: event.finishReason ?? modelCallEnd?.finishReason,
      performance: mergedPerformance,
      timeToFirstTokenMs:
        event.timeToFirstTokenMs ?? modelCallEnd?.timeToFirstTokenMs,
      msToFirstChunk: event.msToFirstChunk ?? modelCallEnd?.msToFirstChunk,
    };

    stored.handle.end({
      model: event.model.modelId || modelCallEnd?.modelId,
      durationMs,
      endedAt: effectiveEndedAt,
      provider: event.model.provider || modelCallEnd?.provider,
      usage:
        eventUsage(event) ?? (modelCallEnd ? eventUsage(modelCallEnd) : undefined),
      ...generationOutcome(mergedOutcomeEvent, this.messageNormalizerOptions),
    });
  }

  private resolveToolParentId(toolCallId?: string) {
    return (
      (toolCallId && this.generationSpanIdsByToolCallId.get(toolCallId)) ||
      this.latestGenerationId
    );
  }

  private endTool(
    event: {
      toolCall: { toolCallId?: string; toolName: string; input?: unknown };
    },
    {
      name,
      reportedMs,
      outcome,
    }: {
      name: string;
      reportedMs: number | undefined;
      outcome: { output?: unknown } | { error: unknown; status: "ERROR" };
    },
  ) {
    const trace = this.resolveTrace();
    if (!trace) return;

    const toolCallId = normalizeToolCallId(event.toolCall.toolCallId);
    const { toolName } = event.toolCall;
    if (toolCallId) {
      if (toolName) this.toolNamesByCallId.set(toolCallId, toolName);
      if ("error" in outcome) {
        this.failedToolCallIds.add(toolCallId);
      }
    }
    const storedTool = toolCallId
      ? this.toolExecutions.get(toolCallId)
      : undefined;
    if (toolCallId) this.toolExecutions.delete(toolCallId);

    if (storedTool) {
      const endedAt = addMs(storedTool.startedAt, reportedMs);
      const durationMs = resolveDurationMs(
        storedTool.startedAt,
        endedAt,
        reportedMs,
      );
      const toolEndedAt = addMs(storedTool.startedAt, durationMs);
      storedTool.handle.end({
        durationMs,
        endedAt: toolEndedAt,
        toolName,
        toolCallId,
        ...outcome,
      });
      this.coverParent(storedTool.parentId, toolEndedAt);
      return;
    }

    const endedAt = new Date();
    const durationMs = resolveDurationMs(
      subtractMs(endedAt, reportedMs),
      endedAt,
      reportedMs,
    );
    const parentId = this.resolveToolParentId(toolCallId);
    const minStartedAt =
      (parentId ? this.generationStartedAtById.get(parentId) : undefined) ??
      this.startedAt;
    const rawStartedAt = subtractMs(endedAt, durationMs);
    const toolStartedAt =
      rawStartedAt < minStartedAt ? minStartedAt : rawStartedAt;
    const toolEndedAt =
      rawStartedAt < minStartedAt ? addMs(toolStartedAt, durationMs) : endedAt;
    trace.recordTool({
      name,
      parentId,
      toolName,
      toolCallId,
      input: event.toolCall.input,
      metadata: this.options.metadata,
      attributes: withIntegrationAttrs(),
      durationMs,
      startedAt: toolStartedAt,
      endedAt: toolEndedAt,
      ...outcome,
    });
    this.coverParent(parentId, toolEndedAt);
  }
}
