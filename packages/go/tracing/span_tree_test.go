package lemma

import "testing"

func testSpan(id, parentID string) *Span {
	return &Span{
		id:       id,
		parentID: parentID,
		name:     id,
		wire: &wireSpan{
			ID:       id,
			ParentID: parentID,
			Name:     id,
			Type:     SpanTypeSpan,
		},
	}
}

func spanIDs(spans []*Span) []string {
	out := make([]string, len(spans))
	for i, s := range spans {
		out[i] = s.id
	}
	return out
}

func assertSpanParent(t *testing.T, span *Span, wantParentID string) {
	t.Helper()
	if span.parentID != wantParentID {
		t.Errorf("span %q: parentID = %q, want %q", span.id, span.parentID, wantParentID)
	}
	if span.wire != nil && span.wire.ParentID != wantParentID {
		t.Errorf("span %q: wire.ParentID = %q, want %q", span.id, span.wire.ParentID, wantParentID)
	}
}

func TestNormalizeSpanTreeNoOpAndEmpty(t *testing.T) {
	if got := normalizeSpanTree(nil); len(got) != 0 {
		t.Fatalf("nil input: got %d spans, want 0", len(got))
	}
	if got := normalizeSpanTree([]*Span{}); len(got) != 0 {
		t.Fatalf("empty input: got %d spans, want 0", len(got))
	}

	single := []*Span{testSpan("root", "")}
	gotSingle := normalizeSpanTree(single)
	equalStrings(t, spanIDs(gotSingle), []string{"root"})
	assertSpanParent(t, gotSingle[0], "")

	// Already-valid interleaved trees must keep their exact original order.
	valid := []*Span{
		testSpan("p1", ""),
		testSpan("c1", "p1"),
		testSpan("p2", ""),
		testSpan("c2", "p2"),
	}
	gotValid := normalizeSpanTree(valid)
	equalStrings(t, spanIDs(gotValid), []string{"p1", "c1", "p2", "c2"})
	assertSpanParent(t, gotValid[1], "p1")
	assertSpanParent(t, gotValid[3], "p2")
}

func TestNormalizeSpanTreeDanglingAndSelfReferential(t *testing.T) {
	noWire := &Span{id: "no-wire", parentID: "missing"}
	spans := []*Span{
		testSpan("orphan", "does-not-exist"),
		testSpan("self", "self"),
		testSpan("parent", ""),
		testSpan("child", "parent"),
		noWire,
	}

	got := normalizeSpanTree(spans)
	equalStrings(t, spanIDs(got), []string{"orphan", "self", "parent", "child", "no-wire"})
	assertSpanParent(t, got[0], "")
	assertSpanParent(t, got[1], "")
	assertSpanParent(t, got[2], "")
	assertSpanParent(t, got[3], "parent")
	assertSpanParent(t, got[4], "")
}

func TestNormalizeSpanTreeChildBeforeParent(t *testing.T) {
	t.Run("reverse chain orders parent before child before grandchild", func(t *testing.T) {
		spans := []*Span{
			testSpan("grandchild", "child"),
			testSpan("child", "parent"),
			testSpan("parent", ""),
		}
		got := normalizeSpanTree(spans)
		equalStrings(t, spanIDs(got), []string{"parent", "child", "grandchild"})
		assertSpanParent(t, got[0], "")
		assertSpanParent(t, got[1], "parent")
		assertSpanParent(t, got[2], "child")
	})

	t.Run("min-heap preserves original index priority among ready spans", func(t *testing.T) {
		spans := []*Span{
			testSpan("s1", ""),
			testSpan("child", "parent"),
			testSpan("parent", ""),
			testSpan("s2", ""),
		}
		got := normalizeSpanTree(spans)
		equalStrings(t, spanIDs(got), []string{"s1", "parent", "child", "s2"})
		assertSpanParent(t, got[2], "parent")
	})
}

func TestNormalizeSpanTreeTwoNodeCycleWithDescendant(t *testing.T) {
	spans := []*Span{
		testSpan("cyc-a", "cyc-b"),
		testSpan("cyc-b", "cyc-a"),
		testSpan("cyc-leaf", "cyc-b"),
	}

	got := normalizeSpanTree(spans)
	equalStrings(t, spanIDs(got), []string{"cyc-a", "cyc-b", "cyc-leaf"})
	assertSpanParent(t, got[0], "")
	assertSpanParent(t, got[1], "cyc-a")
	assertSpanParent(t, got[2], "cyc-b")
}

func TestNormalizeSpanTreeThreeNodeCycleWithLeadingNonCycleDescendant(t *testing.T) {
	// Non-cycle child at index 0 points into a 3-node cycle at indices 1..3.
	// Cycle breaking must pick index 1 (smallest index ON the cycle), never
	// index 0, so the non-cycle descendant keeps its valid parent_id.
	spans := []*Span{
		testSpan("tail", "cyc-b"),
		testSpan("cyc-a", "cyc-c"),
		testSpan("cyc-b", "cyc-a"),
		testSpan("cyc-c", "cyc-b"),
	}

	got := normalizeSpanTree(spans)
	equalStrings(t, spanIDs(got), []string{"cyc-a", "cyc-b", "tail", "cyc-c"})
	assertSpanParent(t, got[0], "")
	assertSpanParent(t, got[1], "cyc-a")
	assertSpanParent(t, got[2], "cyc-b")
	assertSpanParent(t, got[3], "cyc-b")
}

func TestNormalizeSpanTreeMultipleDisjointCycles(t *testing.T) {
	spans := []*Span{
		testSpan("tail-1", "b1"),
		testSpan("a1", "c1"),
		testSpan("b1", "a1"),
		testSpan("c1", "b1"),
		testSpan("a2", "b2"),
		testSpan("b2", "a2"),
		testSpan("tail-2", "a2"),
	}

	got := normalizeSpanTree(spans)
	equalStrings(t, spanIDs(got), []string{"a1", "b1", "tail-1", "c1", "a2", "b2", "tail-2"})

	byID := make(map[string]*Span, len(got))
	for _, s := range got {
		byID[s.id] = s
	}
	assertSpanParent(t, byID["a1"], "")
	assertSpanParent(t, byID["b1"], "a1")
	assertSpanParent(t, byID["c1"], "b1")
	assertSpanParent(t, byID["tail-1"], "b1")
	assertSpanParent(t, byID["a2"], "")
	assertSpanParent(t, byID["b2"], "a2")
	assertSpanParent(t, byID["tail-2"], "a2")
}

func TestNormalizeSpanTreeDuplicateSpanIDs(t *testing.T) {
	first := testSpan("dup", "")
	second := testSpan("dup", "dup")
	child := testSpan("child", "dup")

	got := normalizeSpanTree([]*Span{first, second, child})
	if len(got) != 3 {
		t.Fatalf("got %d spans, want 3", len(got))
	}
	assertSpanParent(t, first, "")
	assertSpanParent(t, second, "")
	assertSpanParent(t, child, "dup")
}
