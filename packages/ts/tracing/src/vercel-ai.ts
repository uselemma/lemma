import { reportPendingDroppedTraces } from "./dropped-traces";
import { integrationClientGetter } from "./integration-client";
import {
  isCallerStop,
  type MaybePromise,
  reportedError,
  runKey,
  UNKEYED_RUN,
  type VercelAIEndEvent,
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
} from "./vercel-ai-events";
import { endableTrace, VercelAIRun } from "./vercel-ai-run";

export type { VercelAIIntegrationOptions } from "./vercel-ai-events";
export { CANCELLED_METADATA_KEY } from "./vercel-ai-run";

const CONCURRENT_V6_WARNING =
  "@uselemma/tracing: vercelAI() received an AI SDK 6 run while another was in flight. AI SDK 6 sends no call ID, so the two runs' spans get mixed into one trace and some are dropped. Create one vercelAI() per concurrent AI SDK 6 call, or use AI SDK 7.";

type VercelAITelemetryHandlers = {
  onLanguageModelCallStart?: (
    event: VercelAIModelCallStartEvent,
  ) => MaybePromise<void>;
  onLanguageModelCallEnd?: (
    event: VercelAIModelCallEndEvent,
  ) => MaybePromise<void>;
  onToolExecutionStart?: (
    event: VercelAIToolExecutionStartEvent,
  ) => MaybePromise<void>;
  onToolCallStart?: (
    event: VercelAIToolExecutionStartEvent,
  ) => MaybePromise<void>;
  onToolExecutionEnd?: (
    event: VercelAIToolExecutionEndEvent,
  ) => MaybePromise<void>;
  onStart?: (event: VercelAIStartEvent) => MaybePromise<void>;
  onStepStart?: (
    event: VercelAIStepStartEvent | VercelAIV6StepStartEvent,
  ) => MaybePromise<void>;
  onStepEnd?: (
    event: VercelAIStepEndEvent | VercelAIV6StepFinishEvent,
  ) => MaybePromise<void>;
  onStepFinish?: (
    event: VercelAIStepEndEvent | VercelAIV6StepFinishEvent,
  ) => MaybePromise<void>;
  onFinish?: (event: VercelAIV6FinishEvent) => MaybePromise<void>;
  onEnd?: (event: VercelAIEndEvent) => MaybePromise<void>;
  onToolCallFinish?: (
    event: VercelAIV6ToolCallFinishEvent,
  ) => MaybePromise<void>;
  onAbort?: (event: {
    callId?: string;
    reason?: unknown;
  }) => MaybePromise<void>;
  onError?: (event: unknown) => MaybePromise<void>;
  fail: (error: unknown) => Promise<void>;
  recordResult: (result: unknown) => number;
  flush: () => Promise<void>;
  shutdown: () => Promise<void>;
  withAbortSignal: (
    signal: AbortSignal,
  ) => Pick<VercelAITelemetryHandlers, EventCallback>;
};

/** The AI SDK telemetry callbacks. */
type EventCallback = Extract<keyof VercelAITelemetryHandlers, `on${string}`>;

/** The callbacks a call's events reach after its onStart. */
const CALL_EVENT_CALLBACKS = {
  onStepStart: true,
  onStepEnd: true,
  onStepFinish: true,
  onLanguageModelCallStart: true,
  onLanguageModelCallEnd: true,
  onToolExecutionStart: true,
  onToolCallStart: true,
  onToolExecutionEnd: true,
  onToolCallFinish: true,
  onFinish: true,
  onEnd: true,
  onAbort: true,
  onError: true,
} satisfies Record<Exclude<EventCallback, "onStart">, true>;

/**
 * Public telemetry shape. Event callbacks accept `object` so the integration
 * is assignable to AI SDK `Telemetry` without an `ai` package dependency.
 */
export type VercelAITelemetryIntegration = {
  onLanguageModelCallStart?: (event: object) => MaybePromise<void>;
  onLanguageModelCallEnd?: (event: object) => MaybePromise<void>;
  onToolExecutionStart?: (event: object) => MaybePromise<void>;
  onToolCallStart?: (event: object) => MaybePromise<void>;
  onToolExecutionEnd?: (event: object) => MaybePromise<void>;
  onStart?: (event: object) => MaybePromise<void>;
  onStepStart?: (event: object) => MaybePromise<void>;
  onStepEnd?: (event: object) => MaybePromise<void>;
  onStepFinish?: (event: object) => MaybePromise<void>;
  onFinish?: (event: object) => MaybePromise<void>;
  onEnd?: (event: object) => MaybePromise<void>;
  onToolCallFinish?: (event: object) => MaybePromise<void>;
  /**
   * AI SDK 7: the call's abort signal fired. A caller's stop is sent as
   * cancelled; a timeout as failed.
   */
  onAbort?: (event: object) => MaybePromise<void>;
  /**
   * AI SDK 7: setup or provider failure; the run is sent as failed, or as
   * cancelled for an `AbortError` or `ResponseAborted`, or once the signal
   * passed to `withAbortSignal()` has aborted.
   */
  onError?: (event: unknown) => MaybePromise<void>;
  /**
   * Mark the run that threw as failed and end its trace; an `AbortError` or
   * `ResponseAborted` marks it cancelled instead. AI SDK 7 reports both to
   * the integration itself. The run is the one an AI SDK 7 error was
   * reported for, else the AI SDK 6 run, else the integration's run if it has
   * only ever opened one; otherwise the error is sent as its own failed
   * trace. A stop no run reported ends nothing, unless the integration was
   * given a `trace` handle, which it ends.
   */
  fail: (error: unknown) => Promise<void>;
  /**
   * Optional. Copy token usage from a `generateText` / `streamText` result
   * onto generation spans whose telemetry event omitted it.
   */
  recordResult: (result: unknown) => number;
  /** Send the integration's completed traces and await ingest delivery. */
  flush: () => Promise<void>;
  /** End runs still in flight, then flush; for short-lived runtimes. */
  shutdown: () => Promise<void>;
  /**
   * This integration's callbacks for calls made with `signal` as their
   * `abortSignal`. Pass them in `telemetry.integrations` instead of the
   * integration itself; `fail()`, `flush()` and `shutdown()` stay on the
   * integration. When `signal` aborts, the call's run is sent as cancelled,
   * or as failed for a `TimeoutError` reason. AI SDK 7 doesn't pass the
   * signal to telemetry, so without this a `generateText` stopped with a
   * custom reason is sent as failed, and a stream whose body fails after
   * such a stop stays open until `shutdown()`. Create it per request or per
   * call, not once per process: it keeps the runs it opened.
   */
  withAbortSignal: (signal: AbortSignal) => VercelAICallTelemetry;
};

/** Telemetry callbacks for one call's abort signal; see withAbortSignal(). */
export type VercelAICallTelemetry = Pick<
  VercelAITelemetryIntegration,
  Extract<keyof VercelAITelemetryIntegration, `on${string}`>
>;

/** The call ID a `generateText` result's steps carry on AI SDK 7. */
function resultCallId(result: unknown): string | undefined {
  const steps =
    typeof result === "object" && result !== null
      ? (result as { steps?: unknown }).steps
      : undefined;
  return Array.isArray(steps) ? runKey(steps[0]) : undefined;
}

export function vercelAI(
  options: VercelAIIntegrationOptions = {},
): VercelAITelemetryIntegration {
  const getLemma = integrationClientGetter("vercelAI()", options);
  const pending = new Set<Promise<void>>();
  // Runs in flight by AI SDK 7 callId; AI SDK 6 runs share UNKEYED_RUN.
  const runs = new Map<string | undefined, VercelAIRun>();
  let runsOpened = 0;
  // The run each failure's error or stop's reason belongs to, so a fail()
  // that repeats it (from a catch block, even after the run was sent) is
  // never attributed to another run. A string reason can't key a WeakMap,
  // so the latest one is kept on its own.
  const claims = new WeakMap<object, VercelAIRun>();
  let lastPrimitiveClaim: { value: unknown; run: VercelAIRun } | undefined;
  let warnedConcurrentV6 = false;

  function trackPending(delivery: Promise<void>) {
    pending.add(delivery);
    void delivery.finally(() => pending.delete(delivery));
  }

  function newRun(key: string | undefined) {
    runsOpened += 1;
    const run: VercelAIRun = new VercelAIRun({
      options,
      getLemma,
      trackPending,
      release: () => {
        if (runs.get(key) === run) runs.delete(key);
      },
      claim: (value) => {
        if (typeof value === "object" && value !== null) {
          claims.set(value, run);
        } else if (value !== undefined) {
          lastPrimitiveClaim = { value, run };
        }
      },
    });
    runs.set(key, run);
    return run;
  }

  /** The event's run, opened when this is the run's first event. */
  function openRun(event: unknown) {
    const key = runKey(event);
    return runs.get(key) ?? newRun(key);
  }

  function existingRun(event: unknown) {
    return runs.get(runKey(event));
  }

  /** A terminal event with no run still ends a trace handle passed in. */
  function terminalRun(event: unknown) {
    return (
      existingRun(event) ??
      (endableTrace(options) ? newRun(runKey(event)) : undefined)
    );
  }

  /**
   * The run of an integration that has only ever opened one: the
   * per-request pattern, where a caller-side call can belong to no other run.
   * After a second run, even one that started after the first was sent, a
   * call without a call ID may come from another request.
   */
  function onlyRunEver() {
    return runsOpened === 1 ? runs.values().next().value : undefined;
  }

  function claimant(value: unknown) {
    if (typeof value === "object" && value !== null) return claims.get(value);
    const primitive = lastPrimitiveClaim;
    return primitive && primitive.value === value ? primitive.run : undefined;
  }

  /** The run an operation's start event opens; none for an overlapping v6 run. */
  function startRun(event: VercelAIStartEvent, signal?: AbortSignal) {
    const key = runKey(event);
    const current = runs.get(key);
    current?.stopIfAborted();
    if (current?.phase === "active") {
      // AI SDK 6 runs share a key, and nothing tells them apart. An AI SDK 7
      // call ID repeats only when the integration is passed twice for a call.
      if (key === UNKEYED_RUN && !warnedConcurrentV6) {
        console.warn(CONCURRENT_V6_WARNING);
        warnedConcurrentV6 = true;
      }
      return undefined;
    }
    // A run still waiting for its delivery macrotask is complete; send it
    // now so it can't merge with this one.
    void current?.deliver();
    const run = newRun(key);
    run.start(event, signal);
    return run;
  }

  const integration: VercelAITelemetryHandlers = {
    onStart(event) {
      startRun(event);
    },

    onStepStart(event) {
      openRun(event).stepStart(event);
    },

    // AI SDK 7 sends each step end to onStepEnd and to the deprecated
    // onStepFinish; the first ends the step's open generation and the second
    // finds nothing left to end.
    onStepEnd(event) {
      existingRun(event)?.stepEnd(event);
    },

    onStepFinish(event) {
      existingRun(event)?.stepEnd(event);
    },

    onLanguageModelCallStart(event) {
      openRun(event).modelCallStart(event);
    },

    onLanguageModelCallEnd(event) {
      existingRun(event)?.modelCallEnd(event);
    },

    // A tool event with no run in flight trails a run already sent.
    onToolExecutionStart(event) {
      existingRun(event)?.toolStart(event);
    },

    onToolCallStart(event) {
      existingRun(event)?.toolStart(event);
    },

    onToolExecutionEnd(event) {
      existingRun(event)?.toolEnd(event);
    },

    onToolCallFinish(event) {
      existingRun(event)?.v6ToolEnd(event);
    },

    onFinish(event) {
      terminalRun(event)?.finish(event);
    },

    onEnd(event) {
      terminalRun(event)?.end(event);
    },

    // Neither handler awaits delivery: the AI SDK awaits them before it
    // closes the stream or rethrows to the caller.
    onAbort(event) {
      terminalRun(event)?.abort(event.reason);
    },

    onError(event) {
      openRun(event).stop(reportedError(event));
    },

    async fail(error) {
      // An error no run claims is sent as its own failed trace; a stop no run
      // claims has nothing to end, unless a trace handle was passed in.
      const run =
        claimant(error) ??
        runs.get(UNKEYED_RUN) ??
        onlyRunEver() ??
        (isCallerStop(error) && !endableTrace(options)
          ? undefined
          : newRun(UNKEYED_RUN));
      run?.stop(error);
      // Failures have no operation result to wait for — deliver now.
      await run?.deliver();
    },

    recordResult(result) {
      const key = resultCallId(result);
      // A result naming an operation belongs to that run alone.
      const run = key
        ? runs.get(key)
        : (runs.get(UNKEYED_RUN) ?? onlyRunEver());
      if (run) return run.recordResult(result);
      return options.trace?.applyGenerationUsage(result) ?? 0;
    },

    // Each ended run's delivery waits a macrotask for its caller's
    // recordResult(); flushing early would send other requests' runs first.
    async flush() {
      await Promise.all(Array.from(pending));
      reportPendingDroppedTraces({ force: false });
    },

    async shutdown() {
      for (const run of [...runs.values()]) run.close();
      await integration.flush();
      reportPendingDroppedTraces({ force: true });
    },

    withAbortSignal(signal) {
      // The runs this call's onStart opened. A run its signal ended can be
      // sent while the AI SDK still reports the call, and those events must
      // not open another run for the same call ID.
      const opened = new Map<string | undefined, VercelAIRun>();
      const callbacks: Pick<VercelAITelemetryHandlers, EventCallback> = {
        onStart(event) {
          const run = startRun(event, signal);
          if (run) opened.set(runKey(event), run);
        },
      };
      for (const name of Object.keys(CALL_EVENT_CALLBACKS) as Array<
        keyof typeof CALL_EVENT_CALLBACKS
      >) {
        const callback = integration[name] as (
          event: unknown,
        ) => MaybePromise<void>;
        callbacks[name] = (event: unknown) => {
          if (opened.get(runKey(event))?.phase !== "sent") {
            return callback(event);
          }
        };
      }
      return callbacks;
    },
  };

  return integration as VercelAITelemetryIntegration;
}

export type LemmaVercelAIIntegrationOptions = VercelAIIntegrationOptions;
