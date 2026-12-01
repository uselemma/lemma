import type {
  LemmaMastraExporter,
  MastraExportedSpan,
  MastraTracingEvent,
} from "./src/mastra";

/** A Mastra exported span with test defaults for the fields not given. */
export function span(
  partial: Partial<MastraExportedSpan> &
    Pick<MastraExportedSpan, "id" | "name" | "type">,
): MastraExportedSpan {
  return {
    traceId: "trace_mastra_1",
    isRootSpan: false,
    isEvent: false,
    startTime: "2026-06-29T10:00:00.000Z",
    endTime: "2026-06-29T10:00:00.100Z",
    ...partial,
  };
}

/** Export one Mastra event; an event on a root span also flushes delivery. */
export async function emit(
  exporter: LemmaMastraExporter,
  type: MastraTracingEvent["type"],
  exportedSpan: MastraExportedSpan,
) {
  await exporter.exportTracingEvent({ type, exportedSpan });
  if (exportedSpan.isRootSpan) await exporter.flush();
}
