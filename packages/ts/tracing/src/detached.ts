/**
 * Client-level span calls that name their trace by ID (`lemma.recordSpan()`,
 * `lemma.startTool()`, and the rest): how their options become the options of
 * the trace's own method.
 */

/** The span kind a detached call records, which is also its default name. */
export type DetachedKind = "span" | "generation" | "tool";

/** The fields every detached call's options have beside its span options. */
export type DetachedFields = {
  traceId: string | undefined;
  parentSpanId?: string | null;
  parentId?: string | null;
  name?: string;
};

/** A detached call's options as the trace's own method takes them. */
export type DetachedCallOptions<O extends DetachedFields> = Omit<
  O,
  "traceId" | "parentSpanId" | "parentId" | "name"
> & { name: string; parentId: string | null };

/**
 * The parent of a detached call: `parentSpanId`, else `parentId`, else the
 * trace root. `parentSpanId` wins when both are set.
 */
export function resolveDetachedParentId(
  parentSpanId: string | null | undefined,
  parentId: string | null | undefined,
): string | null {
  return parentSpanId ?? parentId ?? null;
}

/**
 * Drop `traceId` and `parentSpanId`, resolve the parent into `parentId`, and
 * default the name to the span kind.
 */
export function detachedCallOptions<O extends DetachedFields>(
  options: O,
  kind: DetachedKind,
): DetachedCallOptions<O> {
  const { traceId: _traceId, parentSpanId, parentId, ...rest } = options;
  return {
    name: kind,
    ...rest,
    parentId: resolveDetachedParentId(parentSpanId, parentId),
  } as DetachedCallOptions<O>;
}
