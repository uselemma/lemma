import {
  type SpanHandle,
  type TraceContext,
  type TraceEndOptions,
  type TraceHandle,
} from "./client";
import { describeError } from "./error-message";
import {
  integrationClientGetter,
  type IntegrationClientOptions,
} from "./integration-client";
import { scheduleMacrotask } from "./schedule";
import { toolResultError } from "./tool-result";
import { normalizeTokenUsage, type TokenUsage } from "./usage";

const INTEGRATION_ATTRS = {
  "lemma.sdk.integration": "vercel-ai",
} as const;

type MaybePromise<T> = T | PromiseLike<T>;

type VercelAIModelCallStartEvent = {
  callId: string;
  provider: string;
  modelId: string;
  messages?: unknown[];
  tools?: ReadonlyArray<Record<string, unknown>>;
};

type VercelAIModelCallEndEvent = {
  callId: string;
  provider: string;
  modelId: string;
  content: ReadonlyArray<unknown>;
  finishReason?: string;
  performance: {
    responseTimeMs?: number;
  };
  /**
   * Token usage when the AI SDK / provider exposes it on the finish event.
   * Not reliably present on all AI SDK versions today — extract when set.
   */
  usage?: unknown;
};

type VercelAIEndEvent = {
  text?: string;
  content?: ReadonlyArray<unknown>;
  functionId?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  finishReason?: string;
  /** Optional usage when a future AI SDK finish payload includes it. */
  usage?: unknown;
  totalUsage?: unknown;
};

type VercelAIToolExecutionEndEvent = {
  callId?: string;
  toolCall: {
    toolCallId?: string;
    toolName: string;
    input?: unknown;
  };
  toolExecutionMs?: number;
  toolOutput:
    | {
        type: "tool-result";
        output?: unknown;
      }
    | {
        type: "tool-error";
        error?: unknown;
      };
};

type VercelAIToolExecutionStartEvent = {
  callId?: string;
  toolCall: {
    toolCallId?: string;
    toolName: string;
    input?: unknown;
  };
};

type VercelAIStepStartEvent = {
  callId: string;
  provider: string;
  modelId: string;
  stepNumber: number;
  /** AI SDK 7 `instructions`; `system` is the deprecated alias. */
  instructions?: unknown;
  system?: string;
  messages?: unknown[];
  tools?: unknown;
  functionId?: string;
  metadata?: Record<string, unknown>;
};

type VercelAIStepEndEvent = {
  callId: string;
  stepNumber: number;
  model: VercelAIV6ModelInfo;
  text?: string;
  content?: ReadonlyArray<unknown>;
  performance?: {
    stepTimeMs?: number;
    responseTimeMs?: number;
    toolExecutionMs?: Readonly<Record<string, number>>;
  };
  toolCalls?: ReadonlyArray<{
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
  }>;
  error?: unknown;
  finishReason?: string;
  /** Optional usage when present on step end. */
  usage?: unknown;
  totalUsage?: unknown;
};

type VercelAIV6ModelInfo = {
  provider: string;
  modelId: string;
};

type VercelAIV6StepStartEvent = {
  stepNumber: number;
  model: VercelAIV6ModelInfo;
  instructions?: unknown;
  system?: string;
  messages?: unknown[];
  tools?: unknown;
  functionId?: string;
  metadata?: Record<string, unknown>;
};

type VercelAIV6StepFinishEvent = {
  stepNumber: number;
  model: VercelAIV6ModelInfo;
  text?: string;
  content?: ReadonlyArray<unknown>;
  functionId?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  finishReason?: string;
  /** Optional usage when present on step finish. */
  usage?: unknown;
  totalUsage?: unknown;
};

type VercelAIV6StartEvent = {
  model: VercelAIV6ModelInfo;
  /** AI SDK 6 only: the caller's signal, the one way v6 reveals an abort. */
  abortSignal?: AbortSignal;
  /** AI SDK 7 `instructions`; `system` is the deprecated alias. */
  instructions?: unknown;
  system?: string;
  prompt?: string | unknown[];
  messages?: unknown[];
  tools?: unknown;
  functionId?: string;
  metadata?: Record<string, unknown>;
};

type VercelAIV6FinishEvent = {
  model: VercelAIV6ModelInfo;
  text?: string;
  content?: ReadonlyArray<unknown>;
  functionId?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  finishReason?: string;
  /**
   * Token usage when the AI SDK finish payload includes it. Often omitted on
   * AI SDK 6 `experimental_telemetry` even when `generateText` returns tokens.
   */
  usage?: unknown;
  totalUsage?: unknown;
};

type VercelAIV6ToolCallFinishEvent = {
  toolCall: {
    toolCallId?: string;
    toolName: string;
    input?: unknown;
  };
  durationMs?: number;
} & (
  | {
      success: true;
      output?: unknown;
      error?: never;
    }
  | {
      success: false;
      output?: never;
      error?: unknown;
    }
);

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
  onStart?: (event: VercelAIV6StartEvent) => MaybePromise<void>;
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
};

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
   * cancelled for an `AbortError` or `ResponseAborted`.
   */
  onError?: (event: unknown) => MaybePromise<void>;
  /**
   * Mark the active run as failed and end the owned trace. An `AbortError` or
   * `ResponseAborted` marks it cancelled instead.
   */
  fail: (error: unknown) => Promise<void>;
  /**
   * Optional. Copy token usage from a `generateText` / `streamText` result
   * onto generation spans whose telemetry event omitted it.
   */
  recordResult: (result: unknown) => number;
  /** Send the integration's completed traces and await ingest delivery. */
  flush: () => Promise<void>;
  /** Flush and reset integration state for short-lived runtimes. */
  shutdown: () => Promise<void>;
};

export type VercelAIIntegrationOptions = IntegrationClientOptions & {
  trace?: TraceContext;
  agentName?: string;
  generationName?:
    | string
    | ((
        event:
          | VercelAIModelCallEndEvent
          | VercelAIV6StepFinishEvent
          | VercelAIV6FinishEvent,
      ) => string);
  toolName?:
    | string
    | ((
        event: VercelAIToolExecutionEndEvent | VercelAIV6ToolCallFinishEvent,
      ) => string);
  /**
   * Metadata recorded on the trace. Lemma reads `threadId` and `userId` from
   * it. On AI SDK v7 this is the only source, because v7 telemetry options
   * have no `metadata`. On v6, `experimental_telemetry.metadata` is merged
   * over it and wins when both set a key.
   */
  metadata?: Record<string, unknown>;
  /**
   * Key looked up on integration or event metadata for threadId.
   * Default: `threadId`.
   */
  threadIdKey?: string;
  /**
   * Key looked up on integration or event metadata for userId.
   * Default: `userId`.
   */
  userIdKey?: string;
};

type StoredModelCall = {
  event: VercelAIModelCallStartEvent;
  startedAt: Date;
  handle?: SpanHandle;
};

type StoredV6Step = {
  event: VercelAIV6StepStartEvent | VercelAIV6StartEvent;
  startedAt: Date;
  handle?: SpanHandle;
  key: string;
};

type StoredV7Step = {
  event: VercelAIStepStartEvent;
  startedAt: Date;
  handle: SpanHandle;
};

type StoredToolExecution = {
  handle: SpanHandle;
  startedAt: Date;
  parentId?: string;
};

type TraceSource = "explicit" | "managed";

type EndableTrace = {
  end: (options: TraceEndOptions) => MaybePromise<void>;
};

type ResolvedTrace = {
  trace: TraceContext;
  source: TraceSource;
};

/** Every terminal shape (v7 end, v6 finish, fail(), shutdown()) fits it. */
type TerminalEvent = VercelAIEndEvent;

/**
 * Error recorded when a model call ends with finishReason "error". The AI SDK
 * sends a stream's error part only to the caller's own onError, never to
 * telemetry integrations, so the finish reason is the only signal.
 */
const FINISH_REASON_ERROR = 'Model call ended with finishReason "error"';

function finishReasonError(event: {
  finishReason?: string;
}): string | undefined {
  return event.finishReason === "error" ? FINISH_REASON_ERROR : undefined;
}

type OutcomeEvent = {
  text?: string;
  content?: ReadonlyArray<unknown>;
  error?: unknown;
  finishReason?: string;
};

/** The assistant output a step, model call or run ended with. */
function eventOutput(event: OutcomeEvent) {
  return structuredAssistantOutput(event.text, event.content);
}

/**
 * Output and error fields for an ended generation. A thrown error replaces
 * the output; an "error" finish reason keeps the partial output.
 */
function generationOutcome(event: OutcomeEvent) {
  const kept = event.error == null ? eventOutput(event) : undefined;
  return {
    output: kept,
    llmOutputMessages:
      kept === undefined ? undefined : [{ role: "assistant", content: kept }],
    error: event.error ?? finishReasonError(event),
  };
}

/**
 * Trace metadata key set to `true` on a run the caller stopped. A stopped run
 * keeps its status unset so it doesn't count as an agent failure.
 */
export const CANCELLED_METADATA_KEY = "cancelled";

function errorName(value: unknown): unknown {
  return typeof value === "object" && value !== null
    ? (value as { name?: unknown }).name
    : undefined;
}

/**
 * Whether an error a call threw means the caller stopped it: fetch and the AI
 * SDK raise `AbortError`, and Next.js aborts a disconnected request with
 * `ResponseAborted`. A `TimeoutError` is a failure.
 */
function isCallerStop(error: unknown): boolean {
  const name = errorName(error);
  return name === "AbortError" || name === "ResponseAborted";
}

/** AI SDK 7 calls onError with `{ callId, error }`. */
function reportedError(event: unknown): unknown {
  return typeof event === "object" && event !== null && "error" in event
    ? (event as { error: unknown }).error
    : event;
}

const CONCURRENT_REUSE_ERROR =
  "vercelAI() is already tracing a run. Create a new vercelAI() integration per concurrent AI SDK operation.";

function addMs(startedAt: Date, durationMs: number | undefined): Date {
  return typeof durationMs === "number"
    ? new Date(startedAt.getTime() + durationMs)
    : new Date();
}

function subtractMs(endedAt: Date, durationMs: number | undefined): Date {
  return typeof durationMs === "number"
    ? new Date(endedAt.getTime() - durationMs)
    : endedAt;
}

function v7StepKey(callId: string, stepNumber: number) {
  return `${callId}:${stepNumber}`;
}

function isV7StepStart(
  event: VercelAIStepStartEvent | VercelAIV6StepStartEvent,
): event is VercelAIStepStartEvent {
  return "callId" in event && "provider" in event && "modelId" in event;
}

/** AI SDK 7 step results carry the operation's callId; v6 ones don't. */
function isV7StepEnd(
  event: VercelAIStepEndEvent | VercelAIV6StepFinishEvent,
): event is VercelAIStepEndEvent {
  return "callId" in event;
}

function stringifyContent(content: ReadonlyArray<unknown>): string {
  const text = content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      if ((part as { type?: unknown }).type !== "text") return "";
      return String((part as { text?: unknown }).text ?? "");
    })
    .join("");
  if (text) return text;
  return JSON.stringify(content);
}

function structuredAssistantOutput(
  text: string | undefined,
  content: ReadonlyArray<unknown> | undefined,
): unknown {
  if (typeof text === "string") return text;
  if (!content) return undefined;
  const hasNonText = content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type !== "text",
  );
  if (hasNonText) return content;
  return stringifyContent(content);
}

function errorToolFields(error: unknown) {
  return { error, status: "ERROR" as const };
}

function toolOutput(event: VercelAIToolExecutionEndEvent) {
  if (event.toolOutput.type === "tool-error") {
    return errorToolFields(event.toolOutput.error);
  }
  const softError = toolResultError(event.toolOutput.output);
  if (softError) {
    return errorToolFields(softError);
  }
  return { output: event.toolOutput.output };
}

function v6ToolOutput(event: VercelAIV6ToolCallFinishEvent) {
  if (!event.success) {
    return errorToolFields(event.error);
  }
  const softError = toolResultError(event.output);
  if (softError) {
    return errorToolFields(softError);
  }
  return { output: event.output };
}

function resolveDurationMs(
  startedAt: Date,
  endedAt: Date,
  reportedMs: number | undefined,
) {
  const wallMs = Math.max(0, endedAt.getTime() - startedAt.getTime());
  if (typeof reportedMs !== "number") return wallMs;
  // Prefer wall clock when it is longer so children that finished inside the
  // step cannot outlast a too-short reported model-only duration.
  return Math.max(reportedMs, wallMs);
}

function messageContent(message: unknown): unknown {
  if (!message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if ("content" in record) return record.content;
  return message;
}

function lookupString(
  sources: Array<Record<string, unknown> | undefined>,
  keys: string[],
): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value) return value;
    }
  }
  return undefined;
}

function instructionText(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (Array.isArray(value)) {
    const parts = value
      .map((part) => instructionText(part))
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const content = (value as { content?: unknown }).content;
  return typeof content === "string" && content ? content : undefined;
}

/** Prefer AI SDK 7 `instructions`; fall back to deprecated `system`. */
function siblingSystem(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as { instructions?: unknown; system?: unknown };
  return instructionText(record.instructions) ?? instructionText(record.system);
}

function firstMessageRole(messages: unknown[]): unknown {
  const first = messages[0];
  if (!first || typeof first !== "object") return undefined;
  return (first as { role?: unknown }).role;
}

function firstMessageIsSystem(
  messages: unknown[],
  system: string,
): boolean {
  const first = messages[0];
  return Boolean(
    first &&
      typeof first === "object" &&
      (first as { role?: unknown }).role === "system" &&
      (first as { content?: unknown }).content === system,
  );
}

/**
 * Use this event's instructions/system. If it has none, trust a leading
 * system message instead of stamping a stale onStart playbook.
 */
function resolveSystemForMessages(
  event: unknown,
  messages: unknown[] | undefined,
  fallbackSystem?: string,
): string | undefined {
  const sibling = siblingSystem(event);
  if (sibling) return sibling;
  if (Array.isArray(messages) && firstMessageRole(messages) === "system") {
    return undefined;
  }
  return fallbackSystem;
}

/** Prepend a sibling `system` string onto a message list unless already present. */
function withSystemMessage(
  system: string | undefined,
  messages: unknown[] | undefined,
): unknown[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  if (!system || firstMessageIsSystem(messages, system)) return messages;
  return [{ role: "system", content: system }, ...messages];
}

/** Normalize v6 system/prompt/messages into a chat message list when possible. */
function v6NormalizedMessages(
  event: VercelAIV6StepStartEvent | VercelAIV6StartEvent,
  fallbackSystem?: string,
): unknown[] | undefined {
  const system = resolveSystemForMessages(
    event,
    "messages" in event ? event.messages : undefined,
    fallbackSystem,
  );
  if (Array.isArray(event.messages)) {
    return withSystemMessage(system, event.messages);
  }

  const messages: Array<{ role: string; content: unknown }> = [];
  if (system) {
    messages.push({ role: "system", content: system });
  }
  if ("prompt" in event && event.prompt !== undefined) {
    if (Array.isArray(event.prompt)) {
      return messages.length > 0
        ? [...messages, ...event.prompt]
        : event.prompt;
    }
    if (typeof event.prompt === "string") {
      messages.push({ role: "user", content: event.prompt });
    }
  }
  return messages.length > 0 ? messages : undefined;
}

function v6Input(
  event: VercelAIV6StepStartEvent | VercelAIV6StartEvent,
  fallbackSystem?: string,
) {
  const normalized = v6NormalizedMessages(event, fallbackSystem);
  if (normalized) return normalized;
  if ("prompt" in event) return event.prompt;
  return undefined;
}

/**
 * Prefer the current user turn for the Lemma root input.
 * Accepts a bare string, message array, or prompt/system start payload.
 */
function rootTraceInput(input: unknown): unknown {
  if (typeof input === "string") return input;
  if (!Array.isArray(input) || input.length === 0) return input;

  for (let i = input.length - 1; i >= 0; i--) {
    const message = input[i];
    if (!message || typeof message !== "object") continue;
    const role = (message as Record<string, unknown>).role;
    if (role === "user") return messageContent(message);
  }

  return messageContent(input[input.length - 1]);
}

/** Any event that can open a run. */
type RunStartEvent =
  | VercelAIV6StartEvent
  | VercelAIStepStartEvent
  | VercelAIV6StepStartEvent
  | VercelAIModelCallStartEvent;

function eventTraceInput(event?: RunStartEvent) {
  if (!event) return undefined;
  if ("messages" in event || "prompt" in event || "system" in event) {
    if (!("callId" in event) || "model" in event) {
      return v6Input(event as VercelAIV6StartEvent | VercelAIV6StepStartEvent);
    }
  }
  if ("messages" in event && event.messages) return event.messages;
  if ("prompt" in event) return (event as VercelAIV6StartEvent).prompt;
  return undefined;
}

/** Any event that can start or end a run's managed trace. */
type RunEvent = RunStartEvent | VercelAIV6FinishEvent | VercelAIEndEvent;

function eventMetadata(event?: RunEvent): Record<string, unknown> | undefined {
  return event && "metadata" in event
    ? (event.metadata ?? undefined)
    : undefined;
}

function traceName(options: VercelAIIntegrationOptions, event?: RunEvent) {
  if (options.agentName) return options.agentName;
  const functionId =
    event && "functionId" in event && typeof event.functionId === "string"
      ? event.functionId
      : undefined;
  return functionId || "vercel-ai-agent";
}

/** Extract usage from a finish/end event when the AI SDK exposes it. */
function eventUsage(event: {
  usage?: unknown;
  totalUsage?: unknown;
}): TokenUsage | undefined {
  return normalizeTokenUsage(event.usage) ?? normalizeTokenUsage(event.totalUsage);
}

function withIntegrationAttrs(
  attributes?: Record<string, unknown>,
): Record<string, unknown> {
  return { ...INTEGRATION_ATTRS, ...(attributes ?? {}) };
}

export function vercelAI(
  options: VercelAIIntegrationOptions = {},
): VercelAITelemetryIntegration {
  const getLemma = integrationClientGetter("vercelAI()", options);
  const pending = new Set<Promise<void>>();

  // One integration object owns one in-flight run. Terminal delivery resets
  // the run for sequential reuse; overlapping starts fail fast because AI SDK
  // terminal events do not carry a reliable run ID.
  type RunPhase = "idle" | "active" | "ending";
  let phase: RunPhase = "idle";
  let modelCalls = new Map<string, StoredModelCall>();
  let v7Steps = new Map<string, StoredV7Step>();
  let v6Steps = new Map<string, StoredV6Step>();
  let v6Starts: StoredV6Step[] = [];
  let generationSpanIdsByCallId = new Map<string, string>();
  let generationSpanIdsByToolCallId = new Map<string, string>();
  let generationHandlesById = new Map<string, SpanHandle>();
  let toolExecutions = new Map<string, StoredToolExecution>();
  let latestV6GenerationId: string | undefined;
  let managedTrace: TraceHandle | undefined;
  let recordedV6Step = false;
  let sawV7StepZero = false;
  let runStartedAt: Date | undefined;
  let runError: string | undefined;
  /** The managed trace's metadata object; the cancelled marker goes here. */
  let runMetadata: Record<string, unknown> | undefined;
  /** The latest finished step: a stopped run's partial output. */
  let lastStep: TerminalEvent | undefined;
  /** A stopped run ignores later failures: they echo the abort. */
  let runCancelled = false;
  /** The value a failure was recorded with, to recognize a later stop. */
  let runFailure: unknown;
  /** The last stop's reason; a fail() with it after delivery echoes it. */
  let lastStopReason: unknown;
  let runSignal: AbortSignal | undefined;
  let stopWatchingAbort: (() => void) | undefined;
  /** Root of a run whose delivery is pending; fail() still writes to it. */
  let endingTrace: TraceContext | undefined;
  let deliverOwnedTrace: (() => Promise<void>) | undefined;

  function resetRunState() {
    phase = "idle";
    modelCalls = new Map();
    v7Steps = new Map();
    v6Steps = new Map();
    v6Starts = [];
    generationSpanIdsByCallId = new Map();
    generationSpanIdsByToolCallId = new Map();
    generationHandlesById = new Map();
    toolExecutions = new Map();
    latestV6GenerationId = undefined;
    managedTrace = undefined;
    recordedV6Step = false;
    sawV7StepZero = false;
    runStartedAt = undefined;
    runError = undefined;
    runMetadata = undefined;
    lastStep = undefined;
    runCancelled = false;
    runFailure = undefined;
    runSignal = undefined;
    stopWatchingAbort?.();
    stopWatchingAbort = undefined;
    endingTrace = undefined;
    deliverOwnedTrace = undefined;
  }

  function trackGeneration(handle: SpanHandle) {
    generationHandlesById.set(handle.id, handle);
  }

  function coverParent(parentId: string | undefined, endedAt: Date) {
    if (!parentId) return;
    generationHandlesById.get(parentId)?.ensureEndedAt(endedAt);
  }

  function resolveThreadId(metadata?: Record<string, unknown>) {
    const key = options.threadIdKey ?? "threadId";
    return lookupString([metadata, options.metadata], [key]);
  }

  function resolveUserId(metadata?: Record<string, unknown>) {
    const key = options.userIdKey ?? "userId";
    return lookupString([metadata, options.metadata], [key]);
  }

  function mergedMetadata(metadata?: Record<string, unknown>) {
    return {
      ...options.metadata,
      ...(metadata ?? {}),
    };
  }

  function beginActivity() {
    if (phase === "idle") {
      phase = "active";
      runStartedAt = new Date();
    }
  }

  function beginNewRun() {
    // AI SDK 6 sends no terminal event for a run whose signal was already
    // aborted; stop it before deciding whether this start overlaps it.
    if (phase === "active" && runSignal?.aborted) abortRun(runSignal.reason);
    if (phase === "active") {
      throw new Error(CONCURRENT_REUSE_ERROR);
    }
    lastStopReason = undefined;
    // The previous run ended and only waits for its delivery macrotask; send
    // it now so this run can't merge into it.
    if (phase === "ending") void deliverOwnedTrace?.();
    resetRunState();
    phase = "active";
    runStartedAt = new Date();
  }

  function hasExplicitEndableTrace() {
    const trace = options.trace as
      | (TraceContext & { end?: unknown })
      | undefined;
    return Boolean(trace && typeof trace.end === "function");
  }

  function applyIdentity(
    trace: TraceContext,
    metadata?: Record<string, unknown>,
  ) {
    const threadId = resolveThreadId(metadata);
    const userId = resolveUserId(metadata);
    if (threadId) trace.threadId(threadId);
    if (userId) trace.userId(userId);
  }

  function resolveTrace(event?: RunStartEvent): ResolvedTrace | null {
    // Trailing AI SDK callbacks can arrive while terminal delivery is in flight.
    // Attach them to the still-open trace instead of throwing.
    if (phase === "ending") {
      const trace = options.trace ?? managedTrace;
      return trace
        ? {
            trace,
            source: options.trace ? "explicit" : "managed",
          }
        : null;
    }

    beginActivity();
    const metadata = eventMetadata(event);
    if (options.trace) {
      applyIdentity(options.trace, metadata);
      return { trace: options.trace, source: "explicit" };
    }
    if (!managedTrace) {
      const started = startManagedTrace(
        event,
        rootTraceInput(eventTraceInput(event)),
      );
      return started ? { trace: started, source: "managed" } : null;
    }
    applyIdentity(managedTrace, metadata);
    if (event) {
      const rawInput = eventTraceInput(event);
      if (rawInput !== undefined) {
        // Keep root input as the latest known current-turn value.
        managedTrace.input(rootTraceInput(rawInput));
      }
    }
    return { trace: managedTrace, source: "managed" };
  }

  function trackPending(promise: Promise<void>) {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
    return promise;
  }

  /** Start the run's managed trace; undefined when there is no client. */
  function startManagedTrace(event: RunEvent | undefined, input?: unknown) {
    const metadata = eventMetadata(event);
    runMetadata = mergedMetadata(metadata);
    managedTrace = getLemma()?.trace({
      name: traceName(options, event),
      input,
      metadata: runMetadata,
      threadId: resolveThreadId(metadata),
      userId: resolveUserId(metadata),
      startedAt: runStartedAt,
    });
    return managedTrace;
  }

  function endOwnedTrace(event: TerminalEvent) {
    if (phase !== "active") return;
    phase = "ending";

    // A handle passed in is ended here; a callback-form context is ended by
    // its own lemma.trace() callback.
    const endable = hasExplicitEndableTrace()
      ? (options.trace as TraceContext & EndableTrace)
      : undefined;
    const ownedTrace: EndableTrace | undefined = options.trace
      ? endable
      : (managedTrace ?? startManagedTrace(event));
    const rootTrace = options.trace ?? managedTrace;

    if (event.error != null && !runError) {
      runError = describeError(event.error);
    }
    // Written now rather than at delivery: a callback-form context is sent
    // when its callback returns, and a failed stream never throws there.
    if (rootTrace) {
      applyIdentity(rootTrace, eventMetadata(event));
      const failure = runError ?? finishReasonError(event);
      if (failure) rootTrace.fail(failure);
      if (runError) rootTrace.output(undefined);
    }
    endingTrace = rootTrace;

    const endedAt = new Date();
    const startedAt = runStartedAt ?? endedAt;
    const durationMs = Math.max(0, endedAt.getTime() - startedAt.getTime());
    const runOutput = eventOutput(event);

    // Explicit handles already own startedAt from construction; only pass
    // durationMs for managed traces we started with runStartedAt.
    const timing = endable ? { endedAt } : { durationMs, endedAt };

    // Delay the HTTP send until after generateText returns so optional
    // recordResult can stamp usage onto the same generation spans. A
    // macrotask fallback still delivers if the caller never waits for ingest.
    let sending: Promise<void> | undefined;
    const deliver = () => {
      if (!sending) {
        // A failure recorded while delivery was pending still drops the
        // output.
        const endOptions =
          runError || runOutput === undefined
            ? timing
            : { output: runOutput, ...timing };
        resetRunState();
        sending = Promise.resolve(ownedTrace?.end(endOptions));
      }
      return sending;
    };
    deliverOwnedTrace = deliver;
    trackPending(
      new Promise<void>((resolve, reject) => {
        scheduleMacrotask(() => {
          deliver().then(resolve, reject);
        });
      }),
    );
  }

  /** End spans still open when a run stops early, so none is sent open. */
  function closeOpenSpans(error?: string) {
    const generations = [
      ...[...v7Steps.values()].map((step) => step.handle),
      ...[...v6Steps.values()].map((step) => step.handle),
      ...[...modelCalls.values()].map((call) => call.handle),
    ];
    for (const handle of generations) handle?.end({ error });
    for (const tool of toolExecutions.values()) tool.handle.end();
  }

  /**
   * End a run the caller stopped: a normal trace with the last finished
   * step's output and the cancelled marker.
   */
  function cancelRun(reason?: unknown) {
    // A trace handle passed in still ends when the stop is the only event.
    if (phase === "idle" && hasExplicitEndableTrace()) beginActivity();
    if (phase !== "active") return;
    runCancelled = true;
    lastStopReason = reason;
    closeOpenSpans();
    endOwnedTrace(lastStep ?? {});
    if (runMetadata) runMetadata[CANCELLED_METADATA_KEY] = true;
  }

  /**
   * AI SDK 7 streamText reports a stop before its first chunk to onError and
   * then to onAbort, with the same reason; the stop wins while delivery is
   * still pending.
   */
  function cancelFailedRun(reason: unknown) {
    runError = undefined;
    runCancelled = true;
    lastStopReason = reason;
    endingTrace?.fail(undefined);
    endingTrace?.output(eventOutput(lastStep ?? {}));
    if (runMetadata) runMetadata[CANCELLED_METADATA_KEY] = true;
  }

  function failRun(error: unknown) {
    if (runCancelled) return;
    // fail() from a catch block can run after the stopped run was sent.
    if (phase === "idle" && error !== undefined && error === lastStopReason) {
      return;
    }
    runFailure = error;
    const message = describeError(error);
    runError = message;
    if (phase === "ending") {
      // Delivery is still pending, so the failure reaches the trace.
      endingTrace?.fail(message);
      endingTrace?.output(undefined);
      return;
    }
    beginActivity();
    closeOpenSpans(message);
    endOwnedTrace({ error });
  }

  /** A failure, or a stop when the error is the caller's abort. */
  function stopRun(error: unknown) {
    if (isCallerStop(error)) cancelRun(error);
    else failRun(error);
  }

  /**
   * The call's abort signal fired: a timeout fails the run, any other reason
   * is the caller's stop.
   */
  function abortRun(reason: unknown) {
    if (errorName(reason) === "TimeoutError") {
      failRun(reason);
    } else if (phase === "ending" && runError && reason === runFailure) {
      cancelFailedRun(reason);
    } else {
      cancelRun(reason);
    }
  }

  /** AI SDK 6 sends no abort callback, so the run listens to the signal. */
  function watchAbort(signal: AbortSignal | undefined) {
    if (!signal) return;
    runSignal = signal;
    if (signal.aborted) {
      // AI SDK 6 still sends this run's start events and then no terminal
      // one; stop it once they are in.
      let live = true;
      scheduleMacrotask(() => {
        if (live) abortRun(signal.reason);
      });
      stopWatchingAbort = () => {
        live = false;
      };
      return;
    }
    const onAbort = () => abortRun(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    stopWatchingAbort = () => signal.removeEventListener("abort", onAbort);
  }

  function recordResult(result: unknown): number {
    const trace = (options.trace ?? managedTrace) as TraceContext | undefined;
    if (!trace) return 0;
    return trace.applyGenerationUsage(result);
  }

  function recordV6Generation(
    event: VercelAIV6StepFinishEvent | VercelAIV6FinishEvent,
    stored: StoredV6Step | undefined,
  ) {
    const resolved = resolveTrace(stored?.event);
    if (!resolved) return;
    const { trace } = resolved;

    const startedAt = stored?.startedAt ?? new Date();
    const endedAt = new Date();
    const durationMs = resolveDurationMs(startedAt, endedAt, undefined);
    const id = crypto.randomUUID();
    const name =
      typeof options.generationName === "function"
        ? options.generationName(event)
        : (options.generationName ?? "vercel-ai-generation");
    const fallbackSystem = siblingSystem(v6Starts.at(-1)?.event);

    const generation = {
      name,
      input: stored?.event && v6Input(stored.event, fallbackSystem),
      metadata: options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.model.modelId,
      startedAt,
      endedAt,
      durationMs,
      llmProvider: event.model.provider,
      llmInputMessages: stored?.event
        ? v6NormalizedMessages(stored.event, fallbackSystem)
        : undefined,
      llmTools: stored?.event.tools,
      usage: eventUsage(event),
      ...generationOutcome(event),
    };

    if (stored?.handle) {
      stored.handle.end(generation);
      latestV6GenerationId = stored.handle.id;
      trackGeneration(stored.handle);
      return;
    }

    trace.recordGeneration({
      id,
      ...generation,
    });
    latestV6GenerationId = id;
  }

  function startV7Generation(event: VercelAIStepStartEvent) {
    if (event.stepNumber === 0) {
      if (sawV7StepZero && phase === "active") {
        throw new Error(CONCURRENT_REUSE_ERROR);
      }
      sawV7StepZero = true;
    }
    const resolved = resolveTrace(event);
    if (!resolved) return;
    const { trace } = resolved;

    const name =
      typeof options.generationName === "function"
        ? options.generationName({
            callId: event.callId,
            provider: event.provider,
            modelId: event.modelId,
            content: [],
            performance: {},
          })
        : (options.generationName ?? "vercel-ai-generation");
    const startedAt = new Date();
    const messages = withSystemMessage(
      resolveSystemForMessages(
        event,
        event.messages,
        siblingSystem(v6Starts.at(-1)?.event),
      ),
      event.messages,
    );
    const handle = trace.startGeneration({
      name,
      input: messages,
      metadata: options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.modelId,
      startedAt,
      llmProvider: event.provider,
      llmInputMessages: messages,
      llmTools: event.tools,
    });

    const stored = { event, startedAt, handle };
    v7Steps.set(v7StepKey(event.callId, event.stepNumber), stored);
    generationSpanIdsByCallId.set(event.callId, handle.id);
    trackGeneration(handle);
  }

  function startV6Generation(
    event: VercelAIV6StepStartEvent | VercelAIV6StartEvent,
    key: string,
  ): StoredV6Step | undefined {
    const resolved = resolveTrace(event);
    if (!resolved) return undefined;
    const { trace } = resolved;
    const startedAt = new Date();
    const name =
      typeof options.generationName === "function"
        ? options.generationName({
            stepNumber: "stepNumber" in event ? event.stepNumber : 0,
            model: event.model,
          })
        : (options.generationName ?? "vercel-ai-generation");
    const fallbackSystem = siblingSystem(v6Starts.at(-1)?.event);
    const input = v6Input(event, fallbackSystem);
    const handle = trace.startGeneration({
      name,
      input,
      metadata: options.metadata,
      attributes: withIntegrationAttrs(),
      model: event.model.modelId,
      startedAt,
      llmProvider: event.model.provider,
      llmInputMessages: v6NormalizedMessages(event, fallbackSystem),
      llmTools: event.tools,
    });

    latestV6GenerationId = handle.id;
    trackGeneration(handle);
    return { event, startedAt, handle, key };
  }

  function endV7Generation(event: VercelAIStepEndEvent) {
    const key = v7StepKey(event.callId, event.stepNumber);
    const stored = v7Steps.get(key);
    v7Steps.delete(key);
    if (!stored) return;

    const endedAt = new Date();
    const durationMs = resolveDurationMs(
      stored.startedAt,
      endedAt,
      event.performance?.stepTimeMs ?? event.performance?.responseTimeMs,
    );
    for (const toolCall of event.toolCalls ?? []) {
      if (toolCall.toolCallId) {
        generationSpanIdsByToolCallId.set(
          toolCall.toolCallId,
          stored.handle.id,
        );
      }
    }

    stored.handle.end({
      model: event.model.modelId,
      durationMs,
      endedAt: addMs(stored.startedAt, durationMs),
      llmProvider: event.model.provider,
      usage: eventUsage(event),
      ...generationOutcome(event),
    });
  }

  function endStep(event: VercelAIStepEndEvent | VercelAIV6StepFinishEvent) {
    if (phase !== "active" && phase !== "ending") return;
    lastStep = event;
    if (isV7StepEnd(event)) {
      endV7Generation(event);
      return;
    }
    recordedV6Step = true;
    const key = `step:${event.stepNumber}`;
    const stored = v6Steps.get(key);
    v6Steps.delete(key);
    recordV6Generation(event, stored);
  }

  function resolveToolParentId(callId?: string, toolCallId?: string) {
    return (
      (toolCallId && generationSpanIdsByToolCallId.get(toolCallId)) ||
      (callId ? generationSpanIdsByCallId.get(callId) : undefined) ||
      latestV6GenerationId
    );
  }

  const integration: VercelAITelemetryHandlers = {
    onLanguageModelCallStart(event) {
      if (
        phase === "active" &&
        generationSpanIdsByCallId.size > 0 &&
        !generationSpanIdsByCallId.has(event.callId)
      ) {
        const belongsToActiveStep = [...v7Steps.values()].some(
          (step) => step.event.callId === event.callId,
        );
        // Multi-step v7 registers the next callId on step start before the
        // model callback. Any other new callId is concurrent reuse.
        if (!belongsToActiveStep) {
          throw new Error(CONCURRENT_REUSE_ERROR);
        }
      }

      const resolved = resolveTrace(event);
      if (!resolved) return;
      const { trace } = resolved;
      if (generationSpanIdsByCallId.has(event.callId)) {
        modelCalls.set(event.callId, { event, startedAt: new Date() });
        return;
      }

      const startedAt = new Date();
      const name =
        typeof options.generationName === "function"
          ? options.generationName({
              callId: event.callId,
              provider: event.provider,
              modelId: event.modelId,
              content: [],
              performance: {},
            })
          : (options.generationName ?? "vercel-ai-generation");
      const handle = trace.startGeneration({
        name,
        input: event.messages,
        metadata: options.metadata,
        attributes: withIntegrationAttrs(),
        model: event.modelId,
        startedAt,
        llmProvider: event.provider,
        llmInputMessages: event.messages,
        llmTools: event.tools,
      });

      modelCalls.set(event.callId, { event, startedAt, handle });
      generationSpanIdsByCallId.set(event.callId, handle.id);
      trackGeneration(handle);
    },

    onLanguageModelCallEnd(event) {
      if (phase !== "active" && phase !== "ending") return;
      const stored = modelCalls.get(event.callId);
      modelCalls.delete(event.callId);
      if (!stored?.handle) return;

      const endedAt = new Date();
      const durationMs = resolveDurationMs(
        stored.startedAt,
        endedAt,
        event.performance.responseTimeMs,
      );
      stored.handle.end({
        model: event.modelId,
        durationMs,
        endedAt: addMs(stored.startedAt, durationMs),
        llmProvider: event.provider,
        usage: eventUsage(event),
        ...generationOutcome(event),
      });
    },

    onToolExecutionStart(event) {
      const resolved = resolveTrace();
      if (!resolved) return;
      const { trace } = resolved;

      const parentId = resolveToolParentId(
        event.callId,
        event.toolCall.toolCallId,
      );
      const name =
        typeof options.toolName === "function"
          ? options.toolName({
              ...event,
              toolExecutionMs: undefined,
              toolOutput: { type: "tool-result" },
            })
          : (options.toolName ?? event.toolCall.toolName);
      const startedAt = new Date();
      const handle = trace.startTool({
        name,
        parentId,
        input: event.toolCall.input,
        metadata: options.metadata,
        attributes: withIntegrationAttrs(),
        startedAt,
        toolName: event.toolCall.toolName,
      });

      if (event.toolCall.toolCallId) {
        toolExecutions.set(event.toolCall.toolCallId, {
          handle,
          startedAt,
          parentId,
        });
      }
    },

    onToolCallStart(event) {
      integration.onToolExecutionStart?.(event);
    },

    onToolExecutionEnd(event) {
      // A tool end with no run in flight trails a run already sent.
      if (phase === "idle") return;
      const resolved = resolveTrace();
      if (!resolved) return;
      const { trace } = resolved;

      const name =
        typeof options.toolName === "function"
          ? options.toolName(event)
          : (options.toolName ?? event.toolCall.toolName);
      const storedTool = event.toolCall.toolCallId
        ? toolExecutions.get(event.toolCall.toolCallId)
        : undefined;
      if (event.toolCall.toolCallId) {
        toolExecutions.delete(event.toolCall.toolCallId);
      }

      if (storedTool) {
        const endedAt = addMs(storedTool.startedAt, event.toolExecutionMs);
        const durationMs = resolveDurationMs(
          storedTool.startedAt,
          endedAt,
          event.toolExecutionMs,
        );
        storedTool.handle.end({
          durationMs,
          endedAt: addMs(storedTool.startedAt, durationMs),
          toolName: event.toolCall.toolName,
          ...toolOutput(event),
        });
        coverParent(
          storedTool.parentId,
          addMs(storedTool.startedAt, durationMs),
        );
        return;
      }

      const endedAt = new Date();
      const startedAt = subtractMs(endedAt, event.toolExecutionMs);
      const durationMs = resolveDurationMs(
        startedAt,
        endedAt,
        event.toolExecutionMs,
      );
      const parentId = resolveToolParentId(
        event.callId,
        event.toolCall.toolCallId,
      );

      trace.recordTool({
        name,
        parentId,
        toolName: event.toolCall.toolName,
        input: event.toolCall.input,
        metadata: options.metadata,
        attributes: withIntegrationAttrs(),
        durationMs,
        startedAt: subtractMs(endedAt, durationMs),
        endedAt,
        ...toolOutput(event),
      });
      coverParent(parentId, endedAt);
    },

    onStart(event) {
      beginNewRun();
      watchAbort(event.abortSignal);
      recordedV6Step = false;
      const key = `start:${v6Starts.length}:${Date.now()}`;
      v6Starts.push({ event, startedAt: new Date(), key });
      resolveTrace(event);
    },

    onStepStart(event) {
      if (isV7StepStart(event)) {
        startV7Generation(event);
        return;
      }
      const key = `step:${event.stepNumber}`;
      if (v6Steps.has(key)) {
        // Duplicate step start for the same step number — ignore.
        return;
      }
      const stored = startV6Generation(event, key);
      if (stored) v6Steps.set(key, stored);
    },

    // AI SDK 7 sends each step end to onStepEnd and to the deprecated
    // onStepFinish; the first ends the step's open generation and the second
    // finds nothing left to end.
    onStepEnd: endStep,
    onStepFinish: endStep,

    onFinish(event) {
      if (phase === "idle") {
        // Terminal-only path for an explicit trace handle with no prior events.
        if (!hasExplicitEndableTrace()) return;
        beginActivity();
      }
      if (phase === "active") {
        if (recordedV6Step) {
          v6Starts.shift();
          recordedV6Step = false;
        } else {
          recordV6Generation(event, v6Starts.shift());
        }
      }
      endOwnedTrace(event);
    },

    onEnd(event) {
      if (phase === "idle") {
        if (!hasExplicitEndableTrace()) return;
        beginActivity();
      }
      endOwnedTrace(event);
    },

    // Neither handler awaits delivery: the AI SDK awaits them before it
    // closes the stream or rethrows to the caller.
    onAbort(event) {
      abortRun(event.reason);
    },

    onError(event) {
      stopRun(reportedError(event));
    },

    onToolCallFinish(event) {
      // A tool end with no run in flight trails a run already sent.
      if (phase === "idle") return;
      const resolved = resolveTrace();
      if (!resolved) return;
      const { trace } = resolved;

      const name =
        typeof options.toolName === "function"
          ? options.toolName(event)
          : (options.toolName ?? event.toolCall.toolName);
      const storedTool = event.toolCall.toolCallId
        ? toolExecutions.get(event.toolCall.toolCallId)
        : undefined;
      if (event.toolCall.toolCallId) {
        toolExecutions.delete(event.toolCall.toolCallId);
      }
      if (storedTool) {
        const endedAt = addMs(storedTool.startedAt, event.durationMs);
        const durationMs = resolveDurationMs(
          storedTool.startedAt,
          endedAt,
          event.durationMs,
        );
        const toolEndedAt = addMs(storedTool.startedAt, durationMs);
        storedTool.handle.end({
          durationMs,
          endedAt: toolEndedAt,
          toolName: event.toolCall.toolName,
          ...v6ToolOutput(event),
        });
        coverParent(storedTool.parentId, toolEndedAt);
        return;
      }

      const endedAt = new Date();
      const durationMs = resolveDurationMs(
        subtractMs(endedAt, event.durationMs),
        endedAt,
        event.durationMs,
      );
      const startedAt = subtractMs(endedAt, durationMs);
      const parentId = resolveToolParentId(
        undefined,
        event.toolCall.toolCallId,
      );

      trace.recordTool({
        name,
        parentId,
        toolName: event.toolCall.toolName,
        input: event.toolCall.input,
        metadata: options.metadata,
        attributes: withIntegrationAttrs(),
        durationMs,
        startedAt,
        endedAt,
        ...v6ToolOutput(event),
      });
      coverParent(parentId, endedAt);
    },

    async fail(error) {
      stopRun(error);
      // Failures have no operation result to wait for — deliver now.
      if (deliverOwnedTrace) await deliverOwnedTrace();
    },

    recordResult,

    async flush() {
      if (deliverOwnedTrace) await deliverOwnedTrace();
      await Promise.all(Array.from(pending));
    },

    async shutdown() {
      if (phase === "active") {
        closeOpenSpans();
        endOwnedTrace({});
      }
      await integration.flush();
      resetRunState();
    },
  };

  return integration as VercelAITelemetryIntegration;
}

export type LemmaVercelAIIntegrationOptions = VercelAIIntegrationOptions;
