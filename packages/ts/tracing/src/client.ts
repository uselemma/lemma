import {
  apiKeySuffix,
  buildConfigWarnings,
  EXPECTED_INGEST_SUCCESS_STATUS,
  INGEST_PATH,
  pickResponseHeaders,
  PRODUCTION_BASE_URL,
  smokeTestConfirmHint,
} from "./debug-delivery";
import {
  isDebugModeEnabled,
  isDebugVerifyEnabled,
  lemmaDebug,
  noteDebugVerifyRemovedOnce,
} from "./debug-mode";
import {
  AWAITED_DELIVERY,
  BACKGROUND_DELIVERY,
  deliver,
  type DeliveryBudget,
  type DeliveryFailure,
  describeSendError,
  failedBeforeSending,
  ingestFailureHints,
  STRICT_DELIVERY,
  withIngestTimeout,
} from "./delivery";
import {
  reportDroppedTrace,
  reportPendingDroppedTraces,
} from "./dropped-traces";
import { readEnv } from "./env";
import { describeError, failureMessage } from "./error-message";
import { normalizeSpanTree } from "./span-tree";
import {
  type CanonicalDocument,
  type CanonicalMessage,
  type CanonicalToolCall,
  type ContentBlock,
  type FinishReason,
  type MessageContent,
  normalizeDocuments,
  normalizeFinishReason,
  type MessageNormalizationReport,
  normalizeMessagesWithReport,
  normalizeToolDefinitions,
  type ToolDefinition,
} from "./messages";
import {
  applyBeforeSend,
  applyPayloadCap,
  applySpanContentDedup,
  type DeduplicationSentinel,
  payloadBody,
  serializeWithSpanCap,
  STRUCTURAL_PAYLOAD_KEYS,
  type TruncationSentinel,
} from "./payload";
import {
  normalizeEnvironment,
  normalizeRelease,
  normalizeTags,
} from "./release";
import { stringifyTraceJson } from "./serialize";
import { shutdownTraces } from "./shutdown";
import { holdTraceForStream } from "./stream-result";
import {
  normalizeSingleLineTrimmed,
  normalizeToolCallId,
} from "./tool-call-id";
import {
  attachResultUsage,
  normalizeTokenUsage,
  toWireTokenUsage,
  type TokenUsage,
  type WireTokenUsage,
} from "./usage";
import { SDK_USER_AGENT } from "./version";

export { normalizeToolCallId } from "./tool-call-id";
export type { OperationUsageResult, TokenUsage, WireTokenUsage } from "./usage";
export {
  attachResultUsage,
  normalizeTokenUsage,
  toWireTokenUsage,
} from "./usage";
export type {
  AssistantMessage,
  CanonicalDocument,
  CanonicalMessage,
  CanonicalToolCall,
  ContentBlock,
  FinishReason,
  ImageContentBlock,
  InputRoleMessage,
  MediaContentBlock,
  MessageContent,
  NormalizeMessagesOptions,
  TextContentBlock,
  ToolDefinition,
  ToolResultMessage,
} from "./messages";
export {
  normalizeDocuments,
  normalizeFinishReason,
  normalizeMessages,
  normalizeToolDefinitions,
} from "./messages";
export {
  DEDUP_MARKER_KEY,
  STRUCTURAL_PAYLOAD_KEYS,
  TRUNCATION_MARKER_KEY,
  type DeduplicationSentinel,
  type TruncationSentinel,
} from "./payload";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export const TRACE_CONTRACT_SCHEMA_VERSION = 1 as const;

/**
 * Trace metadata key set to `true` on a run that was stopped before it ended:
 * by its caller, or by `Lemma.shutdown()`. A stopped run keeps its status
 * unset so it doesn't count as an agent failure. Namespaced so an
 * application's own `cancelled` metadata is never read as the marker.
 */
export const CANCELLED_METADATA_KEY = "lemma.cancelled";

export type BeforeSend = (payload: SdkTracePayload) => SdkTracePayload | null;

export type LemmaClientOptions = {
  apiKey?: string;
  projectId?: string;
  /**
   * The Lemma API. Defaults to `LEMMA_BASE_URL` when it is set and not empty,
   * otherwise `https://api.uselemma.ai`.
   */
  baseUrl?: string;
  /**
   * Sends every request. Each call carries `userAgent` as `User-Agent` in
   * `init.headers`; a fetch that sets its own User-Agent replaces it.
   */
  fetch?: typeof fetch;
  /**
   * `User-Agent` on every request, for a library built on this client to send
   * its own name and version. Defaults to `@uselemma/tracing/<version>`.
   */
  userAgent?: string;
  /** Deployed app version stamped on every ingest payload. */
  release?: string;
  /** Deployment environment stamped on every ingest payload (e.g. `"production"`). */
  environment?: string;
  /** Flat filter tags stamped on every ingest payload. */
  tags?: string[];
  /** Send ingest payloads compressed with `Content-Encoding: gzip`. */
  gzip?: boolean;
  /** Hook to inspect, redact, or drop (by returning `null`) each trace payload before send. */
  beforeSend?: BeforeSend;
  /**
   * Optional byte budget for each serialized trace payload; oversized content
   * fields are replaced with truncation sentinels. It measures the payload as
   * sent, not each span as ingest stores it; the client trims any span over
   * its per-span budget whether or not this is set.
   */
  maxPayloadBytes?: number;
  /** Replace child span inputs byte-identical to their parent's input with deduplication sentinels. */
  deduplicateSpanInputs?: boolean;
};

export type DebugSmokeTestResult = {
  ok: boolean;
  config: {
    baseUrl: string;
    projectId: string;
    apiKeySuffix: string;
    ingestPath: string;
    expectedSuccessStatus: number;
    warnings: string[];
  };
  ingest?: {
    status: number;
    traceId: string;
    projectId: string;
    url: string;
    responseHeaders: Record<string, string>;
    warnings: string[];
  };
  /**
   * @deprecated Never set. The smoke test no longer polls for arrival after
   * ingest; a 201 from ingest means Lemma accepted the trace. Confirm it on
   * the project's Traces page in the Lemma dashboard.
   */
  ingestStatus?: "enqueued" | "ingested" | "ready" | "not_found";
  hints: string[];
};

export type TraceOptions = {
  id?: string;
  name?: string;
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  status?: "OK" | "ERROR";
  error?: unknown;
  metadata?: Record<string, unknown>;
  threadId?: string;
  userId?: string;
  environment?: string;
  tags?: string[];
  /** Wall-clock start for the root; defaults to construction time. */
  startedAt?: Date | string;
};

export type TraceEndOptions = {
  output?: unknown;
  durationMs?: number;
  /** Wall-clock start override for the root payload (e.g. earliest child span). */
  startedAt?: Date | string;
  /** Wall-clock end for the root; defaults to `end()` call time. */
  endedAt?: Date | string;
};

export type SpanType =
  | "generation"
  | "tool"
  | "retrieval"
  | "embedding"
  | "reranker"
  | "guardrail"
  | "span";

export type SpanOptions = {
  id?: string;
  parentId?: string | null;
  parentSpanId?: string | null;
  name: string;
  type?: SpanType;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  /** `null` preserves an explicitly unknown historical start time. */
  startedAt?: Date | string | null;
  /** `null` preserves an explicitly unknown historical end time. */
  endedAt?: Date | string | null;
  durationMs?: number;
  status?: "OK" | "ERROR";
  error?: unknown;
  inputMimeType?: string;
  outputMimeType?: string;
  // Generation / embedding / reranker fields
  model?: string;
  /** Canonical provider identifier (e.g. `"openai"`, `"anthropic"`, `"google"`). */
  provider?: string;
  invocationParameters?: unknown;
  tools?: unknown;
  llmInputMessages?: unknown[];
  llmOutputMessages?: unknown[];
  finishReason?: FinishReason | string;
  timeToFirstTokenMs?: number;
  promptTemplate?: string;
  promptTemplateVariables?: unknown;
  promptTemplateVersion?: string;
  // Backward-compatible generation aliases (mapped to canonical v1 wire fields)
  /** @deprecated Use `model`. Ignored when the same call also sets `model`. */
  llmModelName?: string;
  /**
   * @deprecated Use `provider`. Ignored when the same call also sets
   * `provider`.
   */
  llmProvider?: string;
  /**
   * @deprecated Use `provider`. Ignored when the same call also sets
   * `provider` or `llmProvider`.
   */
  llmSystem?: string;
  llmInvocationParameters?: unknown;
  llmTools?: unknown;
  llmPromptTemplate?: string;
  llmPromptTemplateVariables?: unknown;
  llmPromptTemplateVersion?: string;
  // Tool fields
  toolName?: string;
  toolCallId?: string;
  toolDescription?: string;
  toolParameters?: unknown;
  /** Exact text this tool delivered to the end user. */
  userFacingMessage?: string;
  // Retrieval fields
  retrievalDocuments?: unknown[];
  // Embedding aliases
  embeddingModelName?: string;
  embeddingInvocationParameters?: unknown;
  embeddingEmbeddings?: unknown;
  // Reranker fields
  rerankerModelName?: string;
  rerankerInputDocuments?: unknown[];
  rerankerOutputDocuments?: unknown[];
  // Guardrail fields
  guardrailTriggered?: boolean;
  /**
   * Token usage for generations and embeddings. CamelCase DX; converted to
   * snake_case on the wire. Omit when the provider did not supply usage — do
   * not invent zeros. Explicit zeros are emitted so Analytics can distinguish
   * healthy zero from missing instrumentation.
   */
  usage?: TokenUsage;
};

export type GenerationOptions = Omit<
  SpanOptions,
  "type" | "toolName" | "toolCallId"
>;
export type ToolOptions = Omit<SpanOptions, "type" | "model"> & {
  /** Exact text this tool delivered to the end user. */
  userFacingMessage?: string;
};
/**
 * The result of a background tool call that an earlier trace recorded with
 * its arguments. It has no `input`: the arguments are on that earlier span.
 */
export type ToolResultOptions = {
  /** Tool identifier, the same one the original call used. */
  name: string;
  /** ID of the original call. Required. */
  toolCallId: string;
  /** What the tool returned. Omit it when `error` is set. */
  output?: unknown;
  /** Marks the result as a failure. */
  error?: unknown;
  id?: string;
  parentId?: string | null;
  metadata?: Record<string, unknown>;
};
export type RetrievalOptions = Omit<SpanOptions, "type" | "toolName" | "toolCallId">;
export type EmbeddingOptions = Omit<SpanOptions, "type" | "toolName" | "toolCallId">;
export type RerankerOptions = Omit<SpanOptions, "type" | "toolName" | "toolCallId">;
export type GuardrailOptions = Omit<SpanOptions, "type" | "toolName" | "toolCallId">;

/** Where a span recorded through the client by trace ID goes. */
type DetachedTarget = {
  /**
   * ID of a trace this client started and hasn't ended. The key is required
   * because a call without it records nothing; an `undefined` or unknown ID
   * warns and skips the call.
   */
  traceId: string | undefined;
  /** Parent span ID. When unset, `parentId` is the parent. */
  parentSpanId?: string | null;
};

export type DetachedSpanOptions = Partial<SpanOptions> & DetachedTarget;
export type DetachedGenerationOptions = Partial<GenerationOptions> &
  DetachedTarget;
export type DetachedToolOptions = Partial<ToolOptions> & DetachedTarget;

export type SdkTraceSpanPayload = {
  id?: string;
  parent_id?: string | null;
  name: string;
  type: SpanType;
  input?: unknown;
  output?: unknown;
  started_at?: string;
  ended_at?: string;
  duration_ms?: number;
  status?: "OK" | "ERROR";
  error?: string;
  input_mime_type?: string;
  output_mime_type?: string;
  metadata?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  // Generation / embedding / reranker
  model?: string;
  provider?: string;
  invocation_parameters?: Record<string, unknown>;
  tools?: ToolDefinition[];
  llm_input_messages?: CanonicalMessage[];
  llm_output_messages?: CanonicalMessage[];
  usage?: WireTokenUsage;
  finish_reason?: FinishReason;
  time_to_first_token_ms?: number;
  prompt_template?: string;
  prompt_template_variables?: Record<string, unknown>;
  prompt_template_version?: string;
  // Tool
  tool_name?: string;
  tool_call_id?: string;
  tool_description?: string;
  tool_parameters?: Record<string, unknown>;
  user_facing_message?: string;
  deferred_result?: boolean;
  // Retrieval
  retrieval_documents?: CanonicalDocument[];
  // Reranker
  reranker_input_documents?: CanonicalDocument[];
  reranker_output_documents?: CanonicalDocument[];
  // Guardrail
  guardrail_triggered?: boolean;
};

/** Lemma SDK provenance — lets Analytics attribute coverage gaps. */
export type SdkIntegration =
  | "manual"
  | "coding-agent"
  | "vercel-ai"
  | "langchain"
  | "openai-agents"
  | "mastra";

const SDK_LANGUAGE = "typescript" as const;
const SDK_INTEGRATION_ATTR = "lemma.sdk.integration";
const SDK_LANGUAGE_ATTR = "lemma.sdk.language";

export type SdkTracePayload = {
  schema_version: typeof TRACE_CONTRACT_SCHEMA_VERSION;
  project_id: string;
  trace: {
    id?: string;
    name: string;
    input?: unknown;
    output?: unknown;
    status?: "OK" | "ERROR";
    error?: string;
    thread_id?: string;
    user_id?: string;
    release?: string;
    environment?: string;
    tags?: string[];
    started_at: string;
    ended_at?: string;
    duration_ms?: number;
    metadata?: Record<string, unknown>;
    spans: SdkTraceSpanPayload[];
  };
};

type DebugSpanSummary = {
  index?: number;
  id?: string;
  parentId?: string | null;
  name: string;
  type: SpanType;
  status?: "OK" | "ERROR";
  durationMs?: number;
  model?: string;
  hasInput: boolean;
  hasOutput: boolean;
  hasError: boolean;
};

const FINISH_REASON_ERROR_MESSAGE =
  'Model call ended with finishReason "error"';

function required(value: string | undefined, envName: string): string {
  if (value?.trim()) return value.trim();
  throw new Error(`@uselemma/tracing: Missing ${envName}`);
}

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

const RFC3339_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function iso(
  value: Date | string | null | undefined,
): string | null | undefined {
  if (value == null) return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return RFC3339_TIMESTAMP_RE.test(trimmed) ? trimmed : parsed.toISOString();
}

function firstTrimmed(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = normalizeSingleLineTrimmed(value);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

function firstNonBlank(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = nonBlankString(value);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

function cloneForTransform<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== "object") return value;
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof URL ||
    value instanceof Error ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
    return value;
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) return value;
  if (seen.has(value)) return seen.get(value) as T;

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (let i = 0; i < value.length; i += 1) {
      copy[i] = cloneForTransform(value[i], seen);
    }
    return copy as unknown as T;
  }

  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = cloneForTransform(entry, seen);
  }
  return copy as T;
}

function timestampMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms =
    value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function elapsedMs(
  start: Date | string | null | undefined,
  end: Date | string | null | undefined,
): number | undefined {
  const startMs = timestampMs(start);
  const endMs = timestampMs(end);
  if (startMs == null || endMs == null) return undefined;
  return Math.max(0, endMs - startMs);
}

function summarizeSpanForDebug(
  span: SdkTraceSpanPayload,
  index?: number,
): DebugSpanSummary {
  return Object.fromEntries(
    Object.entries({
      index,
      id: span.id,
      parentId: span.parent_id,
      name: span.name,
      type: span.type,
      status: span.status,
      durationMs: span.duration_ms,
      model: span.model,
      hasInput: span.input !== undefined || span.llm_input_messages !== undefined,
      hasOutput:
        span.output !== undefined || span.llm_output_messages !== undefined,
      hasError: Boolean(span.error),
    }).filter(([, value]) => value !== undefined),
  ) as DebugSpanSummary;
}

function resolveUsage(options: SpanOptions): TokenUsage | undefined {
  return normalizeTokenUsage(options.usage);
}

function spanAttributes(
  options: SpanOptions,
): Record<string, unknown> {
  const callerAttributes = options.attributes ?? {};
  const integration =
    typeof callerAttributes[SDK_INTEGRATION_ATTR] === "string" &&
    callerAttributes[SDK_INTEGRATION_ATTR].trim()
      ? callerAttributes[SDK_INTEGRATION_ATTR]
      : ("manual" as SdkIntegration);
  return {
    ...callerAttributes,
    [SDK_LANGUAGE_ATTR]: SDK_LANGUAGE,
    [SDK_INTEGRATION_ATTR]: integration,
  };
}

function isSameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return stringifyTraceJson(a) === stringifyTraceJson(b);
}

function isRedundantGenerationInput(
  rawInput: unknown,
  rawMessages: unknown[] | undefined,
  canonicalMessages: CanonicalMessage[] | undefined,
): boolean {
  if (rawInput === undefined) return true;
  if (!canonicalMessages) return false;
  if (isSameJson(rawInput, rawMessages) || isSameJson(rawInput, canonicalMessages)) {
    return true;
  }
  if (
    canonicalMessages.length === 1 &&
    canonicalMessages[0]!.role === "user" &&
    typeof canonicalMessages[0]!.content === "string" &&
    rawInput === canonicalMessages[0]!.content
  ) {
    return true;
  }
  return false;
}

function isRedundantGenerationOutput(
  rawOutput: unknown,
  rawMessages: unknown[] | undefined,
  canonicalMessages: CanonicalMessage[] | undefined,
): boolean {
  if (rawOutput === undefined) return true;
  if (!canonicalMessages) return false;
  if (
    isSameJson(rawOutput, rawMessages) ||
    isSameJson(rawOutput, canonicalMessages)
  ) {
    return true;
  }
  if (
    canonicalMessages.length === 1 &&
    canonicalMessages[0]!.role === "assistant" &&
    !canonicalMessages[0]!.tool_calls?.length &&
    typeof canonicalMessages[0]!.content === "string" &&
    rawOutput === canonicalMessages[0]!.content
  ) {
    return true;
  }
  return false;
}

/**
 * The contract's conditions for `deferred_result` on a tool span: a call id,
 * an output or error, and neither input nor user-facing message. A span that
 * misses one is sent as an ordinary tool span, so ingest keeps the trace.
 */
function meetsDeferredResultContract(span: SdkTraceSpanPayload): boolean {
  return (
    span.tool_call_id !== undefined &&
    (span.output !== undefined || span.error !== undefined) &&
    span.input === undefined &&
    span.user_facing_message === undefined
  );
}

/**
 * The generation message lists that normalizing changed, for the debug line
 * {@link debugMessageReports} writes.
 */
type GenerationMessageReports = {
  llmInputMessages?: MessageNormalizationReport;
  llmOutputMessages?: MessageNormalizationReport;
};

function changedMessages(report: MessageNormalizationReport): boolean {
  return (
    report.droppedItems > 0 ||
    report.defaultedRoles > 0 ||
    report.madeUpToolCallIds > 0
  );
}

function debugMessageReports(
  traceId: string,
  span: SdkTraceSpanPayload,
  reports: GenerationMessageReports,
) {
  if (!reports.llmInputMessages && !reports.llmOutputMessages) return;
  lemmaDebug("client", "generation messages normalized", {
    traceId,
    spanId: span.id,
    name: span.name,
    ...reports,
  });
}

/**
 * Build a span's wire payload. `messageReports` receives what normalizing a
 * generation's message lists dropped or filled in.
 */
function normalizeSpan(
  options: SpanOptions,
  fallbackType: SpanType,
  messageReports?: GenerationMessageReports,
): SdkTraceSpanPayload {
  const type: SpanType = options.type ?? fallbackType;
  const startedAt =
    options.startedAt === undefined ? new Date() : options.startedAt;
  const endedAt = options.endedAt === undefined ? new Date() : options.endedAt;

  const finishReason =
    type === "generation"
      ? normalizeFinishReason(options.finishReason)
      : undefined;

  const rawError = failureMessage(options.error) ?? undefined;
  const error =
    rawError ??
    (finishReason === "error" ? FINISH_REASON_ERROR_MESSAGE : undefined);
  const status: "OK" | "ERROR" | undefined = error
    ? "ERROR"
    : options.status === "OK" || options.status === "ERROR"
      ? options.status
      : undefined;
  const isError = status === "ERROR" || error !== undefined;

  const span: SdkTraceSpanPayload = {
    name: nonBlankString(options.name) ?? type,
    type,
    attributes: spanAttributes(options),
  };

  const id = nonBlankString(options.id);
  if (id !== undefined) span.id = id;

  const rawParentId =
    options.parentId !== undefined ? options.parentId : options.parentSpanId;
  if (rawParentId === null) {
    span.parent_id = null;
  } else {
    const parentId = nonBlankString(rawParentId);
    if (parentId !== undefined) span.parent_id = parentId;
  }

  if (startedAt !== null && startedAt !== undefined) {
    const startedIso = iso(startedAt);
    if (startedIso) span.started_at = startedIso;
  }
  if (endedAt !== null && endedAt !== undefined) {
    const endedIso = iso(endedAt);
    if (endedIso) span.ended_at = endedIso;
  }

  const durationMs = nonNegativeNumber(options.durationMs);
  if (durationMs !== undefined) span.duration_ms = durationMs;

  if (status !== undefined) span.status = status;
  if (error !== undefined) span.error = error;

  const inputMimeType = normalizeSingleLineTrimmed(options.inputMimeType);
  if (inputMimeType !== undefined) span.input_mime_type = inputMimeType;
  const outputMimeType = normalizeSingleLineTrimmed(options.outputMimeType);
  if (outputMimeType !== undefined) span.output_mime_type = outputMimeType;

  const metadata = asPlainObject(options.metadata);
  if (metadata !== undefined) span.metadata = metadata;

  const provider = firstTrimmed(
    options.provider,
    options.llmProvider,
    options.llmSystem,
  );
  const usage = toWireTokenUsage(resolveUsage(options));

  if (type === "generation") {
    const model = firstNonBlank(options.model, options.llmModelName);
    if (model !== undefined) span.model = model;
    if (provider !== undefined) span.provider = provider;

    const invocationParameters = asPlainObject(
      options.invocationParameters ?? options.llmInvocationParameters,
    );
    if (invocationParameters !== undefined) {
      span.invocation_parameters = invocationParameters;
    }

    const tools = normalizeToolDefinitions(options.tools ?? options.llmTools);
    if (tools !== undefined) span.tools = tools;

    const inputMessages = Array.isArray(options.llmInputMessages)
      ? normalizeMessagesWithReport(options.llmInputMessages)
      : undefined;
    const llmInputMessages = inputMessages?.messages;
    if (llmInputMessages !== undefined) {
      span.llm_input_messages = llmInputMessages;
    }
    if (
      messageReports &&
      inputMessages &&
      changedMessages(inputMessages.report)
    ) {
      messageReports.llmInputMessages = inputMessages.report;
    }

    const outputMessages = Array.isArray(options.llmOutputMessages)
      ? normalizeMessagesWithReport(options.llmOutputMessages, {
          defaultRole: "assistant",
        })
      : undefined;
    const llmOutputMessages = outputMessages?.messages;
    if (llmOutputMessages !== undefined) {
      span.llm_output_messages = llmOutputMessages;
    }
    if (
      messageReports &&
      outputMessages &&
      changedMessages(outputMessages.report)
    ) {
      messageReports.llmOutputMessages = outputMessages.report;
    }

    if (usage !== undefined) span.usage = usage;
    if (finishReason !== undefined) span.finish_reason = finishReason;

    const ttft = nonNegativeNumber(options.timeToFirstTokenMs);
    if (ttft !== undefined) {
      const bound =
        durationMs ??
        (span.started_at !== undefined && span.ended_at !== undefined
          ? elapsedMs(span.started_at, span.ended_at)
          : undefined);
      span.time_to_first_token_ms =
        bound !== undefined ? Math.min(ttft, bound) : ttft;
    }

    const promptTemplate = options.promptTemplate ?? options.llmPromptTemplate;
    if (typeof promptTemplate === "string") {
      span.prompt_template = promptTemplate;
    }

    const promptTemplateVariables = asPlainObject(
      options.promptTemplateVariables ?? options.llmPromptTemplateVariables,
    );
    if (promptTemplateVariables !== undefined) {
      span.prompt_template_variables = promptTemplateVariables;
    }

    const promptTemplateVersion = normalizeSingleLineTrimmed(
      options.promptTemplateVersion ?? options.llmPromptTemplateVersion,
    );
    if (promptTemplateVersion !== undefined) {
      span.prompt_template_version = promptTemplateVersion;
    }

    if (
      !isRedundantGenerationInput(
        options.input,
        options.llmInputMessages,
        llmInputMessages,
      )
    ) {
      span.input = options.input;
    }
    if (
      !isError &&
      !isRedundantGenerationOutput(
        options.output,
        options.llmOutputMessages,
        llmOutputMessages,
      )
    ) {
      span.output = options.output;
    }
  } else {
    if (options.input !== undefined) span.input = options.input;
    if (!isError && options.output !== undefined) span.output = options.output;

    if (type === "tool") {
      const toolName = normalizeSingleLineTrimmed(options.toolName);
      if (toolName !== undefined) span.tool_name = toolName;
      const toolCallId = normalizeToolCallId(options.toolCallId);
      if (toolCallId !== undefined) span.tool_call_id = toolCallId;
      if (typeof options.toolDescription === "string") {
        span.tool_description = options.toolDescription;
      }
      const toolParameters = asPlainObject(options.toolParameters);
      if (toolParameters !== undefined) span.tool_parameters = toolParameters;
      if (typeof options.userFacingMessage === "string") {
        span.user_facing_message = options.userFacingMessage;
      }
    } else if (type === "retrieval") {
      const docs = normalizeDocuments(options.retrievalDocuments);
      if (docs !== undefined) span.retrieval_documents = docs;
    } else if (type === "embedding") {
      const model = nonBlankString(options.model ?? options.embeddingModelName);
      if (model !== undefined) span.model = model;
      if (provider !== undefined) span.provider = provider;
      const invocationParameters = asPlainObject(
        options.invocationParameters ?? options.embeddingInvocationParameters,
      );
      if (invocationParameters !== undefined) {
        span.invocation_parameters = invocationParameters;
      }
      if (usage !== undefined) span.usage = usage;
    } else if (type === "reranker") {
      const model = nonBlankString(options.model ?? options.rerankerModelName);
      if (model !== undefined) span.model = model;
      if (provider !== undefined) span.provider = provider;
      const inputDocs = normalizeDocuments(options.rerankerInputDocuments);
      if (inputDocs !== undefined) span.reranker_input_documents = inputDocs;
      const outputDocs = normalizeDocuments(options.rerankerOutputDocuments);
      if (outputDocs !== undefined) span.reranker_output_documents = outputDocs;
    } else if (type === "guardrail") {
      if (typeof options.guardrailTriggered === "boolean") {
        span.guardrail_triggered = options.guardrailTriggered;
      }
    }
  }

  return span;
}

/** Replace all own enumerable properties of `target` with `source`. */
function replaceSpanPayload(
  target: SdkTraceSpanPayload,
  source: SdkTraceSpanPayload,
) {
  for (const key of Object.keys(target)) {
    delete (target as Record<string, unknown>)[key];
  }
  Object.assign(target, source);
}

async function gzipString(body: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(body);
  if (typeof CompressionStream === "undefined") {
    throw new Error(
      "@uselemma/tracing: gzip compression requires CompressionStream support in this runtime",
    );
  }
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function warnNoop(message: string) {
  console.warn(`@uselemma/tracing: ${message}`);
}

function isTraceEndOptions(value: unknown): value is TraceEndOptions {
  return (
    typeof value === "object" &&
    value !== null &&
    ("output" in value ||
      "durationMs" in value ||
      "startedAt" in value ||
      "endedAt" in value)
  );
}

function coerceDate(value: Date | string | undefined): Date | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export class SpanHandle {
  readonly id: string;
  private readonly payload: SdkTraceSpanPayload;

  constructor(
    private readonly trace: TraceContext,
    private readonly options: SpanOptions,
    payload?: SdkTraceSpanPayload,
    private ended = false,
  ) {
    this.id = options.id ?? crypto.randomUUID();
    this.payload =
      payload ??
      this.trace.addSpan({
        ...this.options,
        id: this.id,
        startedAt: this.options.startedAt ?? new Date(),
        endedAt: this.options.endedAt ?? null,
      });
    this.trace.registerSpanHandle(this);
  }

  end(options: Omit<SpanOptions, "id" | "name" | "type" | "startedAt"> = {}) {
    if (this.ended) return;
    this.ended = true;
    const messageReports: GenerationMessageReports = {};
    const next = normalizeSpan(
      {
        ...this.options,
        ...options,
        id: this.id,
        startedAt: this.options.startedAt,
        endedAt: options.endedAt ?? new Date(),
        // Prefer a resolved response model passed to end() over start-time model,
        // without letting undefined/blank erase start-time model or letting
        // deprecated llmModelName override an explicit model.
        model: firstNonBlank(
          options.model,
          this.options.model,
          options.llmModelName,
          this.options.llmModelName,
        ),
        // Prefer end-time provider when non-blank, otherwise keep start-time provider.
        provider: firstTrimmed(
          options.provider,
          options.llmProvider,
          options.llmSystem,
          this.options.provider,
          this.options.llmProvider,
          this.options.llmSystem,
        ),
        // Keep a start-time toolCallId when end() omits or blanks it; fill in
        // at end when unset (e.g. OpenAI Agents recovering call_id on span end).
        toolCallId:
          normalizeToolCallId(this.options.toolCallId) ??
          normalizeToolCallId(options.toolCallId),
      },
      this.options.type ?? "span",
      messageReports,
    );
    replaceSpanPayload(this.payload, next);
    this.trace.spanEnded(this.payload);
    debugMessageReports(this.trace.id, this.payload, messageReports);
    this.trace.changed();
  }

  /**
   * Close this span as failed if it is still open.
   *
   * @internal
   */
  failUnfinished(error: string, endedAt: Date) {
    this.endUnfinished(endedAt, error);
  }

  /**
   * Close this span without an error if it is still open, for a trace sent
   * before its run ended: the stop says nothing about how the call would
   * have ended.
   *
   * @internal
   */
  closeUnfinished(endedAt: Date) {
    this.endUnfinished(endedAt);
  }

  /**
   * End this span if it is still open, as failed when `error` is given. A
   * no-op once ended, so a completed span is never rewritten. The end is
   * never before the start.
   *
   * @internal
   */
  private endUnfinished(endedAt: Date, error?: string) {
    if (this.ended) return;
    const startedMs = timestampMs(this.payload.started_at);
    const closedAt =
      startedMs != null && startedMs > endedAt.getTime()
        ? new Date(startedMs)
        : endedAt;
    this.end(
      error === undefined
        ? { endedAt: closedAt }
        : { status: "ERROR", error, endedAt: closedAt },
    );
  }

  /**
   * Fill input or output after end() when a child model call finishes later.
   * Input is written only while this span still has none. Output is replaced
   * when the span did not carry its own output and did not fail.
   */
  fillContainerIo(input: unknown, output: unknown, ownOutput: boolean) {
    if (!this.ended) return;
    if (this.payload.input === undefined && input !== undefined) {
      this.payload.input = input;
    }
    const isError =
      this.payload.status === "ERROR" || this.payload.error !== undefined;
    if (!ownOutput && !isError && output !== undefined) {
      this.payload.output = output;
    }
    this.trace.changed();
  }

  /**
   * Extend this span's end time if a child finished later.
   * Only applies after end() — open parents are left alone so a later end()
   * cannot overwrite a premature extension with a shorter duration.
   */
  ensureEndedAt(endedAt: Date | string) {
    if (!this.ended) return;
    const nextEnd = timestampMs(endedAt);
    const startedMs = timestampMs(this.payload.started_at);
    if (nextEnd == null || startedMs == null) return;
    const currentEnd = timestampMs(this.payload.ended_at) ?? startedMs;
    if (nextEnd <= currentEnd) return;
    this.payload.ended_at = new Date(nextEnd).toISOString();
    this.payload.duration_ms = Math.max(0, nextEnd - startedMs);
    this.trace.changed();
  }

  startSpan(name: string): SpanHandle;
  startSpan(options: Omit<SpanOptions, "endedAt">): SpanHandle;
  startSpan(options: string | Omit<SpanOptions, "endedAt">): SpanHandle {
    const spanOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startSpan({
      ...spanOptions,
      parentId: spanOptions.parentId ?? this.id,
    });
  }

  startGeneration(name: string): SpanHandle;
  startGeneration(
    options: Omit<GenerationOptions, "endedAt" | "type">,
  ): SpanHandle;
  startGeneration(
    options: string | Omit<GenerationOptions, "endedAt" | "type">,
  ): SpanHandle {
    const generationOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startGeneration({
      ...generationOptions,
      parentId: generationOptions.parentId ?? this.id,
    });
  }

  startTool(name: string): SpanHandle;
  startTool(options: Omit<ToolOptions, "endedAt" | "type">): SpanHandle;
  startTool(
    options: string | Omit<ToolOptions, "endedAt" | "type">,
  ): SpanHandle {
    const toolOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startTool({
      ...toolOptions,
      parentId: toolOptions.parentId ?? this.id,
    });
  }

  startRetrieval(name: string): SpanHandle;
  startRetrieval(
    options: Omit<RetrievalOptions, "endedAt" | "type">,
  ): SpanHandle;
  startRetrieval(
    options: string | Omit<RetrievalOptions, "endedAt" | "type">,
  ): SpanHandle {
    const retrievalOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startRetrieval({
      ...retrievalOptions,
      parentId: retrievalOptions.parentId ?? this.id,
    });
  }

  startEmbedding(name: string): SpanHandle;
  startEmbedding(
    options: Omit<EmbeddingOptions, "endedAt" | "type">,
  ): SpanHandle;
  startEmbedding(
    options: string | Omit<EmbeddingOptions, "endedAt" | "type">,
  ): SpanHandle {
    const embeddingOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startEmbedding({
      ...embeddingOptions,
      parentId: embeddingOptions.parentId ?? this.id,
    });
  }

  startReranker(name: string): SpanHandle;
  startReranker(
    options: Omit<RerankerOptions, "endedAt" | "type">,
  ): SpanHandle;
  startReranker(
    options: string | Omit<RerankerOptions, "endedAt" | "type">,
  ): SpanHandle {
    const rerankerOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startReranker({
      ...rerankerOptions,
      parentId: rerankerOptions.parentId ?? this.id,
    });
  }

  startGuardrail(name: string): SpanHandle;
  startGuardrail(
    options: Omit<GuardrailOptions, "endedAt" | "type">,
  ): SpanHandle;
  startGuardrail(
    options: string | Omit<GuardrailOptions, "endedAt" | "type">,
  ): SpanHandle {
    const guardrailOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.startGuardrail({
      ...guardrailOptions,
      parentId: guardrailOptions.parentId ?? this.id,
    });
  }

  recordSpan(name: string): SpanHandle;
  recordSpan(options: SpanOptions): SpanHandle;
  recordSpan(options: string | SpanOptions): SpanHandle {
    const spanOptions =
      typeof options === "string" ? { name: options } : options;
    return this.trace.recordSpan({
      ...spanOptions,
      parentId: spanOptions.parentId ?? this.id,
    });
  }

  recordGeneration(options: string | GenerationOptions) {
    const generationOptions =
      typeof options === "string" ? { name: options } : options;
    this.trace.recordGeneration({
      ...generationOptions,
      parentId: generationOptions.parentId ?? this.id,
    });
  }

  recordTool(options: string | ToolOptions) {
    const toolOptions =
      typeof options === "string" ? { name: options } : options;
    this.trace.recordTool({
      ...toolOptions,
      parentId: toolOptions.parentId ?? this.id,
    });
  }

  /** Records a deferred tool result under this span. See {@link TraceContext.recordToolResult}. */
  recordToolResult(options: ToolResultOptions) {
    this.trace.recordToolResult({
      ...options,
      parentId: options.parentId ?? this.id,
    });
  }

  recordRetrieval(options: string | RetrievalOptions) {
    const retrievalOptions =
      typeof options === "string" ? { name: options } : options;
    this.trace.recordRetrieval({
      ...retrievalOptions,
      parentId: retrievalOptions.parentId ?? this.id,
    });
  }

  recordEmbedding(options: string | EmbeddingOptions) {
    const embeddingOptions =
      typeof options === "string" ? { name: options } : options;
    this.trace.recordEmbedding({
      ...embeddingOptions,
      parentId: embeddingOptions.parentId ?? this.id,
    });
  }

  recordReranker(options: string | RerankerOptions) {
    const rerankerOptions =
      typeof options === "string" ? { name: options } : options;
    this.trace.recordReranker({
      ...rerankerOptions,
      parentId: rerankerOptions.parentId ?? this.id,
    });
  }

  recordGuardrail(options: string | GuardrailOptions) {
    const guardrailOptions =
      typeof options === "string" ? { name: options } : options;
    this.trace.recordGuardrail({
      ...guardrailOptions,
      parentId: guardrailOptions.parentId ?? this.id,
    });
  }

  /** @deprecated Use startSpan() or recordSpan(). */
  span(name: string): SpanHandle;
  span(options: SpanOptions): SpanHandle;
  span(options: string | SpanOptions): SpanHandle {
    return typeof options === "string"
      ? this.startSpan(options)
      : this.recordSpan(options);
  }

  /** @deprecated Use recordGeneration() or startGeneration(). */
  generation(options: string | GenerationOptions) {
    this.recordGeneration(options);
  }

  /** @deprecated Use recordTool() or startTool(). */
  tool(options: string | ToolOptions) {
    this.recordTool(options);
  }
}

export class NoopSpanHandle {
  readonly id = "";

  end() {}

  /** @internal */
  failUnfinished(_error: string, _endedAt: Date) {}

  /** @internal */
  closeUnfinished(_endedAt: Date) {}

  ensureEndedAt(_endedAt: Date | string) {}

  startSpan(): NoopSpanHandle {
    return this;
  }

  startGeneration(): NoopSpanHandle {
    return this;
  }

  startTool(): NoopSpanHandle {
    return this;
  }

  startRetrieval(): NoopSpanHandle {
    return this;
  }

  startEmbedding(): NoopSpanHandle {
    return this;
  }

  startReranker(): NoopSpanHandle {
    return this;
  }

  startGuardrail(): NoopSpanHandle {
    return this;
  }

  recordSpan(): NoopSpanHandle {
    return this;
  }

  recordGeneration() {}

  recordTool() {}

  recordToolResult() {}

  recordRetrieval() {}

  recordEmbedding() {}

  recordReranker() {}

  recordGuardrail() {}

  span(): NoopSpanHandle {
    return this;
  }

  generation() {}

  tool() {}
}

export class TraceContext {
  private readonly spans: SdkTraceSpanPayload[] = [];
  private readonly spanHandles = new Map<string, SpanHandle>();
  /** Boxed, so an output set to undefined still counts as set. */
  private rootOutput: { value: unknown } | undefined;
  private traceError: string | undefined;
  private traceStatus: "OK" | "ERROR" | undefined;
  /** Set by {@link markPayloadFinal}; cleared by the first change after it. */
  private sent = false;
  /**
   * A shallow copy of the caller's options: the setters write here, and a
   * caller may pass one options object to many traces, which must not share
   * the generated id or each other's input.
   */
  private readonly options: TraceOptions;
  readonly id: string;

  constructor(
    options: TraceOptions,
    private onChange?: () => void,
  ) {
    this.id = options.id ?? crypto.randomUUID();
    this.options = { ...options, name: options.name ?? "trace", id: this.id };
    this.rootOutput =
      options.output === undefined ? undefined : { value: options.output };
    this.traceError = failureMessage(options.error) ?? undefined;
    this.traceStatus = options.status;
  }

  input(value: unknown) {
    this.options.input = value;
    this.changed();
  }

  output(value: unknown) {
    this.rootOutput = { value };
    this.changed();
  }

  /**
   * Whether the root output was set through options or `output()`.
   *
   * @internal
   */
  get hasOutput(): boolean {
    return this.rootOutput !== undefined;
  }

  threadId(value: string | undefined) {
    this.options.threadId = value;
    this.changed();
  }

  userId(value: string | undefined) {
    this.options.userId = value;
    this.changed();
  }

  environment(value: string | undefined) {
    this.options.environment = value;
    this.changed();
  }

  tags(value: string[] | undefined) {
    this.options.tags = value;
    this.changed();
  }

  duration(durationMs: number) {
    this.options.durationMs = durationMs;
    this.changed();
  }

  fail(error: unknown) {
    this.traceError = failureMessage(error) ?? undefined;
    this.changed();
  }

  /**
   * Close the spans still open and, unless the trace failed, mark it
   * cancelled, so a run stopped before it ended is sent without counting as
   * an agent failure.
   *
   * @internal
   */
  interrupt(endedAt: Date) {
    for (const handle of this.spanHandles.values()) {
      handle.closeUnfinished(endedAt);
    }
    if (this.traceError !== undefined || this.traceStatus === "ERROR") return;
    this.options.metadata = {
      ...asPlainObject(this.options.metadata),
      [CANCELLED_METADATA_KEY]: true,
    };
    this.changed();
  }

  /** Root identity for a versioned turn context token. */
  identity(): {
    name: string;
    threadId?: string;
    userId?: string;
  } {
    return {
      name: this.options.name ?? "trace",
      threadId: this.options.threadId,
      userId: this.options.userId,
    };
  }

  registerSpanHandle(handle: SpanHandle) {
    this.spanHandles.set(handle.id, handle);
  }

  spanHandle(id: string): SpanHandle | undefined {
    return this.spanHandles.get(id);
  }

  hasSpan(id: string): boolean {
    return this.spans.some((span) => span.id === id);
  }

  changed() {
    if (this.sent) {
      this.sent = false;
      lemmaDebug(
        "client",
        "trace changed after its final payload was built; not delivered",
        {
          traceId: this.id,
        },
      );
    }
    this.onChange?.();
  }

  /**
   * Marks that this trace's payload won't be built again: an automatic send
   * builds it once and never rebuilds it, and a strict send can be retried
   * with a rebuilt payload until it succeeds. Debug mode then logs the first
   * later change, which isn't delivered.
   *
   * @internal
   */
  markPayloadFinal() {
    this.sent = true;
  }

  setChangeHandler(onChange: () => void) {
    this.onChange = onChange;
  }

  private debugSpan(event: string, span: SdkTraceSpanPayload) {
    lemmaDebug("client", event, {
      traceId: this.id,
      span: summarizeSpanForDebug(span),
    });
  }

  addSpan(options: SpanOptions, event = "span started"): SdkTraceSpanPayload {
    return this.pushSpan(normalizeSpan(options, "span"), event);
  }

  /**
   * Store a normalized span. Pass `messageReports` only for a span's final
   * payload: an open span's messages are normalized again when it ends.
   */
  private pushSpan(
    span: SdkTraceSpanPayload,
    event: string,
    messageReports?: GenerationMessageReports,
  ): SdkTraceSpanPayload {
    this.spans.push(span);
    this.debugSpan(event, span);
    if (messageReports) debugMessageReports(this.id, span, messageReports);
    this.changed();
    return span;
  }

  spanEnded(span: SdkTraceSpanPayload) {
    this.debugSpan("span ended", span);
  }

  recordSpan(name: string): SpanHandle;
  recordSpan(options: SpanOptions): SpanHandle;
  recordSpan(options: string | SpanOptions): SpanHandle {
    if (typeof options === "string") {
      return this.startSpan({ name: options });
    }
    const spanId = options.id ?? crypto.randomUUID();
    const messageReports: GenerationMessageReports = {};
    const span = this.pushSpan(
      normalizeSpan({ ...options, id: spanId }, "span", messageReports),
      "span recorded",
      messageReports,
    );
    return new SpanHandle(
      this,
      {
        ...options,
        id: spanId,
        startedAt: span.started_at,
        endedAt: span.ended_at,
      },
      span,
      true,
    );
  }

  recordGeneration(options: string | GenerationOptions) {
    const generationOptions =
      typeof options === "string" ? { name: options } : options;
    const messageReports: GenerationMessageReports = {};
    this.pushSpan(
      normalizeSpan(
        { ...generationOptions, type: "generation" },
        "generation",
        messageReports,
      ),
      "span recorded",
      messageReports,
    );
  }

  recordTool(options: string | ToolOptions) {
    const toolOptions =
      typeof options === "string" ? { name: options } : options;
    const span = normalizeSpan({ ...toolOptions, type: "tool" }, "tool");
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  /**
   * Records the result of a background tool call that arrives after the trace
   * that made the call has ended. Record the call itself with `recordTool()`
   * or `startTool()` in the trace where the model requested it, with its
   * arguments, and pass the same `toolCallId` here.
   *
   * Use it only for such results. A tool that starts and finishes inside one
   * trace is a single tool span with both input and output.
   *
   * A result with a blank `toolCallId`, or with neither `output` nor `error`,
   * is recorded as an ordinary tool span.
   */
  recordToolResult(options: ToolResultOptions) {
    const span = normalizeSpan(
      {
        id: options.id,
        parentId: options.parentId,
        name: options.name,
        toolName: options.name,
        toolCallId: options.toolCallId,
        output: options.output,
        error: options.error,
        metadata: options.metadata,
        type: "tool",
      },
      "tool",
    );
    if (meetsDeferredResultContract(span)) span.deferred_result = true;
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  recordRetrieval(options: string | RetrievalOptions) {
    const retrievalOptions =
      typeof options === "string" ? { name: options } : options;
    const span = normalizeSpan(
      { ...retrievalOptions, type: "retrieval" },
      "retrieval",
    );
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  recordEmbedding(options: string | EmbeddingOptions) {
    const embeddingOptions =
      typeof options === "string" ? { name: options } : options;
    const span = normalizeSpan(
      { ...embeddingOptions, type: "embedding" },
      "embedding",
    );
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  recordReranker(options: string | RerankerOptions) {
    const rerankerOptions =
      typeof options === "string" ? { name: options } : options;
    const span = normalizeSpan(
      { ...rerankerOptions, type: "reranker" },
      "reranker",
    );
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  recordGuardrail(options: string | GuardrailOptions) {
    const guardrailOptions =
      typeof options === "string" ? { name: options } : options;
    const span = normalizeSpan(
      { ...guardrailOptions, type: "guardrail" },
      "guardrail",
    );
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  startSpan(name: string): SpanHandle;
  startSpan(options: Omit<SpanOptions, "endedAt">): SpanHandle;
  startSpan(options: string | Omit<SpanOptions, "endedAt">): SpanHandle {
    const spanOptions =
      typeof options === "string" ? { name: options } : options;
    return new SpanHandle(this, {
      ...spanOptions,
      id: spanOptions.id ?? crypto.randomUUID(),
      startedAt: spanOptions.startedAt ?? new Date(),
    });
  }

  startGeneration(
    options: Omit<GenerationOptions, "endedAt" | "type">,
  ): SpanHandle {
    return this.startSpan({ ...options, type: "generation" });
  }

  startTool(options: Omit<ToolOptions, "endedAt" | "type">): SpanHandle {
    return new SpanHandle(this, {
      ...options,
      type: "tool",
      id: options.id ?? crypto.randomUUID(),
      startedAt: options.startedAt ?? new Date(),
    });
  }

  startRetrieval(
    options: Omit<RetrievalOptions, "endedAt" | "type">,
  ): SpanHandle {
    return this.startSpan({ ...options, type: "retrieval" });
  }

  startEmbedding(
    options: Omit<EmbeddingOptions, "endedAt" | "type">,
  ): SpanHandle {
    return this.startSpan({ ...options, type: "embedding" });
  }

  startReranker(
    options: Omit<RerankerOptions, "endedAt" | "type">,
  ): SpanHandle {
    return this.startSpan({ ...options, type: "reranker" });
  }

  startGuardrail(
    options: Omit<GuardrailOptions, "endedAt" | "type">,
  ): SpanHandle {
    return this.startSpan({ ...options, type: "guardrail" });
  }

  /** @deprecated Use startSpan() or recordSpan(). */
  span(name: string): SpanHandle;
  span(options: SpanOptions): SpanHandle;
  span(options: string | SpanOptions): SpanHandle {
    return typeof options === "string"
      ? this.startSpan(options)
      : this.recordSpan(options);
  }

  /** @deprecated Use recordGeneration() or startGeneration(). */
  generation(options: string | GenerationOptions) {
    this.recordGeneration(options);
  }

  /** @deprecated Use recordTool() or startTool(). */
  tool(options: string | ToolOptions) {
    this.recordTool(options);
  }

  /**
   * Stamp operation-result token usage onto generation spans that omitted it.
   * Does not invent zeros or overwrite usage already recorded on a span.
   */
  applyGenerationUsage(result: unknown): number {
    const generations = this.spans.filter((span) => span.type === "generation");
    const stamped = attachResultUsage(generations, result);
    if (stamped > 0) this.changed();
    return stamped;
  }

  toPayload(
    projectId: string,
    startedAt: Date,
    endedAt: Date,
  ): SdkTracePayload {
    const error = this.traceError;
    const status = error ? ("ERROR" as const) : this.traceStatus;
    const isError = status === "ERROR" || error !== undefined;
    const threadId = nonBlankString(this.options.threadId);
    const userId = nonBlankString(this.options.userId);
    const environment = normalizeEnvironment(this.options.environment);
    const tags = normalizeTags(this.options.tags);
    const durationMs =
      nonNegativeNumber(this.options.durationMs) ??
      elapsedMs(startedAt, endedAt);
    const metadata = asPlainObject(this.options.metadata);

    const trace: SdkTracePayload["trace"] = {
      name: nonBlankString(this.options.name) ?? "trace",
      started_at: startedAt.toISOString(),
      ended_at: endedAt.toISOString(),
      spans: normalizeSpanTree(
        this.spans,
        isDebugModeEnabled()
          ? (span, parentId, reason) =>
              lemmaDebug("client", "span moved under the trace root", {
                traceId: this.id,
                spanId: span.id,
                name: span.name,
                parentId,
                reason,
              })
          : undefined,
      ),
    };

    const id = nonBlankString(this.options.id);
    if (id !== undefined) trace.id = id;
    if (this.options.input !== undefined) trace.input = this.options.input;
    if (!isError && this.rootOutput?.value !== undefined) {
      trace.output = this.rootOutput.value;
    }
    if (status !== undefined) trace.status = status;
    if (error !== undefined) trace.error = error;
    if (threadId !== undefined) trace.thread_id = threadId;
    if (userId !== undefined) trace.user_id = userId;
    if (environment !== undefined) trace.environment = environment;
    if (tags !== undefined) trace.tags = tags;
    if (durationMs !== undefined) trace.duration_ms = durationMs;
    if (metadata !== undefined) trace.metadata = metadata;

    return {
      schema_version: TRACE_CONTRACT_SCHEMA_VERSION,
      project_id: projectId,
      trace,
    };
  }
}

export class TraceHandle extends TraceContext {
  /** The send `end()` started; cleared when a strict send fails. */
  private sending: Promise<void> | undefined;
  /** Set by the first `end()`; a retry reuses its output and root timing. */
  private rootTiming: { startedAt: Date; endedAt: Date } | undefined;
  protected readonly startedAt: Date;

  constructor(
    options: TraceOptions,
    private readonly sendFn: (
      trace: TraceHandle,
      startedAt: Date,
      endedAt: Date,
    ) => Promise<void>,
    startedAt?: Date,
  ) {
    super(options);
    this.startedAt = startedAt ?? coerceDate(options.startedAt) ?? new Date();
  }

  end(): Promise<void>;
  end(output: unknown): Promise<void>;
  end(options: TraceEndOptions): Promise<void>;
  end(outputOrOptions?: unknown | TraceEndOptions): Promise<void> {
    if (this.sending) return this.sending;
    this.rootTiming ??= this.applyEnd(outputOrOptions, arguments.length > 0);
    const { startedAt, endedAt } = this.rootTiming;
    const sending = this.startSend(startedAt, endedAt);
    this.sending = sending;
    sending.catch(() => {
      this.sending = undefined;
    });
    return sending;
  }

  /** Apply the first `end()`'s output and duration, and fix the root timing. */
  private applyEnd(
    outputOrOptions: unknown,
    hasArgument: boolean,
  ): { startedAt: Date; endedAt: Date } {
    if (!isTraceEndOptions(outputOrOptions)) {
      if (hasArgument) this.output(outputOrOptions);
      return { startedAt: this.startedAt, endedAt: new Date() };
    }
    if ("output" in outputOrOptions) this.output(outputOrOptions.output);
    if (outputOrOptions.durationMs != null) {
      this.duration(outputOrOptions.durationMs);
    }
    return {
      startedAt: coerceDate(outputOrOptions.startedAt) ?? this.startedAt,
      endedAt: coerceDate(outputOrOptions.endedAt) ?? new Date(),
    };
  }

  /** A sendFn that throws synchronously rejects instead of throwing. */
  private startSend(startedAt: Date, endedAt: Date): Promise<void> {
    try {
      return this.sendFn(this, startedAt, endedAt);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** Whether `end()` has sent this trace, or is sending it. */
  get isEnded() {
    return this.sending !== undefined;
  }
}

/**
 * A trace handle whose `end()` delivers with the background budget, for an
 * integration that starts and ends its own trace after the run.
 *
 * @internal
 */
export function startBackgroundTrace(
  lemma: Lemma,
  options: TraceOptions,
): TraceHandle {
  return lemma.startTrace(options, BACKGROUND_DELIVERY);
}

export class Lemma {
  private readonly apiKey: string;
  private readonly projectId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  /** Identity and credentials on every request; spread last so nothing overrides them. */
  private readonly baseHeaders: Readonly<Record<string, string>>;
  private readonly release?: string;
  private readonly environment?: string;
  private readonly tags?: string[];
  private readonly gzip: boolean;
  private readonly beforeSend?: BeforeSend;
  private readonly maxPayloadBytes?: number;
  private readonly deduplicateSpanInputs: boolean;
  private readonly traces = new Map<string, TraceHandle>();
  /** Sends in flight, and callback traces held open by a returned stream. */
  private readonly pending = new Set<Promise<unknown>>();
  private configLogged = false;
  private droppedTraces = 0;

  constructor(options: LemmaClientOptions = {}) {
    this.apiKey = required(
      options.apiKey ?? readEnv(() => process.env.LEMMA_API_KEY),
      "LEMMA_API_KEY",
    );
    this.projectId = required(
      options.projectId ?? readEnv(() => process.env.LEMMA_PROJECT_ID),
      "LEMMA_PROJECT_ID",
    );
    this.baseUrl = (
      options.baseUrl ??
      (readEnv(() => process.env.LEMMA_BASE_URL)?.trim() || PRODUCTION_BASE_URL)
    ).replace(/\/+$/, "");
    const customFetch = options.fetch;
    this.fetchImpl = (input, init) => (customFetch ?? fetch)(input, init);
    this.baseHeaders = {
      "User-Agent": options.userAgent ?? SDK_USER_AGENT,
      Authorization: `Bearer ${this.apiKey}`,
    };
    this.release = normalizeRelease(
      options.release ?? readEnv(() => process.env.LEMMA_RELEASE),
    );
    this.environment = normalizeEnvironment(
      options.environment ?? readEnv(() => process.env.LEMMA_ENVIRONMENT),
    );
    this.tags = normalizeTags(options.tags);
    this.gzip = options.gzip === true;
    this.beforeSend = options.beforeSend;
    if (options.maxPayloadBytes !== undefined) {
      if (
        !Number.isFinite(options.maxPayloadBytes) ||
        options.maxPayloadBytes <= 0
      ) {
        throw new Error("@uselemma/tracing: maxPayloadBytes must be > 0");
      }
      this.maxPayloadBytes = options.maxPayloadBytes;
    }
    this.deduplicateSpanInputs = options.deduplicateSpanInputs === true;
    this.logInitConfigOnce();
  }

  /**
   * Run a one-call delivery diagnostic: config check and a minimal ingest.
   * `ok` means ingest returned 201 for the smoke trace; confirm it arrived
   * on the project's Traces page in the Lemma dashboard.
   */
  async debugSmokeTest(): Promise<DebugSmokeTestResult> {
    const configWarnings = buildConfigWarnings(this.baseUrl, this.projectId);
    const hints = [...configWarnings];
    const config = {
      baseUrl: this.baseUrl,
      projectId: this.projectId,
      apiKeySuffix: apiKeySuffix(this.apiKey),
      ingestPath: INGEST_PATH,
      expectedSuccessStatus: EXPECTED_INGEST_SUCCESS_STATUS,
      warnings: configWarnings,
    };

    const traceId = crypto.randomUUID();
    const context = new TraceContext({
      id: traceId,
      name: "lemma-debug-smoke-test",
      input: "smoke-test",
    });
    context.output("ok");
    const startedAt = new Date();
    const payload = this.stampClientDefaults(
      context.toPayload(this.projectId, startedAt, new Date()),
    );
    const body = payloadBody(payload);
    const wireBody = this.gzip ? await gzipString(body) : body;
    const url = `${this.baseUrl}${INGEST_PATH}`;

    let response: Response;
    try {
      response = await withIngestTimeout((signal) =>
        this.postIngest(wireBody, signal),
      );
    } catch (error) {
      hints.push(
        `ingest request failed (network error): ${describeSendError(error)}`,
      );
      return {
        ok: false,
        config,
        hints,
      };
    }

    const responseHeaders = pickResponseHeaders(response.headers);
    const ingestWarnings: string[] = [];
    if (response.status !== EXPECTED_INGEST_SUCCESS_STATUS) {
      ingestWarnings.push(
        `expected status ${EXPECTED_INGEST_SUCCESS_STATUS}, got ${response.status}`,
      );
      const failureBody = await withIngestTimeout(() => response.text()).catch(
        () => "",
      );
      hints.push(...ingestFailureHints(response.status, failureBody));
    }
    if (!responseHeaders["cf-ray"]) {
      hints.push(
        "missing cf-ray response header (may not be Lemma production)",
      );
    }

    const ingest = {
      status: response.status,
      traceId,
      projectId: this.projectId,
      url,
      responseHeaders,
      warnings: ingestWarnings,
    };

    if (!response.ok) {
      hints.push(`ingest failed with status ${response.status}`);
      return {
        ok: false,
        config,
        ingest,
        hints,
      };
    }

    const ok = response.status === EXPECTED_INGEST_SUCCESS_STATUS;
    if (ok) hints.push(smokeTestConfirmHint(traceId));

    return {
      ok,
      config,
      ingest,
      hints,
    };
  }

  trace(): TraceHandle;
  trace(options: TraceOptions | string): TraceHandle;
  /**
   * Run `fn` inside a trace and send the trace when it settles, then resolve
   * with its result. When `fn` returns a plain, unlocked `ReadableStream` or
   * a native async generator, this resolves at once with a wrapper of the
   * same type, and the trace is sent once the wrapper is read to the end,
   * cancelled, or fails.
   */
  trace<T>(
    options: TraceOptions | string,
    fn: (trace: TraceContext) => T | Promise<T>,
  ): Promise<T>;
  trace<T>(
    options: TraceOptions | string = {},
    fn?: (trace: TraceContext) => T | Promise<T>,
  ): TraceHandle | Promise<T> {
    const traceOptions =
      typeof options === "string" ? { name: options } : options;
    if (!fn) return this.startTrace(traceOptions, AWAITED_DELIVERY);
    const context = new TraceContext(traceOptions);
    const startedAt = new Date();
    lemmaDebug("client", "trace started", {
      traceId: context.id,
      name: traceOptions.name ?? "trace",
    });

    return (async () => {
      let result: Awaited<T>;
      try {
        result = await fn(context);
      } catch (error) {
        context.fail(error);
        await this.flushTraceAutomatic(
          context,
          startedAt,
          new Date(),
          AWAITED_DELIVERY,
        );
        throw error;
      }

      const held = holdTraceForStream(result, context, () =>
        this.flushTraceAutomatic(
          context,
          startedAt,
          new Date(),
          BACKGROUND_DELIVERY,
        ),
      );
      if (held) {
        this.track(held.sent);
        return held.stream;
      }
      if (!context.hasOutput) {
        context.output(result);
      }
      await this.flushTraceAutomatic(
        context,
        startedAt,
        new Date(),
        AWAITED_DELIVERY,
      );
      return result;
    })();
  }

  /**
   * Wait until every trace this client has started sending is delivered or
   * dropped, including each callback trace whose returned stream is still
   * being read. Never rejects. A trace handle that hasn't been ended yet is
   * not waited for. Once the dropped-trace warning window has passed, also
   * warn with the drops counted since the last warning, so they don't wait
   * for the next drop.
   */
  async flush(): Promise<void> {
    await Promise.allSettled(Array.from(this.pending));
    Lemma.reportPendingDroppedTraceWarnings({ force: false });
  }

  /**
   * How many traces this client's automatic delivery has dropped since it
   * was created, after every attempt failed or before sending: traces from
   * `trace()`, trace handles, and integrations that send with this client.
   * `ingest()` failures, which it throws, and traces `beforeSend` drops are
   * not counted. It never resets; read it after `await flush()` to include
   * every trace the flush waited for. Dropped-trace warnings and the counts
   * they log cover every client in the process.
   */
  droppedTraceCount(): number {
    return this.droppedTraces;
  }

  /**
   * Count a trace this client's automatic delivery dropped, and warn.
   *
   * @internal
   */
  recordDroppedTrace(traceId: string, cause: string): void {
    this.droppedTraces += 1;
    reportDroppedTrace(traceId, cause);
  }

  /**
   * Stop a long-running process's tracing: end every trace handle still open,
   * then wait up to `SHUTDOWN_TIMEOUT_MS` until every trace this client has
   * started sending is delivered or dropped. Never rejects.
   *
   * Each open handle is sent at once as a partial trace: its open spans close
   * without an error and its metadata gets `lemma.cancelled: true`, unless
   * `fail()` was called on it, which sends it as failed. That includes the
   * handles of framework integrations given this client. A callback trace
   * whose callback is still running isn't ended. It then logs the count of
   * dropped traces still pending at once, without waiting out the warning
   * window. The client keeps working afterwards, and calling this again is
   * safe.
   */
  async shutdown(): Promise<void> {
    await shutdownTraces(this.traces.values(), () => this.flush());
    Lemma.reportPendingDroppedTraceWarnings({ force: true });
  }

  /**
   * Warn with the drops counted since the last warning, for a flush or a
   * shutdown once its sends have settled. Without `force` it waits out the
   * warning window. Static, because the window and its count are
   * process-wide: an integration whose runs send through a caller's trace
   * handle, or that hasn't sent yet, has no client of its own.
   *
   * @internal
   */
  static reportPendingDroppedTraceWarnings(options: { force: boolean }): void {
    reportPendingDroppedTraces(options);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    const forget = () => this.pending.delete(promise);
    promise.then(forget, forget);
    return promise;
  }

  /**
   * A trace handle whose `end()` delivers within `budget`. A caller's
   * `lemma.trace()` handle uses `AWAITED_DELIVERY`; `startBackgroundTrace()`
   * uses `BACKGROUND_DELIVERY`.
   *
   * @internal
   */
  startTrace(options: TraceOptions, budget: DeliveryBudget): TraceHandle {
    const handle = new TraceHandle(
      options,
      async (trace, startedAt, endedAt) => {
        try {
          await this.flushTraceAutomatic(trace, startedAt, endedAt, budget);
        } finally {
          this.traces.delete(trace.id);
        }
      },
    );
    this.traces.set(handle.id, handle);
    lemmaDebug("client", "trace handle created", {
      traceId: handle.id,
      name: options.name ?? "trace",
    });
    return handle;
  }

  /**
   * Deliver a trace you assembled yourself, in a single request.
   */
  async ingest(
    context: TraceContext,
    options: { startedAt: Date; endedAt?: Date },
  ): Promise<void> {
    const failure = await this.sendTrace(
      context,
      options.startedAt,
      options.endedAt ?? new Date(),
      STRICT_DELIVERY,
    );
    if (failure) throw failure.error;
    context.markPayloadFinal();
  }

  recordSpan(options: DetachedSpanOptions): SpanHandle | NoopSpanHandle {
    const context = this.detachedTraceFor(options.traceId, "span");
    if (!context) return new NoopSpanHandle();
    const {
      traceId: _traceId,
      parentSpanId,
      parentId,
      ...spanOptions
    } = options;
    return context.recordSpan({
      name: "span",
      ...spanOptions,
      parentId: parentSpanId ?? parentId ?? null,
    });
  }

  recordGeneration(options: DetachedGenerationOptions) {
    const context = this.detachedTraceFor(options.traceId, "generation");
    if (!context) return;
    const {
      traceId: _traceId,
      parentSpanId,
      parentId,
      ...generationOptions
    } = options;
    context.recordGeneration({
      name: "generation",
      ...generationOptions,
      parentId: parentSpanId ?? parentId ?? null,
    });
  }

  recordTool(options: DetachedToolOptions) {
    const context = this.detachedTraceFor(options.traceId, "tool");
    if (!context) return;
    const {
      traceId: _traceId,
      parentSpanId,
      parentId,
      ...toolOptions
    } = options;
    context.recordTool({
      name: "tool",
      ...toolOptions,
      parentId: parentSpanId ?? parentId ?? null,
    });
  }

  startSpan(options: DetachedSpanOptions): SpanHandle | NoopSpanHandle {
    const context = this.detachedTraceFor(options.traceId, "span");
    if (!context) return new NoopSpanHandle();
    const {
      traceId: _traceId,
      parentSpanId,
      parentId,
      ...spanOptions
    } = options;
    return context.startSpan({
      name: "span",
      ...spanOptions,
      parentId: parentSpanId ?? parentId ?? null,
    });
  }

  startGeneration(
    options: DetachedGenerationOptions,
  ): SpanHandle | NoopSpanHandle {
    const context = this.detachedTraceFor(options.traceId, "generation");
    if (!context) return new NoopSpanHandle();
    const {
      traceId: _traceId,
      parentSpanId,
      parentId,
      ...generationOptions
    } = options;
    return context.startGeneration({
      name: "generation",
      ...generationOptions,
      parentId: parentSpanId ?? parentId ?? null,
    });
  }

  startTool(options: DetachedToolOptions): SpanHandle | NoopSpanHandle {
    const context = this.detachedTraceFor(options.traceId, "tool");
    if (!context) return new NoopSpanHandle();
    const {
      traceId: _traceId,
      parentSpanId,
      parentId,
      ...toolOptions
    } = options;
    return context.startTool({
      name: "tool",
      ...toolOptions,
      parentId: parentSpanId ?? parentId ?? null,
    });
  }

  /** @deprecated Use startSpan() or recordSpan(). */
  span(options: DetachedSpanOptions): SpanHandle | NoopSpanHandle {
    return this.recordSpan(options);
  }

  /** @deprecated Use recordGeneration() or startGeneration(). */
  generation(options: DetachedGenerationOptions) {
    this.recordGeneration(options);
  }

  /** @deprecated Use recordTool() or startTool(). */
  tool(options: DetachedToolOptions) {
    this.recordTool(options);
  }

  private detachedTraceFor(
    traceId: string | undefined,
    kind: string,
  ): TraceContext | null {
    if (!traceId) {
      warnNoop(`${kind} handle requires traceId; skipping ${kind}`);
      return null;
    }
    const trace = this.traces.get(traceId);
    if (!trace) {
      warnNoop(`unknown trace id "${traceId}"; skipping ${kind}`);
      return null;
    }
    return trace;
  }

  private logInitConfigOnce(): void {
    if (!isDebugModeEnabled() || this.configLogged) return;
    this.configLogged = true;
    const warnings = buildConfigWarnings(this.baseUrl, this.projectId);
    lemmaDebug("client", "initialized", {
      baseUrl: this.baseUrl,
      projectId: this.projectId,
      apiKey: apiKeySuffix(this.apiKey),
      ingestPath: INGEST_PATH,
      expectedSuccessStatus: EXPECTED_INGEST_SUCCESS_STATUS,
      ...(warnings.length ? { warnings } : {}),
    });
  }

  private stampClientDefaults(payload: SdkTracePayload): SdkTracePayload {
    if (this.release) payload.trace.release = this.release;
    if (this.environment && !payload.trace.environment) {
      payload.trace.environment = this.environment;
    }
    if (this.tags) {
      const merged = normalizeTags([
        ...this.tags,
        ...(payload.trace.tags ?? []),
      ]);
      if (merged) payload.trace.tags = merged;
    }
    return payload;
  }

  /**
   * Automatic SDK delivery. Retries transient failures, then fails open with
   * a rate-limited warning so Lemma being down cannot fail the caller's app.
   */
  private async flushTraceAutomatic(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
    budget: DeliveryBudget,
  ) {
    const sending = this.sendTrace(context, startedAt, endedAt, budget);
    context.markPayloadFinal();
    const failure = await sending;
    if (failure) this.recordDroppedTrace(context.id, failure.cause);
  }

  /** {@link Lemma.buildAndSend}, tracked so `flush()` waits for it. */
  private sendTrace(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
    budget: DeliveryBudget,
  ): Promise<DeliveryFailure | undefined> {
    return this.track(this.buildAndSend(context, startedAt, endedAt, budget));
  }

  /**
   * Build, send, and check one trace; undefined when it was delivered or
   * intentionally dropped by `beforeSend`.
   */
  private async buildAndSend(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
    budget: DeliveryBudget,
  ): Promise<DeliveryFailure | undefined> {
    const built = await this.buildIngestBody(context, startedAt, endedAt);
    if (!built.ok) return built;
    if (built.dropped) return undefined;
    const result = await deliver(
      (signal) => this.postIngest(built.wireBody, signal),
      { traceId: context.id, projectId: this.projectId },
      budget,
    );
    if (!result.ok) return result;
    try {
      await this.afterTraceSent(built.payload, result.response);
    } catch (error) {
      console.warn(
        `@uselemma/tracing: trace ${context.id} was delivered, but its post-send check failed: ${describeError(error)}`,
      );
    }
    return undefined;
  }

  /**
   * Build, shape (`deduplicateSpanInputs`, `beforeSend`, `maxPayloadBytes`,
   * then the per-span cap), and serialize once so retries send identical
   * bytes.
   */
  private async buildIngestBody(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
  ): Promise<
    | { ok: true; dropped: true }
    | {
        ok: true;
        dropped: false;
        payload: SdkTracePayload;
        wireBody: string | Uint8Array;
      }
    | DeliveryFailure
  > {
    try {
      const rawPayload = this.stampClientDefaults(
        context.toPayload(this.projectId, startedAt, endedAt),
      );
      const needsTransform =
        this.deduplicateSpanInputs ||
        this.beforeSend !== undefined ||
        this.maxPayloadBytes !== undefined;
      // Clone container objects before dedup/beforeSend/cap so live TraceContext
      // spans and caller-owned metadata are never mutated, without double-running
      // stringifyTraceJson's string cap.
      let payload = needsTransform ? cloneForTransform(rawPayload) : rawPayload;
      if (this.deduplicateSpanInputs) {
        payload = applySpanContentDedup(payload);
      }
      if (this.beforeSend) {
        const next = applyBeforeSend(payload, this.beforeSend);
        if (next === null) {
          lemmaDebug("client", "trace dropped by beforeSend", {
            traceId: context.id,
            projectId: this.projectId,
          });
          return { ok: true, dropped: true };
        }
        payload = next;
      }
      if (this.maxPayloadBytes !== undefined) {
        payload = applyPayloadCap(payload, this.maxPayloadBytes);
      }
      let body: string;
      ({ payload, body } = serializeWithSpanCap(payload));
      const wireBody = this.gzip ? await gzipString(body) : body;
      lemmaDebug("client", "sending trace", {
        traceId: payload.trace.id,
        name: payload.trace.name,
        spanCount: payload.trace.spans.length,
        projectId: payload.project_id,
        bodyBytes:
          typeof wireBody === "string"
            ? new TextEncoder().encode(wireBody).length
            : wireBody.byteLength,
        ...(this.gzip ? { contentEncoding: "gzip" } : {}),
        requestedAt: new Date().toISOString(),
        url: `${this.baseUrl}${INGEST_PATH}`,
      });
      return { ok: true, dropped: false, payload, wireBody };
    } catch (error) {
      lemmaDebug("client", "trace ingest failed", {
        traceId: context.id,
        projectId: this.projectId,
        error: failureMessage(error) ?? String(error),
      });
      return failedBeforeSending(error);
    }
  }

  private postIngest(
    body: string | Uint8Array,
    signal: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(this.gzip ? { "Content-Encoding": "gzip" } : {}),
      ...this.baseHeaders,
    };
    return this.fetchImpl(`${this.baseUrl}${INGEST_PATH}`, {
      method: "POST",
      headers,
      body: body as NonNullable<RequestInit["body"]>,
      signal,
    });
  }

  private async afterTraceSent(payload: SdkTracePayload, response: Response) {
    const responseHeaders = pickResponseHeaders(response.headers);
    const sentWarnings: string[] = [];
    if (response.status !== EXPECTED_INGEST_SUCCESS_STATUS) {
      sentWarnings.push(
        `expected status ${EXPECTED_INGEST_SUCCESS_STATUS}, got ${response.status} (wrong endpoint?)`,
      );
    }
    lemmaDebug("client", "trace sent", {
      traceId: payload.trace.id,
      projectId: payload.project_id,
      status: response.status,
      ...responseHeaders,
      ...(sentWarnings.length ? { warnings: sentWarnings } : {}),
    });

    if (isDebugModeEnabled() && isDebugVerifyEnabled()) {
      noteDebugVerifyRemovedOnce();
    }
  }
}
