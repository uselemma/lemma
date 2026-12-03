"""Span-tree normalization for canonical v1 trace payloads.

Mirrors ``packages/ts/tracing/src/span-tree.ts`` and
``packages/go/tracing/trace.go``; cross-language conformance tests enforce
identical behavior.
"""

from __future__ import annotations

import heapq
from typing import Any


def normalize_span_tree(spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Strip dangling, self-referential, and cyclic ``parent_id`` references
    and order spans parent-before-child while preserving original order when
    already valid. Does not mutate the input span dictionaries.
    """
    if not spans:
        return spans

    index_by_id: dict[str, int] = {}
    for idx, span in enumerate(spans):
        span_id = span.get("id")
        if isinstance(span_id, str) and span_id and span_id not in index_by_id:
            index_by_id[span_id] = idx

    needs_normalization = False
    for idx, span in enumerate(spans):
        parent_id = span.get("parent_id")
        if not isinstance(parent_id, str):
            continue
        parent_idx = index_by_id.get(parent_id)
        if parent_id == span.get("id") or parent_idx is None or parent_idx >= idx:
            needs_normalization = True
            break

    if not needs_normalization:
        return spans

    copies = [dict(span) for span in spans]
    parent_of = [-1] * len(copies)
    children_by_parent: dict[int, list[int]] = {}
    in_degree = [0] * len(copies)

    for idx, span in enumerate(copies):
        parent_id = span.get("parent_id")
        if not isinstance(parent_id, str):
            continue
        parent_idx = index_by_id.get(parent_id)
        if parent_id == span.get("id") or parent_idx is None:
            span.pop("parent_id", None)
            continue
        parent_of[idx] = parent_idx
        in_degree[idx] = 1
        children_by_parent.setdefault(parent_idx, []).append(idx)

    ready = [idx for idx, deg in enumerate(in_degree) if deg == 0]
    heapq.heapify(ready)

    emitted = [False] * len(copies)
    ordered: list[dict[str, Any]] = []
    scan_cursor = 0

    while len(ordered) < len(copies):
        if not ready:
            while scan_cursor < len(copies) and emitted[scan_cursor]:
                scan_cursor += 1
            visited: dict[int, int] = {}
            path: list[int] = []
            cur = scan_cursor
            while cur != -1 and not emitted[cur] and cur not in visited:
                visited[cur] = len(path)
                path.append(cur)
                cur = parent_of[cur]
            cycle_start = visited.get(cur, 0)
            break_idx = min(path[cycle_start:])
            copies[break_idx].pop("parent_id", None)
            parent_of[break_idx] = -1
            in_degree[break_idx] = 0
            heapq.heappush(ready, break_idx)

        idx = heapq.heappop(ready)
        if emitted[idx]:
            continue
        emitted[idx] = True
        ordered.append(copies[idx])
        for child_idx in children_by_parent.get(idx, ()):
            in_degree[child_idx] -= 1
            if in_degree[child_idx] == 0:
                heapq.heappush(ready, child_idx)

    return ordered
