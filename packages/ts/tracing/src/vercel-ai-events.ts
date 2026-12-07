/**
 * AI SDK 6 and 7 telemetry event shapes, and the pure functions that turn
 * them into Lemma trace fields.
 */
import type { TraceContext } from "./client";
import type { IntegrationClientOptions } from "./integration-client";
import {
  type CanonicalMessage,
  type FinishReason,
  normalizeFinishReason,
  normalizeMessages,
  type NormalizeMessagesOptions,
} from "./messages";
import { toolResultError } from "./tool-result";
import { normalizeTokenUsage, type TokenUsage } from "./usage";

const INTEGRATION_ATTRS = {
  "lemma.sdk.integration": "vercel-ai",
} as const;

export type MaybePromise<T> = T | PromiseLike<T>;

export type VercelAIModelCallStartEvent = {
  callId: string;
  provider: string;
  modelId: string;
  messages?: unknown[];
  tools?: ReadonlyArray<Record<string, unknown>>;
};

export type VercelAIModelCallEndEvent = {
  callId: string;
  provider: string;
  modelId: string;
  content: ReadonlyArray<unknown>;
  finishReason?: string;
  performance: {
    responseTimeMs?: number;
    timeToFirstTokenMs?: number;
    msToFirstChunk?: number;
    firstChunkTimeMs?: number;
  };
  /**
   * Token usage when the AI SDK / provider exposes it on the finish event.
   * Not reliably present on all AI SDK versions today — extract when set.
   */
  usage?: unknown;
  timeToFirstTokenMs?: number;
  msToFirstChunk?: number;
};

export type VercelAIEndEvent = {
  callId?: string;
  text?: string;
  content?: ReadonlyArray<unknown>;
  functionId?: string;
  metadata?: Record<string, unknown>;
  runtimeContext?: Record<string, unknown>;
  error?: unknown;
  finishReason?: string;
  /** Optional usage when a future AI SDK finish payload includes it. */
  usage?: unknown;
  totalUsage?: unknown;
};

export type VercelAIToolExecutionEndEvent = {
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

export type VercelAIToolExecutionStartEvent = {
  callId?: string;
  toolCall: {
    toolCallId?: string;
    toolName: string;
    input?: unknown;
  };
};

export type VercelAIStepStartEvent = {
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
  runtimeContext?: Record<string, unknown>;
};

export type VercelAIStepEndEvent = {
  callId: string;
  stepNumber: number;
  model: VercelAIV6ModelInfo;
  text?: string;
  content?: ReadonlyArray<unknown>;
  performance?: {
    stepTimeMs?: number;
    responseTimeMs?: number;
    timeToFirstTokenMs?: number;
    msToFirstChunk?: number;
    firstChunkTimeMs?: number;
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
  timeToFirstTokenMs?: number;
  msToFirstChunk?: number;
};

type VercelAIV6ModelInfo = {
  provider: string;
  modelId: string;
};

export type VercelAIV6StepStartEvent = {
  stepNumber: number;
  model: VercelAIV6ModelInfo;
  instructions?: unknown;
  system?: string;
  messages?: unknown[];
  tools?: unknown;
  functionId?: string;
  metadata?: Record<string, unknown>;
};

export type VercelAIV6StepFinishEvent = {
  stepNumber: number;
  model: VercelAIV6ModelInfo;
  text?: string;
  content?: ReadonlyArray<unknown>;
  toolCalls?: ReadonlyArray<{
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
  }>;
  functionId?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  finishReason?: string;
  /** Optional usage when present on step finish. */
  usage?: unknown;
  totalUsage?: unknown;
  timeToFirstTokenMs?: number;
  msToFirstChunk?: number;
};

export type VercelAIStartEvent = {
  /** AI SDK 7 only: the operation's ID, on every event of the run. */
  callId?: string;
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
  /**
   * AI SDK 7 only: the call's runtime context, holding just the keys
   * `telemetry.includeRuntimeContext` sets to `true`.
   */
  runtimeContext?: Record<string, unknown>;
};

export type VercelAIV6FinishEvent = {
  model: VercelAIV6ModelInfo;
  text?: string;
  content?: ReadonlyArray<unknown>;
  toolCalls?: ReadonlyArray<{
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
  }>;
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
  timeToFirstTokenMs?: number;
  msToFirstChunk?: number;
};

export type VercelAIV6ToolCallFinishEvent = {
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

/** Every terminal shape (v7 end, v6 finish, shutdown()) fits it. */
export type TerminalEvent = VercelAIEndEvent;

/**
 * Error recorded when a model call ends with finishReason "error". The AI SDK
 * sends a stream's error part only to the caller's own onError, never to
 * telemetry integrations, so the finish reason is the only signal.
 */
const FINISH_REASON_ERROR = 'Model call ended with finishReason "error"';

export function finishReasonError(event: {
  finishReason?: string;
}): string | undefined {
  return event.finishReason === "error" ? FINISH_REASON_ERROR : undefined;
}

type OutcomeEvent = {
  text?: string;
  content?: ReadonlyArray<unknown>;
  toolCalls?: ReadonlyArray<{
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
  }>;
  error?: unknown;
  finishReason?: string;
  performance?: {
    timeToFirstTokenMs?: number;
    msToFirstChunk?: number;
    firstChunkTimeMs?: number;
  };
  timeToFirstTokenMs?: number;
  msToFirstChunk?: number;
};

export function eventTimeToFirstTokenMs(
  event: OutcomeEvent,
): number | undefined {
  const candidates = [
    event.performance?.timeToFirstTokenMs,
    event.performance?.msToFirstChunk,
    event.performance?.firstChunkTimeMs,
    event.timeToFirstTokenMs,
    event.msToFirstChunk,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

/** The assistant output a step, model call or run ended with. */
export function eventOutput(event: OutcomeEvent) {
  return structuredAssistantOutput(event.text, event.content);
}

function canonicalAssistantOutputMessages(
  event: OutcomeEvent,
  options?: NormalizeMessagesOptions,
): CanonicalMessage[] | undefined {
  const hasContentArray = Array.isArray(event.content) && event.content.length > 0;
  const contentParts = hasContentArray
    ? event.content!.filter((part) => {
        if (!part || typeof part !== "object" || Array.isArray(part)) return true;
        const type = (part as { type?: unknown }).type;
        return (
          type !== "tool-result" &&
          type !== "tool-error" &&
          type !== "tool_result"
        );
      })
    : [];
  const contentHasToolCalls = contentParts.some(
    (part) =>
      part &&
      typeof part === "object" &&
      !Array.isArray(part) &&
      ((part as { type?: unknown }).type === "tool-call" ||
        (part as { type?: unknown }).type === "tool_use" ||
        (part as { type?: unknown }).type === "function_call"),
  );

  const rawAssistant: Record<string, unknown> = { role: "assistant" };
  let hasData = false;
  if (contentParts.length > 0) {
    rawAssistant.content = contentParts;
    hasData = true;
  } else if (typeof event.text === "string" && event.text.length > 0) {
    rawAssistant.content = event.text;
    hasData = true;
  }
  if (
    !contentHasToolCalls &&
    Array.isArray(event.toolCalls) &&
    event.toolCalls.length > 0
  ) {
    rawAssistant.tool_calls = event.toolCalls.map((call) => ({
      id: call.toolCallId,
      name: call.toolName,
      arguments: call.input,
    }));
    hasData = true;
  }
  if (!hasData && typeof event.text === "string") {
    rawAssistant.content = event.text;
    hasData = true;
  }
  if (!hasData) return undefined;

  const normalized = normalizeMessages([rawAssistant], {
    ...options,
    defaultRole: "assistant",
  });
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Output and error fields for an ended generation. A thrown error omits
 * `llmOutputMessages`; `finish_reason` and `time_to_first_token_ms` are
 * forwarded directly.
 */
export function generationOutcome(
  event: OutcomeEvent,
  options?: NormalizeMessagesOptions,
): {
  llmOutputMessages?: CanonicalMessage[];
  finishReason?: FinishReason;
  timeToFirstTokenMs?: number;
  error?: unknown;
} {
  const finishReason = normalizeFinishReason(event.finishReason);
  const timeToFirstTokenMs = eventTimeToFirstTokenMs(event);
  const error = event.error ?? finishReasonError(event);
  const llmOutputMessages =
    event.error == null
      ? canonicalAssistantOutputMessages(event, options)
      : undefined;
  return {
    ...(llmOutputMessages ? { llmOutputMessages } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function errorName(value: unknown): unknown {
  return typeof value === "object" && value !== null
    ? (value as { name?: unknown }).name
    : undefined;
}

/**
 * Whether an error a call threw means the caller stopped it: fetch and the AI
 * SDK raise `AbortError`, and Next.js aborts a disconnected request with
 * `ResponseAborted`. A `TimeoutError` is a failure.
 */
export function isCallerStop(error: unknown): boolean {
  const name = errorName(error);
  return name === "AbortError" || name === "ResponseAborted";
}

/** AI SDK 7 calls onError with `{ callId, error }`. */
export function reportedError(event: unknown): unknown {
  return typeof event === "object" && event !== null && "error" in event
    ? (event as { error: unknown }).error
    : event;
}

export function addMs(startedAt: Date, durationMs: number | undefined): Date {
  return typeof durationMs === "number"
    ? new Date(startedAt.getTime() + durationMs)
    : new Date();
}

export function subtractMs(
  endedAt: Date,
  durationMs: number | undefined,
): Date {
  return typeof durationMs === "number"
    ? new Date(endedAt.getTime() - durationMs)
    : endedAt;
}

export function isV7StepStart(
  event: VercelAIStepStartEvent | VercelAIV6StepStartEvent,
): event is VercelAIStepStartEvent {
  return "callId" in event && "provider" in event && "modelId" in event;
}

/** AI SDK 7 step results carry the operation's callId; v6 ones don't. */
export function isV7StepEnd(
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

export function toolOutput(event: VercelAIToolExecutionEndEvent) {
  if (event.toolOutput.type === "tool-error") {
    return errorToolFields(event.toolOutput.error);
  }
  const softError = toolResultError(event.toolOutput.output);
  if (softError) {
    return errorToolFields(softError);
  }
  return { output: event.toolOutput.output };
}

export function v6ToolOutput(event: VercelAIV6ToolCallFinishEvent) {
  if (!event.success) {
    return errorToolFields(event.error);
  }
  const softError = toolResultError(event.output);
  if (softError) {
    return errorToolFields(softError);
  }
  return { output: event.output };
}

export function resolveDurationMs(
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
export function siblingSystem(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as { instructions?: unknown; system?: unknown };
  return instructionText(record.instructions) ?? instructionText(record.system);
}

function firstMessageRole(messages: unknown[]): unknown {
  const first = messages[0];
  if (!first || typeof first !== "object") return undefined;
  return (first as { role?: unknown }).role;
}

function firstMessageIsSystem(messages: unknown[], system: string): boolean {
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
export function resolveSystemForMessages(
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
export function withSystemMessage(
  system: string | undefined,
  messages: unknown[] | undefined,
): unknown[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  if (!system || firstMessageIsSystem(messages, system)) return messages;
  return [{ role: "system", content: system }, ...messages];
}

/** Normalize v6 system/prompt/messages into a chat message list when possible. */
export function v6NormalizedMessages(
  event: VercelAIV6StepStartEvent | VercelAIStartEvent,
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

export function v6Input(
  event: VercelAIV6StepStartEvent | VercelAIStartEvent,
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
export function rootTraceInput(input: unknown): unknown {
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
export type RunStartEvent =
  | VercelAIStartEvent
  | VercelAIStepStartEvent
  | VercelAIV6StepStartEvent
  | VercelAIModelCallStartEvent;

export function eventTraceInput(event?: RunStartEvent) {
  if (!event) return undefined;
  if ("messages" in event || "prompt" in event || "system" in event) {
    if (!("callId" in event) || "model" in event) {
      return v6Input(event as VercelAIStartEvent | VercelAIV6StepStartEvent);
    }
  }
  if ("messages" in event && event.messages) return event.messages;
  if ("prompt" in event) return (event as VercelAIStartEvent).prompt;
  return undefined;
}

/** Any event that can start or end a run's managed trace. */
export type RunEvent = RunStartEvent | VercelAIV6FinishEvent | VercelAIEndEvent;

export function eventMetadata(
  event?: RunEvent,
): Record<string, unknown> | undefined {
  return event && "metadata" in event
    ? (event.metadata ?? undefined)
    : undefined;
}

export type Identity = { threadId?: string; userId?: string };

/** The threadId and userId in `sources`, under the configured keys. */
export function readIdentity(
  sources: Array<Record<string, unknown> | undefined>,
  options: Pick<VercelAIIntegrationOptions, "threadIdKey" | "userIdKey">,
): Identity {
  return {
    threadId: lookupString(sources, [options.threadIdKey ?? "threadId"]),
    userId: lookupString(sources, [options.userIdKey ?? "userId"]),
  };
}

/**
 * The call's own threadId and userId, from the AI SDK 7 runtime context or
 * AI SDK 6 telemetry metadata.
 */
export function eventIdentity(
  event: RunEvent | undefined,
  options: Pick<VercelAIIntegrationOptions, "threadIdKey" | "userIdKey">,
): Identity {
  const runtimeContext =
    event && "runtimeContext" in event ? event.runtimeContext : undefined;
  return readIdentity([runtimeContext, eventMetadata(event)], options);
}

/**
 * The managed trace's name: the call's own `functionId`, then the
 * integration's `agentName`, as the call's threadId and userId replace the
 * integration's.
 */
export function traceName(agentName: string | undefined, event?: RunEvent) {
  const functionId =
    event && "functionId" in event && typeof event.functionId === "string"
      ? event.functionId
      : undefined;
  return functionId || agentName || "vercel-ai-agent";
}

/** Extract usage from a finish/end event when the AI SDK exposes it. */
export function eventUsage(event: {
  usage?: unknown;
  totalUsage?: unknown;
}): TokenUsage | undefined {
  return (
    normalizeTokenUsage(event.usage) ?? normalizeTokenUsage(event.totalUsage)
  );
}

export function withIntegrationAttrs(
  attributes?: Record<string, unknown>,
): Record<string, unknown> {
  return { ...INTEGRATION_ATTRS, ...(attributes ?? {}) };
}

/** Key for events without a callId: AI SDK 6 runs and caller-side calls. */
export const UNKEYED_RUN = undefined;

/**
 * The run an event belongs to. AI SDK 7 puts the operation's callId on every
 * event; AI SDK 6 sends none, so its runs share one key.
 */
export function runKey(event: unknown): string | undefined {
  const callId =
    typeof event === "object" && event !== null
      ? (event as { callId?: unknown }).callId
      : undefined;
  return typeof callId === "string" && callId ? callId : UNKEYED_RUN;
}

export type VercelAIIntegrationOptions = IntegrationClientOptions & {
  trace?: TraceContext;
  /**
   * Trace name for calls that don't set `functionId` (`telemetry.functionId`
   * on AI SDK v7, `experimental_telemetry.functionId` on v6). Default:
   * `vercel-ai-agent`.
   */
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
   * Metadata recorded on every trace. Its `threadId` and `userId` apply to
   * calls that don't set their own: through `runtimeContext` on AI SDK v7,
   * or `experimental_telemetry.metadata` on v6, which is also merged over
   * this metadata.
   */
  metadata?: Record<string, unknown>;
  /**
   * Key looked up for threadId in the call's `runtimeContext` or telemetry
   * metadata, then in this integration's metadata. Default: `threadId`. On
   * AI SDK v7, `telemetry.includeRuntimeContext` must set it to `true`.
   */
  threadIdKey?: string;
  /**
   * Key looked up for userId in the call's `runtimeContext` or telemetry
   * metadata, then in this integration's metadata. Default: `userId`. On
   * AI SDK v7, `telemetry.includeRuntimeContext` must set it to `true`.
   */
  userIdKey?: string;
};
