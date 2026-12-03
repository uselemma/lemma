import {
  type Lemma,
  type SpanOptions,
  startBackgroundTrace,
  type TraceHandle,
} from "./client";
import { failedBeforeSending } from "./delivery";
import { reportDroppedTrace } from "./dropped-traces";
import { describeError } from "./error-message";
import {
  integrationClientGetter,
  type IntegrationClientOptions,
} from "./integration-client";
import {
  type CanonicalMessage,
  type FinishReason,
  normalizeFinishReason,
  normalizeMessages,
  type NormalizeMessagesOptions,
  normalizeToolDefinitions,
} from "./messages";
import { pickModelIdentity } from "./model";
import { scheduleMacrotask } from "./schedule";
import {
  resolveToolCallIdFromSources,
  TOOL_CALL_ID_KEYS,
} from "./tool-call-id";
import { toolResultError } from "./tool-result";
import { normalizeTokenUsage, type TokenUsage } from "./usage";

const INTEGRATION_ATTRS = {
  "lemma.sdk.integration": "mastra",
} as const;

/** Mastra AI-tracing span type strings (structural; no @mastra/* dependency). */
export type MastraSpanType =
  | "agent_run"
  | "workflow_run"
  | "model_generation"
  | "model_step"
  | "model_chunk"
  | "tool_call"
  | "mcp_tool_call"
  | "client_tool_call"
  | "provider_tool_call"
  | "processor_run"
  | "workflow_step"
  | "workflow_conditional"
  | "workflow_conditional_eval"
  | "workflow_parallel"
  | "workflow_loop"
  | "workflow_sleep"
  | "workflow_wait_event"
  | "generic"
  | (string & {});

export type MastraErrorInfo = {
  message: string;
  id?: string;
  domain?: string;
  category?: string;
  details?: Record<string, unknown>;
};

export type MastraExportedSpan = {
  id: string;
  traceId: string;
  name: string;
  type: MastraSpanType;
  parentSpanId?: string;
  isRootSpan: boolean;
  isEvent: boolean;
  /** Mastra entity id (e.g. tool id on tool spans). */
  entityId?: string;
  /** Mastra entity name (e.g. tool name on tool spans). */
  entityName?: string;
  startTime: Date | string;
  endTime?: Date | string;
  input?: unknown;
  output?: unknown;
  attributes?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  errorInfo?: MastraErrorInfo;
  requestContext?: Record<string, unknown>;
  tags?: string[];
};

export type MastraTracingEvent =
  | { type: "span_started"; exportedSpan: MastraExportedSpan }
  | { type: "span_updated"; exportedSpan: MastraExportedSpan }
  | { type: "span_ended"; exportedSpan: MastraExportedSpan };

export type MastraIntegrationOptions = IntegrationClientOptions & {
  agentName?: string;
  generationName?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
  /** Key looked up on root metadata / requestContext for threadId. Default: `threadId`. */
  threadIdKey?: string;
  /** Key looked up on root metadata / requestContext for userId. Default: `userId`, then `resourceId`. */
  userIdKey?: string;
};

export type LemmaMastraIntegrationOptions = MastraIntegrationOptions;

type BufferedTrace = {
  children: MastraExportedSpan[];
  childIds: Set<string>;
};

const GENERATION_TYPES = new Set(["model_generation", "model_step"]);
const TOOL_TYPES = new Set([
  "tool_call",
  "mcp_tool_call",
  "client_tool_call",
  "provider_tool_call",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function toDate(value: Date | string | undefined): Date | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function durationMs(
  start: Date | string | undefined,
  end: Date | string | undefined,
): number | undefined {
  const startedAt = toDate(start);
  const endedAt = toDate(end);
  if (!startedAt || !endedAt) return undefined;
  return Math.max(0, endedAt.getTime() - startedAt.getTime());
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

function attributeString(
  attributes: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = attributes?.[key];
  return typeof value === "string" && value ? value : undefined;
}

function attributeNumber(
  attributes: Record<string, unknown> | undefined,
  keys: string[],
): number | undefined {
  if (!attributes) return undefined;
  for (const key of keys) {
    const value = attributes[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

function asOutputMessages(
  output: unknown,
  normalizerOptions?: NormalizeMessagesOptions,
): CanonicalMessage[] | undefined {
  if (output == null) return undefined;
  let raw: unknown[];
  if (Array.isArray(output)) {
    raw = output;
  } else if (typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (typeof record.role === "string") {
      raw = [output];
    } else if (
      typeof record.text === "string" ||
      typeof record.reasoning === "string" ||
      typeof record.reasoningText === "string" ||
      Array.isArray(record.toolCalls) ||
      Array.isArray(record.tool_calls) ||
      Array.isArray(record.content)
    ) {
      const assistant: Record<string, unknown> = { role: "assistant" };
      if (typeof record.reasoning === "string" && record.reasoning) {
        assistant.reasoning = record.reasoning;
      } else if (
        typeof record.reasoningText === "string" &&
        record.reasoningText
      ) {
        assistant.reasoningText = record.reasoningText;
      }
      let contentHasToolCalls = false;
      if (Array.isArray(record.content)) {
        const filtered = record.content.filter((part) => {
          if (!part || typeof part !== "object" || Array.isArray(part)) {
            return true;
          }
          const type = (part as { type?: unknown }).type;
          if (
            type === "tool-call" ||
            type === "tool_use" ||
            type === "function_call"
          ) {
            contentHasToolCalls = true;
          }
          return (
            type !== "tool-result" &&
            type !== "tool-error" &&
            type !== "tool_result"
          );
        });
        assistant.content = filtered;
      } else if (typeof record.text === "string") {
        assistant.content = record.text;
      }
      const calls = Array.isArray(record.tool_calls)
        ? record.tool_calls
        : Array.isArray(record.toolCalls)
          ? record.toolCalls
          : undefined;
      if (!contentHasToolCalls && calls && calls.length > 0) {
        assistant.tool_calls = calls;
      }
      raw = [assistant];
    } else {
      raw = [{ role: "assistant", content: output }];
    }
  } else {
    raw = [{ role: "assistant", content: output }];
  }
  const canonical = normalizeMessages(raw, {
    ...normalizerOptions,
    defaultRole: "assistant",
  });
  return canonical.length > 0 ? canonical : undefined;
}

/** Extract chat messages from a bare array or `{ messages: [...] }` Mastra input. */
function asInputMessages(input: unknown): unknown[] | undefined {
  if (Array.isArray(input)) return input;
  if (input && typeof input === "object") {
    const messages = (input as Record<string, unknown>).messages;
    if (Array.isArray(messages)) return messages;
  }
  return undefined;
}

type ExecutedMastraTool = {
  id: string;
  name?: string;
};

const MASTRA_TOOL_RESULT_PLACEHOLDER_RE = /\[tool-result:\s*([^\]]+)\]/g;
const MASTRA_TOOL_RESULT_ONLY_RE = /^(?:\s*\[tool-result:\s*[^\]]+\]\s*)+$/;

function hasExplicitToolCallId(record: Record<string, unknown>): boolean {
  for (const key of TOOL_CALL_ID_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return true;
  }
  return false;
}

/**
 * `@mastra/observability` flattens `model_step` input messages via its own
 * preview summarizer (`{ role: "tool", content: "[tool-result: <name>]" }`),
 * stripping `tool_call_id` and `name`. Recover the real `tool_call_id` and
 * `name` from the trace's executed `tool_call` spans in chronological order so
 * replayed tool messages stay causally linked to executed tools (and inherit
 * `failedToolCallIds` for `is_error`).
 */
function enrichMastraInputMessages(
  messages: unknown[],
  executedTools: ExecutedMastraTool[],
): unknown[] {
  if (executedTools.length === 0) return messages;

  const used = new Set<number>();
  const claimTool = (hintName?: string): ExecutedMastraTool | undefined => {
    const normalizedHint =
      hintName && hintName.trim() && hintName.trim() !== "unknown"
        ? hintName.trim()
        : undefined;
    if (normalizedHint) {
      for (let i = 0; i < executedTools.length; i += 1) {
        if (!used.has(i) && executedTools[i]?.name === normalizedHint) {
          used.add(i);
          return executedTools[i];
        }
      }
    }
    for (let i = 0; i < executedTools.length; i += 1) {
      if (!used.has(i)) {
        used.add(i);
        return executedTools[i];
      }
    }
    return undefined;
  };

  const out: unknown[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      out.push(message);
      continue;
    }
    const record = message as Record<string, unknown>;
    if (
      record.role !== "tool" ||
      hasExplicitToolCallId(record) ||
      Array.isArray(record.content)
    ) {
      out.push(message);
      continue;
    }

    const existingName =
      typeof record.name === "string" && record.name.trim()
        ? record.name.trim()
        : typeof record.toolName === "string" && record.toolName.trim()
          ? record.toolName.trim()
          : undefined;

    if (
      typeof record.content === "string" &&
      MASTRA_TOOL_RESULT_ONLY_RE.test(record.content)
    ) {
      const placeholders = Array.from(
        record.content.matchAll(MASTRA_TOOL_RESULT_PLACEHOLDER_RE),
      ).map((match) => match[1]?.trim() ?? "");

      if (placeholders.length > 1) {
        let matchedAny = false;
        const expanded: unknown[] = [];
        for (const hint of placeholders) {
          const matched = claimTool(hint || existingName);
          if (matched) {
            matchedAny = true;
            expanded.push({
              ...record,
              tool_call_id: matched.id,
              name: existingName ?? matched.name ?? (hint || undefined),
              content: `[tool-result: ${hint || matched.name || "unknown"}]`,
            });
          } else {
            expanded.push({
              ...record,
              name: existingName ?? (hint || undefined),
              content: `[tool-result: ${hint || "unknown"}]`,
            });
          }
        }
        if (matchedAny) {
          out.push(...expanded);
          continue;
        }
      } else if (placeholders.length === 1) {
        const hint = placeholders[0] || existingName;
        const matched = claimTool(hint);
        if (matched) {
          out.push({
            ...record,
            tool_call_id: matched.id,
            name: existingName ?? matched.name ?? (hint || undefined),
          });
          continue;
        }
      }
    }

    const matched = claimTool(existingName);
    if (matched) {
      out.push({
        ...record,
        tool_call_id: matched.id,
        name: existingName ?? matched.name,
      });
      continue;
    }

    out.push(message);
  }
  return out;
}

/** Parse `tool: 'name'` / `tool: "name"` style Mastra span names. */
function toolNameFromSpanName(name: string): string | undefined {
  const match = /^tool:\s*['"]([^'"]+)['"]\s*$/i.exec(name.trim());
  return match?.[1] || undefined;
}

function resolveToolName(span: MastraExportedSpan): string {
  if (typeof span.entityId === "string" && span.entityId) return span.entityId;
  if (typeof span.entityName === "string" && span.entityName) {
    return span.entityName;
  }
  return toolNameFromSpanName(span.name) ?? span.name;
}

function resolveToolCallId(span: MastraExportedSpan): string | undefined {
  return resolveToolCallIdFromSources(
    [span.attributes, span.metadata, asRecord(span.input)],
    TOOL_CALL_ID_KEYS,
  );
}

/** Parse `agent run: 'id'` / `workflow run: "id"` style Mastra root span names. */
function agentNameFromSpanName(name: string): string | undefined {
  const match = /^(?:agent|workflow)\s+run:\s*['"]([^'"]+)['"]\s*$/i.exec(
    name.trim(),
  );
  return match?.[1] || undefined;
}

function resolveAgentName(span: MastraExportedSpan): string {
  if (typeof span.entityId === "string" && span.entityId) return span.entityId;
  if (typeof span.entityName === "string" && span.entityName) {
    return span.entityName;
  }
  return agentNameFromSpanName(span.name) ?? span.name;
}

function messageContent(message: unknown): unknown {
  if (!message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if ("content" in record) return record.content;
  return message;
}

/**
 * Prefer the current user turn for the Lemma root input.
 * Mastra agent_run roots usually set `input: { messages: [...] }`
 * (or occasionally a bare message array).
 */
function rootTraceInput(input: unknown): unknown {
  if (typeof input === "string") return input;

  const messages = asInputMessages(input);
  if (!messages || messages.length === 0) return input;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object") continue;
    const role = (message as Record<string, unknown>).role;
    if (role === "user") return messageContent(message);
  }

  return messageContent(messages[messages.length - 1]);
}

function resolveParentId(
  parentSpanId: string | undefined,
  rootSpanId: string | undefined,
  recordedIds: Set<string>,
): string | undefined {
  if (!parentSpanId || parentSpanId === rootSpanId) return undefined;
  if (!recordedIds.has(parentSpanId)) return undefined;
  return parentSpanId;
}

function spanStartMs(span: MastraExportedSpan): number {
  const parsed = toDate(span.startTime);
  return parsed ? parsed.getTime() : Number.POSITIVE_INFINITY;
}

/**
 * Order buffered Mastra spans so every parent precedes its children while
 * preserving chronological `startTime` order (and original index tie-break)
 * among spans whose parents have already been emitted.
 */
function sortMastraChildren(
  children: MastraExportedSpan[],
  rootSpanId: string | undefined,
): MastraExportedSpan[] {
  if (children.length <= 1) return children;
  const recordedIds = new Set(children.map((child) => child.id));
  const indexById = new Map<string, number>();
  const startById = new Map<string, number>();
  const childrenByParent = new Map<string, MastraExportedSpan[]>();
  const inDegree = new Map<string, number>();

  for (let i = 0; i < children.length; i += 1) {
    const span = children[i]!;
    indexById.set(span.id, i);
    startById.set(span.id, spanStartMs(span));
    const parentId = resolveParentId(span.parentSpanId, rootSpanId, recordedIds);
    if (parentId && parentId !== span.id) {
      inDegree.set(span.id, 1);
      const list = childrenByParent.get(parentId);
      if (list) list.push(span);
      else childrenByParent.set(parentId, [span]);
    } else {
      inDegree.set(span.id, 0);
    }
  }

  const compare = (a: MastraExportedSpan, b: MastraExportedSpan): number => {
    const startDiff =
      (startById.get(a.id) ?? Number.POSITIVE_INFINITY) -
      (startById.get(b.id) ?? Number.POSITIVE_INFINITY);
    if (startDiff !== 0) return startDiff;
    return (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0);
  };

  const ready = children.filter((span) => (inDegree.get(span.id) ?? 0) === 0);
  ready.sort(compare);

  const ordered: MastraExportedSpan[] = [];
  const emitted = new Set<string>();
  while (ready.length > 0) {
    const next = ready.shift()!;
    ordered.push(next);
    emitted.add(next.id);
    const unlocked = childrenByParent.get(next.id);
    if (unlocked && unlocked.length > 0) {
      for (const child of unlocked) {
        if (!emitted.has(child.id)) ready.push(child);
      }
      ready.sort(compare);
    }
  }

  if (ordered.length < children.length) {
    const remaining = children
      .filter((span) => !emitted.has(span.id))
      .sort(compare);
    ordered.push(...remaining);
  }

  return ordered;
}

/** Prefer a human message from soft-failure payloads when success is false. */
function softFailureMessage(output: unknown): string | undefined {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return undefined;
  }
  const record = output as Record<string, unknown>;
  if (typeof record.message === "string" && record.message.trim()) {
    return record.message;
  }
  if (typeof record.error === "string" && record.error.trim()) {
    return record.error;
  }
  return undefined;
}

/** Keep the failure even when Mastra reports `errorInfo` with no message. */
function errorInfoMessage(
  errorInfo: MastraErrorInfo | undefined,
): string | undefined {
  if (!errorInfo) return undefined;
  if (errorInfo.message?.trim()) return describeError(errorInfo.message);
  // Mastra reported a failure it cannot describe. Say so rather than passing a
  // bare `category` / `id` off as the message it isn't.
  const label =
    trimmed(errorInfo.category) ??
    trimmed(errorInfo.domain) ??
    trimmed(errorInfo.id);
  return label ? `${label} error (no message)` : describeError(errorInfo);
}

function trimmed(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function childErrorMessage(span: MastraExportedSpan): string | undefined {
  const fromErrorInfo = errorInfoMessage(span.errorInfo);
  if (fromErrorInfo) return fromErrorInfo;
  if (!TOOL_TYPES.has(span.type)) return undefined;

  const fromOutput = toolResultError(span.output);
  if (fromOutput) return fromOutput;

  // Mastra validation / soft tool failures often set `attributes.success: false`
  // with an error-shaped output and no errorInfo.
  if (span.attributes?.success === false) {
    return softFailureMessage(span.output) ?? "Tool failed";
  }
  return undefined;
}

function mastraFinishReason(span: MastraExportedSpan): FinishReason | undefined {
  const outputRecord = asRecord(span.output);
  return normalizeFinishReason(
    span.attributes?.finishReason ??
      span.attributes?.finish_reason ??
      outputRecord?.finishReason ??
      outputRecord?.finish_reason,
  );
}

/**
 * Extract usage when Mastra exposes distinguishable input/output tokens.
 * `{ totalTokens }` alone is not enough — normalizeTokenUsage omits it.
 */
function mastraUsage(span: MastraExportedSpan): TokenUsage | undefined {
  const fromOutput =
    span.output && typeof span.output === "object"
      ? normalizeTokenUsage((span.output as Record<string, unknown>).usage)
      : undefined;
  if (fromOutput) return fromOutput;
  return (
    normalizeTokenUsage(span.attributes?.usage) ??
    normalizeTokenUsage(span.attributes)
  );
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => scheduleMacrotask(resolve));
}

export class LemmaMastraExporter {
  name = "lemma";
  private readonly getLemma: () => Lemma | undefined;
  private readonly buffers = new Map<string, BufferedTrace>();
  private readonly pending = new Set<Promise<void>>();
  private pendingUsage: unknown;

  constructor(private readonly options: MastraIntegrationOptions = {}) {
    this.getLemma = integrationClientGetter("LemmaMastraExporter", options);
  }

  private track(promise: Promise<void>) {
    this.pending.add(promise);
    const settle = () => {
      this.pending.delete(promise);
    };
    promise.then(settle, settle);
  }

  private bufferFor(traceId: string): BufferedTrace {
    const existing = this.buffers.get(traceId);
    if (existing) return existing;
    const created: BufferedTrace = { children: [], childIds: new Set() };
    this.buffers.set(traceId, created);
    return created;
  }

  private pushChild(span: MastraExportedSpan) {
    const buffer = this.bufferFor(span.traceId);
    // Client-observability paths can emit both SPAN_STARTED and SPAN_ENDED for
    // the same event span; keep the latest payload for each id.
    if (buffer.childIds.has(span.id)) {
      const index = buffer.children.findIndex((child) => child.id === span.id);
      if (index >= 0) buffer.children[index] = span;
      return;
    }
    buffer.childIds.add(span.id);
    buffer.children.push(span);
  }

  private resolveThreadId(root: MastraExportedSpan): string | undefined {
    const key = this.options.threadIdKey ?? "threadId";
    return lookupString([root.metadata, root.requestContext], [key]);
  }

  private resolveUserId(root: MastraExportedSpan): string | undefined {
    if (this.options.userIdKey) {
      return lookupString(
        [root.metadata, root.requestContext],
        [this.options.userIdKey],
      );
    }
    return lookupString(
      [root.metadata, root.requestContext],
      ["userId", "resourceId"],
    );
  }

  private recordChild(
    trace: TraceHandle,
    span: MastraExportedSpan,
    parentId: string | undefined,
    normalizerOptions: NormalizeMessagesOptions,
    executedTools: ExecutedMastraTool[],
  ) {
    const startedAt = toDate(span.startTime) ?? new Date();
    const endedAt =
      toDate(span.endTime) ?? (span.isEvent ? startedAt : new Date());
    const errorMessage = childErrorMessage(span);
    const status = errorMessage ? ("ERROR" as const) : undefined;
    const base: SpanOptions = {
      id: span.id,
      parentId,
      name: span.name,
      input: span.input,
      output: errorMessage ? undefined : span.output,
      metadata: this.options.metadata,
      attributes: {
        ...INTEGRATION_ATTRS,
        "mastra.span_type": span.type,
        "mastra.trace_id": span.traceId,
        "mastra.span_id": span.id,
        ...(span.parentSpanId
          ? { "mastra.parent_span_id": span.parentSpanId }
          : {}),
      },
      startedAt,
      endedAt,
      durationMs: durationMs(startedAt, endedAt),
      status,
      error: errorMessage,
    };

    if (GENERATION_TYPES.has(span.type)) {
      const attrs = span.attributes;
      const rawInputMessages = asInputMessages(span.input);
      const llmInputMessages = rawInputMessages
        ? normalizeMessages(
            enrichMastraInputMessages(rawInputMessages, executedTools),
            normalizerOptions,
          )
        : undefined;
      const llmOutputMessages = errorMessage
        ? undefined
        : asOutputMessages(span.output, normalizerOptions);
      const finishReason = mastraFinishReason(span);
      const timeToFirstTokenMs = attributeNumber(attrs, [
        "timeToFirstTokenMs",
        "time_to_first_token_ms",
        "ttftMs",
        "msToFirstChunk",
      ]);
      const tools = normalizeToolDefinitions(attrs?.tools);
      trace.recordGeneration({
        ...base,
        ...(llmInputMessages?.length ? { input: undefined } : {}),
        ...(llmOutputMessages?.length ? { output: undefined } : {}),
        name: this.options.generationName ?? span.name,
        model: pickModelIdentity(attrs) ?? pickModelIdentity(span.output),
        provider: attributeString(attrs, "provider"),
        invocationParameters: attrs?.parameters,
        ...(tools ? { tools } : {}),
        ...(llmInputMessages?.length ? { llmInputMessages } : {}),
        ...(llmOutputMessages?.length ? { llmOutputMessages } : {}),
        ...(finishReason ? { finishReason } : {}),
        ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
        usage: mastraUsage(span),
      });
      return;
    }

    if (TOOL_TYPES.has(span.type)) {
      const toolName = resolveToolName(span);
      const toolCallId = resolveToolCallId(span);
      trace.recordTool({
        ...base,
        name: this.options.toolName ?? span.name,
        toolName,
        toolCallId,
      });
      return;
    }

    trace.recordSpan(base);
  }

  private deliver(
    root: MastraExportedSpan,
    children: MastraExportedSpan[],
  ): Promise<void> {
    const lemma = this.getLemma();
    if (!lemma) {
      // The getter already logged why there is no client.
      throw new Error(
        `@uselemma/tracing: trace ${root.traceId} not sent: no client`,
      );
    }
    try {
      return this.send(lemma, root, children);
    } catch (error) {
      // send() builds the trace synchronously and its end() is async, so
      // only a build failure reaches this catch.
      reportDroppedTrace(root.traceId, failedBeforeSending(error).cause);
      throw error;
    }
  }

  private send(
    lemma: Lemma,
    root: MastraExportedSpan,
    children: MastraExportedSpan[],
  ): Promise<void> {
    const orderedChildren = sortMastraChildren(children, root.id);
    let startedAt = toDate(root.startTime) ?? new Date();
    let endedAt = toDate(root.endTime) ?? new Date();
    for (const child of orderedChildren) {
      const childStart = toDate(child.startTime);
      const childEnd =
        toDate(child.endTime) ?? (child.isEvent ? childStart : undefined);
      if (childStart && childStart < startedAt) startedAt = childStart;
      if (childEnd && childEnd > endedAt) endedAt = childEnd;
    }
    if (endedAt < startedAt) endedAt = startedAt;

    const recordedIds = new Set(orderedChildren.map((child) => child.id));

    // Pre-scan executed tool children so generation message normalization
    // knows failed tool_call_ids and canonical tool names regardless of order.
    const failedToolCallIds = new Set<string>();
    const toolNamesByCallId = new Map<string, string>();
    const executedTools: ExecutedMastraTool[] = [];
    for (const child of orderedChildren) {
      if (!TOOL_TYPES.has(child.type)) continue;
      const callId = resolveToolCallId(child);
      if (!callId) continue;
      const name = resolveToolName(child);
      if (name) toolNamesByCallId.set(callId, name);
      executedTools.push({ id: callId, name });
      if (childErrorMessage(child)) {
        failedToolCallIds.add(callId);
      }
    }
    const normalizerOptions: NormalizeMessagesOptions = {
      failedToolCallIds,
      toolNamesByCallId,
    };

    const trace = startBackgroundTrace(lemma, {
      id: root.traceId,
      name: this.options.agentName ?? resolveAgentName(root),
      input: rootTraceInput(root.input),
      metadata: {
        ...this.options.metadata,
        ...(root.metadata ?? {}),
        mastraTraceId: root.traceId,
        mastraSpanType: root.type,
        ...(root.tags?.length ? { mastraTags: root.tags } : {}),
      },
      threadId: this.resolveThreadId(root),
      userId: this.resolveUserId(root),
      tags: root.tags,
      durationMs: durationMs(startedAt, endedAt),
      startedAt,
    });

    for (const child of orderedChildren) {
      this.recordChild(
        trace,
        child,
        resolveParentId(child.parentSpanId, root.id, recordedIds),
        normalizerOptions,
        executedTools,
      );
    }
    if (this.pendingUsage !== undefined) {
      trace.applyGenerationUsage(this.pendingUsage);
      this.pendingUsage = undefined;
    }

    const rootError = errorInfoMessage(root.errorInfo);
    if (rootError) {
      trace.fail(rootError);
    }

    return trace.end(
      rootError
        ? { durationMs: durationMs(startedAt, endedAt), endedAt }
        : {
            output: root.output,
            durationMs: durationMs(startedAt, endedAt),
            endedAt,
          },
    );
  }

  async exportTracingEvent(event: {
    type: string;
    exportedSpan: object;
  }): Promise<void> {
    if (event.type === "span_updated") return;

    const span = event.exportedSpan as MastraExportedSpan;

    if (event.type === "span_started") {
      if (span.isEvent) {
        this.pushChild(span);
      }
      return;
    }

    // span_ended
    if (span.isRootSpan) {
      const buffer = this.buffers.get(span.traceId);
      const children = buffer?.children ?? [];
      this.buffers.delete(span.traceId);
      // Delay send so recordResult(generate return) can stamp usage first.
      // deliver() runs in a continuation, so a throw rejects this promise
      // instead of escaping the macrotask as an uncaughtException.
      this.track(nextMacrotask().then(() => this.deliver(span, children)));
      return;
    }

    this.pushChild(span);
  }

  /**
   * Copy token usage from an `agent.generate()` result onto generation spans
   * whose exported event omitted it. Call after generate returns.
   */
  recordResult(result: unknown): number {
    this.pendingUsage = result;
    return 0;
  }

  /**
   * Send completed traces and await ingest delivery. A trace that could not
   * be sent was already reported, so it never rejects into the caller.
   */
  async flush(): Promise<void> {
    await Promise.allSettled(Array.from(this.pending));
  }

  async shutdown(): Promise<void> {
    await this.flush();
    this.buffers.clear();
  }
}

export function mastra(
  options: MastraIntegrationOptions = {},
): LemmaMastraExporter {
  return new LemmaMastraExporter(options);
}
