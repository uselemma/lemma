/**
 * Shared canonical v1 message, tool definition, document, and finish-reason
 * normalizer for all TypeScript SDK callers and framework integrations
 * (manual, vercel-ai, openai-agents, langchain, mastra, coding-agent).
 */
import { stringifyTraceJson } from "./serialize";
import {
  normalizeSingleLineTrimmed,
  normalizeToolCallId,
  OPENAI_TOOL_CALL_ID_KEYS,
  resolveToolCallIdFromSources,
} from "./tool-call-id";
import { toolResultError } from "./tool-result";

export type FinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "error"
  | "other";

export type TextContentBlock = {
  type: "text" | "reasoning";
  text: string;
};

export type ImageContentBlock = {
  type: "image";
  mime_type?: string;
  url?: string;
  byte_length?: number;
};

export type MediaContentBlock = {
  type: "file" | "audio";
  mime_type?: string;
  filename?: string;
  byte_length?: number;
};

export type ContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | MediaContentBlock;

export type MessageContent = string | ContentBlock[];

export type CanonicalToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export type InputRoleMessage = {
  role: "system" | "developer" | "user";
  content: MessageContent;
};

export type AssistantMessage = {
  role: "assistant";
  content?: MessageContent;
  tool_calls?: CanonicalToolCall[];
};

export type ToolResultMessage = {
  role: "tool";
  tool_call_id: string;
  name: string;
  content: string;
  is_error: boolean;
};

export type CanonicalMessage =
  | InputRoleMessage
  | AssistantMessage
  | ToolResultMessage;

export type ToolDefinition = {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
};

export type CanonicalDocument = {
  id?: string;
  content: string;
  score?: number;
  metadata?: Record<string, unknown>;
};

export type NormalizeMessagesOptions = {
  /** Executed tool call IDs known to have failed in this trace. */
  failedToolCallIds?: ReadonlySet<string>;
  /** Known tool names keyed by tool_call_id (from executed tool spans). */
  toolNamesByCallId?: ReadonlyMap<string, string>;
  /** Fallback role when an item omits `role` (e.g. `"assistant"` for output messages). */
  defaultRole?: "system" | "developer" | "user" | "assistant";
};

/**
 * What {@link normalizeMessages} dropped or filled in. A count of zero means
 * the input already said it.
 *
 * @internal
 */
export type MessageNormalizationReport = {
  /**
   * Items that produced no message: null, undefined, nested more than four
   * wrappers deep, a choice without a message, or a reasoning item without
   * text.
   */
  droppedItems: number;
  /** Messages given the default role: they had none the SDK recognizes. */
  defaultedRoles: number;
  /** Tool calls and tool results given a `call_<n>` ID because they had none. */
  madeUpToolCallIds: number;
};

/** Count one change in `report`; without a report, do nothing. */
function tally(
  report: MessageNormalizationReport | undefined,
  key: keyof MessageNormalizationReport,
): void {
  if (report) report[key] += 1;
}

/** The ID a tool call or tool result gets when it has none. */
function madeUpToolCallId(
  index: number,
  report: MessageNormalizationReport | undefined,
): string {
  tally(report, "madeUpToolCallIds");
  return `call_${index}`;
}

const DATA_URI_RE =
  /^\s*data:([^;,]*)(?:;[^;,=]+=[^;,]*)*(;base64)?,([\s\S]*)$/i;
const EXTERNAL_URI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$/;
const RFC3986_DISALLOWED_CHARS_RE = /[\s"<>\\^`{|}\u0000-\u001F\u007F]/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function binaryLength(value: unknown): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
    const { byteLength } = value as { byteLength?: unknown };
    if (typeof byteLength === "number" && Number.isFinite(byteLength)) {
      return byteLength;
    }
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.size;
  return undefined;
}

function base64ByteLength(encoded: string): number {
  const cleaned = encoded.replace(/\s+/g, "");
  if (!cleaned) return 0;
  let padding = 0;
  if (cleaned.endsWith("==")) padding = 2;
  else if (cleaned.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function parseDataUri(uri: string): {
  mimeType?: string;
  byteLength: number;
} | null {
  const match = DATA_URI_RE.exec(uri);
  if (!match) return null;
  const rawMime = match[1]?.trim();
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  return {
    mimeType: normalizeSingleLineTrimmed(rawMime),
    byteLength: isBase64 ? base64ByteLength(payload) : utf8ByteLength(payload),
  };
}

function isRfc3986SafeHref(href: string): boolean {
  if (!href || /^\s*data:/i.test(href)) return false;
  if (RFC3986_DISALLOWED_CHARS_RE.test(href)) return false;
  // Reject unescaped brackets outside an IPv6 authority host.
  const withoutScheme = href.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, "");
  const pathPart = withoutScheme.startsWith("//")
    ? withoutScheme.slice(2).replace(/^[^/?#]*/, "")
    : withoutScheme;
  if (/[[\]]/.test(pathPart)) return false;
  return true;
}

function sanitizeExternalUrl(value: unknown): string | undefined {
  if (value instanceof URL) {
    return isRfc3986SafeHref(value.href) ? value.href : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || /^\s*data:/i.test(trimmed)) return undefined;
  if (!EXTERNAL_URI_RE.test(trimmed)) return undefined;
  try {
    // Use percent-encoded href and verify RFC 3986 compatibility for ajv-formats "uri".
    const parsed = new URL(trimmed);
    return isRfc3986SafeHref(parsed.href) ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeFinishReason(value: unknown): FinishReason | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!normalized) return undefined;
  switch (normalized) {
    case "stop":
    case "end_turn":
    case "completed":
    case "stop_sequence":
    case "complete":
      return "stop";
    case "length":
    case "max_tokens":
    case "max_output_tokens":
    case "incomplete":
    case "token_limit":
      return "length";
    case "tool_calls":
    case "tool_use":
    case "function_call":
    case "function_calls":
      return "tool_calls";
    case "content_filter":
    case "safety":
    case "recitation":
    case "refusal":
    case "guardrail":
      return "content_filter";
    case "error":
    case "failed":
      return "error";
    case "other":
    case "unknown":
      return "other";
    default:
      return "other";
  }
}

/**
 * Serialize tool call arguments as a string. Existing strings (even invalid JSON)
 * are preserved verbatim; structured objects are JSON-encoded.
 */
export function stringifyToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "{}";
  return stringifyTraceJson(value) ?? "{}";
}

/**
 * Serialize a tool result payload to a canonical string.
 */
export function stringifyToolContent(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return stringifyTraceJson(value) ?? "";
}

function normalizeImageBlock(record: Record<string, unknown>): ImageContentBlock {
  const block: ImageContentBlock = { type: "image" };
  let mimeType = normalizeSingleLineTrimmed(
    record.mime_type ?? record.mimeType ?? record.mediaType ?? record.media_type,
  );
  let byteLength = asNonNegativeInt(record.byte_length ?? record.byteLength);
  let url: string | undefined;

  const nestedImageUrl = asRecord(record.image_url);
  const candidateSources = [
    record.url,
    nestedImageUrl?.url,
    typeof record.image_url === "string" ? record.image_url : undefined,
    record.image,
    record.data,
    record.source,
  ];

  for (const source of candidateSources) {
    if (source === undefined || source === null) continue;
    const binLen = binaryLength(source);
    if (binLen !== undefined) {
      byteLength ??= binLen;
      continue;
    }
    if (source instanceof URL) {
      const safe = sanitizeExternalUrl(source);
      if (safe) url ??= safe;
      else {
        const parsed = parseDataUri(source.href);
        if (parsed) {
          mimeType ??= parsed.mimeType;
          byteLength ??= parsed.byteLength;
        }
      }
      continue;
    }
    if (typeof source === "string") {
      const parsed = parseDataUri(source);
      if (parsed) {
        mimeType ??= parsed.mimeType;
        byteLength ??= parsed.byteLength;
        continue;
      }
      const safe = sanitizeExternalUrl(source);
      if (safe) {
        url ??= safe;
      } else if (source.length > 0) {
        // Raw base64 or inline bytes string: measure size, never emit raw bytes.
        byteLength ??= base64ByteLength(source);
      }
      continue;
    }
    const sourceRecord = asRecord(source);
    if (sourceRecord) {
      mimeType ??= normalizeSingleLineTrimmed(
        sourceRecord.media_type ??
          sourceRecord.mime_type ??
          sourceRecord.mimeType,
      );
      if (typeof sourceRecord.url === "string") {
        const safe = sanitizeExternalUrl(sourceRecord.url);
        if (safe) url ??= safe;
        else {
          const parsed = parseDataUri(sourceRecord.url);
          if (parsed) {
            mimeType ??= parsed.mimeType;
            byteLength ??= parsed.byteLength;
          }
        }
      }
      if (typeof sourceRecord.data === "string") {
        byteLength ??= base64ByteLength(sourceRecord.data);
      } else {
        const nestedBin = binaryLength(sourceRecord.data);
        if (nestedBin !== undefined) byteLength ??= nestedBin;
      }
    }
  }

  if (mimeType) block.mime_type = mimeType;
  if (url) block.url = url;
  if (byteLength !== undefined) block.byte_length = byteLength;
  return block;
}

function normalizeMediaBlock(
  type: "file" | "audio",
  record: Record<string, unknown>,
): MediaContentBlock {
  const block: MediaContentBlock = { type };
  let mimeType = normalizeSingleLineTrimmed(
    record.mime_type ?? record.mimeType ?? record.mediaType ?? record.media_type,
  );
  let filename = normalizeSingleLineTrimmed(
    record.filename ?? record.file_name ?? record.name,
  );
  let byteLength = asNonNegativeInt(record.byte_length ?? record.byteLength);

  const nestedAudio = asRecord(record.input_audio);
  const nestedFile = asRecord(record.file);
  if (nestedAudio) {
    const format = normalizeSingleLineTrimmed(nestedAudio.format);
    if (format && !mimeType) mimeType = `audio/${format}`;
    if (typeof nestedAudio.data === "string") {
      byteLength ??= base64ByteLength(nestedAudio.data);
    }
  }
  if (nestedFile) {
    filename ??= normalizeSingleLineTrimmed(
      nestedFile.filename ?? nestedFile.file_name ?? nestedFile.name,
    );
    if (typeof nestedFile.file_data === "string") {
      const parsed = parseDataUri(nestedFile.file_data);
      if (parsed) {
        mimeType ??= parsed.mimeType;
        byteLength ??= parsed.byteLength;
      } else {
        byteLength ??= base64ByteLength(nestedFile.file_data);
      }
    }
  }

  for (const dataField of [record.data, record.file_data, record.audio]) {
    if (dataField === undefined || dataField === null) continue;
    const binLen = binaryLength(dataField);
    if (binLen !== undefined) {
      byteLength ??= binLen;
    } else if (typeof dataField === "string" && dataField.length > 0) {
      const parsed = parseDataUri(dataField);
      if (parsed) {
        mimeType ??= parsed.mimeType;
        byteLength ??= parsed.byteLength;
      } else if (!sanitizeExternalUrl(dataField)) {
        byteLength ??= base64ByteLength(dataField);
      }
    }
  }

  if (mimeType) block.mime_type = mimeType;
  if (filename) block.filename = filename;
  if (byteLength !== undefined) block.byte_length = byteLength;
  return block;
}

function normalizeContentBlock(part: unknown): ContentBlock | null {
  if (typeof part === "string") {
    return { type: "text", text: part };
  }
  const record = asRecord(part);
  if (!record) return null;

  const type = typeof record.type === "string" ? record.type : undefined;
  switch (type) {
    case "text":
    case "input_text":
    case "output_text": {
      const text =
        typeof record.text === "string"
          ? record.text
          : typeof record.content === "string"
            ? record.content
            : "";
      return { type: "text", text };
    }
    case "refusal": {
      const text =
        typeof record.refusal === "string"
          ? record.refusal
          : typeof record.text === "string"
            ? record.text
            : "";
      return { type: "text", text };
    }
    case "reasoning":
    case "reasoning_text":
    case "reasoning_content":
    case "summary_text":
    case "thinking": {
      const nestedReasoning = asRecord(record.reasoning_content);
      const text =
        typeof record.text === "string"
          ? record.text
          : typeof record.thinking === "string"
            ? record.thinking
            : typeof record.reasoning === "string"
              ? record.reasoning
              : typeof nestedReasoning?.text === "string"
                ? nestedReasoning.text
                : extractReasoningItemText(record);
      return { type: "reasoning", text };
    }
    case "redacted_thinking":
      return { type: "reasoning", text: "[redacted]" };
    case "image":
    case "image_url":
    case "input_image":
      return normalizeImageBlock(record);
    case "file":
    case "input_file":
    case "document":
      return normalizeMediaBlock("file", record);
    case "audio":
    case "input_audio":
      return normalizeMediaBlock("audio", record);
    default: {
      if (typeof record.text === "string") {
        return { type: "text", text: record.text };
      }
      if (typeof record.thinking === "string") {
        return { type: "reasoning", text: record.thinking };
      }
      const serialized = stringifyTraceJson(record);
      return serialized ? { type: "text", text: serialized } : null;
    }
  }
}

function extractReasoningItemText(record: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof record.text === "string" && record.text) parts.push(record.text);
  if (typeof record.thinking === "string" && record.thinking) {
    parts.push(record.thinking);
  }
  if (Array.isArray(record.summary)) {
    for (const entry of record.summary) {
      const r = asRecord(entry);
      if (r && typeof r.text === "string" && r.text) parts.push(r.text);
    }
  }
  if (Array.isArray(record.content)) {
    for (const entry of record.content) {
      if (typeof entry === "string" && entry) {
        parts.push(entry);
        continue;
      }
      const r = asRecord(entry);
      if (r && typeof r.text === "string" && r.text) parts.push(r.text);
    }
  }
  return parts.join("\n");
}

function collapseContentBlocks(blocks: ContentBlock[]): MessageContent {
  if (blocks.length === 0) return "";
  if (blocks.every((block) => block.type === "text")) {
    return blocks
      .map((block) => (block as TextContentBlock).text)
      .join("");
  }
  return blocks;
}

function normalizeMessageContent(value: unknown): MessageContent {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const blocks: ContentBlock[] = [];
    for (const part of value) {
      const block = normalizeContentBlock(part);
      if (block) blocks.push(block);
    }
    return collapseContentBlocks(blocks);
  }
  return stringifyTraceJson(value) ?? "";
}

function normalizeToolCallEntry(
  entry: unknown,
  fallbackIndex: number,
  knownToolNames: Map<string, string>,
  report: MessageNormalizationReport | undefined,
): CanonicalToolCall | null {
  const record = asRecord(entry);
  if (!record) return null;
  const fn = asRecord(record.function);
  const rawName = fn?.name ?? record.toolName ?? record.tool_name ?? record.name;
  const name = normalizeSingleLineTrimmed(rawName) ?? "unknown_tool";
  const rawId =
    resolveToolCallIdFromSources([record], [
      "call_id",
      "callId",
      "tool_call_id",
      "toolCallId",
      "id",
    ]) ?? madeUpToolCallId(fallbackIndex, report);
  const rawArgs =
    fn?.arguments ?? record.arguments ?? record.args ?? record.input;
  const call: CanonicalToolCall = {
    id: rawId,
    name,
    arguments: stringifyToolArguments(rawArgs),
  };
  if (name !== "unknown_tool") {
    knownToolNames.set(rawId, name);
  }
  return call;
}

function rawToolCallsFromRecord(
  record: Record<string, unknown>,
  kwargs?: Record<string, unknown>,
): unknown[] | undefined {
  if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
    return record.tool_calls;
  }
  if (Array.isArray(record.toolCalls) && record.toolCalls.length > 0) {
    return record.toolCalls;
  }
  const additional = asRecord(record.additional_kwargs);
  if (Array.isArray(additional?.tool_calls) && additional.tool_calls.length > 0) {
    return additional.tool_calls;
  }
  if (kwargs) {
    if (Array.isArray(kwargs.tool_calls) && kwargs.tool_calls.length > 0) {
      return kwargs.tool_calls;
    }
    if (Array.isArray(kwargs.toolCalls) && kwargs.toolCalls.length > 0) {
      return kwargs.toolCalls;
    }
    const kwAdditional = asRecord(kwargs.additional_kwargs);
    if (
      Array.isArray(kwAdditional?.tool_calls) &&
      kwAdditional.tool_calls.length > 0
    ) {
      return kwAdditional.tool_calls;
    }
  }
  return undefined;
}

function roleFromClassName(name: string): CanonicalMessage["role"] | undefined {
  const lower = name.toLowerCase();
  if (lower.includes("human") || lower === "user") return "user";
  if (lower.includes("ai") || lower.includes("assistant")) return "assistant";
  if (lower.includes("system")) return "system";
  if (lower.includes("developer")) return "developer";
  if (lower.includes("tool") || lower.includes("function")) return "tool";
  return undefined;
}

function resolveMessageRole(
  record: Record<string, unknown>,
  kwargs?: Record<string, unknown>,
): CanonicalMessage["role"] | undefined {
  const candidates = [
    record.role,
    kwargs?.role,
    record.type,
    record._type,
    typeof (record as { getType?: () => unknown }).getType === "function"
      ? (record as { getType: () => unknown }).getType()
      : undefined,
    kwargs?.type,
    kwargs?._type,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const lower = candidate.trim().toLowerCase();
    switch (lower) {
      case "system":
        return "system";
      case "developer":
        return "developer";
      case "user":
      case "human":
        return "user";
      case "assistant":
      case "ai":
        return "assistant";
      case "tool":
      case "function":
        return "tool";
      default: {
        // Ignore envelope types like "message" when role wasn't found yet.
        if (lower === "message") continue;
        const fromName = roleFromClassName(lower);
        if (fromName) return fromName;
      }
    }
  }

  if (Array.isArray(record.id) && record.id.length > 0) {
    const fromId = roleFromClassName(String(record.id[record.id.length - 1]));
    if (fromId) return fromId;
  }
  const ctorName =
    typeof record.constructor === "function" &&
    typeof (record.constructor as { name?: unknown }).name === "string"
      ? (record.constructor as { name: string }).name
      : undefined;
  if (ctorName && ctorName !== "Object") {
    return roleFromClassName(ctorName);
  }
  return undefined;
}

function unwrapAiSdkToolOutput(rawOutput: unknown): {
  value: unknown;
  explicitError: boolean;
} {
  const record = asRecord(rawOutput);
  if (!record || typeof record.type !== "string") {
    return { value: rawOutput, explicitError: false };
  }
  switch (record.type) {
    case "text":
    case "json":
      return { value: record.value, explicitError: false };
    case "error-text":
    case "error-json":
      return { value: record.value, explicitError: true };
    case "execution-denied":
      return {
        value:
          typeof record.reason === "string" && record.reason.trim()
            ? record.reason
            : "Tool execution denied",
        explicitError: true,
      };
    case "content": {
      if (Array.isArray(record.value)) {
        const text = record.value
          .map((item) => {
            const r = asRecord(item);
            return r && typeof r.text === "string" ? r.text : "";
          })
          .filter(Boolean)
          .join("\n");
        return {
          value: text || record.value,
          explicitError: false,
        };
      }
      return { value: record.value, explicitError: false };
    }
    default:
      return { value: rawOutput, explicitError: false };
  }
}

function buildToolResultMessage(
  options: {
    toolCallId?: string;
    name?: string;
    rawContent: unknown;
    explicitError: boolean;
    fallbackIndex: number;
  },
  knownToolNames: Map<string, string>,
  ctx: NormalizeMessagesOptions,
  report: MessageNormalizationReport | undefined,
): ToolResultMessage {
  const toolCallId =
    normalizeToolCallId(options.toolCallId) ??
    madeUpToolCallId(options.fallbackIndex, report);
  const name =
    normalizeSingleLineTrimmed(options.name) ??
    knownToolNames.get(toolCallId) ??
    normalizeSingleLineTrimmed(ctx.toolNamesByCallId?.get(toolCallId)) ??
    "unknown_tool";
  const unwrapped = unwrapAiSdkToolOutput(options.rawContent);
  const isError =
    options.explicitError ||
    unwrapped.explicitError ||
    Boolean(ctx.failedToolCallIds?.has(toolCallId)) ||
    toolResultError(unwrapped.value) !== null ||
    toolResultError(options.rawContent) !== null;
  const content = stringifyToolContent(unwrapped.value);
  return {
    role: "tool",
    tool_call_id: toolCallId,
    name,
    content,
    is_error: isError,
  };
}

function appendContentBlock(
  target: AssistantMessage,
  block: ContentBlock,
): void {
  if (target.content === undefined || target.content === "") {
    target.content = block.type === "text" ? block.text : [block];
    return;
  }
  if (typeof target.content === "string") {
    if (block.type === "text") {
      target.content = `${target.content}${block.text}`;
      return;
    }
    target.content = [{ type: "text", text: target.content }, block];
    return;
  }
  target.content.push(block);
}

function mergeAssistantInto(
  target: AssistantMessage,
  incoming: AssistantMessage,
): void {
  if (incoming.content !== undefined && incoming.content !== "") {
    if (typeof incoming.content === "string") {
      appendContentBlock(target, { type: "text", text: incoming.content });
    } else {
      for (const block of incoming.content) {
        appendContentBlock(target, block);
      }
    }
  }
  if (incoming.tool_calls && incoming.tool_calls.length > 0) {
    target.tool_calls = [...(target.tool_calls ?? []), ...incoming.tool_calls];
  }
  if (target.content === undefined) {
    target.content = "";
  }
}

function isAssistantMergeCandidate(item: unknown): boolean {
  const record = asRecord(item);
  if (!record) return false;
  return (
    record.type === "reasoning" ||
    record.type === "function_call" ||
    (record.type === "message" && record.role === "assistant")
  );
}

/**
 * Normalize a list of framework/provider messages or Responses items into
 * canonical v1 `CanonicalMessage[]` strictly matching `trace-contract.v1.schema.json`.
 */
export function normalizeMessages(
  rawMessages: readonly unknown[],
  options: NormalizeMessagesOptions = {},
): CanonicalMessage[] {
  return normalizeMessageItems(rawMessages, options, undefined);
}

/**
 * {@link normalizeMessages}, plus what it dropped or filled in.
 *
 * @internal
 */
export function normalizeMessagesWithReport(
  rawMessages: readonly unknown[],
  options: NormalizeMessagesOptions = {},
): { messages: CanonicalMessage[]; report: MessageNormalizationReport } {
  const report: MessageNormalizationReport = {
    droppedItems: 0,
    defaultedRoles: 0,
    madeUpToolCallIds: 0,
  };
  return {
    messages: normalizeMessageItems(rawMessages, options, report),
    report,
  };
}

/**
 * Normalize one generation message list when it is an array. With
 * `withReport`, also return what normalizing it dropped or filled in, when
 * that is anything.
 *
 * @internal
 */
export function normalizeMessageList(
  rawMessages: unknown,
  options: NormalizeMessagesOptions,
  withReport: boolean,
):
  | { messages: CanonicalMessage[]; report?: MessageNormalizationReport }
  | undefined {
  if (!Array.isArray(rawMessages)) return undefined;
  if (!withReport) return { messages: normalizeMessages(rawMessages, options) };
  const { messages, report } = normalizeMessagesWithReport(
    rawMessages,
    options,
  );
  const changed =
    report.droppedItems > 0 ||
    report.defaultedRoles > 0 ||
    report.madeUpToolCallIds > 0;
  return changed ? { messages, report } : { messages };
}

/** The normalizer itself; `report`, when given, counts what it changed. */
function normalizeMessageItems(
  rawMessages: readonly unknown[],
  options: NormalizeMessagesOptions,
  report: MessageNormalizationReport | undefined,
): CanonicalMessage[] {
  const result: CanonicalMessage[] = [];
  const knownToolNames = new Map<string, string>();
  let callCounter = 0;

  // Track whether the previous emitted message came from OpenAI Responses items
  // so consecutive reasoning + message + function_call items merge into one assistant turn.
  let lastWasResponsesAssistant = false;

  const emitAssistant = (msg: AssistantMessage, mergeable: boolean) => {
    if (
      mergeable &&
      lastWasResponsesAssistant &&
      result.length > 0 &&
      result[result.length - 1]!.role === "assistant"
    ) {
      mergeAssistantInto(result[result.length - 1] as AssistantMessage, msg);
      return;
    }
    // Schema requires AssistantMessage to have at least content or tool_calls.
    if (msg.content === undefined && !msg.tool_calls?.length) {
      msg.content = "";
    }
    // Always include content: "" when only tool_calls are present for clarity.
    if (msg.content === undefined) {
      msg.content = "";
    }
    result.push(msg);
    lastWasResponsesAssistant = mergeable;
  };

  const fallbackRole = options?.defaultRole ?? "user";

  const processItem = (item: unknown, depth: number): void => {
    if (depth > 4 || item === undefined || item === null) {
      tally(report, "droppedItems");
      return;
    }

    if (typeof item === "string") {
      tally(report, "defaultedRoles");
      if (fallbackRole === "assistant") {
        emitAssistant({ role: "assistant", content: item }, false);
      } else {
        lastWasResponsesAssistant = false;
        result.push({ role: fallbackRole, content: item });
      }
      return;
    }

    const record = asRecord(item);
    if (!record) {
      tally(report, "defaultedRoles");
      const text = stringifyTraceJson(item) ?? "";
      if (fallbackRole === "assistant") {
        emitAssistant({ role: "assistant", content: text }, false);
      } else {
        lastWasResponsesAssistant = false;
        result.push({ role: fallbackRole, content: text });
      }
      return;
    }

    // ChatCompletions wrapper: `{ choices: [{ message: { ... } }] }`
    if (Array.isArray(record.choices) && !record.role && !record.type) {
      for (const choice of record.choices) {
        const choiceRec = asRecord(choice);
        if (choiceRec?.message) processItem(choiceRec.message, depth + 1);
        else tally(report, "droppedItems");
      }
      return;
    }

    // Streamed Responses wrapper: `{ output: [...] }`
    if (
      Array.isArray(record.output) &&
      !record.role &&
      record.type !== "function_call_output" &&
      record.type !== "function_call_result"
    ) {
      for (const nested of record.output) {
        processItem(nested, depth + 1);
      }
      return;
    }

    // OpenAI Responses reasoning item
    if (record.type === "reasoning") {
      const text = extractReasoningItemText(record);
      if (text) {
        emitAssistant(
          { role: "assistant", content: [{ type: "reasoning", text }] },
          true,
        );
      } else if (typeof record.encrypted_content === "string") {
        emitAssistant(
          { role: "assistant", content: [{ type: "reasoning", text: "[encrypted]" }] },
          true,
        );
      } else {
        tally(report, "droppedItems");
      }
      return;
    }

    // OpenAI Responses function_call item
    if (record.type === "function_call") {
      callCounter += 1;
      const call = normalizeToolCallEntry(
        record,
        callCounter,
        knownToolNames,
        report,
      );
      if (call) {
        emitAssistant({ role: "assistant", content: "", tool_calls: [call] }, true);
      }
      return;
    }

    // OpenAI Responses function_call_output / function_call_result item
    if (
      record.type === "function_call_output" ||
      record.type === "function_call_result"
    ) {
      lastWasResponsesAssistant = false;
      callCounter += 1;
      const toolCallId = resolveToolCallIdFromSources(
        [record],
        OPENAI_TOOL_CALL_ID_KEYS,
      );
      const rawOutput =
        "output" in record
          ? record.output
          : "content" in record
            ? record.content
            : record.result;
      const explicitError =
        record.is_error === true ||
        record.isError === true ||
        record.status === "error" ||
        record.status === "failed";
      result.push(
        buildToolResultMessage(
          {
            toolCallId,
            name:
              typeof record.name === "string"
                ? record.name
                : typeof record.tool_name === "string"
                  ? record.tool_name
                  : undefined,
            rawContent: rawOutput,
            explicitError,
            fallbackIndex: callCounter,
          },
          knownToolNames,
          options,
          report,
        ),
      );
      return;
    }

    // Serialized LangChain message: unwrap kwargs
    const kwargs = asRecord(record.kwargs);
    const resolvedRole = resolveMessageRole(record, kwargs);
    if (resolvedRole === undefined) tally(report, "defaultedRoles");
    const role = resolvedRole ?? fallbackRole;
    const rawContent =
      "content" in record
        ? record.content
        : kwargs && "content" in kwargs
          ? kwargs.content
          : typeof record.text === "string"
            ? record.text
            : "";

    if (role === "tool") {
      lastWasResponsesAssistant = false;
      // AI SDK packs N tool-result parts into one `role: "tool"` message.
      if (Array.isArray(rawContent)) {
        const toolResultParts = rawContent.filter((part) => {
          const p = asRecord(part);
          return (
            p !== undefined &&
            (p.type === "tool-result" ||
              p.type === "tool-error" ||
              p.type === "tool_result")
          );
        });
        if (toolResultParts.length > 0) {
          for (const part of toolResultParts) {
            const p = asRecord(part)!;
            callCounter += 1;
            const partCallId = resolveToolCallIdFromSources(
              [p, record, kwargs],
              [...OPENAI_TOOL_CALL_ID_KEYS, "tool_use_id"],
            );
            const partName =
              typeof p.toolName === "string"
                ? p.toolName
                : typeof p.tool_name === "string"
                  ? p.tool_name
                  : typeof p.name === "string"
                    ? p.name
                    : typeof record.name === "string"
                      ? record.name
                      : typeof kwargs?.name === "string"
                        ? kwargs.name
                        : undefined;
            const partOutput =
              p.type === "tool-error"
                ? (p.error ?? p.output ?? p.result ?? p.content)
                : "output" in p
                  ? p.output
                  : "result" in p
                    ? p.result
                    : p.content;
            const partError =
              p.type === "tool-error" ||
              p.isError === true ||
              p.is_error === true ||
              p.status === "error" ||
              p.status === "failed";
            result.push(
              buildToolResultMessage(
                {
                  toolCallId: partCallId,
                  name: partName,
                  rawContent: partOutput,
                  explicitError: partError,
                  fallbackIndex: callCounter,
                },
                knownToolNames,
                options,
                report,
              ),
            );
          }
          return;
        }
      }

      // Single 1-to-1 tool message (canonical, LangChain ToolMessage, OpenAI Chat)
      callCounter += 1;
      const toolCallId = resolveToolCallIdFromSources(
        [record, kwargs],
        OPENAI_TOOL_CALL_ID_KEYS,
      );
      const name =
        typeof record.name === "string"
          ? record.name
          : typeof kwargs?.name === "string"
            ? kwargs.name
            : typeof record.tool_name === "string"
              ? record.tool_name
              : undefined;
      const status = record.status ?? kwargs?.status;
      const explicitError =
        record.is_error === true ||
        record.isError === true ||
        kwargs?.is_error === true ||
        kwargs?.isError === true ||
        status === "error" ||
        status === "failed";
      result.push(
        buildToolResultMessage(
          {
            toolCallId,
            name,
            rawContent,
            explicitError,
            fallbackIndex: callCounter,
          },
          knownToolNames,
          options,
          report,
        ),
      );
      return;
    }

    if (role === "assistant") {
      const blocks: ContentBlock[] = [];
      const extractedToolCalls: CanonicalToolCall[] = [];

      // Explicit reasoning field (e.g. Mastra `{ reasoning, text }` or OpenAI)
      if (typeof record.reasoning === "string" && record.reasoning) {
        blocks.push({ type: "reasoning", text: record.reasoning });
      } else if (
        typeof record.reasoningText === "string" &&
        record.reasoningText
      ) {
        blocks.push({ type: "reasoning", text: record.reasoningText });
      }

      if (Array.isArray(rawContent)) {
        for (const part of rawContent) {
          const p = asRecord(part);
          if (
            p &&
            (p.type === "tool-call" ||
              p.type === "tool_use" ||
              p.type === "function_call")
          ) {
            callCounter += 1;
            const call = normalizeToolCallEntry(
              p,
              callCounter,
              knownToolNames,
              report,
            );
            if (call) extractedToolCalls.push(call);
            continue;
          }
          // AI SDK step content arrays include executed tool-result / tool-error
          // entries beside tool-call parts; do not serialize them as assistant text.
          if (
            p &&
            (p.type === "tool-result" ||
              p.type === "tool-error" ||
              p.type === "tool_result")
          ) {
            continue;
          }
          const block = normalizeContentBlock(part);
          if (block) blocks.push(block);
        }
      } else if (typeof rawContent === "string") {
        if (rawContent.length > 0 || blocks.length === 0) {
          blocks.push({ type: "text", text: rawContent });
        }
      } else if (rawContent !== undefined && rawContent !== null) {
        const serialized = stringifyTraceJson(rawContent);
        if (serialized !== undefined) {
          blocks.push({ type: "text", text: serialized });
        }
      }

      const rawCalls = rawToolCallsFromRecord(record, kwargs);
      if (rawCalls) {
        for (const entry of rawCalls) {
          callCounter += 1;
          const call = normalizeToolCallEntry(
            entry,
            callCounter,
            knownToolNames,
            report,
          );
          if (call) extractedToolCalls.push(call);
        }
      }

      const content = collapseContentBlocks(blocks);
      const assistantMsg: AssistantMessage = {
        role: "assistant",
        content,
        ...(extractedToolCalls.length > 0
          ? { tool_calls: extractedToolCalls }
          : {}),
      };
      emitAssistant(assistantMsg, isAssistantMergeCandidate(record));
      return;
    }

    // system | developer | user
    lastWasResponsesAssistant = false;
    // Anthropic user messages can contain tool_result blocks — split them cleanly.
    if (role === "user" && Array.isArray(rawContent)) {
      const nonToolParts: unknown[] = [];
      const toolResultParts: Record<string, unknown>[] = [];
      for (const part of rawContent) {
        const p = asRecord(part);
        if (p && (p.type === "tool_result" || p.type === "tool-result")) {
          toolResultParts.push(p);
        } else {
          nonToolParts.push(part);
        }
      }
      if (toolResultParts.length > 0) {
        if (nonToolParts.length > 0) {
          result.push({
            role: "user",
            content: normalizeMessageContent(nonToolParts),
          });
        }
        for (const p of toolResultParts) {
          callCounter += 1;
          const partCallId = resolveToolCallIdFromSources(
            [p],
            ["tool_use_id", ...OPENAI_TOOL_CALL_ID_KEYS],
          );
          result.push(
            buildToolResultMessage(
              {
                toolCallId: partCallId,
                name:
                  typeof p.toolName === "string"
                    ? p.toolName
                    : typeof p.name === "string"
                      ? p.name
                      : undefined,
                rawContent: "output" in p ? p.output : p.content,
                explicitError: p.is_error === true || p.isError === true,
                fallbackIndex: callCounter,
              },
              knownToolNames,
              options,
              report,
            ),
          );
        }
        return;
      }
    }

    result.push({
      role,
      content: normalizeMessageContent(rawContent),
    });
  };

  for (const item of rawMessages) {
    processItem(item, 0);
  }

  return result;
}

function asPlainJsonObject(
  value: unknown,
): Record<string, unknown> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  // Avoid attaching live schema objects (e.g. Zod v3/v4) that aren't plain JSON schemas.
  if (
    ("_def" in record || "_zod" in record) &&
    typeof record.parse === "function"
  ) {
    return undefined;
  }
  if ("jsonSchema" in record && asRecord(record.jsonSchema)) {
    return record.jsonSchema as Record<string, unknown>;
  }
  return record;
}

/**
 * Normalize framework tool definitions into canonical v1 `ToolDefinition[]`.
 */
export function normalizeToolDefinitions(
  rawTools: unknown,
): ToolDefinition[] | undefined {
  if (rawTools == null) return undefined;

  const entries: Array<{ fallbackName?: string; raw: unknown }> = [];
  if (Array.isArray(rawTools)) {
    for (const entry of rawTools) entries.push({ raw: entry });
  } else {
    const map = asRecord(rawTools);
    if (!map) return undefined;
    for (const [key, value] of Object.entries(map)) {
      entries.push({ fallbackName: key, raw: value });
    }
  }

  const normalized: ToolDefinition[] = [];
  for (const { fallbackName, raw } of entries) {
    const record = asRecord(raw);
    if (!record) {
      const name = normalizeSingleLineTrimmed(fallbackName);
      if (name) normalized.push({ name });
      continue;
    }
    const fn = asRecord(record.function);
    const name = normalizeSingleLineTrimmed(
      fn?.name ?? record.name ?? record.toolName ?? fallbackName,
    );
    if (!name) continue;

    const description =
      typeof fn?.description === "string"
        ? fn.description
        : typeof record.description === "string"
          ? record.description
          : undefined;
    const parameters = asPlainJsonObject(
      fn?.parameters ??
        record.parameters ??
        record.inputSchema ??
        record.input_schema,
    );

    const def: ToolDefinition = { name };
    if (description !== undefined) def.description = description;
    if (parameters !== undefined) def.parameters = parameters;
    normalized.push(def);
  }

  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Normalize retrieval / reranker documents into canonical v1 `CanonicalDocument[]`.
 */
export function normalizeDocuments(
  rawDocs: unknown,
): CanonicalDocument[] | undefined {
  if (!Array.isArray(rawDocs)) return undefined;
  const normalized: CanonicalDocument[] = [];

  for (const entry of rawDocs) {
    if (typeof entry === "string") {
      normalized.push({ content: entry });
      continue;
    }
    const record = asRecord(entry);
    if (!record) continue;
    const kwargs = asRecord(record.kwargs);
    const nestedDoc = asRecord(record.document);

    const rawContent =
      record.content ??
      record.pageContent ??
      record.page_content ??
      record.text ??
      kwargs?.pageContent ??
      kwargs?.page_content ??
      kwargs?.content ??
      nestedDoc?.text ??
      nestedDoc?.content;

    const content =
      typeof rawContent === "string"
        ? rawContent
        : rawContent !== undefined && rawContent !== null
          ? (stringifyTraceJson(rawContent) ?? "")
          : "";

    const metadata = asRecord(
      record.metadata ?? kwargs?.metadata ?? nestedDoc?.metadata,
    );

    const rawId =
      record.id ?? kwargs?.id ?? nestedDoc?.id ?? metadata?.id;
    const id =
      typeof rawId === "string" && rawId.trim().length > 0
        ? rawId.trim()
        : typeof rawId === "number" && Number.isFinite(rawId)
          ? String(rawId)
          : undefined;

    const rawScore =
      record.score ??
      record.relevance_score ??
      record.relevanceScore ??
      metadata?.score ??
      metadata?.relevance_score;
    const score =
      typeof rawScore === "number" && Number.isFinite(rawScore)
        ? rawScore
        : undefined;

    const doc: CanonicalDocument = { content };
    if (id !== undefined) doc.id = id;
    if (score !== undefined) doc.score = score;
    if (metadata !== undefined) doc.metadata = metadata;
    normalized.push(doc);
  }

  return normalized.length > 0 ? normalized : undefined;
}
