package lemma

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestErroredToolKeepsInputAndTiming(t *testing.T) {
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: "hi"})
	tool := trace.StartTool(SpanOptions{Name: "lookup_order", ToolCallID: "call_1", Input: map[string]any{"order_id": "1843"}})
	clock.advance(40 * time.Millisecond)
	tool.End(SpanEnd{Error: errors.New("order service timed out")})
	if err := trace.End(TraceEnd{Output: "Sorry, try again."}); err != nil {
		t.Fatal(err)
	}

	payload := fake.payload(t)
	span := payload.span(t, "lookup_order")
	if span.Status != "ERROR" || span.Error != "order service timed out" || span.ToolCallID != "call_1" {
		t.Errorf("status = %q, error = %q, tool_call_id = %q", span.Status, span.Error, span.ToolCallID)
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
		Name:             "answer",
		Model:            "gpt-4o",
		Provider:         "openai",
		Output:           "done",
		LLMInputMessages: []LLMMessage{{Role: RoleUser, Content: "hi"}},
		StartedAt:        start.Add(600 * time.Millisecond),
		EndedAt:          start.Add(900 * time.Millisecond),
		Usage:            &Usage{InputTokens: Tokens(7), OutputTokens: Tokens(2)},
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

	validator := loadTraceContractValidator(t)
	validator.assertValidBehavioralPayload(t, fake.sent()[0].body)

	payload := fake.payload(t)
	equalStrings(t, payload.names(), []string{"lookup", "answer", "parse", "ending", "untimed"})

	type timing struct {
		start, end string
		ms         int64
	}
	for name, want := range map[string]timing{
		// Child "parse" ends at 1.000Z, extending parent "lookup" to contain it.
		"lookup": {"2026-07-13T20:00:00.200Z", "2026-07-13T20:00:01.000Z", 800},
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
	// Canonical top-level llm_input_messages without pre-flattening into attributes.
	equalJSON(t, answer.LLMInputMessages, `[{"role":"user","content":"hi"}]`)
	equalJSON(t, answer.Usage, `{"input_tokens":7,"output_tokens":2}`)
	if _, leaked := answer.Attributes["llm.input_messages.0.message.role"]; leaked {
		t.Errorf("answer must not pre-flatten llm_input_messages into attributes: %v", answer.Attributes)
	}
	// Without timing the duration is unknown, so it is omitted, not invented.
	if untimed := payload.span(t, "untimed"); untimed.DurationMs != nil || untimed.StartedAt != "2026-07-13T20:00:01.000Z" {
		t.Errorf("untimed = %s (%v)", untimed.StartedAt, untimed.DurationMs)
	}
}

func TestPayloadKeepsEverythingButTheTailOfLongStrings(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	large := strings.Repeat("<prompt & context> ", 200_000) // 3.8 MB
	history := []LLMMessage{{Role: RoleUser, Content: large}}
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: large})
	generation := trace.StartGeneration(SpanOptions{
		Name:             "answer",
		Model:            "gpt-4o",
		LLMInputMessages: history,
	})
	// Mutating after the call must not change what the span captured.
	history[0].Content = "mutated"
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
	// Every long string is cut to the cap the same way, the rest kept.
	capped := fmt.Sprintf("%s…[truncated %d chars]", large[:traceStringMaxLength], len(large)-traceStringMaxLength)
	if payload.Trace.Input != capped {
		t.Errorf("trace input: %d bytes, want the capped %d", len(fmt.Sprint(payload.Trace.Input)), len(capped))
	}
	if got := span.LLMInputMessages[0]["content"]; got != capped {
		t.Errorf("generation message was not capped, or captured the later mutation")
	}
	// A value JSON cannot represent is named, and the rest of the trace ships.
	if got, _ := span.Output.(string); got != "[unserializable: float64]" {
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

func TestConfigFromEnvironment(t *testing.T) {
	t.Setenv("LEMMA_API_KEY", " sk_env ")
	t.Setenv("LEMMA_PROJECT_ID", testProjectID)
	t.Setenv("LEMMA_BASE_URL", "")
	t.Setenv("LEMMA_RELEASE", "abc123\n")
	t.Setenv("LEMMA_ENVIRONMENT", " production ")
	client, err := NewClient(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if client.apiKey != "sk_env" || client.projectID != testProjectID ||
		client.baseURL != "https://api.uselemma.ai" || client.release != "abc123" ||
		client.environment != "production" {
		t.Errorf("client = %+v", client)
	}

	t.Setenv("LEMMA_BASE_URL", "https://lemma.example.com//")
	t.Setenv("LEMMA_RELEASE", "two\nlines")
	t.Setenv("LEMMA_ENVIRONMENT", strings.Repeat("e", 65))
	client, err = NewClient(Config{APIKey: "sk_explicit"})
	if err != nil {
		t.Fatal(err)
	}
	if client.apiKey != "sk_explicit" || client.baseURL != "https://lemma.example.com" ||
		client.release != "" || client.environment != "" {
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
	trace.SetEnvironment("prod")
	trace.SetTags([]string{"a"})
	trace.Fail(errors.New("x"))
	trace.EndAsync(TraceEnd{})
	if err := client.Flush(context.Background()); err != nil {
		t.Errorf("Flush on a nil client = %v, want nil", err)
	}
	span := trace.StartSpan(SpanOptions{Name: "x"})
	span.StartTool(SpanOptions{}).End(SpanEnd{})
	span.StartRetrieval(SpanOptions{}).End(SpanEnd{})
	span.StartEmbedding(SpanOptions{}).End(SpanEnd{})
	span.StartReranker(SpanOptions{}).End(SpanEnd{})
	span.StartGuardrail(SpanOptions{}).End(SpanEnd{})
	span.RecordGeneration(SpanOptions{}).End(SpanEnd{})
	trace.RecordTool(SpanOptions{})
	trace.RecordRetrieval(SpanOptions{})
	trace.RecordEmbedding(SpanOptions{})
	trace.RecordReranker(SpanOptions{})
	trace.RecordGuardrail(SpanOptions{})
	span.End(SpanEnd{})
	childCtx, child := StartGeneration(ctx, SpanOptions{Name: "x"})
	if child != nil || childCtx != ctx || ContextWithSpan(ctx, nil) != ctx {
		t.Errorf("starting without a trace must return the same context and a nil span")
	}
	if _, s := StartRetrieval(ctx, SpanOptions{}); s != nil {
		t.Errorf("StartRetrieval without trace must return nil")
	}
	if _, s := StartEmbedding(ctx, SpanOptions{}); s != nil {
		t.Errorf("StartEmbedding without trace must return nil")
	}
	if _, s := StartReranker(ctx, SpanOptions{}); s != nil {
		t.Errorf("StartReranker without trace must return nil")
	}
	if _, s := StartGuardrail(ctx, SpanOptions{}); s != nil {
		t.Errorf("StartGuardrail without trace must return nil")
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
	trace.SetEnvironment("staging")
	trace.SetTags([]string{"alpha", "beta"})
	span := trace.StartTool(SpanOptions{ToolName: "search_v2"})
	if SpanFromContext(ContextWithSpan(ctx, span)) != span {
		t.Errorf("context must carry the span")
	}
	// Passing Model on a tool span must be ignored so the wire stays schema-valid.
	span.End(SpanEnd{Input: "late input", Model: "ignored-on-tool"})
	gen := trace.StartGeneration(SpanOptions{Name: "late-model"})
	gen.End(SpanEnd{Model: "from-response", Provider: "openai"})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}

	validator := loadTraceContractValidator(t)
	validator.assertValidPayload(t, fake.sent()[0].body)

	payload := fake.payload(t)
	if payload.Trace.Name != "trace" || payload.Trace.ThreadID != "thread-9" || payload.Trace.UserID != "user-9" ||
		payload.Trace.Environment != "staging" || payload.Trace.ID != trace.ID() {
		t.Errorf("trace = %+v", payload.Trace)
	}
	equalStrings(t, payload.Trace.Tags, []string{"alpha", "beta"})
	equalJSON(t, payload.Trace.Input, `{"q":1}`)
	equalJSON(t, payload.Trace.Output, `"initial"`)
	got := payload.span(t, "tool")
	if got.ToolName != "search_v2" || got.Model != "" || got.ID != span.ID() {
		t.Errorf("span = %+v", got)
	}
	equalJSON(t, got.Input, `"late input"`)
	gotGen := payload.span(t, "late-model")
	if gotGen.Model != "from-response" || gotGen.Provider != "openai" {
		t.Errorf("gen = %+v", gotGen)
	}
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
