package lemma

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite testdata/sample-trace.json")

const testProjectID = "12345678-1234-1234-1234-123456789012"

type fakeClock struct {
	mu      sync.Mutex
	current time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.current
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.current = c.current.Add(d)
}

type request struct {
	header http.Header
	path   string
	body   []byte
}

// ingest is a fake Lemma API. It answers each request with the next status
// in statuses, then 201.
type ingest struct {
	mu       sync.Mutex
	requests []request
	statuses []int
	server   *httptest.Server
}

func newIngest(t *testing.T, statuses ...int) *ingest {
	t.Helper()
	fake := &ingest{statuses: statuses}
	fake.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		fake.mu.Lock()
		fake.requests = append(fake.requests, request{header: r.Header.Clone(), path: r.URL.Path, body: body})
		status := http.StatusCreated
		if len(fake.statuses) > 0 {
			status, fake.statuses = fake.statuses[0], fake.statuses[1:]
		}
		fake.mu.Unlock()
		w.WriteHeader(status)
		if status != http.StatusCreated {
			io.WriteString(w, `{"error":"nope"}`)
		}
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (f *ingest) sent() []request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]request(nil), f.requests...)
}

// payload decodes the only request the fake received.
func (f *ingest) payload(t *testing.T) decodedPayload {
	t.Helper()
	requests := f.sent()
	if len(requests) != 1 {
		t.Fatalf("got %d requests, want 1", len(requests))
	}
	var payload decodedPayload
	decoder := json.NewDecoder(bytes.NewReader(requests[0].body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&payload); err != nil {
		t.Fatalf("decode payload: %v\n%s", err, requests[0].body)
	}
	return payload
}

type decodedPayload struct {
	ProjectID string       `json:"project_id"`
	Trace     decodedTrace `json:"trace"`
}

type decodedTrace struct {
	ID         string         `json:"id"`
	Name       string         `json:"name"`
	Input      any            `json:"input"`
	Output     any            `json:"output"`
	Metadata   map[string]any `json:"metadata"`
	ThreadID   string         `json:"thread_id"`
	UserID     string         `json:"user_id"`
	Release    string         `json:"release"`
	StartedAt  string         `json:"started_at"`
	EndedAt    string         `json:"ended_at"`
	DurationMs *int64         `json:"duration_ms"`
	Status     string         `json:"status"`
	Error      string         `json:"error"`
	Spans      []decodedSpan  `json:"spans"`
}

type decodedSpan struct {
	ID         string           `json:"id"`
	ParentID   string           `json:"parent_id"`
	Name       string           `json:"name"`
	Type       string           `json:"type"`
	Input      any              `json:"input"`
	Output     any              `json:"output"`
	Metadata   map[string]any   `json:"metadata"`
	Attributes map[string]any   `json:"attributes"`
	StartedAt  string           `json:"started_at"`
	EndedAt    string           `json:"ended_at"`
	DurationMs *int64           `json:"duration_ms"`
	Status     string           `json:"status"`
	Error      string           `json:"error"`
	Model      string           `json:"model"`
	ToolName   string           `json:"tool_name"`
	Usage      map[string]int64 `json:"usage"`
}

func (p decodedPayload) span(t *testing.T, name string) decodedSpan {
	t.Helper()
	for _, span := range p.Trace.Spans {
		if span.Name == name {
			return span
		}
	}
	t.Fatalf("no span named %q", name)
	return decodedSpan{}
}

func (p decodedPayload) names() []string {
	names := make([]string, 0, len(p.Trace.Spans))
	for _, span := range p.Trace.Spans {
		names = append(names, span.Name)
	}
	return names
}

// newTestClient returns a client wired to a fake API, a manual clock, and
// sequential IDs, so payloads are deterministic and retries do not sleep.
func newTestClient(t *testing.T, fake *ingest) (*Client, *fakeClock) {
	t.Helper()
	client, err := NewClient(Config{
		APIKey:    "sk_test_key",
		ProjectID: testProjectID,
		BaseURL:   fake.server.URL + "/",
		Release:   "1.8.3",
	})
	if err != nil {
		t.Fatal(err)
	}
	clock := &fakeClock{current: time.Date(2026, 7, 13, 20, 0, 0, 0, time.UTC)}
	var mu sync.Mutex
	next := 0
	client.now = clock.now
	client.newID = func() string {
		mu.Lock()
		defer mu.Unlock()
		next++
		return fmt.Sprintf("00000000-0000-4000-8000-%012d", next)
	}
	client.sleep = func(time.Duration) {}
	client.jitter = func() float64 { return 0 }
	return client, clock
}

func equalJSON(t *testing.T, got any, want string) {
	t.Helper()
	gotJSON, _ := json.Marshal(got)
	var wantValue any
	if err := json.Unmarshal([]byte(want), &wantValue); err != nil {
		t.Fatalf("bad expectation %s: %v", want, err)
	}
	wantJSON, _ := json.Marshal(wantValue)
	if string(gotJSON) != string(wantJSON) {
		t.Errorf("got  %s\nwant %s", gotJSON, wantJSON)
	}
}

func equalStrings(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("got %v, want %v", got, want)
	}
}

// runSampleAgent is the representative happy path: a generation that requests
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

func TestErroredToolKeepsInputAndTiming(t *testing.T) {
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: "hi"})
	tool := trace.StartTool(SpanOptions{Name: "lookup_order", Input: map[string]any{"order_id": "1843"}})
	clock.advance(40 * time.Millisecond)
	tool.End(SpanEnd{Error: errors.New("order service timed out")})
	if err := trace.End(TraceEnd{Output: "Sorry, try again."}); err != nil {
		t.Fatal(err)
	}

	payload := fake.payload(t)
	span := payload.span(t, "lookup_order")
	if span.Status != "ERROR" || span.Error != "order service timed out" {
		t.Errorf("status = %q, error = %q", span.Status, span.Error)
	}
	if span.Output != nil {
		t.Errorf("a failed tool must not invent an output, got %v", span.Output)
	}
	equalJSON(t, span.Input, `{"order_id":"1843"}`)
	if *span.DurationMs != 40 {
		t.Errorf("duration = %d, want 40", *span.DurationMs)
	}
	// The agent recovered, so the root stays successful.
	if payload.Trace.Status != "" || payload.Trace.Error != "" {
		t.Errorf("root status = %q, error = %q", payload.Trace.Status, payload.Trace.Error)
	}
}

func TestFailedTrace(t *testing.T) {
	for name, fail := range map[string]func(*Trace) error{
		"Fail":     func(trace *Trace) error { trace.Fail(errors.New("model unavailable")); return trace.End(TraceEnd{}) },
		"TraceEnd": func(trace *Trace) error { return trace.End(TraceEnd{Error: errors.New("model unavailable")}) },
	} {
		t.Run(name, func(t *testing.T) {
			fake := newIngest(t)
			client, _ := newTestClient(t, fake)
			_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: "hi"})
			if err := fail(trace); err != nil {
				t.Fatal(err)
			}
			got := fake.payload(t).Trace
			if got.Status != "ERROR" || got.Error != "model unavailable" || got.Output != nil {
				t.Errorf("status = %q, error = %q, output = %v", got.Status, got.Error, got.Output)
			}
		})
	}
}

func TestErrorMessageIsNeverEmpty(t *testing.T) {
	var typedNil *os.PathError
	for name, err := range map[string]error{"blank": errors.New("  "), "typed nil": typedNil} {
		if got := failureMessage(err); got != "Error" {
			t.Errorf("%s: failureMessage = %q, want Error", name, got)
		}
	}
	if got := failureMessage(nil); got != "" {
		t.Errorf("nil error = %q", got)
	}
}

func TestTraceEndedWithOpenChildrenClosesThemAsFailed(t *testing.T) {
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: "hi"})
	step := trace.StartSpan(SpanOptions{Name: "step", Input: "work"})
	clock.advance(10 * time.Millisecond)
	generation := step.StartGeneration(SpanOptions{Name: "draft", Model: "gpt-4o", Input: []any{"hi"}})
	done := trace.StartTool(SpanOptions{Name: "done"})
	done.End(SpanEnd{Output: "ok"})
	clock.advance(90 * time.Millisecond)
	if err := trace.End(TraceEnd{Output: "partial"}); err != nil {
		t.Fatal(err)
	}

	// Ending after the trace was sent changes nothing and sends nothing.
	generation.End(SpanEnd{Output: "late"})
	step.End(SpanEnd{})
	if late := trace.StartTool(SpanOptions{Name: "late"}); late != nil {
		t.Errorf("a span started after End must be dropped")
	}

	payload := fake.payload(t)
	for name, wantMs := range map[string]int64{"step": 100, "draft": 90} {
		span := payload.span(t, name)
		if span.Status != "ERROR" || span.Error != "span was still open when the trace ended" {
			t.Errorf("%s: status = %q, error = %q", name, span.Status, span.Error)
		}
		if span.EndedAt != payload.Trace.EndedAt || *span.DurationMs != wantMs {
			t.Errorf("%s: ended_at = %s, duration = %d", name, span.EndedAt, *span.DurationMs)
		}
		if span.Output != nil {
			t.Errorf("%s: output = %v, want none", name, span.Output)
		}
	}
	if span := payload.span(t, "done"); span.Status != "" {
		t.Errorf("an ended span must stay successful, got %q", span.Status)
	}
	if payload.Trace.Status != "" {
		t.Errorf("open children must not fail the root, got %q", payload.Trace.Status)
	}
}

func TestDoubleEndIsANoOp(t *testing.T) {
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	tool := trace.StartTool(SpanOptions{Name: "lookup"})
	clock.advance(20 * time.Millisecond)
	tool.End(SpanEnd{Output: "first"})
	clock.advance(20 * time.Millisecond)
	tool.End(SpanEnd{Output: "second", Error: errors.New("ignored")})

	if err := trace.End(TraceEnd{Output: "first answer"}); err != nil {
		t.Fatal(err)
	}
	if err := trace.End(TraceEnd{Output: "second answer"}); err != nil {
		t.Fatal(err)
	}

	payload := fake.payload(t) // fails unless exactly one request arrived
	span := payload.span(t, "lookup")
	equalJSON(t, span.Output, `"first"`)
	if span.Status != "" || *span.DurationMs != 20 {
		t.Errorf("status = %q, duration = %d", span.Status, *span.DurationMs)
	}
	equalJSON(t, payload.Trace.Output, `"first answer"`)
}

func TestConcurrentChildSpans(t *testing.T) {
	fake := newIngest(t)
	client, err := NewClient(Config{APIKey: "sk_test_key", ProjectID: testProjectID, BaseURL: fake.server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	fanOutCtx, fanOut := StartSpan(ctx, SpanOptions{Name: "fan-out"})

	const workers = 32
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			toolCtx, tool := StartTool(fanOutCtx, SpanOptions{Name: "search", Input: map[string]any{"shard": i}})
			_, generation := StartGeneration(toolCtx, SpanOptions{Name: "summarize", Model: "gpt-4o"})
			trace.SetUserID("user-7")
			generation.End(SpanEnd{Output: i, Usage: &Usage{InputTokens: Tokens(i)}})
			tool.End(SpanEnd{Output: i})
			tool.End(SpanEnd{Output: "again"})
		}(i)
	}
	wg.Wait()
	fanOut.End(SpanEnd{})

	// Concurrent End calls still send once.
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := trace.End(TraceEnd{Output: "done"}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()

	payload := fake.payload(t)
	if len(payload.Trace.Spans) != 1+2*workers {
		t.Fatalf("got %d spans, want %d", len(payload.Trace.Spans), 1+2*workers)
	}
	ids := map[string]decodedSpan{}
	for index, span := range payload.Trace.Spans {
		if _, duplicate := ids[span.ID]; duplicate {
			t.Fatalf("duplicate span id %s", span.ID)
		}
		ids[span.ID] = span
		if index > 0 && span.StartedAt < payload.Trace.Spans[index-1].StartedAt {
			t.Errorf("spans out of start order at %d", index)
		}
		if span.Status != "" {
			t.Errorf("%s: status = %q", span.Name, span.Status)
		}
	}
	for _, span := range payload.Trace.Spans {
		switch span.Name {
		case "search":
			if ids[span.ParentID].Name != "fan-out" {
				t.Errorf("search parent = %q", ids[span.ParentID].Name)
			}
		case "summarize":
			parent := ids[span.ParentID]
			if parent.Name != "search" {
				t.Errorf("summarize parent = %q", parent.Name)
			}
			// Each generation stayed under the tool of its own goroutine.
			equalJSON(t, span.Output, fmt.Sprint(parent.Input.(map[string]any)["shard"]))
		}
	}
}

func TestRecordHelpers(t *testing.T) {
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	start := clock.now()
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	clock.advance(time.Second)

	// Recorded out of order, after the work: explicit timing puts each span
	// where it happened.
	trace.RecordGeneration(SpanOptions{
		Name: "answer", Model: "gpt-4o", Output: "done",
		LLMInputMessages: []map[string]any{{"role": "user", "content": "hi"}},
		StartedAt:        start.Add(600 * time.Millisecond), EndedAt: start.Add(900 * time.Millisecond),
		Usage: &Usage{InputTokens: Tokens(7), OutputTokens: Tokens(2)},
	})
	tool := trace.RecordTool(SpanOptions{
		Name: "lookup", Input: "q", Error: errors.New("not found"),
		StartedAt: start.Add(200 * time.Millisecond), Duration: 150 * time.Millisecond,
	})
	tool.RecordSpan(SpanOptions{Name: "parse", Duration: 400 * time.Millisecond})
	trace.RecordSpan(SpanOptions{Name: "ending", EndedAt: start.Add(950 * time.Millisecond), Duration: 50 * time.Millisecond})
	trace.RecordSpan(SpanOptions{Name: "untimed", Output: "x"})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}

	payload := fake.payload(t)
	equalStrings(t, payload.names(), []string{"lookup", "answer", "parse", "ending", "untimed"})

	type timing struct {
		start, end string
		ms         int64
	}
	for name, want := range map[string]timing{
		"lookup": {"2026-07-13T20:00:00.200Z", "2026-07-13T20:00:00.350Z", 150},
		"answer": {"2026-07-13T20:00:00.600Z", "2026-07-13T20:00:00.900Z", 300},
		// Duration alone is back-dated from the record call, never stamped at it.
		"parse":  {"2026-07-13T20:00:00.600Z", "2026-07-13T20:00:01.000Z", 400},
		"ending": {"2026-07-13T20:00:00.900Z", "2026-07-13T20:00:00.950Z", 50},
	} {
		span := payload.span(t, name)
		if span.StartedAt != want.start || span.EndedAt != want.end || span.DurationMs == nil || *span.DurationMs != want.ms {
			t.Errorf("%s timing = %s → %s (%v), want %+v", name, span.StartedAt, span.EndedAt, span.DurationMs, want)
		}
	}

	lookup, answer := payload.span(t, "lookup"), payload.span(t, "answer")
	if lookup.Type != "tool" || lookup.Status != "ERROR" || lookup.Error != "not found" {
		t.Errorf("lookup = %+v", lookup)
	}
	if parse := payload.span(t, "parse"); parse.ParentID != lookup.ID || parse.Type != "span" {
		t.Errorf("parse parent = %q, type = %q", parse.ParentID, parse.Type)
	}
	// Messages alone fill the generation input too.
	equalJSON(t, answer.Input, `[{"role":"user","content":"hi"}]`)
	equalJSON(t, answer.Usage, `{"input_tokens":7,"output_tokens":2}`)
	if answer.Attributes["llm.input_messages.0.message.role"] != "user" {
		t.Errorf("answer attributes = %v", answer.Attributes)
	}
	// Without timing the duration is unknown, so it is omitted, not invented.
	if untimed := payload.span(t, "untimed"); untimed.DurationMs != nil || untimed.StartedAt != "2026-07-13T20:00:01.000Z" {
		t.Errorf("untimed = %s (%v)", untimed.StartedAt, untimed.DurationMs)
	}
}

func TestPayloadIsSentIntact(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	large := strings.Repeat("<prompt & context> ", 200_000) // 3.8 MB
	history := []map[string]any{{"role": "user", "content": large}}
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: large})
	generation := trace.StartGeneration(SpanOptions{Name: "answer", Model: "gpt-4o", Input: history})
	// Mutating after the call must not change what the span captured.
	history[0]["content"] = "mutated"
	generation.End(SpanEnd{
		Output:     math.NaN(),
		Usage:      &Usage{},
		Attributes: map[string]any{"lemma.sdk.integration": "my-framework", "custom.flag": true, "custom.none": nil},
	})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}

	if body := fake.sent()[0].body; !bytes.Contains(body, []byte("<prompt & context>")) {
		t.Errorf("prompt text must not be HTML-escaped")
	}
	payload := fake.payload(t)
	span := payload.span(t, "answer")
	if payload.Trace.Input != large {
		t.Errorf("trace input was changed: %d bytes, want %d", len(fmt.Sprint(payload.Trace.Input)), len(large))
	}
	if got := span.Input.([]any)[0].(map[string]any)["content"]; got != large {
		t.Errorf("generation input was changed")
	}
	if got := span.Attributes["llm.input_messages.0.message.content"]; got != large {
		t.Errorf("flattened message was changed")
	}
	// A value JSON cannot represent is named, and the rest of the trace ships.
	if got, _ := span.Output.(string); !strings.HasPrefix(got, "[lemma: value is not JSON-serializable") {
		t.Errorf("output = %v", span.Output)
	}
	if span.Usage != nil {
		t.Errorf("empty usage must be omitted, got %v", span.Usage)
	}
	if span.Attributes["lemma.sdk.integration"] != "my-framework" || span.Attributes["custom.flag"] != true {
		t.Errorf("attributes = %v", span.Attributes["lemma.sdk.integration"])
	}
	if _, present := span.Attributes["custom.none"]; present {
		t.Errorf("nil attribute must be omitted")
	}
}

func TestDeliveryRetriesThenSucceeds(t *testing.T) {
	fake := newIngest(t, http.StatusServiceUnavailable, http.StatusTooManyRequests)
	client, _ := newTestClient(t, fake)
	var slept []time.Duration
	client.sleep = func(d time.Duration) { slept = append(slept, d) }
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	trace.StartTool(SpanOptions{Name: "lookup"}).End(SpanEnd{})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}
	sent := fake.sent()
	if len(sent) != 3 {
		t.Fatalf("got %d requests, want 3", len(sent))
	}
	// Every attempt resends the same bytes, so ingest dedupes by span ID.
	if !bytes.Equal(sent[0].body, sent[1].body) || !bytes.Equal(sent[1].body, sent[2].body) {
		t.Errorf("retries must resend the identical body")
	}
	if len(slept) != 2 || slept[0] != 250*time.Millisecond || slept[1] != 500*time.Millisecond {
		t.Errorf("backoff = %v", slept)
	}
}

func TestDeliveryFailureReturnsAnError(t *testing.T) {
	t.Run("gives up after three attempts", func(t *testing.T) {
		fake := newIngest(t, 503, 503, 503)
		client, _ := newTestClient(t, fake)
		_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
		err := trace.End(TraceEnd{})
		if err == nil || !strings.Contains(err.Error(), "dropped trace trace-1 after 3 attempt(s): ingest returned 503") {
			t.Errorf("err = %v", err)
		}
		if again := trace.End(TraceEnd{}); again != err {
			t.Errorf("a second End must return the first result, got %v", again)
		}
		if len(fake.sent()) != 3 {
			t.Errorf("got %d requests, want 3", len(fake.sent()))
		}
	})
	t.Run("does not retry a rejected key", func(t *testing.T) {
		fake := newIngest(t, http.StatusUnauthorized)
		client, _ := newTestClient(t, fake)
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		err := trace.End(TraceEnd{})
		if err == nil || !strings.Contains(err.Error(), "after 1 attempt(s): ingest returned 401 (check LEMMA_API_KEY)") {
			t.Errorf("err = %v", err)
		}
		if len(fake.sent()) != 1 {
			t.Errorf("got %d requests, want 1", len(fake.sent()))
		}
	})
	t.Run("a panicking transport is an error, not a panic", func(t *testing.T) {
		fake := newIngest(t)
		client, _ := newTestClient(t, fake)
		client.httpClient = &http.Client{Transport: roundTripper(func(*http.Request) (*http.Response, error) {
			panic("boom")
		})}
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		if err := trace.End(TraceEnd{}); err == nil || !strings.Contains(err.Error(), "panic while sending: boom") {
			t.Errorf("err = %v", err)
		}
	})
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestRetryDelay(t *testing.T) {
	for _, tc := range []struct {
		retry      int
		retryAfter time.Duration
		random     float64
		want       time.Duration
	}{
		{1, 0, 0, 250 * time.Millisecond},
		{1, 0, 1, 500 * time.Millisecond},
		{2, 0, 1, time.Second},
		{1, time.Second, 0, time.Second},
		{1, time.Minute, 0, 2 * time.Second},
	} {
		if got := retryDelay(tc.retry, tc.retryAfter, tc.random); got != tc.want {
			t.Errorf("retryDelay(%d, %v, %v) = %v, want %v", tc.retry, tc.retryAfter, tc.random, got, tc.want)
		}
	}
	if parseRetryAfter("2") != 2*time.Second || parseRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT") != 0 {
		t.Errorf("parseRetryAfter")
	}
}

func TestConfigFromEnvironment(t *testing.T) {
	t.Setenv("LEMMA_API_KEY", " sk_env ")
	t.Setenv("LEMMA_PROJECT_ID", testProjectID)
	t.Setenv("LEMMA_BASE_URL", "")
	t.Setenv("LEMMA_RELEASE", "abc123\n")
	client, err := NewClient(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if client.apiKey != "sk_env" || client.projectID != testProjectID ||
		client.baseURL != "https://api.uselemma.ai" || client.release != "abc123" {
		t.Errorf("client = %+v", client)
	}

	t.Setenv("LEMMA_BASE_URL", "https://lemma.example.com//")
	t.Setenv("LEMMA_RELEASE", "two\nlines")
	client, err = NewClient(Config{APIKey: "sk_explicit"})
	if err != nil {
		t.Fatal(err)
	}
	if client.apiKey != "sk_explicit" || client.baseURL != "https://lemma.example.com" || client.release != "" {
		t.Errorf("client = %+v", client)
	}

	t.Setenv("LEMMA_PROJECT_ID", "")
	if _, err := NewClient(Config{}); err == nil || err.Error() != "lemma: missing LEMMA_PROJECT_ID" {
		t.Errorf("err = %v", err)
	}
	t.Setenv("LEMMA_API_KEY", "")
	if _, err := NewClient(Config{}); err == nil || err.Error() != "lemma: missing LEMMA_API_KEY" {
		t.Errorf("err = %v", err)
	}
}

func TestNilHandlesAreNoOps(t *testing.T) {
	var client *Client
	ctx, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	if trace != nil || TraceFromContext(ctx) != nil || SpanFromContext(ctx) != nil {
		t.Fatalf("a nil client must yield nil handles")
	}
	trace.SetInput("x")
	trace.SetOutput("x")
	trace.SetThreadID("x")
	trace.SetUserID("x")
	trace.Fail(errors.New("x"))
	span := trace.StartSpan(SpanOptions{Name: "x"})
	span.StartTool(SpanOptions{}).End(SpanEnd{})
	span.RecordGeneration(SpanOptions{}).End(SpanEnd{})
	trace.RecordTool(SpanOptions{})
	span.End(SpanEnd{})
	childCtx, child := StartGeneration(ctx, SpanOptions{Name: "x"})
	if child != nil || childCtx != ctx || ContextWithSpan(ctx, nil) != ctx {
		t.Errorf("starting without a trace must return the same context and a nil span")
	}
	if trace.ID() != "" || span.ID() != "" || trace.End(TraceEnd{}) != nil {
		t.Errorf("nil handles must report zero values")
	}
}

func TestDefaultsAndSetters(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	ctx, trace := client.StartTrace(context.Background(), TraceOptions{Output: "initial"})
	if TraceFromContext(ctx) != trace {
		t.Errorf("context must carry the trace")
	}
	trace.SetInput(map[string]any{"q": 1})
	trace.SetThreadID("thread-9")
	trace.SetUserID("user-9")
	span := trace.StartTool(SpanOptions{ToolName: "search_v2"})
	if SpanFromContext(ContextWithSpan(ctx, span)) != span {
		t.Errorf("context must carry the span")
	}
	span.End(SpanEnd{Input: "late input", Model: "from-response"})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}
	payload := fake.payload(t)
	if payload.Trace.Name != "trace" || payload.Trace.ThreadID != "thread-9" || payload.Trace.UserID != "user-9" || payload.Trace.ID != trace.ID() {
		t.Errorf("trace = %+v", payload.Trace)
	}
	equalJSON(t, payload.Trace.Input, `{"q":1}`)
	equalJSON(t, payload.Trace.Output, `"initial"`)
	got := payload.span(t, "tool")
	if got.ToolName != "search_v2" || got.Model != "from-response" || got.ID != span.ID() {
		t.Errorf("span = %+v", got)
	}
	equalJSON(t, got.Input, `"late input"`)
}

func TestVersionIsSemVer(t *testing.T) {
	// Lemma reads the User-Agent as exactly "<name>/<semver>", and the
	// release tag is packages/go/tracing/v<Version>.
	if !regexp.MustCompile(`^uselemma-tracing-go/\d+\.\d+\.\d+$`).MatchString(defaultUserAgent) {
		t.Errorf("User-Agent = %q", defaultUserAgent)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(newUUID()) {
		t.Errorf("newUUID = %q", newUUID())
	}
}
