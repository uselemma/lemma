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

// a tool, the tool call nested under a span, and a second generation that
// answers. testdata/sample-trace.json is the request body it produces.
func runSampleAgent(client *Client, clock *fakeClock) error {
	question := "Where is my order #1843?"
	ctx, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:     "support-agent",
		ThreadID: "conversation-42",
		UserID:   "user-7",
		Input:    question,
		Metadata: map[string]any{"channel": "chat"},
	})
	messages := []map[string]any{
		{"role": "system", "content": "You are a support agent."},
		{"role": "user", "content": question},
	}
	tools := []map[string]any{{
		"name":        "lookup_order",
		"description": "Look up an order by ID.",
		"parameters":  map[string]any{"order_id": "string"},
	}}

	clock.advance(5 * time.Millisecond)
	_, plan := StartGeneration(ctx, SpanOptions{
		Name:                    "plan",
		Model:                   "gpt-4o",
		LLMProvider:             "openai",
		Input:                   messages,
		LLMInvocationParameters: map[string]any{"temperature": 0.2},
		LLMTools:                tools,
	})
	clock.advance(820 * time.Millisecond)
	toolCall := map[string]any{
		"role": "assistant",
		"tool_calls": []map[string]any{{
			"id":        "call_1",
			"name":      "lookup_order",
			"arguments": map[string]any{"order_id": "1843"},
		}},
	}
	plan.End(SpanEnd{
		Output:            toolCall,
		LLMOutputMessages: []any{toolCall},
		Usage: &Usage{
			InputTokens:          Tokens(1200),
			OutputTokens:         Tokens(45),
			CacheReadInputTokens: Tokens(800),
		},
	})

	clock.advance(3 * time.Millisecond)
	toolsCtx, runTools := StartSpan(ctx, SpanOptions{
		Name:  "run-tools",
		Input: toolCall["tool_calls"],
	})
	clock.advance(1 * time.Millisecond)
	_, lookup := StartTool(toolsCtx, SpanOptions{
		Name:            "lookup_order",
		Input:           map[string]any{"order_id": "1843"},
		ToolDescription: "Look up an order by ID.",
		ToolParameters:  map[string]any{"order_id": "string"},
	})
	clock.advance(183 * time.Millisecond)
	order := map[string]any{"status": "shipped", "arrives": "Friday"}
	lookup.End(SpanEnd{Output: order})
	clock.advance(1 * time.Millisecond)
	runTools.End(SpanEnd{Output: []any{order}})

	// The caller keeps appending to its own history; the first generation
	// already captured the two messages it was sent.
	history := append(messages, toolCall, map[string]any{
		"role":         "tool",
		"tool_call_id": "call_1",
		"content":      `{"status":"shipped","arrives":"Friday"}`,
	})
	clock.advance(2 * time.Millisecond)
	_, answer := StartGeneration(ctx, SpanOptions{
		Name:        "answer",
		Model:       "gpt-4o",
		LLMProvider: "openai",
		Input:       history,
	})
	clock.advance(640 * time.Millisecond)
	reply := "It ships tomorrow and arrives Friday."
	answer.End(SpanEnd{
		Output: reply,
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

	payload := fake.payload(t)
	trace := payload.Trace
	if payload.ProjectID != testProjectID || trace.Name != "support-agent" ||
		trace.ThreadID != "conversation-42" || trace.UserID != "user-7" || trace.Release != "1.8.3" {
		t.Errorf("trace identity = %+v", trace)
	}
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
		if got.Input == nil || got.Output == nil {
			t.Errorf("%s must carry input and output", got.Name)
		}
		if got.Attributes["lemma.sdk.language"] != "go" || got.Attributes["lemma.sdk.integration"] != "manual" {
			t.Errorf("%s provenance = %v", got.Name, got.Attributes)
		}
	}

	if plan.Model != "gpt-4o" || answer.Model != "gpt-4o" {
		t.Errorf("models = %q, %q", plan.Model, answer.Model)
	}
	equalJSON(t, plan.Input, `[
		{"role":"system","content":"You are a support agent."},
		{"role":"user","content":"Where is my order #1843?"}]`)
	equalJSON(t, plan.Output, `{"role":"assistant","tool_calls":[
		{"id":"call_1","name":"lookup_order","arguments":{"order_id":"1843"}}]}`)
	equalJSON(t, plan.Usage, `{"input_tokens":1200,"output_tokens":45,"cache_read_input_tokens":800}`)
	equalJSON(t, plan.Attributes, `{
		"ai.model.id":"gpt-4o",
		"gen_ai.request.model":"gpt-4o",
		"gen_ai.system":"openai",
		"gen_ai.usage.cache_read.input_tokens":800,
		"gen_ai.usage.input_tokens":1200,
		"gen_ai.usage.output_tokens":45,
		"lemma.sdk.integration":"manual",
		"lemma.sdk.language":"go",
		"llm.input_messages.0.message.content":"You are a support agent.",
		"llm.input_messages.0.message.role":"system",
		"llm.input_messages.1.message.content":"Where is my order #1843?",
		"llm.input_messages.1.message.role":"user",
		"llm.invocation_parameters":"{\"temperature\":0.2}",
		"llm.model_name":"gpt-4o",
		"llm.output_messages.0.message.role":"assistant",
		"llm.output_messages.0.message.tool_calls":"[{\"arguments\":{\"order_id\":\"1843\"},\"id\":\"call_1\",\"name\":\"lookup_order\"}]",
		"llm.provider":"openai",
		"llm.token_count.completion":45,
		"llm.token_count.prompt":1200,
		"llm.tools":"[{\"description\":\"Look up an order by ID.\",\"name\":\"lookup_order\",\"parameters\":{\"order_id\":\"string\"}}]"}`)

	equalJSON(t, lookup.Input, `{"order_id":"1843"}`)
	equalJSON(t, lookup.Output, `{"status":"shipped","arrives":"Friday"}`)
	if lookup.Attributes["tool.description"] != "Look up an order by ID." ||
		lookup.Attributes["tool.parameters"] != `{"order_id":"string"}` {
		t.Errorf("tool attributes = %v", lookup.Attributes)
	}

	// The second generation carries the whole history, tool result included.
	equalJSON(t, answer.Output, `"It ships tomorrow and arrives Friday."`)
	equalJSON(t, answer.Usage, `{"input_tokens":1290,"output_tokens":12,"reasoning_output_tokens":0}`)
	if messages, ok := answer.Input.([]any); !ok || len(messages) != 4 {
		t.Errorf("answer input = %v, want 4 messages", answer.Input)
	}
	if answer.Attributes["llm.input_messages.3.message.role"] != "tool" ||
		answer.Attributes["llm.input_messages.2.message.role"] != "assistant" {
		t.Errorf("answer message roles = %v", answer.Attributes)
	}
	if got := answer.Attributes["gen_ai.usage.reasoning.output_tokens"]; got != float64(0) {
		t.Errorf("an explicit zero must be sent, got %v", got)
	}
}

func TestSampleTraceGoldenFile(t *testing.T) {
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
