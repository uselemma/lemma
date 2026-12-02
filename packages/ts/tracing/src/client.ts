import {
  apiKeySuffix,
  buildConfigWarnings,
  EXPECTED_INGEST_SUCCESS_STATUS,
  type IngestStatus,
  INGEST_PATH,
  INGEST_STATUS_PATH,
  INGEST_STATUS_POLL_INTERVAL_MS,
  INGEST_STATUS_POLL_TIMEOUT_MS,
  isSuccessfulIngestStatus,
  parseIngestStatus,
  pickResponseHeaders,
  PRODUCTION_BASE_URL,
} from "./debug-delivery";
import {
  isDebugModeEnabled,
  isDebugVerifyEnabled,
  lemmaDebug,
} from "./debug-mode";
import {
  AWAITED_DELIVERY,
  BACKGROUND_DELIVERY,
  deliver,
  type DeliveryBudget,
  type DeliveryFailure,
  failedBeforeSending,
  ingestFailureHint,
  sleep,
  STRICT_DELIVERY,
  withIngestTimeout,
} from "./delivery";
import { reportDroppedTrace } from "./dropped-traces";
import { readEnv } from "./env";
import { describeError, failureMessage } from "./error-message";
import { normalizeRelease } from "./release";
import { stringifyTraceJson } from "./serialize";
import { holdTraceForStream } from "./stream-result";
import {
  attachResultUsage,
  normalizeTokenUsage,
  tokenUsageAttributes,
  toWireTokenUsage,
  type TokenUsage,
  type WireTokenUsage,
} from "./usage";
import { SDK_USER_AGENT } from "./version";

export type { OperationUsageResult, TokenUsage, WireTokenUsage } from "./usage";
export {
  attachResultUsage,
  normalizeTokenUsage,
  toWireTokenUsage,
} from "./usage";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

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
  /** Per-trace ingest pipeline status after the smoke ingest. */
  ingestStatus?: IngestStatus;
  hints: string[];
};

export type TraceOptions = {
  id?: string;
  name?: string;
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  threadId?: string;
  userId?: string;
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

export type SpanType = "span" | "generation" | "tool";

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
  model?: string;
  toolName?: string;
  inputMimeType?: string;
  outputMimeType?: string;
  llmModelName?: string;
  llmProvider?: string;
  llmSystem?: string;
  llmInvocationParameters?: unknown;
  llmInputMessages?: unknown[];
  llmOutputMessages?: unknown[];
  llmTools?: unknown;
  llmPromptTemplate?: string;
  llmPromptTemplateVariables?: unknown;
  llmPromptTemplateVersion?: string;
  toolDescription?: string;
  toolParameters?: unknown;
  embeddingModelName?: string;
  embeddingInvocationParameters?: unknown;
  embeddingEmbeddings?: unknown;
  rerankerModelName?: string;
  rerankerInputDocuments?: unknown[];
  rerankerOutputDocuments?: unknown[];
  /**
   * Token usage for generations. CamelCase DX; converted to snake_case on the
   * wire. Omit when the provider did not supply usage — do not invent zeros.
   * Explicit zeros are emitted so Analytics can distinguish healthy zero from
   * missing instrumentation.
   */
  usage?: TokenUsage;
};

export type GenerationOptions = Omit<SpanOptions, "type" | "toolName">;
export type ToolOptions = Omit<SpanOptions, "type" | "model"> & {
  /** Exact text this tool delivered to the end user. */
  userFacingMessage?: string;
};

type NormalizedSpanOptions = SpanOptions & {
  userFacingMessage?: string;
};

export type DetachedSpanOptions = Partial<SpanOptions> & { traceId?: string };
export type DetachedGenerationOptions = Partial<GenerationOptions> & {
  traceId?: string;
  parentSpanId?: string | null;
};
export type DetachedToolOptions = Partial<ToolOptions> & {
  traceId?: string;
  parentSpanId?: string | null;
};

type SdkTraceSpanPayload = {
  id?: string;
  parent_id?: string | null;
  name: string;
  type: SpanType;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  started_at?: string;
  ended_at?: string | null;
  duration_ms?: number;
  status?: "OK" | "ERROR";
  error?: string | null;
  model?: string;
  tool_name?: string;
  usage?: WireTokenUsage;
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

type SdkTracePayload = {
  project_id: string;
  trace: {
    id?: string;
    name: string;
    input?: unknown;
    output?: unknown;
    metadata?: Record<string, unknown>;
    thread_id?: string;
    user_id?: string;
    release?: string;
    started_at: string;
    ended_at?: string | null;
    duration_ms?: number;
    status?: "OK" | "ERROR";
    error?: string | null;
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

function required(value: string | undefined, envName: string): string {
  if (value?.trim()) return value.trim();
  throw new Error(`@uselemma/tracing: Missing ${envName}`);
}

function iso(
  value: Date | string | null | undefined,
): string | null | undefined {
  if (value == null) return value;
  return value instanceof Date ? value.toISOString() : value;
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
      hasInput: span.input !== undefined,
      hasOutput: span.output !== undefined,
      hasError: Boolean(span.error),
    }).filter(([, value]) => value !== undefined),
  ) as DebugSpanSummary;
}

function serializeAttribute(value: unknown): unknown {
  if (value == null) return value;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  return stringifyTraceJson(value);
}

function addDefined(
  attributes: Record<string, unknown>,
  key: string,
  value: unknown,
) {
  if (value !== undefined) attributes[key] = value;
}

function flattenMessage(
  attributes: Record<string, unknown>,
  prefix: string,
  message: unknown,
) {
  if (message && typeof message === "object" && !Array.isArray(message)) {
    for (const [key, value] of Object.entries(
      message as Record<string, unknown>,
    )) {
      addDefined(
        attributes,
        `${prefix}.message.${key}`,
        serializeAttribute(value),
      );
    }
    return;
  }
  addDefined(
    attributes,
    `${prefix}.message.content`,
    serializeAttribute(message),
  );
}

function flattenDocument(
  attributes: Record<string, unknown>,
  prefix: string,
  document: unknown,
) {
  if (document && typeof document === "object" && !Array.isArray(document)) {
    for (const [key, value] of Object.entries(
      document as Record<string, unknown>,
    )) {
      addDefined(
        attributes,
        `${prefix}.document.${key}`,
        serializeAttribute(value),
      );
    }
    return;
  }
  addDefined(
    attributes,
    `${prefix}.document.content`,
    serializeAttribute(document),
  );
}

function resolveUsage(options: NormalizedSpanOptions): TokenUsage | undefined {
  return normalizeTokenUsage(options.usage);
}

function contractAttributes(
  options: NormalizedSpanOptions,
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  addDefined(attributes, "input.mime_type", options.inputMimeType);
  addDefined(attributes, "output.mime_type", options.outputMimeType);
  const modelIdentity = options.llmModelName ?? options.model;
  addDefined(attributes, "llm.model_name", modelIdentity);
  addDefined(attributes, "gen_ai.request.model", modelIdentity);
  addDefined(attributes, "ai.model.id", modelIdentity);
  addDefined(attributes, "llm.provider", options.llmProvider);
  // llm.system from explicit llmSystem; gen_ai.system from llmSystem or llmProvider.
  addDefined(attributes, "llm.system", options.llmSystem);
  addDefined(
    attributes,
    "gen_ai.system",
    options.llmSystem ?? options.llmProvider,
  );
  Object.assign(attributes, tokenUsageAttributes(resolveUsage(options)));
  addDefined(
    attributes,
    "llm.invocation_parameters",
    serializeAttribute(options.llmInvocationParameters),
  );
  addDefined(attributes, "llm.tools", serializeAttribute(options.llmTools));
  addDefined(
    attributes,
    "llm.prompt_template.template",
    options.llmPromptTemplate,
  );
  addDefined(
    attributes,
    "llm.prompt_template.variables",
    serializeAttribute(options.llmPromptTemplateVariables),
  );
  addDefined(
    attributes,
    "llm.prompt_template.version",
    options.llmPromptTemplateVersion,
  );
  addDefined(attributes, "tool.description", options.toolDescription);
  addDefined(
    attributes,
    "tool.parameters",
    serializeAttribute(options.toolParameters),
  );
  if (options.userFacingMessage !== undefined) {
    attributes["lemma.tool.kind"] = "user_message";
    attributes["lemma.tool.message"] = options.userFacingMessage;
  }
  addDefined(attributes, "embedding.model_name", options.embeddingModelName);
  addDefined(
    attributes,
    "embedding.invocation_parameters",
    serializeAttribute(options.embeddingInvocationParameters),
  );
  addDefined(
    attributes,
    "embedding.embeddings",
    serializeAttribute(options.embeddingEmbeddings),
  );
  addDefined(attributes, "reranker.model_name", options.rerankerModelName);

  options.llmInputMessages?.forEach((message, index) => {
    flattenMessage(attributes, `llm.input_messages.${index}`, message);
  });
  options.llmOutputMessages?.forEach((message, index) => {
    flattenMessage(attributes, `llm.output_messages.${index}`, message);
  });
  options.rerankerInputDocuments?.forEach((document, index) => {
    flattenDocument(attributes, `reranker.input_documents.${index}`, document);
  });
  options.rerankerOutputDocuments?.forEach((document, index) => {
    flattenDocument(attributes, `reranker.output_documents.${index}`, document);
  });

  return attributes;
}

function spanAttributes(
  options: NormalizedSpanOptions,
): Record<string, unknown> | undefined {
  const callerAttributes = options.attributes ?? {};
  const integration =
    typeof callerAttributes[SDK_INTEGRATION_ATTR] === "string"
      ? callerAttributes[SDK_INTEGRATION_ATTR]
      : ("manual" as SdkIntegration);
  const attributes = {
    ...callerAttributes,
    ...contractAttributes(options),
    [SDK_LANGUAGE_ATTR]: SDK_LANGUAGE,
    [SDK_INTEGRATION_ATTR]: integration,
  };
  return Object.keys(attributes).length > 0 ? attributes : undefined;
}

function normalizeSpan(
  options: NormalizedSpanOptions,
  fallbackType: SpanType,
): SdkTraceSpanPayload {
  const startedAt =
    options.startedAt === undefined ? new Date() : options.startedAt;
  const endedAt = options.endedAt === undefined ? new Date() : options.endedAt;
  const error = failureMessage(options.error);
  const usage = toWireTokenUsage(resolveUsage(options));
  return {
    id: options.id,
    parent_id: options.parentId ?? options.parentSpanId,
    name: options.name,
    type: options.type ?? fallbackType,
    input: options.input,
    output: options.output,
    metadata: options.metadata,
    attributes: spanAttributes(options),
    ...(startedAt === null ? {} : { started_at: iso(startedAt)! }),
    ...(endedAt === null ? {} : { ended_at: iso(endedAt)! }),
    duration_ms: options.durationMs,
    status: options.status ?? (error ? "ERROR" : undefined),
    error,
    model: options.model,
    tool_name: options.toolName,
    ...(usage ? { usage } : {}),
  };
}

/** JSON for a built payload, which is a plain object and always serializes. */
function payloadBody(payload: SdkTracePayload): string {
  const body = stringifyTraceJson(payload);
  if (body === undefined) throw new Error("trace payload is empty");
  return body;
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
    private readonly options: NormalizedSpanOptions,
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
    Object.assign(
      this.payload,
      normalizeSpan(
        {
          ...this.options,
          ...options,
          id: this.id,
          startedAt: this.options.startedAt,
          endedAt: options.endedAt ?? new Date(),
          // Keep a start-time model when end() omits it or would overwrite
          // with undefined. Fill in from the response only when unset.
          model: this.options.model ?? options.model,
        },
        this.options.type ?? "span",
      ),
    );
    this.trace.spanEnded(this.payload);
    this.trace.changed();
  }

  /**
   * Close this span as failed if it is still open. A no-op once ended, so a
   * completed span is never rewritten. The end is never before the start.
   *
   * @internal
   */
  failUnfinished(error: string, endedAt: Date) {
    if (this.ended) return;
    const startedMs = timestampMs(this.payload.started_at);
    const closedAt =
      startedMs != null && startedMs > endedAt.getTime()
        ? new Date(startedMs)
        : endedAt;
    this.end({ status: "ERROR", error, endedAt: closedAt });
  }

  /**
   * Fill input or output after end() when a child model call finishes later.
   * Input is written only while this span still has none. Output is replaced
   * when the span did not carry its own output.
   */
  fillContainerIo(input: unknown, output: unknown, ownOutput: boolean) {
    if (!this.ended) return;
    if (this.payload.input === undefined && input !== undefined) {
      this.payload.input = input;
    }
    if (!ownOutput && output !== undefined) {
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

  recordSpan(): NoopSpanHandle {
    return this;
  }

  recordGeneration() {}

  recordTool() {}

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
  private traceError: string | null = null;
  /** Set by {@link markPayloadFinal}; cleared by the first change after it. */
  private sent = false;
  readonly id: string;

  constructor(
    private readonly options: TraceOptions,
    private onChange?: () => void,
  ) {
    this.options.name ??= "trace";
    this.options.id ??= crypto.randomUUID();
    this.id = this.options.id;
    this.rootOutput =
      options.output === undefined ? undefined : { value: options.output };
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

  duration(durationMs: number) {
    this.options.durationMs = durationMs;
    this.changed();
  }

  fail(error: unknown) {
    this.traceError = failureMessage(error);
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
    const span = normalizeSpan(options, "span");
    this.spans.push(span);
    this.debugSpan(event, span);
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
    const span = this.addSpan({ ...options, id: spanId }, "span recorded");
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
    const span = normalizeSpan(
      { ...generationOptions, type: "generation" },
      "generation",
    );
    this.spans.push(span);
    this.debugSpan("span recorded", span);
    this.changed();
  }

  recordTool(options: string | ToolOptions) {
    const toolOptions =
      typeof options === "string" ? { name: options } : options;
    const span = normalizeSpan({ ...toolOptions, type: "tool" }, "tool");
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
    return {
      project_id: projectId,
      trace: {
        id: this.options.id,
        name: this.options.name ?? "trace",
        input: this.options.input,
        output: this.rootOutput?.value,
        metadata: this.options.metadata,
        thread_id: this.options.threadId,
        user_id: this.options.userId,
        started_at: startedAt.toISOString(),
        ended_at: endedAt.toISOString(),
        duration_ms: this.options.durationMs ?? elapsedMs(startedAt, endedAt),
        status: this.traceError ? "ERROR" : undefined,
        error: this.traceError,
        spans: this.spans,
      },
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
    // A trace is delivered only when it is explicitly ended (`end()`). We
    // deliberately do NOT auto-send on construction or on every recorded span:
    // the ingest API is append-only and treats each submission's spans as new,
    // so streaming partial snapshots re-sends every prior span and accumulates
    // duplicates. Recording mutates the in-memory trace only; the single
    // terminal send from `end()` carries the complete trace.
  }

  end(): Promise<void>;
  end(output: unknown): Promise<void>;
  end(options: TraceEndOptions): Promise<void>;
  end(outputOrOptions?: unknown | TraceEndOptions): Promise<void> {
    // A second end() returns the first send, so a delivered trace's spans
    // are never sent twice. Only a failed strict send lets end() send again.
    if (this.sending) return this.sending;
    this.rootTiming ??= this.applyEnd(outputOrOptions, arguments.length > 0);
    const { startedAt, endedAt } = this.rootTiming;
    // Started now, not on a later tick, so a flush() called right after
    // end() already waits for this send.
    const sending = this.startSend(startedAt, endedAt);
    this.sending = sending;
    // Registered before the caller's own handler, so a caller that catches
    // the failure can call end() again at once. It also observes the
    // rejection, so an end() nobody awaits is not an unhandled rejection.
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
  private readonly traces = new Map<string, TraceHandle>();
  /** Sends in flight, and callback traces held open by a returned stream. */
  private readonly pending = new Set<Promise<unknown>>();
  private configLogged = false;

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
    // Workers' fetch throws "Illegal invocation" when it is called with a
    // receiver other than the global object, so neither the global nor a
    // passed-in fetch is called as a method of this client. The global is
    // read per call, so a fetch that instrumentation installs after the
    // client is built is the one used.
    const customFetch = options.fetch;
    this.fetchImpl = (input, init) => (customFetch ?? fetch)(input, init);
    this.baseHeaders = {
      "User-Agent": options.userAgent ?? SDK_USER_AGENT,
      Authorization: `Bearer ${this.apiKey}`,
    };
    this.release = normalizeRelease(
      options.release ?? readEnv(() => process.env.LEMMA_RELEASE),
    );
    this.logInitConfigOnce();
  }

  /**
   * Run a one-call delivery diagnostic: config check, minimal ingest, and
   * per-trace ingest-status poll (enqueued / ingested / ready).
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
    const payload = this.stampRelease(
      context.toPayload(this.projectId, startedAt, new Date()),
    );
    const body = payloadBody(payload);
    const url = `${this.baseUrl}${INGEST_PATH}`;

    let response: Response;
    try {
      response = await withIngestTimeout((signal) =>
        this.postIngest(body, signal),
      );
    } catch {
      hints.push("ingest request failed (network error)");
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
      // Best effort under its own timeout: a stalled body must neither hang
      // the smoke test nor hide the status Lemma returned.
      const failureBody = await withIngestTimeout(() => response.text()).catch(
        () => "",
      );
      const hint = ingestFailureHint(response.status, failureBody);
      if (hint) hints.push(hint);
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

    const ingestStatus = await this.pollIngestStatus(traceId);
    if (ingestStatus === null) {
      hints.push("ingest-status check failed after ingest (status/network)");
    } else if (!isSuccessfulIngestStatus(ingestStatus)) {
      hints.push(
        `ingest returned 201 but ingest-status=not_found after ${INGEST_STATUS_POLL_TIMEOUT_MS / 1000}s — may be processing lag or downstream issue`,
      );
    }

    return {
      ok:
        response.status === EXPECTED_INGEST_SUCCESS_STATUS &&
        isSuccessfulIngestStatus(ingestStatus),
      config,
      ingest,
      ingestStatus: ingestStatus ?? undefined,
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
        // Only the agent's own failure belongs in this branch.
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
        // Tracked from now, so a flush() called while the stream is still
        // being read waits for its trace.
        this.track(held.sent);
        return held.stream;
      }
      if (!context.hasOutput) {
        context.output(result);
      }
      // Automatic delivery is outside the agent's try: a transport failure
      // must not be recorded as an agent failure. Fail-open so Lemma being
      // down cannot fail the caller's app; ingest() stays strict for retries.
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
   * not waited for.
   *
   * Pass it to the runtime so delivery outlives the response:
   * `ctx.waitUntil(lemma.flush())` on Cloudflare Workers,
   * `after(() => lemma.flush())` in Next.js. On AWS Lambda, await it before
   * the handler returns.
   */
  async flush(): Promise<void> {
    await Promise.allSettled(Array.from(this.pending));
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
          // Drop the handle once ended so long-lived clients don't retain
          // every historical TraceHandle (and its spans/payloads) forever.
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
   *
   * This is the manual counterpart to {@link Lemma.trace}: instead of the client
   * owning the lifecycle, you build a {@link TraceContext} — recording spans,
   * output, and status on it — and hand it back to be sent. Use it for producers
   * that live outside a single process (cross-process buffers, queues, batch
   * backfills) where a long-lived handle can't be held.
   *
   * Deliver **one complete trace** when the execution (agent turn) finishes:
   * root input/output, thread/user, and all child spans in a single call. This
   * is required — patching a trace over time is not supported. Omitted root
   * fields do not preserve prior values, and after Lemma processes the trace
   * once, a later re-delivery does not re-run issue extraction (late new span
   * IDs may still append for display). Retries of the same complete payload are
   * safe: already-stored span IDs are skipped. Throws an `IngestError` on
   * a non-2xx response, and never mutates the trace's status, so a failed send
   * can be retried as-is.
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
    if (parentId && !parentSpanId) {
      warnNoop(
        "span has a parent, but parentSpanId was not provided; skipping span",
      );
      return new NoopSpanHandle();
    }
    return context.recordSpan({
      name: "span",
      ...spanOptions,
      parentId: parentSpanId ?? null,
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
    if (parentId && !parentSpanId) {
      warnNoop(
        "generation has a parent, but parentSpanId was not provided; skipping generation",
      );
      return;
    }
    context.recordGeneration({
      name: "generation",
      ...generationOptions,
      parentId: parentSpanId ?? null,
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
    if (parentId && !parentSpanId) {
      warnNoop(
        "tool has a parent, but parentSpanId was not provided; skipping tool",
      );
      return;
    }
    context.recordTool({
      name: "tool",
      ...toolOptions,
      parentId: parentSpanId ?? null,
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
    if (parentId && !parentSpanId) {
      warnNoop(
        "span has a parent, but parentSpanId was not provided; skipping span",
      );
      return new NoopSpanHandle();
    }
    return context.startSpan({
      name: "span",
      ...spanOptions,
      parentId: parentSpanId ?? null,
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
    if (parentId && !parentSpanId) {
      warnNoop(
        "generation has a parent, but parentSpanId was not provided; skipping generation",
      );
      return new NoopSpanHandle();
    }
    return context.startGeneration({
      name: "generation",
      ...generationOptions,
      parentId: parentSpanId ?? null,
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
    if (parentId && !parentSpanId) {
      warnNoop(
        "tool has a parent, but parentSpanId was not provided; skipping tool",
      );
      return new NoopSpanHandle();
    }
    return context.startTool({
      name: "tool",
      ...toolOptions,
      parentId: parentSpanId ?? null,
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

  private traceFor(traceId: string): TraceContext {
    const trace = this.traces.get(traceId);
    if (!trace) {
      throw new Error(`@uselemma/tracing: unknown trace id "${traceId}"`);
    }
    return trace;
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

  private async fetchIngestStatus(
    otelTraceId: string,
  ): Promise<IngestStatus | null> {
    const url =
      `${this.baseUrl}${INGEST_STATUS_PATH}` +
      `?project_id=${encodeURIComponent(this.projectId)}` +
      `&otel_trace_id=${encodeURIComponent(otelTraceId)}`;
    try {
      return await withIngestTimeout(async (signal) => {
        const response = await this.fetchImpl(url, {
          headers: { ...this.baseHeaders },
          signal,
        });
        if (!response.ok) return null;
        const data = (await response.json()) as {
          status?: unknown;
        };
        return parseIngestStatus(data.status);
      });
    } catch {
      return null;
    }
  }

  /**
   * Poll ingest-status immediately, then every 1s until success, hard failure,
   * or the 15s timeout.
   */
  private async pollIngestStatus(
    otelTraceId: string,
  ): Promise<IngestStatus | null> {
    const deadline = Date.now() + INGEST_STATUS_POLL_TIMEOUT_MS;
    for (;;) {
      const status = await this.fetchIngestStatus(otelTraceId);
      if (status === null) return null;
      if (isSuccessfulIngestStatus(status)) return status;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return status;
      await sleep(Math.min(INGEST_STATUS_POLL_INTERVAL_MS, remaining));
    }
  }

  private async verifyIngestDelivery(otelTraceId: string): Promise<void> {
    const result = await this.pollIngestStatus(otelTraceId);
    if (result === null) {
      lemmaDebug(
        "verify",
        "ingest accepted (201), ingest-status check failed (status/network)",
      );
      return;
    }
    if (isSuccessfulIngestStatus(result)) {
      lemmaDebug(
        "verify",
        `ingest accepted (201), trace ${result === "enqueued" ? "enqueued" : `visible (${result})`} (status=${result})`,
      );
      return;
    }
    lemmaDebug(
      "verify",
      `ingest accepted (201), ingest-status=not_found after ${INGEST_STATUS_POLL_TIMEOUT_MS / 1000}s — may be processing lag or downstream issue`,
    );
  }

  private stampRelease(payload: SdkTracePayload): SdkTracePayload {
    if (this.release) payload.trace.release = this.release;
    return payload;
  }

  /**
   * Automatic SDK delivery. Retries transient failures, then fails open with
   * a rate-limited warning so Lemma being down cannot fail the caller's app.
   * {@link Lemma.ingest} sends once and throws, because queue/plugin producers
   * keep their own retry backlog.
   */
  private async flushTraceAutomatic(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
    budget: DeliveryBudget,
  ) {
    const sending = this.sendTrace(context, startedAt, endedAt, budget);
    // Built by now, and never resent, so a later change isn't delivered.
    context.markPayloadFinal();
    const failure = await sending;
    if (failure) reportDroppedTrace(context.id, failure.cause);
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
   * Build, send, and check one trace; undefined when it was delivered. A
   * payload that cannot be built comes back as a failure, so strict and
   * automatic delivery handle it once.
   */
  private async buildAndSend(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
    budget: DeliveryBudget,
  ): Promise<DeliveryFailure | undefined> {
    const built = this.buildIngestBody(context, startedAt, endedAt);
    if (!built.ok) return built;
    const result = await deliver(
      (signal) => this.postIngest(built.body, signal),
      { traceId: context.id, projectId: this.projectId },
      budget,
    );
    if (!result.ok) return result;
    // Debug-only checks; the trace is already stored, so a failure here
    // must neither fail the caller nor count as a dropped trace.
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
   * Serialize once, so every attempt resends the same span IDs and ingest
   * dedupes an earlier attempt that landed unseen.
   */
  private buildIngestBody(
    context: TraceContext,
    startedAt: Date,
    endedAt: Date,
  ): { ok: true; payload: SdkTracePayload; body: string } | DeliveryFailure {
    try {
      const payload = this.stampRelease(
        context.toPayload(this.projectId, startedAt, endedAt),
      );
      const body = payloadBody(payload);
      lemmaDebug("client", "sending trace", {
        traceId: payload.trace.id,
        name: payload.trace.name,
        spanCount: payload.trace.spans.length,
        projectId: payload.project_id,
        bodyBytes: new TextEncoder().encode(body).length,
        requestedAt: new Date().toISOString(),
        url: `${this.baseUrl}${INGEST_PATH}`,
      });
      return { ok: true, payload, body };
    } catch (error) {
      lemmaDebug("client", "trace ingest failed", {
        traceId: context.id,
        projectId: this.projectId,
        error: failureMessage(error) ?? String(error),
      });
      return failedBeforeSending(error);
    }
  }

  private postIngest(body: string, signal: AbortSignal): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${INGEST_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.baseHeaders },
      body,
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

    if (isDebugModeEnabled() && isDebugVerifyEnabled() && payload.trace.id) {
      await this.verifyIngestDelivery(payload.trace.id);
    }
  }
}
