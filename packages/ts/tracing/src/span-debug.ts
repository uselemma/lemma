/**
 * Debug-mode lines for the changes the SDK makes to a span before sending it:
 * generation messages the normalizer dropped or filled in, and parents the
 * span tree removed. Neither changes the payload.
 */
import type { SdkTraceSpanPayload } from "./client";
import { isDebugModeEnabled, lemmaDebug } from "./debug-mode";
import type { MessageNormalizationReport } from "./messages";
import type { SpanParentRemovedReason } from "./span-tree";

/** The generation message lists that normalizing changed, by option name. */
export type GenerationMessageReports = {
  llmInputMessages?: MessageNormalizationReport;
  llmOutputMessages?: MessageNormalizationReport;
};

/**
 * The reports for a generation's message lists, keyed by option name; only
 * the lists normalizing changed, and undefined when it changed neither.
 */
export function generationMessageReports(
  llmInputMessages: MessageNormalizationReport | undefined,
  llmOutputMessages: MessageNormalizationReport | undefined,
): GenerationMessageReports | undefined {
  if (!llmInputMessages && !llmOutputMessages) return undefined;
  return {
    ...(llmInputMessages ? { llmInputMessages } : {}),
    ...(llmOutputMessages ? { llmOutputMessages } : {}),
  };
}

/** Log what normalizing a generation's message lists dropped or filled in. */
export function debugGenerationMessages(
  traceId: string,
  span: SdkTraceSpanPayload,
  reports: GenerationMessageReports,
): void {
  lemmaDebug("client", "generation messages normalized", {
    traceId,
    spanId: span.id,
    name: span.name,
    ...reports,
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
