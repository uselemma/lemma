package lemma

func pushMinHeap(h *[]int, value int) {
	s := append(*h, value)
	for i := len(s) - 1; i > 0; {
		parent := (i - 1) >> 1
		if s[parent] <= s[i] {
			break
		}
		s[parent], s[i] = s[i], s[parent]
		i = parent
	}
	*h = s
}

func popMinHeap(h *[]int) int {
	s := *h
	top := s[0]
	last := s[len(s)-1]
	s = s[:len(s)-1]
	if len(s) > 0 {
		s[0] = last
		for i := 0; ; {
			left := 2*i + 1
			right := left + 1
			smallest := i
			if left < len(s) && s[left] < s[smallest] {
				smallest = left
			}
			if right < len(s) && s[right] < s[smallest] {
				smallest = right
			}
			if smallest == i {
				break
			}
			s[i], s[smallest] = s[smallest], s[i]
			i = smallest
		}
	}
	*h = s
	return top
}

func clearSpanParentLocked(span *Span) {
	span.parentID = ""
	if span.wire != nil {
		span.wire.ParentID = ""
	}
}

// normalizeSpanTree strips dangling, self-referential, and cyclic parentID
// references (updating both span.parentID and span.wire.ParentID) and emits
// spans in stable parent-before-child topological order, preserving original
// order whenever spans are already valid. Caller holds trace.mu.
//
// Mirrors packages/ts/tracing/src/span-tree.ts and
// packages/py/tracing/src/uselemma_tracing/span_tree.py; cross-language
// conformance tests enforce identical behavior.
func normalizeSpanTree(spans []*Span) []*Span {
	if len(spans) == 0 {
		return spans
	}

	indexByID := make(map[string]int, len(spans))
	for i, span := range spans {
		if span.id != "" {
			if _, exists := indexByID[span.id]; !exists {
				indexByID[span.id] = i
			}
		}
	}

	needsNormalization := false
	for i, span := range spans {
		if span.parentID == "" {
			continue
		}
		parentIdx, exists := indexByID[span.parentID]
		if span.parentID == span.id || !exists || parentIdx >= i {
			needsNormalization = true
			break
		}
	}
	if !needsNormalization {
		return spans
	}

	parentOf := make([]int, len(spans))
	for i := range parentOf {
		parentOf[i] = -1
	}
	childrenByParent := make(map[int][]int)
	inDegree := make([]int, len(spans))

	for i, span := range spans {
		if span.parentID == "" {
			continue
		}
		parentIdx, exists := indexByID[span.parentID]
		if span.parentID == span.id || !exists {
			clearSpanParentLocked(span)
			continue
		}
		parentOf[i] = parentIdx
		inDegree[i] = 1
		childrenByParent[parentIdx] = append(childrenByParent[parentIdx], i)
	}

	ready := make([]int, 0, len(spans))
	for i, deg := range inDegree {
		if deg == 0 {
			pushMinHeap(&ready, i)
		}
	}

	emitted := make([]bool, len(spans))
	ordered := make([]*Span, 0, len(spans))
	scanCursor := 0

	for len(ordered) < len(spans) {
		if len(ready) == 0 {
			for scanCursor < len(spans) && emitted[scanCursor] {
				scanCursor++
			}
			visited := make(map[int]int)
			var path []int
			cur := scanCursor
			for cur != -1 && !emitted[cur] {
				if _, seen := visited[cur]; seen {
					break
				}
				visited[cur] = len(path)
				path = append(path, cur)
				cur = parentOf[cur]
			}
			cycleStart := 0
			if start, ok := visited[cur]; ok {
				cycleStart = start
			}
			breakIdx := path[cycleStart]
			for k := cycleStart + 1; k < len(path); k++ {
				if path[k] < breakIdx {
					breakIdx = path[k]
				}
			}
			clearSpanParentLocked(spans[breakIdx])
			parentOf[breakIdx] = -1
			inDegree[breakIdx] = 0
			pushMinHeap(&ready, breakIdx)
		}

		idx := popMinHeap(&ready)
		if emitted[idx] {
			continue
		}
		emitted[idx] = true
		ordered = append(ordered, spans[idx])
		for _, childIdx := range childrenByParent[idx] {
			inDegree[childIdx]--
			if inDegree[childIdx] == 0 {
				pushMinHeap(&ready, childIdx)
			}
		}
	}

	return ordered
}
