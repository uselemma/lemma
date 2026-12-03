package lemma

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"os"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite testdata/sample-trace.json")

// runSampleAgent is the representative happy path: a generation that requests
// a tool, the tool call nested under a span, and a second generation that
// answers. testdata/sample-trace.json is the canonical v1 request body it
// produces.
func runSampleAgent(client *Client, clock *fakeClock) error {
	question := "Where is my order #1843?"
	ctx, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:        "support-agent",
		ThreadID:    "conversation-42",
		UserID:      "user-7",
		Environment: "production",
		Tags:        []string{"support"},
		Input:       question,
		Metadata:    map[string]any{"channel": "chat"},
	})
	messages := []LLMMessage{
		{Role: RoleSystem, Content: "You are a support agent."},
		{Role: RoleUser, Content: question},
	}
	tools := []LLMToolDefinition{{
		Name:        "lookup_order",
		Description: "Look up an order by ID.",
		Parameters: map[string]any{
			"type":       "object",
			"properties": map[string]any{"order_id": map[string]any{"type": "string"}},
		},
	}}

	clock.advance(5 * time.Millisecond)
	_, plan := StartGeneration(ctx, SpanOptions{
		Name:                 "plan",
		Model:                "gpt-4o",
		Provider:             "openai",
		LLMInputMessages:     messages,
		InvocationParameters: map[string]any{"temperature": 0.2},
		Tools:                tools,
	})
	clock.advance(820 * time.Millisecond)
	toolCallMsg := LLMMessage{
		Role:    RoleAssistant,
		Content: "",
		ToolCalls: []LLMToolCall{{
			ID:        "call_1",
			Name:      "lookup_order",
			Arguments: `{"order_id":"1843"}`,
		}},
	}
	plan.End(SpanEnd{
		LLMOutputMessages: []LLMMessage{toolCallMsg},
		FinishReason:      FinishReasonToolCalls,
		Usage: &Usage{
			InputTokens:          Tokens(1200),
			OutputTokens:         Tokens(45),
			CacheReadInputTokens: Tokens(800),
		},
	})

	clock.advance(3 * time.Millisecond)
	toolsCtx, runTools := StartSpan(ctx, SpanOptions{
		Name:  "run-tools",
		Input: toolCallMsg.ToolCalls,
	})
	clock.advance(1 * time.Millisecond)
	_, lookup := StartTool(toolsCtx, SpanOptions{
		Name:            "lookup_order",
		ToolName:        "lookup_order",
		ToolCallID:      "call_1",
		Input:           map[string]any{"order_id": "1843"},
		ToolDescription: "Look up an order by ID.",
		ToolParameters: map[string]any{
			"type":       "object",
			"properties": map[string]any{"order_id": map[string]any{"type": "string"}},
		},
	})
	clock.advance(183 * time.Millisecond)
	order := map[string]any{"status": "shipped", "arrives": "Friday"}
	lookup.End(SpanEnd{Output: order})
	clock.advance(1 * time.Millisecond)
	runTools.End(SpanEnd{Output: []any{order}})

	// The caller keeps appending to its own history; the first generation
	// already captured the two messages it was sent.
	history := append(append([]LLMMessage(nil), messages...), toolCallMsg, LLMMessage{
		Role:       RoleTool,
		ToolCallID: "call_1",
		Name:       "lookup_order",
		Content:    `{"status":"shipped","arrives":"Friday"}`,
		IsError:    false,
	})
	clock.advance(2 * time.Millisecond)
	_, answer := StartGeneration(ctx, SpanOptions{
		Name:             "answer",
		Model:            "gpt-4o",
		Provider:         "openai",
		LLMInputMessages: history,
	})
	clock.advance(640 * time.Millisecond)
	reply := "It ships tomorrow and arrives Friday."
	answer.End(SpanEnd{
		LLMOutputMessages:  []LLMMessage{{Role: RoleAssistant, Content: reply}},
		FinishReason:       FinishReasonStop,
		TimeToFirstTokenMs: Float64(195),
		Usage: &Usage{
			InputTokens:           Tokens(1290),
			OutputTokens:          Tokens(12),
			ReasoningOutputTokens: Tokens(0),
		},
	})

	clock.advance(1 * time.Millisecond)
	return trace.End(TraceEnd{Output: reply})
}

func TestAgentLoopSendsTheExactTrace(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	if err := runSampleAgent(client, clock); err != nil {
		t.Fatal(err)
	}

	sent := fake.sent()
	if len(sent) != 1 {
		t.Fatalf("got %d requests, want 1", len(sent))
	}
	if sent[0].path != "/traces/ingest" {
		t.Errorf("path = %q", sent[0].path)
	}
	for header, want := range map[string]string{
		"Authorization": "Bearer sk_test_key",
		"Content-Type":  "application/json",
		"User-Agent":    "uselemma-tracing-go/" + Version,
	} {
		if got := sent[0].header.Get(header); got != want {
			t.Errorf("%s = %q, want %q", header, got, want)
		}
	}

	validator.assertValidBehavioralPayload(t, sent[0].body)

	payload := fake.payload(t)
	if payload.SchemaVersion != 1 {
		t.Errorf("schema_version = %d, want 1", payload.SchemaVersion)
	}
	trace := payload.Trace
	if payload.ProjectID != testProjectID || trace.Name != "support-agent" ||
		trace.ThreadID != "conversation-42" || trace.UserID != "user-7" ||
		trace.Release != "1.8.3" || trace.Environment != "production" {
		t.Errorf("trace identity = %+v", trace)
	}
	equalStrings(t, trace.Tags, []string{"support"})
	if trace.Status != "" || trace.Error != "" {
		t.Errorf("a successful trace must omit status and error, got %q %q", trace.Status, trace.Error)
	}
	if trace.StartedAt != "2026-07-13T20:00:00.000Z" || trace.EndedAt != "2026-07-13T20:00:01.656Z" || *trace.DurationMs != 1656 {
		t.Errorf("trace timing = %s → %s (%d ms)", trace.StartedAt, trace.EndedAt, *trace.DurationMs)
	}
	equalJSON(t, trace.Input, `"Where is my order #1843?"`)
	equalJSON(t, trace.Output, `"It ships tomorrow and arrives Friday."`)

	equalStrings(t, payload.names(), []string{"plan", "run-tools", "lookup_order", "answer"})
	plan, runTools := payload.span(t, "plan"), payload.span(t, "run-tools")
	lookup, answer := payload.span(t, "lookup_order"), payload.span(t, "answer")

	if plan.ParentID != "" || runTools.ParentID != "" || answer.ParentID != "" {
		t.Errorf("top-level spans must omit parent_id")
	}
	if lookup.ParentID != runTools.ID || runTools.ID == "" {
		t.Errorf("tool parent_id = %q, want %q", lookup.ParentID, runTools.ID)
	}
	equalStrings(t,
		[]string{plan.Type, runTools.Type, lookup.Type, answer.Type},
		[]string{"generation", "span", "tool", "generation"})

	// Real start → end, in start order.
	wantTiming := []struct {
		span       decodedSpan
		start, end string
		ms         int64
	}{
		{plan, "2026-07-13T20:00:00.005Z", "2026-07-13T20:00:00.825Z", 820},
		{runTools, "2026-07-13T20:00:00.828Z", "2026-07-13T20:00:01.013Z", 185},
		{lookup, "2026-07-13T20:00:00.829Z", "2026-07-13T20:00:01.012Z", 183},
		{answer, "2026-07-13T20:00:01.015Z", "2026-07-13T20:00:01.655Z", 640},
	}
	for _, want := range wantTiming {
		got := want.span
		if got.StartedAt != want.start || got.EndedAt != want.end || got.DurationMs == nil || *got.DurationMs != want.ms {
			t.Errorf("%s timing = %s → %s (%v), want %s → %s (%d)",
				got.Name, got.StartedAt, got.EndedAt, got.DurationMs, want.start, want.end, want.ms)
		}
		if got.Status != "" || got.Error != "" {
			t.Errorf("%s must omit status and error", got.Name)
		}
		// Attributes hold provenance only — no pre-flattened native fields.
		equalJSON(t, got.Attributes, `{"lemma.sdk.integration":"manual","lemma.sdk.language":"go"}`)
	}

	if plan.Model != "gpt-4o" || plan.Provider != "openai" || plan.FinishReason != "tool_calls" {
		t.Errorf("plan = %+v", plan)
	}
	equalJSON(t, plan.LLMInputMessages, `[
		{"role":"system","content":"You are a support agent."},
		{"role":"user","content":"Where is my order #1843?"}]`)
	equalJSON(t, plan.LLMOutputMessages, `[{"role":"assistant","content":"","tool_calls":[
		{"id":"call_1","name":"lookup_order","arguments":"{\"order_id\":\"1843\"}"}]}]`)
	equalJSON(t, plan.InvocationParameters, `{"temperature":0.2}`)
	equalJSON(t, plan.Tools, `[{"name":"lookup_order","description":"Look up an order by ID.","parameters":{"properties":{"order_id":{"type":"string"}},"type":"object"}}]`)
	equalJSON(t, plan.Usage, `{"input_tokens":1200,"output_tokens":45,"cache_read_input_tokens":800}`)

	if lookup.ToolName != "lookup_order" || lookup.ToolCallID != "call_1" || lookup.ToolDescription != "Look up an order by ID." {
		t.Errorf("lookup = %+v", lookup)
	}
	equalJSON(t, lookup.Input, `{"order_id":"1843"}`)
	equalJSON(t, lookup.Output, `{"status":"shipped","arrives":"Friday"}`)
	equalJSON(t, lookup.ToolParameters, `{"properties":{"order_id":{"type":"string"}},"type":"object"}`)

	// The second generation carries the whole history, tool result included.
	if answer.Model != "gpt-4o" || answer.Provider != "openai" || answer.FinishReason != "stop" ||
		answer.TimeToFirstTokenMs == nil || *answer.TimeToFirstTokenMs != 195 {
		t.Errorf("answer = %+v", answer)
	}
	equalJSON(t, answer.Usage, `{"input_tokens":1290,"output_tokens":12,"reasoning_output_tokens":0}`)
	if len(answer.LLMInputMessages) != 4 {
		t.Fatalf("answer llm_input_messages = %v, want 4 messages", answer.LLMInputMessages)
	}
	if answer.LLMInputMessages[3]["role"] != "tool" || answer.LLMInputMessages[3]["is_error"] != false {
		t.Errorf("answer tool replay = %v", answer.LLMInputMessages[3])
	}
	equalJSON(t, answer.LLMOutputMessages, `[{"role":"assistant","content":"It ships tomorrow and arrives Friday."}]`)
}

func TestSampleTraceGoldenFile(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	if err := runSampleAgent(client, clock); err != nil {
		t.Fatal(err)
	}
	var indented bytes.Buffer
	if err := json.Indent(&indented, fake.sent()[0].body, "", "  "); err != nil {
		t.Fatal(err)
	}
	indented.WriteByte('\n')

	validator.assertValidBehavioralPayload(t, indented.Bytes())

	const path = "testdata/sample-trace.json"
	if *update {
		if err := os.WriteFile(path, indented.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(indented.Bytes(), want) {
		t.Errorf("request body differs from %s; run go test -update and review the diff.\n%s", path, indented.String())
	}
}
