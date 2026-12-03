import { TOOL_CALL_ID_KEYS } from "./tool-call-id";

export type ExecutedMastraTool = {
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
 * `name` from the executed `tool_call` spans preceding the current generation
 * span so replayed tool messages stay causally linked to executed tools (and
 * inherit `failedToolCallIds` for `is_error`).
 */
export function enrichMastraInputMessages(
  messages: unknown[],
  precedingExecutedTools: ExecutedMastraTool[],
): unknown[] {
  if (precedingExecutedTools.length === 0) return messages;

  // Match in chronological order without ever backtracking past an already
  // claimed index when a message lacks a reliable name hint, while still
  // allowing out-of-order parallel tool completions within the same step.
  const used = new Set<number>();
  const claimTool = (hintName?: string): ExecutedMastraTool | undefined => {
    const normalizedHint =
      hintName && hintName.trim() && hintName.trim() !== "unknown"
        ? hintName.trim()
        : undefined;
    if (normalizedHint) {
      for (let i = 0; i < precedingExecutedTools.length; i += 1) {
        if (!used.has(i) && precedingExecutedTools[i]?.name === normalizedHint) {
          used.add(i);
          return precedingExecutedTools[i];
        }
      }
    }
    for (let i = 0; i < precedingExecutedTools.length; i += 1) {
      if (!used.has(i)) {
        used.add(i);
        return precedingExecutedTools[i];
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
