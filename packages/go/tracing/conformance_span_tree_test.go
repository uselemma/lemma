package lemma

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func indexOfSpanID(spans []decodedSpan, target string) int {
	for idx, s := range spans {
		if s.ID == target {
			return idx
		}
	}
	return -1
}

func decodeRawSpansByID(t *testing.T, rawBody []byte) map[string]map[string]any {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(rawBody, &doc); err != nil {
		t.Fatalf("unmarshal raw payload: %v", err)
	}
	traceObj := doc["trace"].(map[string]any)
	rawSpans := traceObj["spans"].([]any)
	out := make(map[string]map[string]any, len(rawSpans))
	for _, item := range rawSpans {
		sp := item.(map[string]any)
		out[sp["id"].(string)] = sp
	}
	return out
}

// TestConformanceSpanTreeParentIDNormalization verifies that Go SDK normalizes
// dangling, self-referencing, cyclic, and out-of-order parent_id references
// with the same semantics as the TypeScript and Python SDKs, preserving valid
// non-cycle edges, temporal containment, root bounds, and v1 schema +
// behavioral conformance.
func TestConformanceSpanTreeParentIDNormalization(t *testing.T) {
	validator := loadTraceContractValidator(t)

	t.Run("strips dangling, self-referential, and 2-node cyclic parent_id and orders child after parent", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			ID:        "trace-tree-go",
			Name:      "tree-norm",
			Input:     "hi",
			StartedAt: t0,
		})
		// 1) Child recorded before its parent
		trace.RecordTool(SpanOptions{
			ID:        "child-1",
			ParentID:  "parent-1",
			Name:      "lookup",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 2) Dangling parent_id (not in trace.spans)
		trace.RecordSpan(SpanOptions{
			ID:        "orphan-1",
			ParentID:  "missing-parent",
			Name:      "orphan",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 3) Self-referential parent_id
		trace.RecordSpan(SpanOptions{
			ID:        "self-1",
			ParentID:  "self-1",
			Name:      "self-loop",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 4) Two-node cycle + non-cycle descendant whose valid parent must be kept
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-a",
			ParentID:  "cyc-b",
			Name:      "cycle-a",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-b",
			ParentID:  "cyc-a",
			Name:      "cycle-b",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-leaf",
			ParentID:  "cyc-b",
			Name:      "cycle-leaf",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 5) Parent recorded last
		trace.RecordSpan(SpanOptions{
			ID:        "parent-1",
			Name:      "parent",
			StartedAt: t0.Add(500 * time.Millisecond),
			EndedAt:   t0.Add(3 * time.Second),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(4 * time.Second)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		rawByID := decodeRawSpansByID(t, rawBody)
		for _, clearedID := range []string{"orphan-1", "self-1", "cyc-a", "parent-1"} {
			if _, hasParent := rawByID[clearedID]["parent_id"]; hasParent {
				t.Errorf("span %q must omit parent_id on the wire, got %v", clearedID, rawByID[clearedID]["parent_id"])
			}
		}

		payload := fake.payload(t)
		spans := payload.Trace.Spans
		if !(indexOfSpanID(spans, "parent-1") < indexOfSpanID(spans, "child-1")) {
			t.Errorf("expected parent-1 before child-1, got %v", payload.names())
		}
		if !(indexOfSpanID(spans, "cyc-a") < indexOfSpanID(spans, "cyc-b") && indexOfSpanID(spans, "cyc-b") < indexOfSpanID(spans, "cyc-leaf")) {
			t.Errorf("expected cyc-a < cyc-b < cyc-leaf, got %v", payload.names())
		}
		if got := payload.span(t, "lookup").ParentID; got != "parent-1" {
			t.Errorf("child-1 parent_id = %q, want parent-1", got)
		}
		if got := payload.span(t, "cycle-b").ParentID; got != "cyc-a" {
			t.Errorf("cyc-b parent_id = %q, want cyc-a", got)
		}
		if got := payload.span(t, "cycle-leaf").ParentID; got != "cyc-b" {
			t.Errorf("cyc-leaf parent_id = %q, want cyc-b", got)
		}
	})

	t.Run("breaks 3-node cycle at smallest cycle index, keeps leading non-cycle child, and preserves temporal containment and TTFT clamping", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "three-cycle-agent",
			StartedAt: t0.Add(150 * time.Millisecond),
		})
		// Non-cycle child recorded BEFORE the cycle nodes, with wider bounds than both
		// the cycle nodes and the trace root.
		trace.RecordTool(SpanOptions{
			ID:        "tail-leaf",
			ParentID:  "cyc-b",
			Name:      "tail-leaf",
			StartedAt: t0.Add(50 * time.Millisecond),
			EndedAt:   t0.Add(600 * time.Millisecond),
		})
		// 3-node cycle: cyc-a -> cyc-c -> cyc-b -> cyc-a.
		// cyc-a is index 1 (smallest index ON the cycle), so cyc-a becomes the root.
		trace.RecordGeneration(SpanOptions{
			ID:                 "cyc-a",
			ParentID:           "cyc-c",
			Name:               "cycle-a",
			Model:              "gpt-4o",
			Provider:           "openai",
			StartedAt:          t0.Add(200 * time.Millisecond),
			EndedAt:            t0.Add(300 * time.Millisecond),
			TimeToFirstTokenMs: Float64(250), // > 100ms initial duration, fits 550ms expanded duration
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-b",
			ParentID:  "cyc-a",
			Name:      "cycle-b",
			StartedAt: t0.Add(250 * time.Millisecond),
			EndedAt:   t0.Add(350 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-c",
			ParentID:  "cyc-b",
			Name:      "cycle-c",
			StartedAt: t0.Add(100 * time.Millisecond),
			EndedAt:   t0.Add(500 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(400 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		rawByID := decodeRawSpansByID(t, rawBody)
		if _, hasParent := rawByID["cyc-a"]["parent_id"]; hasParent {
			t.Errorf("cyc-a must omit parent_id after breaking 3-node cycle, got %v", rawByID["cyc-a"]["parent_id"])
		}

		payload := fake.payload(t)
		spans := payload.Trace.Spans
		if !(indexOfSpanID(spans, "cyc-a") < indexOfSpanID(spans, "cyc-b") &&
			indexOfSpanID(spans, "cyc-b") < indexOfSpanID(spans, "cyc-c") &&
			indexOfSpanID(spans, "cyc-b") < indexOfSpanID(spans, "tail-leaf")) {
			t.Errorf("parent-before-child ordering violated: %v", payload.names())
		}

		cycA := payload.span(t, "cycle-a")
		cycB := payload.span(t, "cycle-b")
		cycC := payload.span(t, "cycle-c")
		tail := payload.span(t, "tail-leaf")
		if cycA.ParentID != "" || cycB.ParentID != "cyc-a" || cycC.ParentID != "cyc-b" || tail.ParentID != "cyc-b" {
			t.Errorf("unexpected parents: cyc-a=%q cyc-b=%q cyc-c=%q tail=%q", cycA.ParentID, cycB.ParentID, cycC.ParentID, tail.ParentID)
		}

		wantStart := formatTime(t0.Add(50 * time.Millisecond))
		wantEnd := formatTime(t0.Add(600 * time.Millisecond))
		if payload.Trace.StartedAt != wantStart || payload.Trace.EndedAt != wantEnd || *payload.Trace.DurationMs != 550 {
			t.Errorf("trace bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)", payload.Trace.StartedAt, payload.Trace.EndedAt, payload.Trace.DurationMs)
		}
		if cycA.StartedAt != wantStart || cycA.EndedAt != wantEnd || cycA.DurationMs == nil || *cycA.DurationMs != 550 {
			t.Errorf("cyc-a bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)", cycA.StartedAt, cycA.EndedAt, cycA.DurationMs)
		}
		if cycB.StartedAt != wantStart || cycB.EndedAt != wantEnd || cycB.DurationMs == nil || *cycB.DurationMs != 550 {
			t.Errorf("cyc-b bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)", cycB.StartedAt, cycB.EndedAt, cycB.DurationMs)
		}
		if cycA.TimeToFirstTokenMs == nil || *cycA.TimeToFirstTokenMs != 250 {
			t.Errorf("cyc-a TTFT = %v, want 250 after window expansion", cycA.TimeToFirstTokenMs)
		}
	})

	t.Run("child recorded before parent with wider bounds expands parent and trace root and sorts parent first", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "reverse-bounds-agent",
			StartedAt: t0.Add(100 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "early-child",
			ParentID:  "late-parent",
			Name:      "early-child",
			StartedAt: t0.Add(50 * time.Millisecond),
			EndedAt:   t0.Add(500 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "late-parent",
			Name:      "late-parent",
			StartedAt: t0.Add(120 * time.Millisecond),
			EndedAt:   t0.Add(220 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(300 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		validator.assertValidBehavioralPayload(t, fake.sent()[0].body)
		payload := fake.payload(t)
		equalStrings(t, payload.names(), []string{"late-parent", "early-child"})
		wantStart := formatTime(t0.Add(50 * time.Millisecond))
		wantEnd := formatTime(t0.Add(500 * time.Millisecond))
		parent := payload.span(t, "late-parent")
		if parent.StartedAt != wantStart || parent.EndedAt != wantEnd || parent.DurationMs == nil || *parent.DurationMs != 450 {
			t.Errorf("late-parent bounds = %s -> %s (%v ms), want +50ms -> +500ms (450 ms)", parent.StartedAt, parent.EndedAt, parent.DurationMs)
		}
		if payload.Trace.StartedAt != wantStart || payload.Trace.EndedAt != wantEnd || *payload.Trace.DurationMs != 450 {
			t.Errorf("trace bounds = %s -> %s (%v ms), want +50ms -> +500ms (450 ms)", payload.Trace.StartedAt, payload.Trace.EndedAt, payload.Trace.DurationMs)
		}
	})

	t.Run("stable start sort after single normalization preserves equal-timestamp trees and interleaves later starts cleanly", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "stable-ordering-agent",
			StartedAt: t0,
		})
		// Interleaved valid trees sharing the same start timestamp, plus an out-of-order
		// child/parent pair whose child starts earlier than a sibling root.
		trace.RecordSpan(SpanOptions{
			ID:        "p1",
			Name:      "p1",
			StartedAt: t0.Add(100 * time.Millisecond),
			EndedAt:   t0.Add(200 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "c1",
			ParentID:  "p1",
			Name:      "c1",
			StartedAt: t0.Add(100 * time.Millisecond),
			EndedAt:   t0.Add(150 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "c2",
			ParentID:  "p2",
			Name:      "c2",
			StartedAt: t0.Add(50 * time.Millisecond),
			EndedAt:   t0.Add(120 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "p2",
			Name:      "p2",
			StartedAt: t0.Add(100 * time.Millisecond),
			EndedAt:   t0.Add(150 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(250 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		validator.assertValidBehavioralPayload(t, fake.sent()[0].body)
		payload := fake.payload(t)
		// p2 expands to +50ms to contain c2, so [p2, c2] sort ahead of [p1, c1],
		// while p1->c1 retains its original call order at +100ms.
		equalStrings(t, payload.names(), []string{"p2", "c2", "p1", "c1"})
	})

	t.Run("strips invalid parent_id before span input deduplication runs", func(t *testing.T) {
		fake := newIngest(t)
		client, err := NewClient(Config{
			APIKey:                "sk_test_key",
			ProjectID:             testProjectID,
			BaseURL:               fake.server.URL,
			DeduplicateSpanInputs: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		clock := &fakeClock{current: time.Date(2026, 7, 13, 20, 0, 0, 0, time.UTC)}
		client.now = clock.now
		t0 := clock.now()

		sharedInput := map[string]any{"query": "same input"}
		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "dedup-norm-agent",
			StartedAt: t0,
		})
		trace.RecordSpan(SpanOptions{
			ID:        "orphan",
			ParentID:  "missing",
			Name:      "orphan",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "self",
			ParentID:  "self",
			Name:      "self",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-a",
			ParentID:  "cyc-b",
			Name:      "cyc-a",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-b",
			ParentID:  "cyc-a",
			Name:      "cyc-b",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-leaf",
			ParentID:  "cyc-b",
			Name:      "cyc-leaf",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(100 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		payload := fake.payload(t)
		for _, rootName := range []string{"orphan", "self", "cyc-a"} {
			sp := payload.span(t, rootName)
			if sp.ParentID != "" {
				t.Errorf("%s parent_id = %q, want empty", rootName, sp.ParentID)
			}
			equalJSON(t, sp.Input, `{"query":"same input"}`)
		}
		cycB := payload.span(t, "cyc-b")
		equalJSON(t, cycB.Input, `{"__lemma_deduplicated__":true,"identical_to":"parent.input","parent_id":"cyc-a"}`)
		cycLeaf := payload.span(t, "cyc-leaf")
		equalJSON(t, cycLeaf.Input, `{"__lemma_deduplicated__":true,"identical_to":"parent.input","parent_id":"cyc-b"}`)
	})
}
