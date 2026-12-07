import {
  Lemma,
  type LemmaClientOptions,
  type SpanHandle,
  startBackgroundTrace,
  type TraceHandle,
} from "./client";
import { reportPendingDroppedTraces } from "./dropped-traces";
import { describeError } from "./error-message";
import { scheduleMacrotask } from "./schedule";
import { toolResultError } from "./tool-result";
import {
  generationSnapshot,
  replyFromResponse,
  spanDataForAttribute,
} from "./openai-agents-generation";
import {
  isContainerType,
  propagateGenerationIo,
  type SpanRecord,
} from "./openai-agents-containers";
import {
  consumeMatchingToolCallId,
  directToolCallId,
  extractPendingToolCalls,
  type PendingToolCall,
} from "./openai-agents-tool-calls";
import { pickModelIdentity } from "./model";
import { textFromGenerationOutput } from "./reply-text";
import { stringifyTraceJson } from "./serialize";

const INTEGRATION_ATTRS = {
  "lemma.sdk.integration": "openai-agents",
} as const;

export type OpenAIAgentsTrace = {
  traceId: string;
  name: string;
  groupId?: string | null;
  metadata?: Record<string, unknown>;
};

export type OpenAIAgentsSpanData = {
  type: string;
  [key: string]: unknown;
};

export type OpenAIAgentsSpan = {
  traceId: string;
  spanId: string;
  parentId?: string | null;
  spanData: OpenAIAgentsSpanData;
  traceMetadata?: Record<string, unknown>;
  startedAt?: string | null;
  endedAt?: string | null;
  error?: {
    message?: string;
    data?: Record<string, unknown>;
  } | null;
};

export type OpenAIAgentsTracingProcessor = {
  start?: () => void;
  onTraceStart: (trace: OpenAIAgentsTrace) => Promise<void>;
  onTraceEnd: (trace: OpenAIAgentsTrace) => Promise<void>;
  onSpanStart: (span: OpenAIAgentsSpan) => Promise<void>;
  onSpanEnd: (span: OpenAIAgentsSpan) => Promise<void>;
  /**
   * Copy token usage from a `run()` result onto generation spans whose
   * processor event omitted it. Call after `run()` returns.
   */
  recordResult: (result: unknown) => number;
  /** Finalize and send every trace, open ones included, once each. */
  shutdown: (timeout?: number) => Promise<void>;
  /**
   * Await delivery of every trace whose `onTraceEnd` fired. Open traces stay
   * open, since they can belong to another request's run; `shutdown()` sends
   * them. A streamed run's trace is covered after `await result.completed`
   * when processors registered before this one settle `onTraceEnd` on
   * microtasks.
   */
  forceFlush: () => Promise<void>;
};

export type OpenAIAgentsIntegrationOptions = Pick<
  LemmaClientOptions,
  | "apiKey"
  | "projectId"
  | "baseUrl"
  | "fetch"
  | "release"
  | "environment"
  | "tags"
  | "gzip"
  | "beforeSend"
  | "maxPayloadBytes"
  | "deduplicateSpanInputs"
> & {
  lemma?: Lemma;
  metadata?: Record<string, unknown>;
  /** Key looked up on trace/span metadata for threadId. Default: `threadId`. */
  threadIdKey?: string;
  /** Key looked up on trace/span metadata for userId. Default: `userId`, then `resourceId`. */
  userIdKey?: string;
};

type StoredTrace = {
  handle: TraceHandle;
  ended: boolean;
  openedAt: Date;
  rootInput?: unknown;
  rootOutput?: unknown;
  rootError?: string;
  earliestStart?: Date;
  latestEnd?: Date;
  pendingToolCalls: PendingToolCall[];
  generationSeq: number;
  failedToolCallIds: Set<string>;
  toolNamesByCallId: Map<string, string>;
};

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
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

function messageContent(message: unknown): unknown {
  if (!message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if ("content" in record) return record.content;
  return message;
}

/** Prefer the current user turn for the Lemma root input. */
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

function spanName(data: OpenAIAgentsSpanData): string {
  if (typeof data["name"] === "string" && data["name"]) {
    return data["name"];
  }
  if (data.type === "generation") return "openai-agents-generation";
  if (data.type === "response") return "openai-agents-response";
  if (data.type === "agent") return "openai-agents-agent";
  if (data.type === "guardrail") return "openai-agents-guardrail";
  if (data.type === "handoff") {
    const from =
      typeof data["from_agent"] === "string" ? data["from_agent"] : "";
    const to = typeof data["to_agent"] === "string" ? data["to_agent"] : "";
    return from && to ? `${from} to ${to}` : "openai-agents-handoff";
  }
  if (data.type === "speech" || data.type === "transcription") {
    return `openai-agents-${data.type}`;
  }
  if (data.type === "mcp_tools") return "openai-agents-mcp-tools";
  return `openai-agents-${data.type || "span"}`;
}

function openAIAttributes(span: OpenAIAgentsSpan): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({
      ...INTEGRATION_ATTRS,
      "openai.agents.trace_id": span.traceId,
      "openai.agents.span_id": span.spanId,
      "openai.agents.parent_id": span.parentId,
      "openai.agents.span_type": span.spanData.type,
      "openai.agents.trace_metadata": span.traceMetadata
        ? stringifyTraceJson(span.traceMetadata)
        : undefined,
      "openai.agents.span_data": stringifyTraceJson(
        spanDataForAttribute(span.spanData),
      ),
    }).filter(([, value]) => value !== undefined && value !== null),
  );
}

function coerceDate(value: string | Date | null | undefined): Date | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function startedAt(span: OpenAIAgentsSpan) {
  return coerceDate(span.startedAt) ?? new Date();
}

function endedAt(span: OpenAIAgentsSpan) {
  return coerceDate(span.endedAt) ?? new Date();
}

function durationMs(start: Date, end: Date) {
  return Math.max(0, end.getTime() - start.getTime());
}

function spanInput(data: OpenAIAgentsSpanData): unknown {
  return parseMaybeJson(data["input"] ?? data["_input"]);
}

function isGenerationType(type: string) {
  return type === "generation" || type === "response";
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

const PROVIDER_ALIASES: Record<string, string> = {
  azure_openai: "azure",
  "azure-openai": "azure",
  google_genai: "google",
  "google-genai": "google",
  google_vertexai: "google",
  vertex_ai: "google",
  "vertex-ai": "google",
  vertexai: "google",
  gemini: "google",
  amazon_bedrock: "bedrock",
  "amazon-bedrock": "bedrock",
  mistralai: "mistral",
  together_ai: "together",
  "together-ai": "together",
  fireworks_ai: "fireworks",
  "fireworks-ai": "fireworks",
  huggingface_hub: "huggingface",
};

const KNOWN_PREFIX_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "google",
  "azure",
  "bedrock",
  "cohere",
  "mistral",
  "groq",
  "fireworks",
  "together",
  "ollama",
  "huggingface",
  "deepseek",
  "xai",
  "perplexity",
  "openrouter",
  ...Object.keys(PROVIDER_ALIASES),
]);

const MODEL_PROVIDER_PATTERNS: Array<[RegExp, string]> = [
  [/^claude(?:[-_.]|$)/i, "anthropic"],
  [/^gemini(?:[-_.]|$)/i, "google"],
  [/^(?:mistral|mixtral|codestral|pixtral|ministral)(?:[-_.]|$)/i, "mistral"],
  [/^(?:command-r|embed-english|embed-multilingual|rerank-)/i, "cohere"],
  [/^deepseek(?:[-_.]|$)/i, "deepseek"],
  [/^grok(?:[-_.]|$)/i, "xai"],
  [/^(?:gpt-|o[134](?:[-_.]|$)|chatgpt-|text-embedding-|dall-e|whisper|tts-)/i, "openai"],
];

function canonicalProviderName(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  return PROVIDER_ALIASES[normalized] ?? normalized;
}

function providerFromModelName(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;

  // Handle litellm/<provider>/<model> or <provider>/<model> prefixes.
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length >= 2) {
    let first = segments[0]!.toLowerCase();
    if (first === "litellm" && segments.length >= 3) {
      first = segments[1]!.toLowerCase();
    }
    if (KNOWN_PREFIX_PROVIDERS.has(first)) {
      return canonicalProviderName(first);
    }
    // Check the trailing model name inside e.g. litellm/claude-3-7-sonnet.
    const leaf = segments[segments.length - 1]!;
    for (const [pattern, provider] of MODEL_PROVIDER_PATTERNS) {
      if (pattern.test(leaf)) return provider;
    }
  }

  // Handle Bedrock-style dot prefixes like anthropic.claude-3-5-sonnet-...
  const dotIdx = trimmed.indexOf(".");
  if (dotIdx > 0) {
    const prefix = trimmed.slice(0, dotIdx).toLowerCase();
    if (prefix === "anthropic" || prefix === "amazon" || prefix === "cohere" || prefix === "mistral" || prefix === "meta") {
      return prefix === "amazon" ? "bedrock" : prefix;
    }
  }

  for (const [pattern, provider] of MODEL_PROVIDER_PATTERNS) {
    if (pattern.test(trimmed)) return provider;
  }
  return undefined;
}

function inferOpenAIAgentsProvider(
  data: OpenAIAgentsSpanData,
  response?: Record<string, unknown>,
  model?: string,
): string {
  const explicit = lookupString(
    [
      data,
      asPlainRecord(data["model_config"]),
      response,
      asPlainRecord(response?.metadata),
    ],
    ["provider", "llm_provider", "llmProvider", "provider_name", "providerName"],
  );
  if (explicit) {
    const canonical = canonicalProviderName(explicit);
    if (canonical) return canonical;
  }
  const resolvedModel = model ?? pickModelIdentity(data) ?? pickModelIdentity(response);
  return providerFromModelName(resolvedModel) ?? "openai";
}

function isTerminalFailureType(type: string) {
  return (
    type === "agent" ||
    type === "task" ||
    type === "custom" ||
    type === "guardrail"
  );
}

export function openAIAgents(
  options: OpenAIAgentsIntegrationOptions = {},
): OpenAIAgentsTracingProcessor {
  const lemma =
    options.lemma ??
    new Lemma({
      apiKey: options.apiKey,
      projectId: options.projectId,
      baseUrl: options.baseUrl,
      fetch: options.fetch,
      release: options.release,
      environment: options.environment,
      tags: options.tags,
      gzip: options.gzip,
      beforeSend: options.beforeSend,
      maxPayloadBytes: options.maxPayloadBytes,
      deduplicateSpanInputs: options.deduplicateSpanInputs,
    });
  const traces = new Map<string, StoredTrace>();
  const spans = new Map<string, SpanRecord>();
  /** Ended handles kept only until their trace finalizes (for parent extend). */
  const endedSpans = new Map<string, SpanRecord>();
  const pending = new Set<Promise<void>>();

  function recordResult(result: unknown): number {
    let stamped = 0;
    for (const stored of traces.values()) {
      if (stored.ended) continue;
      stamped += stored.handle.applyGenerationUsage(result);
    }
    return stamped;
  }

  function resolveThreadId(
    groupId?: string | null,
    metadata?: Record<string, unknown>,
  ) {
    if (typeof groupId === "string" && groupId) return groupId;
    const key = options.threadIdKey ?? "threadId";
    return lookupString(
      [metadata, options.metadata],
      [key, "threadId", "thread_id"],
    );
  }

  function resolveUserId(metadata?: Record<string, unknown>) {
    if (options.userIdKey) {
      return lookupString([metadata, options.metadata], [options.userIdKey]);
    }
    return lookupString(
      [metadata, options.metadata],
      ["userId", "user_id", "resourceId"],
    );
  }

  function applyIdentity(
    stored: StoredTrace,
    groupId?: string | null,
    metadata?: Record<string, unknown>,
  ) {
    const threadId = resolveThreadId(groupId, metadata);
    const userId = resolveUserId(metadata);
    if (threadId) stored.handle.threadId(threadId);
    if (userId) stored.handle.userId(userId);
  }

  function noteBounds(stored: StoredTrace, start?: Date, end?: Date) {
    if (start) {
      stored.earliestStart =
        !stored.earliestStart || start < stored.earliestStart
          ? start
          : stored.earliestStart;
    }
    if (end) {
      stored.latestEnd =
        !stored.latestEnd || end > stored.latestEnd ? end : stored.latestEnd;
    }
  }

  function noteRootInput(stored: StoredTrace, input: unknown) {
    if (input == null) return;
    if (stored.rootInput !== undefined) return;
    stored.rootInput = rootTraceInput(input);
    stored.handle.input(stored.rootInput);
  }

  function noteRootOutput(stored: StoredTrace, output: unknown) {
    if (output == null || stored.rootError) return;
    stored.rootOutput = output;
  }

  function noteRootError(stored: StoredTrace, error: string | undefined) {
    if (!error || stored.rootError) return;
    stored.rootError = error;
  }

  /**
   * Walk ancestors above `parentId` within the same agent/function scope so a
   * custom wrapper span around a tool call still finds its enclosing generation,
   * without crossing agent or function boundaries into another branch.
   */
  function ancestorSpanIds(parentId: string | null | undefined): string[] {
    const ancestors: string[] = [];
    const seen = new Set<string>();
    const parentRecord = parentId
      ? (endedSpans.get(parentId) ?? spans.get(parentId))
      : undefined;
    if (!parentRecord) return ancestors;
    if (parentRecord.type === "agent" || parentRecord.type === "function") {
      return ancestors;
    }
    if (parentId) seen.add(parentId);
    let current = parentRecord.parentId ?? null;
    while (current && !seen.has(current)) {
      seen.add(current);
      ancestors.push(current);
      const record = endedSpans.get(current) ?? spans.get(current);
      if (!record || record.type === "agent" || record.type === "function") {
        break;
      }
      current = record.parentId ?? null;
    }
    return ancestors;
  }

  function resolveFunctionToolCallId(
    storedTrace: StoredTrace,
    span: OpenAIAgentsSpan,
    rawInput: unknown,
    startToolCallId?: string,
  ): string | undefined {
    const data = span.spanData;
    return consumeMatchingToolCallId(storedTrace.pendingToolCalls, {
      toolName: typeof data["name"] === "string" ? data["name"] : undefined,
      rawInput,
      parentId: span.parentId,
      ancestorIds: ancestorSpanIds(span.parentId),
      directCallId: directToolCallId(data) ?? startToolCallId,
    });
  }

  function ensureTrace(trace: OpenAIAgentsTrace): StoredTrace {
    const existing = traces.get(trace.traceId);
    if (existing) {
      applyIdentity(existing, trace.groupId, trace.metadata);
      return existing;
    }

    const handle = startBackgroundTrace(lemma, {
      name: trace.name || "openai-agents-trace",
      metadata: {
        ...options.metadata,
        ...(trace.metadata ?? {}),
        openaiAgentsTraceId: trace.traceId,
        openaiAgentsGroupId: trace.groupId ?? undefined,
      },
      threadId: resolveThreadId(trace.groupId, trace.metadata),
      userId: resolveUserId(trace.metadata),
    });
    const stored: StoredTrace = {
      handle,
      ended: false,
      openedAt: new Date(),
      pendingToolCalls: [],
      generationSeq: 0,
      failedToolCallIds: new Set(),
      toolNamesByCallId: new Map(),
    };
    traces.set(trace.traceId, stored);
    return stored;
  }

  function blankRecord(
    span: OpenAIAgentsSpan,
    handle: SpanHandle,
    toolCallId?: string,
  ): SpanRecord {
    return {
      handle,
      traceId: span.traceId,
      type: span.spanData.type,
      parentId: span.parentId,
      toolCallId,
      ownOutput: false,
    };
  }

  function startSpan(
    span: OpenAIAgentsSpan,
  ): { handle: SpanHandle; toolCallId?: string } | undefined {
    const trace = traces.get(span.traceId);
    if (!trace) return undefined;

    applyIdentity(trace, undefined, span.traceMetadata);
    const data = span.spanData;
    const input = spanInput(data);
    if (isGenerationType(data.type)) {
      noteRootInput(trace, input);
    }

    const spanStartedAt = startedAt(span);
    noteBounds(trace, spanStartedAt, undefined);

    const parentId =
      span.parentId &&
      span.parentId !== span.spanId &&
      (spans.has(span.parentId) || endedSpans.has(span.parentId))
        ? span.parentId
        : null;

    const base = {
      id: span.spanId,
      parentId,
      name: spanName(data),
      input,
      metadata: options.metadata,
      attributes: openAIAttributes(span),
      startedAt: spanStartedAt,
    };

    if (isGenerationType(data.type)) {
      const model = pickModelIdentity(data);
      const handle = trace.handle.startGeneration({
        ...base,
        model,
        provider: inferOpenAIAgentsProvider(data, undefined, model),
      });
      return { handle };
    }

    if (data.type === "function") {
      const toolName =
        typeof data["name"] === "string" ? data["name"] : undefined;
      // Only record a direct tool_call_id at start time; pending response slots
      // are consumed once on span end after Agents SDK populates spanData.input.
      const toolCallId = directToolCallId(data);
      if (toolCallId && toolName) {
        trace.toolNamesByCallId.set(toolCallId, toolName);
      }
      const handle = trace.handle.startTool({
        ...base,
        toolName,
        toolCallId,
      });
      return { handle, toolCallId };
    }

    if (data.type === "guardrail") {
      const handle = trace.handle.startGuardrail({
        ...base,
        ...(typeof data["triggered"] === "boolean"
          ? { guardrailTriggered: data["triggered"] }
          : {}),
      });
      return { handle };
    }

    return { handle: trace.handle.startSpan(base) };
  }

  function endSpan(span: OpenAIAgentsSpan) {
    const storedTrace = traces.get(span.traceId);
    const existing = spans.get(span.spanId);
    const started = existing ? undefined : startSpan(span);
    const handle = existing?.handle ?? started?.handle;
    if (!handle || !storedTrace) return;
    const record =
      existing ?? blankRecord(span, handle, started?.toolCallId);
    spans.delete(span.spanId);

    applyIdentity(storedTrace, undefined, span.traceMetadata);
    const data = span.spanData;
    const input = spanInput(data);
    if (isGenerationType(data.type)) {
      noteRootInput(storedTrace, input);
    }

    const snapshot = isGenerationType(data.type)
      ? generationSnapshot(data, input, {
          failedToolCallIds: storedTrace.failedToolCallIds,
          toolNamesByCallId: storedTrace.toolNamesByCallId,
        })
      : undefined;

    if (isGenerationType(data.type) && snapshot?.rawOutputItems) {
      storedTrace.generationSeq += 1;
      const extracted = extractPendingToolCalls(
        snapshot.rawOutputItems,
        span.spanId,
        span.parentId,
        storedTrace.generationSeq,
      );
      for (const call of extracted) {
        if (call.callId && call.name) {
          storedTrace.toolNamesByCallId.set(call.callId, call.name);
        }
      }
      if (extracted.length > 0) {
        storedTrace.pendingToolCalls.push(...extracted);
      }
    }

    // Parse outputs for soft-error detection even when payloads are not recorded.
    let rawOutput: unknown;
    if (data.type === "generation") {
      rawOutput = textFromGenerationOutput(data["output"]);
    } else if (data.type === "response") {
      rawOutput = replyFromResponse(
        data,
        snapshot?.response,
        textFromGenerationOutput,
      );
    } else {
      rawOutput = parseMaybeJson(data["output"] ?? data["_response"]);
    }

    const softError =
      data.type === "function" ? toolResultError(rawOutput) : null;
    // Keep the failure even when the SDK reports an error with no message.
    const hardError =
      span.error != null ? describeError(span.error) : undefined;
    const errorMessage = hardError ?? softError ?? undefined;
    const parsedOutput = errorMessage ? undefined : rawOutput;
    const spanStartedAt = startedAt(span);
    const spanEndedAt = endedAt(span);
    noteBounds(storedTrace, spanStartedAt, spanEndedAt);

    // Root failure only from hard terminal/agent/task/guardrail errors — not
    // recovered child soft tool errors when a later generation succeeds.
    if (hardError && isTerminalFailureType(data.type)) {
      noteRootError(storedTrace, hardError);
    }
    if (!errorMessage && isGenerationType(data.type) && parsedOutput != null) {
      noteRootOutput(storedTrace, parsedOutput);
    }

    let endedInput = input;
    let endedOutput = parsedOutput;
    if (isContainerType(data.type)) {
      record.ownOutput = data["output"] != null;
      if (endedInput == null) endedInput = record.childInput;
      if (
        !record.ownOutput &&
        !errorMessage &&
        record.childOutput !== undefined
      ) {
        endedOutput = record.childOutput;
      }
    }

    let resolvedToolCallId: string | undefined;
    if (data.type === "function") {
      resolvedToolCallId = resolveFunctionToolCallId(
        storedTrace,
        span,
        data["input"] ?? data["_input"],
        record.toolCallId,
      );
      record.toolCallId = resolvedToolCallId;
      const toolName =
        typeof data["name"] === "string" ? data["name"] : undefined;
      if (resolvedToolCallId) {
        if (toolName) {
          storedTrace.toolNamesByCallId.set(resolvedToolCallId, toolName);
        }
        if (errorMessage) {
          storedTrace.failedToolCallIds.add(resolvedToolCallId);
        }
      }
    }

    const messages = snapshot?.outputMessages;
    const hasCanonicalInput =
      isGenerationType(data.type) &&
      Boolean(snapshot?.fields.llmInputMessages?.length);
    const hasCanonicalOutput =
      isGenerationType(data.type) && Boolean(messages?.length);

    const resolvedModel =
      pickModelIdentity(data) ?? pickModelIdentity(snapshot?.response);
    handle.end({
      // The Agents SDK fills spanData.input after onSpanStart (tool arguments,
      // generation messages), so re-read it here. Omit redundant generation
      // input when canonical llmInputMessages is emitted.
      ...(endedInput != null && !hasCanonicalInput
        ? { input: endedInput }
        : hasCanonicalInput
          ? { input: undefined }
          : {}),
      ...(snapshot ? snapshot.fields : {}),
      attributes: openAIAttributes(span),
      // Failures must not invent an output; omit redundant generation output
      // when canonical llmOutputMessages is emitted.
      output: hasCanonicalOutput ? undefined : endedOutput,
      error: errorMessage,
      status: errorMessage ? "ERROR" : undefined,
      model: resolvedModel,
      ...(isGenerationType(data.type)
        ? {
            provider: inferOpenAIAgentsProvider(
              data,
              snapshot?.response,
              resolvedModel,
            ),
          }
        : {}),
      endedAt: spanEndedAt,
      durationMs: durationMs(spanStartedAt, spanEndedAt),
      ...(errorMessage || !messages ? {} : { llmOutputMessages: messages }),
      ...(data.type === "function" && resolvedToolCallId
        ? { toolCallId: resolvedToolCallId }
        : {}),
      ...(data.type === "guardrail" && typeof data["triggered"] === "boolean"
        ? { guardrailTriggered: data["triggered"] }
        : {}),
      usage: snapshot?.usage,
    });
    endedSpans.set(span.spanId, record);
    if (isGenerationType(data.type)) {
      propagateGenerationIo(
        record.parentId,
        {
          input: input ?? undefined,
          output: parsedOutput,
        },
        spans,
        endedSpans,
      );
    }

    // Tools that finish after their parent generation must not outlast it.
    if (span.parentId && data.type === "function") {
      const parent =
        spans.get(span.parentId)?.handle ??
        endedSpans.get(span.parentId)?.handle;
      parent?.ensureEndedAt(spanEndedAt);
    }
  }

  function forgetTraceSpans(traceId: string) {
    for (const [spanId, entry] of endedSpans) {
      if (entry.traceId === traceId) endedSpans.delete(spanId);
    }
    for (const [spanId, entry] of spans) {
      if (entry.traceId === traceId) spans.delete(spanId);
    }
  }

  // Deliver a trace exactly once and drop it, so a later shutdown (or a
  // duplicate onTraceEnd) can't re-send a completed trace and duplicate its
  // spans. Sending happens only here, via the handle's terminal end().
  async function finalizeTrace(traceId: string, stored: StoredTrace) {
    traces.delete(traceId);
    forgetTraceSpans(traceId);
    if (stored.ended) return;
    stored.ended = true;

    const endedAtValue = stored.latestEnd ?? new Date();
    const startedAtValue =
      stored.earliestStart ?? stored.openedAt ?? endedAtValue;
    const rootDuration = durationMs(startedAtValue, endedAtValue);

    const timing = {
      startedAt: startedAtValue,
      endedAt: endedAtValue,
      durationMs: rootDuration,
    };

    if (stored.rootError) {
      stored.handle.fail(stored.rootError);
      await stored.handle.end(timing);
      return;
    }

    if (stored.rootOutput === undefined) {
      await stored.handle.end(timing);
      return;
    }

    await stored.handle.end({
      output: stored.rootOutput,
      ...timing,
    });
  }

  return {
    onTraceStart: async (trace) => {
      ensureTrace(trace);
    },
    onTraceEnd: async (trace) => {
      // Look up (don't ensure) so a trace already finalized by shutdown isn't
      // recreated and sent a second time.
      const stored = traces.get(trace.traceId);
      if (!stored) return;
      applyIdentity(stored, trace.groupId, trace.metadata);
      // Delay send so recordResult(run return) can stamp usage first.
      const promise = new Promise<void>((resolve, reject) => {
        scheduleMacrotask(() => {
          finalizeTrace(trace.traceId, stored).then(resolve, reject);
        });
      });
      pending.add(promise);
      void promise.finally(() => pending.delete(promise));
    },
    onSpanStart: async (span) => {
      // Repair missing parents only when the owning trace is already known.
      if (!traces.has(span.traceId)) return;
      const started = startSpan(span);
      if (started) {
        spans.set(span.spanId, blankRecord(span, started.handle, started.toolCallId));
      }
    },
    onSpanEnd: async (span) => {
      if (!traces.has(span.traceId)) return;
      endSpan(span);
    },
    recordResult,
    // The one-time terminal send for traces that never received onTraceEnd.
    shutdown: async () => {
      await Promise.all(
        Array.from(traces.entries(), ([traceId, stored]) =>
          finalizeTrace(traceId, stored),
        ),
      );
      await Promise.all(pending);
      reportPendingDroppedTraces({ force: true });
    },
    forceFlush: async () => {
      // agents-core resolves a streamed run's `result.completed` before it
      // calls `trace.end()` (in `streamLoopPromise.finally`), and awaits each
      // processor's onTraceEnd in registration order; no earlier signal
      // reaches a processor. One macrotask lets that onTraceEnd add its send
      // to `pending` when earlier processors settle on microtasks (the SDK's
      // default processor's onTraceEnd is a no-op).
      await new Promise<void>((resolve) => scheduleMacrotask(resolve));
      await Promise.all(pending);
      reportPendingDroppedTraces({ force: false });
    },
  };
}
