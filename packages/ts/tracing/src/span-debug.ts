/**
 * Debug-mode lines for the changes the SDK makes to a span before sending it:
 * generation messages the normalizer dropped or filled in, and parents the
 * span tree removed. Neither changes the payload.
 */
import type { SdkTraceSpanPayload, SpanOptions } from "./client";
import { isDebugModeEnabled, lemmaDebug } from "./debug-mode";
import {
  type MessageNormalizationReport,
  normalizeMessagesWithReport,
} from "./messages";
import type { SpanParentRemovedReason } from "./span-tree";

function changedMessages(report: MessageNormalizationReport): boolean {
  return (
    report.droppedItems > 0 ||
    report.defaultedRoles > 0 ||
    report.madeUpToolCallIds > 0
  );
}

/** The report for one message list, when normalizing it changed something. */
function messageListReport(
  messages: unknown,
  defaultRole?: "assistant",
): MessageNormalizationReport | undefined {
  if (!Array.isArray(messages)) return undefined;
  const { report } = normalizeMessagesWithReport(
    messages,
    defaultRole ? { defaultRole } : {},
  );
  return changedMessages(report) ? report : undefined;
}

/**
 * In debug mode, log what normalizing a generation's message lists dropped or
 * filled in. `options` are the ones `span` was normalized from; call this
 * only for a span's final payload, since an open span's messages are
 * normalized again when it ends.
 */
export function debugGenerationMessages(
  traceId: string,
  span: SdkTraceSpanPayload,
  options: SpanOptions,
): void {
  if (span.type !== "generation" || !isDebugModeEnabled()) return;
  const llmInputMessages = messageListReport(options.llmInputMessages);
  const llmOutputMessages = messageListReport(
    options.llmOutputMessages,
    "assistant",
  );
  if (!llmInputMessages && !llmOutputMessages) return;
  lemmaDebug("client", "generation messages normalized", {
    traceId,
    spanId: span.id,
    name: span.name,
    ...(llmInputMessages ? { llmInputMessages } : {}),
    ...(llmOutputMessages ? { llmOutputMessages } : {}),
  });
}

/**
 * In debug mode, the `normalizeSpanTree` callback that logs each span sent
 * under the trace root because its parent was removed; undefined otherwise.
 */
export function spanTreeDebugger(
  traceId: string,
):
  | ((
      span: SdkTraceSpanPayload,
      parentId: string,
      reason: SpanParentRemovedReason,
    ) => void)
  | undefined {
  if (!isDebugModeEnabled()) return undefined;
  return (span, parentId, reason) =>
    lemmaDebug("client", "span moved under the trace root", {
      traceId,
      spanId: span.id,
      name: span.name,
      parentId,
      reason,
    });
}
