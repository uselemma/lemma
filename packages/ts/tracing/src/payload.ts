/**
 * Shape an ingest payload before delivery: `beforeSend`, optional child-input
 * deduplication (`deduplicateSpanInputs`), and optional payload byte capping
 * (`maxPayloadBytes`). Matches Python SDK parity and `trace-contract.v1.schema.json`.
 */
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
        });
      }
    }
  }

  // Invocation parameters entries
  if (
    record.invocation_parameters &&
    typeof record.invocation_parameters === "object" &&
    !Array.isArray(record.invocation_parameters)
  ) {
    const params = record.invocation_parameters as Record<string, unknown>;
    for (const [paramKey, paramValue] of Object.entries(params)) {
      if (STRUCTURAL_PAYLOAD_KEYS.has(paramKey)) continue;
      if (paramValue === undefined || paramValue === null) continue;
      targets.push({
        container: params,
        key: paramKey,
        value: paramValue,
        bytes: encodedByteLength(paramValue),
        stringOnly: false,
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

  targets.sort((a, b) => b.bytes - a.bytes);

  for (const target of targets) {
    if (current <= maxBytes) break;
    const replacement = target.stringOnly
      ? truncatedStringValue(target.value as string)
      : truncationMarker(target.value);
    const replacementBytes = encodedByteLength(replacement);
    if (target.bytes <= replacementBytes) continue;
    target.container[target.key] = replacement;
    current += replacementBytes - target.bytes;
  }

  return payload;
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
