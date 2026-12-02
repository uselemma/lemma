export const TOOL_CALL_ID_KEYS = ["tool_call_id", "toolCallId"] as const;
export const OPENAI_TOOL_CALL_ID_KEYS = [
  "call_id",
  "callId",
  "tool_call_id",
  "toolCallId",
] as const;

export function normalizeToolCallId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

/**
 * Resolve the first non-blank tool call id from a prioritized list of candidate
 * record objects, checking `keys` in order on each object source.
 */
export function resolveToolCallIdFromSources(
  sources: readonly unknown[],
  keys: readonly string[] = TOOL_CALL_ID_KEYS,
): string | undefined {
  for (const source of sources) {
    const record = asPlainRecord(source);
    if (!record) continue;
    for (const key of keys) {
      const normalized = normalizeToolCallId(record[key]);
      if (normalized) return normalized;
    }
  }
  return undefined;
}
