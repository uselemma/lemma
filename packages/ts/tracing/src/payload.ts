/**
 * Shape an ingest payload before delivery: `beforeSend`, optional child-input
 * deduplication (`deduplicateSpanInputs`), optional payload byte capping
 * (`maxPayloadBytes`), and the per-span cap that keeps each span under
 * ingest's span limit. Matches Python SDK parity and
 * `trace-contract.v1.schema.json`.
 */
import { lemmaDebug } from "./debug-mode";
import { stringifyTraceJson } from "./serialize";

export const STRUCTURAL_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "project_id",
  "id",
  "parent_id",
  "name",
  "type",
  "status",
  "started_at",
  "ended_at",
  "duration_ms",
  "model",
  "provider",
  "tool_name",
  "tool_call_id",
  "is_error",
  "thread_id",
  "user_id",
  "release",
  "environment",
  "tags",
  "role",
  "finish_reason",
  "time_to_first_token_ms",
  "guardrail_triggered",
  "lemma.sdk.language",
  "lemma.sdk.integration",
]);

export const TRUNCATION_MARKER_KEY = "__lemma_truncated__" as const;
export const DEDUP_MARKER_KEY = "__lemma_deduplicated__" as const;
export const TRUNCATION_PREVIEW_CHARS = 256;

export type TruncationSentinel = {
  __lemma_truncated__: true;
  kind: string;
  original_bytes: number;
  preview?: string;
  item_count?: number;
  key_count?: number;
};

export type DeduplicationSentinel = {
  __lemma_deduplicated__: true;
  identical_to: "parent.input";
  parent_id: string;
};

const CONTENT_KEYS = ["input", "output"] as const;
const NESTED_CONTENT_MAPS = ["metadata", "attributes"] as const;

const textEncoder = new TextEncoder();

export function encodedByteLength(value: unknown): number {
  const json = stringifyTraceJson(value);
  return json === undefined ? 0 : textEncoder.encode(json).length;
}

export function truncationMarker(
  value: unknown,
  kind = "payload_cap",
): TruncationSentinel {
  const marker: TruncationSentinel = {
    __lemma_truncated__: true,
    kind,
    original_bytes: encodedByteLength(value),
  };
  if (typeof value === "string") {
    let end = TRUNCATION_PREVIEW_CHARS;
    if (value.length > end) {
      const last = value.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      marker.preview = `${value.slice(0, end)}…`;
    } else {
      marker.preview = value;
    }
  } else if (Array.isArray(value)) {
    marker.item_count = value.length;
  } else if (value && typeof value === "object") {
    marker.key_count = Object.keys(value as Record<string, unknown>).length;
  }
  return marker;
}

export function dedupMarker(parentId: string): DeduplicationSentinel {
  return {
    __lemma_deduplicated__: true,
    identical_to: "parent.input",
    parent_id: parentId,
  };
}

function canonicalSort(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (ArrayBuffer.isView(value)) {
    return `[binary ${value.byteLength} bytes]`;
  }
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
    const byteLength = (value as { byteLength?: unknown }).byteLength;
    if (typeof byteLength === "number" && Number.isFinite(byteLength)) {
      return `[binary ${byteLength} bytes]`;
    }
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return `[binary ${value.size} bytes]`;
  }
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      try {
        const serialized: unknown = toJSON.call(value);
        if (serialized !== value) return canonicalSort(serialized, seen);
      } catch {
        // Fall through to own properties.
      }
    }
    if (value instanceof Error) {
      return { name: value.name, message: value.message };
    }
    if (Array.isArray(value)) {
      return value.map((item) => canonicalSort(item, seen));
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalSort(entry, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

function canonicalJson(value: unknown): string {
  return stringifyTraceJson(canonicalSort(value, new WeakSet())) ?? "";
}

/** Replace any child span's `input` that is byte-identical to its parent's `input`. */
export function applySpanContentDedup<T extends Record<string, unknown>>(
  payload: T,
): T {
  const trace = payload.trace;
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    return payload;
  }
  const spans = (trace as Record<string, unknown>).spans;
  if (!Array.isArray(spans)) return payload;

  const originalInputs = new Map<string, unknown>();
  for (const span of spans) {
    if (
      span &&
      typeof span === "object" &&
      !Array.isArray(span) &&
      typeof (span as Record<string, unknown>).id === "string"
    ) {
      const record = span as Record<string, unknown>;
      if (record.input !== undefined) {
        originalInputs.set(record.id as string, record.input);
      }
    }
  }

  for (const span of spans) {
    if (!span || typeof span !== "object" || Array.isArray(span)) continue;
    const record = span as Record<string, unknown>;
    const parentId = record.parent_id;
    if (typeof parentId !== "string" || !originalInputs.has(parentId)) continue;
    const childInput = record.input;
    const parentInput = originalInputs.get(parentId);
    if (childInput === undefined || parentInput === undefined) continue;
    if (canonicalJson(childInput) !== canonicalJson(parentInput)) continue;
    record.input = dedupMarker(parentId);
  }

  return payload;
}

type ContentTarget = {
  container: Record<string, unknown>;
  key: string;
  value: unknown;
  bytes: number;
  /** String-only fields (like canonical message content) truncate in place as strings. */
  stringOnly: boolean;
  /** Inside a field that {@link spanMeasuredBytes} counts twice. */
  doubled?: boolean;
};

function collectRecordTargets(
  record: Record<string, unknown>,
  targets: ContentTarget[],
) {
  for (const key of CONTENT_KEYS) {
    const value = record[key];
    if (value !== undefined && value !== null) {
      targets.push({
        container: record,
        key,
        value,
        bytes: encodedByteLength(value),
        stringOnly: false,
      });
    }
  }
  for (const mapKey of NESTED_CONTENT_MAPS) {
    const nested = record[mapKey];
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
      continue;
    }
    const map = nested as Record<string, unknown>;
    for (const [nestedKey, nestedValue] of Object.entries(map)) {
      if (
        STRUCTURAL_PAYLOAD_KEYS.has(nestedKey) ||
        nestedKey.startsWith("lemma.")
      ) {
        continue;
      }
      if (nestedValue === undefined || nestedValue === null) continue;
      targets.push({
        container: map,
        key: nestedKey,
        value: nestedValue,
        bytes: encodedByteLength(nestedValue),
        stringOnly: false,
      });
    }
  }

  // Canonical messages: keep array/message schema valid by truncating large text strings in place.
  for (const msgKey of ["llm_input_messages", "llm_output_messages"] as const) {
    const messages = record[msgKey];
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        continue;
      }
      const msg = message as Record<string, unknown>;
      if (typeof msg.content === "string" && msg.content.length > TRUNCATION_PREVIEW_CHARS) {
        targets.push({
          container: msg,
          key: "content",
          value: msg.content,
          bytes: encodedByteLength(msg.content),
          stringOnly: true,
        });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object" || Array.isArray(block)) {
            continue;
          }
          const blk = block as Record<string, unknown>;
          if (
            typeof blk.text === "string" &&
            blk.text.length > TRUNCATION_PREVIEW_CHARS
          ) {
            targets.push({
              container: blk,
              key: "text",
              value: blk.text,
              bytes: encodedByteLength(blk.text),
              stringOnly: true,
            });
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (!call || typeof call !== "object" || Array.isArray(call)) {
            continue;
          }
          const callRec = call as Record<string, unknown>;
          if (
            typeof callRec.arguments === "string" &&
            callRec.arguments.length > TRUNCATION_PREVIEW_CHARS
          ) {
            targets.push({
              container: callRec,
              key: "arguments",
              value: callRec.arguments,
              bytes: encodedByteLength(callRec.arguments),
              stringOnly: true,
            });
          }
        }
      }
    }
  }

  // Retrieval / reranker document contents
  for (const docsKey of [
    "retrieval_documents",
    "reranker_input_documents",
    "reranker_output_documents",
  ] as const) {
    const docs = record[docsKey];
    if (!Array.isArray(docs)) continue;
    for (const doc of docs) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
      const docRec = doc as Record<string, unknown>;
      if (
        typeof docRec.content === "string" &&
        docRec.content.length > TRUNCATION_PREVIEW_CHARS
      ) {
        targets.push({
          container: docRec,
          key: "content",
          value: docRec.content,
          bytes: encodedByteLength(docRec.content),
          stringOnly: true,
        });
      }
    }
  }

  // Prompt template string
  if (
    typeof record.prompt_template === "string" &&
    record.prompt_template.length > TRUNCATION_PREVIEW_CHARS
  ) {
    targets.push({
      container: record,
      key: "prompt_template",
      value: record.prompt_template,
      bytes: encodedByteLength(record.prompt_template),
      stringOnly: true,
    });
  }

  // Tool definitions (description / parameters)
  if (Array.isArray(record.tools)) {
    for (const tool of record.tools) {
      if (!tool || typeof tool !== "object" || Array.isArray(tool)) continue;
      const toolRec = tool as Record<string, unknown>;
      if (
        typeof toolRec.description === "string" &&
        toolRec.description.length > TRUNCATION_PREVIEW_CHARS
      ) {
        targets.push({
          container: toolRec,
          key: "description",
          value: toolRec.description,
          bytes: encodedByteLength(toolRec.description),
          stringOnly: true,
          doubled: true,
        });
      }
      if (
        toolRec.parameters &&
        typeof toolRec.parameters === "object" &&
        !Array.isArray(toolRec.parameters)
      ) {
        targets.push({
          container: toolRec,
          key: "parameters",
          value: toolRec.parameters,
          bytes: encodedByteLength(toolRec.parameters),
          stringOnly: false,
          doubled: true,
        });
      }
    }
  }

  // Invocation parameters, prompt template variables, and tool parameter entries
  for (const mapKey of [
    "invocation_parameters",
    "prompt_template_variables",
    "tool_parameters",
  ] as const) {
    const nested = record[mapKey];
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
      continue;
    }
    const params = nested as Record<string, unknown>;
    for (const [paramKey, paramValue] of Object.entries(params)) {
      if (STRUCTURAL_PAYLOAD_KEYS.has(paramKey)) continue;
      if (paramValue === undefined || paramValue === null) continue;
      targets.push({
        container: params,
        key: paramKey,
        value: paramValue,
        bytes: encodedByteLength(paramValue),
        stringOnly: false,
        doubled: true,
      });
    }
  }
}

function truncatedStringValue(value: string): string {
  if (value.length <= TRUNCATION_PREVIEW_CHARS) return value;
  let end = TRUNCATION_PREVIEW_CHARS;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…[truncated ${value.length - end} chars]`;
}

/**
 * Replace largest content fields with `TruncationSentinel` objects (or shortened
 * strings for schema-string fields) until serialized UTF-8 byte length is at or
 * below `maxBytes`. Structural keys are never replaced.
 */
export function applyPayloadCap<T extends Record<string, unknown>>(
  payload: T,
  maxBytes: number,
): T {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error("@uselemma/tracing: maxPayloadBytes must be > 0");
  }
  let current = encodedByteLength(payload);
  if (current <= maxBytes) return payload;

  const trace = payload.trace;
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    return payload;
  }
  const traceRecord = trace as Record<string, unknown>;
  const targets: ContentTarget[] = [];
  collectRecordTargets(traceRecord, targets);

  if (Array.isArray(traceRecord.spans)) {
    for (const span of traceRecord.spans) {
      if (span && typeof span === "object" && !Array.isArray(span)) {
        collectRecordTargets(span as Record<string, unknown>, targets);
      }
    }
  }

  truncateLargest(targets, current, maxBytes, "payload_cap", false);
  return payload;
}

/**
 * Replace targets, largest first, until the running estimate `current` is at
 * or below `maxBytes`. Each target it considers is removed from `targets`, so
 * a later call goes on with the rest. With `countDoubled`, a target inside a
 * field that {@link spanMeasuredBytes} counts twice weighs twice its bytes,
 * both for its rank and for what replacing it saves.
 */
function truncateLargest(
  targets: ContentTarget[],
  current: number,
  maxBytes: number,
  kind: string,
  countDoubled: boolean,
): void {
  const weight = (target: ContentTarget) =>
    countDoubled && target.doubled ? 2 : 1;
  targets.sort((a, b) => b.bytes * weight(b) - a.bytes * weight(a));

  let considered = 0;
  while (considered < targets.length && current > maxBytes) {
    const target = targets[considered]!;
    considered += 1;
    const replacement = target.stringOnly
      ? truncatedStringValue(target.value as string)
      : truncationMarker(target.value, kind);
    const replacementBytes = encodedByteLength(replacement);
    if (target.bytes <= replacementBytes) continue;
    target.container[target.key] = replacement;
    current -= (target.bytes - replacementBytes) * weight(target);
  }
  targets.splice(0, considered);
}

/**
 * Largest {@link spanMeasuredBytes} of one span before {@link applySpanCap}
 * trims it; the root counts its own fields, not `spans`. Ingest rejects the
 * whole trace when one span, as it stores it, is over 5 MiB. It stores a
 * generation's messages twice (as `input.value` and as flattened
 * `llm.*_messages.*` attributes), and a tool's or the root's input and output
 * twice (also under legacy aliases), so a 2 MiB span stores as about 4 MiB and
 * leaves room for the attributes ingest adds.
 */
export const SPAN_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Fields ingest stores as JSON text inside a JSON string, which escapes every
 * quote and backslash again; it also stores each tool definition a second
 * time on its own.
 */
const DOUBLE_COUNTED_SPAN_KEYS = [
  "tools",
  "invocation_parameters",
  "prompt_template_variables",
  "tool_parameters",
] as const;

/**
 * A span's size against {@link SPAN_MAX_BYTES}: its UTF-8 bytes as sent, plus
 * the bytes of each {@link DOUBLE_COUNTED_SPAN_KEYS} field once more.
 */
export function spanMeasuredBytes(span: Record<string, unknown>): number {
  let bytes = encodedByteLength(span);
  for (const key of DOUBLE_COUNTED_SPAN_KEYS) {
    if (span[key] !== undefined) bytes += encodedByteLength(span[key]);
  }
  return bytes;
}

/** One span {@link applySpanCap} trimmed. */
export type CappedSpan = {
  /** The span's `id`; the trace `id` for the root. */
  id: unknown;
  name: unknown;
  root: boolean;
  /** {@link spanMeasuredBytes} before trimming. */
  bytes: number;
  /**
   * {@link spanMeasuredBytes} after trimming; still over the budget when no
   * content field was left to shrink.
   */
  cappedBytes: number;
};

function jsonCopy(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(stringifyTraceJson(value) ?? "{}") as Record<
    string,
    unknown
  >;
}

/**
 * Trim `span`, whose {@link spanMeasuredBytes} was `bytes`, until it measures
 * at or below `maxSpanBytes` or no content field is left to shrink, and
 * return its final measured size. Each pass re-measures, because a value
 * serialized again can differ from the measurement the estimate started from.
 */
function capSpan(
  span: Record<string, unknown>,
  bytes: number,
  maxSpanBytes: number,
): number {
  const targets: ContentTarget[] = [];
  collectRecordTargets(span, targets);
  let cappedBytes = bytes;
  while (cappedBytes > maxSpanBytes && targets.length > 0) {
    truncateLargest(targets, cappedBytes, maxSpanBytes, "span_cap", true);
    cappedBytes = spanMeasuredBytes(span);
  }
  return cappedBytes;
}

/**
 * A trimmed copy of `record` and its report when its
 * {@link spanMeasuredBytes} is over `maxSpanBytes`; `undefined` otherwise.
 */
function capSpanIfOversized(
  record: Record<string, unknown>,
  maxSpanBytes: number,
  root: boolean,
): { span: Record<string, unknown>; report: CappedSpan } | undefined {
  const bytes = spanMeasuredBytes(record);
  if (bytes <= maxSpanBytes) return undefined;
  const span = jsonCopy(record);
  const cappedBytes = capSpan(span, bytes, maxSpanBytes);
  return {
    span,
    report: { id: span.id, name: span.name, root, bytes, cappedBytes },
  };
}

/**
 * Trim each span whose {@link spanMeasuredBytes} is over `maxSpanBytes`,
 * replacing its largest content fields as {@link applyPayloadCap} does until
 * it fits. An oversized span is swapped for a trimmed copy parsed from its
 * trace JSON, so nothing in `payload`, the live trace, or caller-owned values
 * is mutated, and no user `toJSON` or getter runs outside the serializer.
 * Returns `payload` itself when no span is over the budget.
 */
export function applySpanCap<T extends Record<string, unknown>>(
  payload: T,
  maxSpanBytes = SPAN_MAX_BYTES,
): { payload: T; capped: CappedSpan[] } {
  const capped: CappedSpan[] = [];
  const trace = payload.trace;
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    return { payload, capped };
  }
  const { spans, ...rootFields } = trace as Record<string, unknown>;

  const root = capSpanIfOversized(rootFields, maxSpanBytes, true);
  if (root) capped.push(root.report);

  let nextSpans: unknown[] | undefined;
  if (Array.isArray(spans)) {
    for (let index = 0; index < spans.length; index += 1) {
      const span: unknown = spans[index];
      if (!span || typeof span !== "object" || Array.isArray(span)) continue;
      const result = capSpanIfOversized(
        span as Record<string, unknown>,
        maxSpanBytes,
        false,
      );
      if (!result) continue;
      nextSpans ??= [...spans];
      nextSpans[index] = result.span;
      capped.push(result.report);
    }
  }

  if (capped.length === 0) return { payload, capped };
  const nextTrace = { ...(root?.span ?? trace), spans: nextSpans ?? spans };
  return { payload: { ...payload, trace: nextTrace } as T, capped };
}

/**
 * JSON for a built payload, which is a plain object and always serializes.
 * @internal
 */
export function payloadBody(payload: Record<string, unknown>): string {
  const body = stringifyTraceJson(payload);
  if (body === undefined) throw new Error("trace payload is empty");
  return body;
}

/**
 * The ingest body for `payload`, after {@link applySpanCap} trims any span
 * over `maxSpanBytes`. A span measures at most twice its own bytes, so a body
 * under half the budget skips measuring each span. Returns `payload` itself
 * when no span was trimmed.
 * @internal
 */
export function serializeWithSpanCap<T extends Record<string, unknown>>(
  payload: T,
  maxSpanBytes = SPAN_MAX_BYTES,
): { payload: T; body: string; capped: CappedSpan[] } {
  const body = payloadBody(payload);
  if (textEncoder.encode(body).length * 2 <= maxSpanBytes) {
    return { payload, body, capped: [] };
  }
  const result = applySpanCap(payload, maxSpanBytes);
  if (result.capped.length === 0) return { ...result, body };
  lemmaDebug("client", "trimmed spans over the span size budget", {
    traceId: (result.payload.trace as { id?: unknown }).id,
    projectId: result.payload.project_id,
    maxSpanBytes,
    spans: result.capped,
  });
  return { ...result, body: payloadBody(result.payload) };
}

export function applyBeforeSend<T extends Record<string, unknown>>(
  payload: T,
  beforeSend: (payload: T) => T | null,
): T | null {
  const result = beforeSend(payload);
  if (result === null) return null;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new TypeError(
      "@uselemma/tracing: beforeSend must return a payload object or null",
    );
  }
  return result;
}
