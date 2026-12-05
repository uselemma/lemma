package lemma

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

// deferredSpans returns the raw wire spans of the sent payload by name, so a
// test can see which keys the client omitted.
func deferredSpans(t *testing.T, body []byte) map[string]map[string]any {
	t.Helper()
	var payload struct {
		Trace struct {
			Spans []map[string]any `json:"spans"`
		} `json:"trace"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatal(err)
	}
	byName := map[string]map[string]any{}
	for _, span := range payload.Trace.Spans {
		byName[span["name"].(string)] = span
	}
	return byName
}

func TestConformanceDeferredToolResult(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)

	_, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:  "support-agent",
		Input: "[background result] search_codebase finished",
	})
	trace.RecordToolResult(ToolResult{
		Name:       "search_codebase",
		ToolCallID: "call_search_1",
		Output:     map[string]any{"matches": 3},
	})
	trace.RecordToolResult(ToolResult{
		Name:       "search_docs",
		ToolCallID: "call_docs_1",
		Error:      errors.New("search timed out"),
	})
	parent := trace.StartSpan(SpanOptions{Name: "handle-result"})
	parent.RecordToolResult(ToolResult{
		Name:       "ask_expert",
		ToolCallID: "call_ask_1",
		Output:     "answer",
	})
	parent.End(SpanEnd{})
	// Neither can be a deferred result on the wire: each goes out as an
	// ordinary tool span so ingest keeps the trace.
	trace.RecordToolResult(ToolResult{Name: "no_call_id", Output: "answer"})
	trace.RecordToolResult(ToolResult{Name: "no_result", ToolCallID: "call_empty_1"})
	trace.RecordTool(SpanOptions{
		Name:       "ordinary_tool",
		ToolCallID: "call_ordinary_1",
		Input:      map[string]any{"q": "x"},
		Output:     "ok",
	})

	if err := trace.End(TraceEnd{Output: "done"}); err != nil {
		t.Fatal(err)
	}
	body := fake.sent()[0].body
	validator.assertValidBehavioralPayload(t, body)
	spans := deferredSpans(t, body)

	ok := spans["search_codebase"]
	if ok["type"] != "tool" || ok["deferred_result"] != true || ok["tool_call_id"] != "call_search_1" || ok["tool_name"] != "search_codebase" {
		t.Errorf("deferred result fields: %+v", ok)
	}
	if _, has := ok["input"]; has {
		t.Errorf("deferred result must not carry input: %+v", ok)
	}
	if ok["output"] == nil {
		t.Errorf("deferred result must carry output: %+v", ok)
	}

	failed := spans["search_docs"]
	if failed["deferred_result"] != true || failed["status"] != "ERROR" || failed["error"] != "search timed out" {
		t.Errorf("failed deferred result: %+v", failed)
	}
	if _, has := failed["output"]; has {
		t.Errorf("failed deferred result must omit output: %+v", failed)
	}

	nested := spans["ask_expert"]
	if nested["deferred_result"] != true || nested["parent_id"] != spans["handle-result"]["id"] {
		t.Errorf("nested deferred result: %+v", nested)
	}

	for _, name := range []string{"no_call_id", "no_result", "ordinary_tool"} {
		if _, has := spans[name]["deferred_result"]; has {
			t.Errorf("%s must not carry deferred_result: %+v", name, spans[name])
		}
		if spans[name]["type"] != "tool" {
			t.Errorf("%s must stay a tool span: %+v", name, spans[name])
		}
	}
}
