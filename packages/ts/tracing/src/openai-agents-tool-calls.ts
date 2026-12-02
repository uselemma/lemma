import { asResponseRecord } from "./openai-agents-generation";
import {
  OPENAI_TOOL_CALL_ID_KEYS,
  resolveToolCallIdFromSources,
} from "./tool-call-id";

export type PendingToolCall = {
  callId: string | undefined;
  name: string;
  argumentsKey: string | undefined;
  generationSpanId: string;
  parentId: string | null;
  generationSeq: number;
};

function nonEmptyName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function canonicalValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      try {
        const jsonValue: unknown = toJSON.call(value);
        if (jsonValue !== value) {
          return canonicalValue(jsonValue, seen);
        }
      } catch {
        // Fall through to object keys if toJSON throws.
      }
    }
    if (Array.isArray(value)) {
      return value.map((item) => canonicalValue(item, seen));
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const field = (value as Record<string, unknown>)[key];
      if (field !== undefined) {
        sorted[key] = canonicalValue(field, seen);
      }
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

export function canonicalToolArguments(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(canonicalValue(parsed, new WeakSet()));
    } catch {
      return trimmed;
    }
  }
  try {
    return JSON.stringify(canonicalValue(value, new WeakSet()));
  } catch {
    try {
      return String(value);
    } catch {
      return undefined;
    }
  }
}

export function directToolCallId(
  data: Record<string, unknown>,
): string | undefined {
  return resolveToolCallIdFromSources([data], OPENAI_TOOL_CALL_ID_KEYS);
}

function appendChatToolCalls(
  toolCalls: unknown[],
  extracted: PendingToolCall[],
  generationSpanId: string,
  normalizedParent: string | null,
  generationSeq: number,
) {
  for (const toolCall of toolCalls) {
    const callRecord = asResponseRecord(toolCall);
    if (!callRecord) continue;
    const fn = asResponseRecord(callRecord.function);
    const name = nonEmptyName(fn?.name ?? callRecord.name);
    if (!name) continue;
    extracted.push({
      callId: resolveToolCallIdFromSources(
        [callRecord],
        ["id", "call_id", "callId"],
      ),
      name,
      argumentsKey: canonicalToolArguments(
        fn?.arguments ?? callRecord.arguments ?? callRecord.args,
      ),
      generationSpanId,
      parentId: normalizedParent,
      generationSeq,
    });
  }
}

function collectPendingFromItems(
  items: unknown[],
  extracted: PendingToolCall[],
  generationSpanId: string,
  normalizedParent: string | null,
  generationSeq: number,
  depth: number,
) {
  if (depth > 3) return;
  for (const item of items) {
    const record = asResponseRecord(item);
    if (!record) continue;

    if (record.type === "function_call") {
      const name = nonEmptyName(record.name);
      if (name) {
        extracted.push({
          callId: resolveToolCallIdFromSources([record], ["call_id", "callId"]),
          name,
          argumentsKey: canonicalToolArguments(record.arguments),
          generationSpanId,
          parentId: normalizedParent,
          generationSeq,
        });
      }
      continue;
    }

    if (Array.isArray(record.tool_calls)) {
      appendChatToolCalls(
        record.tool_calls,
        extracted,
        generationSpanId,
        normalizedParent,
        generationSeq,
      );
    }

    // OpenAI ChatCompletionsModel puts the full ChatCompletion object in output:
    // [{ choices: [{ message: { role: "assistant", tool_calls: [...] } }] }].
    if (Array.isArray(record.choices)) {
      for (const choice of record.choices) {
        const choiceRecord = asResponseRecord(choice);
        if (!choiceRecord) continue;
        const message = asResponseRecord(choiceRecord.message);
        const toolCalls = Array.isArray(message?.tool_calls)
          ? message.tool_calls
          : Array.isArray(choiceRecord.tool_calls)
            ? choiceRecord.tool_calls
            : undefined;
        if (toolCalls) {
          appendChatToolCalls(
            toolCalls,
            extracted,
            generationSpanId,
            normalizedParent,
            generationSeq,
          );
        }
      }
    }

    // Streamed ChatCompletionsModel can wrap a serialized Response dict inside output:
    // [{ output: [{ type: "function_call", ... }] }].
    if (Array.isArray(record.output)) {
      collectPendingFromItems(
        record.output,
        extracted,
        generationSpanId,
        normalizedParent,
        generationSeq,
        depth + 1,
      );
    }
  }
}

/**
 * Extract tool call slots from a completed generation/response output list.
 * Slots with missing or blank call_id are retained with `callId: undefined` so
 * they consume their own slot instead of shifting a later sibling's call_id.
 */
export function extractPendingToolCalls(
  outputMessages: unknown[] | undefined,
  generationSpanId: string,
  parentId: string | null | undefined,
  generationSeq: number,
): PendingToolCall[] {
  if (!Array.isArray(outputMessages) || outputMessages.length === 0) return [];
  const extracted: PendingToolCall[] = [];
  collectPendingFromItems(
    outputMessages,
    extracted,
    generationSpanId,
    parentId ?? null,
    generationSeq,
    0,
  );
  return extracted;
}

export function consumeMatchingToolCallId(
  pending: PendingToolCall[],
  options: {
    toolName: string | undefined;
    rawInput: unknown;
    parentId: string | null | undefined;
    ancestorIds: string[];
    directCallId: string | undefined;
  },
): string | undefined {
  if (options.directCallId) {
    const index = pending.findIndex(
      (entry) => entry.callId === options.directCallId,
    );
    if (index >= 0) pending.splice(index, 1);
    return options.directCallId;
  }

  const toolName = nonEmptyName(options.toolName);
  if (!toolName || pending.length === 0) return undefined;

  const argsKey = canonicalToolArguments(options.rawInput);
  const parentId = options.parentId ?? null;

  const scopes: Array<(entry: PendingToolCall) => boolean> = [];
  if (parentId !== null) {
    scopes.push((entry) => entry.generationSpanId === parentId);
  }
  scopes.push((entry) => entry.parentId === parentId);
  for (const ancestorId of options.ancestorIds) {
    scopes.push(
      (entry) =>
        entry.generationSpanId === ancestorId || entry.parentId === ancestorId,
    );
  }

  for (const inScope of scopes) {
    const candidateIndices: number[] = [];
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i];
      if (entry.name === toolName && inScope(entry)) {
        candidateIndices.push(i);
      }
    }
    if (candidateIndices.length === 0) continue;

    // Prefer the most recent generation within this scope, FIFO inside each generation.
    candidateIndices.sort((a, b) => {
      const seqDiff = pending[b].generationSeq - pending[a].generationSeq;
      return seqDiff !== 0 ? seqDiff : a - b;
    });

    if (argsKey !== undefined) {
      const exactIndex = candidateIndices.find(
        (index) => pending[index].argumentsKey === argsKey,
      );
      if (exactIndex !== undefined) {
        const [matched] = pending.splice(exactIndex, 1);
        return matched.callId;
      }
    }

    const [matched] = pending.splice(candidateIndices[0], 1);
    return matched.callId;
  }

  return undefined;
}
