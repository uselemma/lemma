function pushMinHeap(heap: number[], value: number): void {
  heap.push(value);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent]! <= heap[i]!) break;
    const tmp = heap[parent]!;
    heap[parent] = heap[i]!;
    heap[i] = tmp;
    i = parent;
  }
}

function popMinHeap(heap: number[]): number {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    while (true) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < heap.length && heap[left]! < heap[smallest]!) smallest = left;
      if (right < heap.length && heap[right]! < heap[smallest]!) smallest = right;
      if (smallest === i) break;
      const tmp = heap[i]!;
      heap[i] = heap[smallest]!;
      heap[smallest] = tmp;
      i = smallest;
    }
  }
  return top;
}

export type SpanTreeNode = {
  id?: string;
  parent_id?: string | null;
};

/** Why {@link normalizeSpanTree} removed a span's `parent_id`. */
export type SpanParentRemovedReason = "self" | "missing" | "cycle";

/**
 * Strip dangling, self-referential, and cyclic `parent_id` references and emit
 * spans in parent-before-child topological order, preserving original order
 * whenever spans are already valid. Does not mutate the input span objects.
 * `onParentRemoved` is called with the copy whose `parent_id` was removed and
 * the removed value.
 *
 * Mirrors `packages/py/tracing/src/uselemma_tracing/span_tree.py` and
 * `packages/go/tracing/trace.go`; cross-language conformance tests enforce
 * identical behavior.
 */
export function normalizeSpanTree<T extends SpanTreeNode>(
  spans: T[],
  onParentRemoved?: (
    span: T,
    parentId: string,
    reason: SpanParentRemovedReason,
  ) => void,
): T[] {
  if (spans.length === 0) return spans;

  const indexById = new Map<string, number>();
  for (let i = 0; i < spans.length; i += 1) {
    const id = spans[i]!.id;
    if (typeof id === "string" && id.length > 0 && !indexById.has(id)) {
      indexById.set(id, i);
    }
  }

  let needsNormalization = false;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const parentId =
      typeof span.parent_id === "string" ? span.parent_id : undefined;
    if (parentId === undefined) continue;
    const parentIdx = indexById.get(parentId);
    if (parentId === span.id || parentIdx === undefined || parentIdx >= i) {
      needsNormalization = true;
      break;
    }
  }
  if (!needsNormalization) return spans;

  const copies: T[] = spans.map((span) => ({ ...span }));
  const parentOf = new Array<number>(copies.length).fill(-1);
  const childrenByParent = new Map<number, number[]>();
  const inDegree = new Array<number>(copies.length).fill(0);

  for (let i = 0; i < copies.length; i += 1) {
    const span = copies[i]!;
    const parentId =
      typeof span.parent_id === "string" ? span.parent_id : undefined;
    if (parentId === undefined) continue;
    const parentIdx = indexById.get(parentId);
    if (parentId === span.id || parentIdx === undefined) {
      delete span.parent_id;
      onParentRemoved?.(
        span,
        parentId,
        parentId === span.id ? "self" : "missing",
      );
      continue;
    }
    parentOf[i] = parentIdx;
    inDegree[i] = 1;
    const children = childrenByParent.get(parentIdx);
    if (children) children.push(i);
    else childrenByParent.set(parentIdx, [i]);
  }

  const ready: number[] = [];
  for (let i = 0; i < copies.length; i += 1) {
    if (inDegree[i] === 0) pushMinHeap(ready, i);
  }

  const emitted = new Array<boolean>(copies.length).fill(false);
  const ordered: T[] = [];
  let scanCursor = 0;

  while (ordered.length < copies.length) {
    if (ready.length === 0) {
      while (scanCursor < copies.length && emitted[scanCursor]) scanCursor += 1;
      const visited = new Map<number, number>();
      const path: number[] = [];
      let cur = scanCursor;
      while (cur !== -1 && !emitted[cur] && !visited.has(cur)) {
        visited.set(cur, path.length);
        path.push(cur);
        cur = parentOf[cur]!;
      }
      const cycleStart = visited.get(cur) ?? 0;
      let breakIdx = path[cycleStart]!;
      for (let k = cycleStart + 1; k < path.length; k += 1) {
        if (path[k]! < breakIdx) breakIdx = path[k]!;
      }
      const broken = copies[breakIdx]!;
      const brokenParentId = broken.parent_id;
      delete broken.parent_id;
      if (typeof brokenParentId === "string") {
        onParentRemoved?.(broken, brokenParentId, "cycle");
      }
      parentOf[breakIdx] = -1;
      inDegree[breakIdx] = 0;
      pushMinHeap(ready, breakIdx);
    }

    const idx = popMinHeap(ready);
    if (emitted[idx]) continue;
    emitted[idx] = true;
    ordered.push(copies[idx]!);
    const children = childrenByParent.get(idx);
    if (children) {
      for (const childIdx of children) {
        inDegree[childIdx] = inDegree[childIdx]! - 1;
        if (inDegree[childIdx] === 0) pushMinHeap(ready, childIdx);
      }
    }
  }

  return ordered;
}
