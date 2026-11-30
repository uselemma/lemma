package lemma

import (
	"fmt"
	"sort"
	"sync"
	"time"
)

const (
	typeSpan       = "span"
	typeGeneration = "generation"
	typeTool       = "tool"

	defaultTraceName = "trace"

	// openSpanError is recorded on a child that was never ended when its
	// trace was sent.
	openSpanError = "span was still open when the trace ended"
)

// TraceOptions describes one agent execution.
type TraceOptions struct {
	// ID identifies the execution. Defaults to a random UUID. Use a new ID
	// for every turn; group turns with ThreadID.
	ID string
	// Name is the agent or workflow name Lemma groups by. Defaults to "trace".
	Name string
	// Input is the current user turn or the execution's entry point.
	Input any
	// Output is the final answer, when it is known up front. [Trace.SetOutput]
	// and [TraceEnd] replace it.
	Output any
	// Metadata is arbitrary JSON attached to the trace.
	Metadata map[string]any
	// ThreadID groups the traces of one multi-turn conversation.
	ThreadID string
	// UserID identifies the end user.
	UserID string
	// StartedAt overrides the start time. Defaults to the StartTrace call.
	StartedAt time.Time
}

// TraceEnd carries what is known only when the execution finishes.
type TraceEnd struct {
	// Output is the final answer. Nil keeps the output already set.
	Output any
	// Error marks the trace failed, the same as [Trace.Fail].
	Error error
	// EndedAt overrides the end time. Defaults to the End call.
	EndedAt time.Time
}

// Trace is the live handle for one agent execution. Create it with
// [Client.StartTrace] and send it with [Trace.End]. All methods are safe for
// concurrent use, and all are no-ops on a nil *Trace.
type Trace struct {
	client *Client
	id     string
	name   string

	mu        sync.Mutex
	input     rawJSON
	output    rawJSON
	metadata  rawJSON
	threadID  string
	userID    string
	startedAt time.Time
	failure   string
	spans     []*Span
	ended     bool

	sendOnce sync.Once
	sendErr  error
}

func newTrace(c *Client, opts TraceOptions) *Trace {
	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = c.now()
	}
	trace := &Trace{
		client:    c,
		id:        firstNonEmpty(opts.ID, c.newID()),
		name:      firstNonEmpty(opts.Name, defaultTraceName),
		input:     snapshot(opts.Input),
		output:    snapshot(opts.Output),
		threadID:  opts.ThreadID,
		userID:    opts.UserID,
		startedAt: startedAt,
	}
	if len(opts.Metadata) > 0 {
		trace.metadata = snapshot(opts.Metadata)
	}
	return trace
}

// ID returns the trace ID, or "" for a nil trace.
func (t *Trace) ID() string {
	if t == nil {
		return ""
	}
	return t.id
}

// SetInput replaces the trace input.
func (t *Trace) SetInput(value any) {
	if t == nil {
		return
	}
	raw := snapshot(value)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.input = raw
}

// SetOutput replaces the trace output.
func (t *Trace) SetOutput(value any) {
	if t == nil {
		return
	}
	raw := snapshot(value)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.output = raw
}

// SetThreadID sets the conversation the trace belongs to.
func (t *Trace) SetThreadID(value string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.threadID = value
}

// SetUserID sets the end user the trace belongs to.
func (t *Trace) SetUserID(value string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.userID = value
}

// Fail marks the trace failed. The trace is still sent by [Trace.End], with
// status "ERROR" and the error message. A nil error is ignored.
func (t *Trace) Fail(err error) {
	if t == nil || err == nil {
		return
	}
	message := failureMessage(err)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.failure = message
}

// StartSpan starts a plain span under the trace root: retrieval, ranking,
// planning, or other app logic.
func (t *Trace) StartSpan(opts SpanOptions) *Span { return t.start(opts, typeSpan) }

// StartGeneration starts a generation under the trace root: one LLM call.
func (t *Trace) StartGeneration(opts SpanOptions) *Span { return t.start(opts, typeGeneration) }

// StartTool starts a tool call under the trace root.
func (t *Trace) StartTool(opts SpanOptions) *Span { return t.start(opts, typeTool) }

// RecordSpan records a plain span whose work already happened. Prefer
// [Trace.StartSpan]: a live handle measures the real start and end. Pass
// StartedAt, EndedAt, or Duration so the span is not stamped at record time.
func (t *Trace) RecordSpan(opts SpanOptions) *Span { return t.record(opts, typeSpan) }

// RecordGeneration records a generation whose call already happened. Prefer
// [Trace.StartGeneration]; see [Trace.RecordSpan] for timing.
func (t *Trace) RecordGeneration(opts SpanOptions) *Span { return t.record(opts, typeGeneration) }

// RecordTool records a tool call that already happened. Prefer
// [Trace.StartTool]; see [Trace.RecordSpan] for timing.
func (t *Trace) RecordTool(opts SpanOptions) *Span { return t.record(opts, typeTool) }

// start opens a live span.
func (t *Trace) start(opts SpanOptions, spanType string) *Span {
	if t == nil {
		return nil
	}
	if opts.StartedAt.IsZero() {
		opts.StartedAt = t.client.now()
	}
	return t.add(opts, spanType, nil)
}

// record adds a span that is already complete.
func (t *Trace) record(opts SpanOptions, spanType string) *Span {
	if t == nil {
		return nil
	}
	startedAt, endedAt, measured := recordedTiming(opts, t.client.now())
	opts.StartedAt = startedAt
	return t.add(opts, spanType, func(span *Span) { span.finish(endedAt, measured) })
}

// add appends a span, sealing it first when seal is set. It returns nil once
// the trace has ended: a trace is sent once, so a later child could never be
// delivered.
func (t *Trace) add(opts SpanOptions, spanType string, seal func(*Span)) *Span {
	span := &Span{
		trace:     t,
		id:        firstNonEmpty(opts.ID, t.client.newID()),
		parentID:  opts.ParentID,
		name:      firstNonEmpty(opts.Name, spanType),
		spanType:  spanType,
		startedAt: opts.StartedAt,
		data:      normalizeOptions(opts),
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.ended {
		return nil
	}
	if seal != nil {
		seal(span)
	}
	t.spans = append(t.spans, span)
	return span
}

// recordedTiming resolves the timing of an after-the-fact span. The duration
// is reported only when the caller supplied enough to know it; otherwise
// ingest infers it from the parent.
func recordedTiming(opts SpanOptions, now time.Time) (startedAt, endedAt time.Time, measured bool) {
	startedAt, endedAt = opts.StartedAt, opts.EndedAt
	switch {
	case !startedAt.IsZero() && !endedAt.IsZero():
		return startedAt, endedAt, true
	case !startedAt.IsZero() && opts.Duration > 0:
		return startedAt, startedAt.Add(opts.Duration), true
	case !startedAt.IsZero():
		return startedAt, now, true
	case !endedAt.IsZero() && opts.Duration > 0:
		return endedAt.Add(-opts.Duration), endedAt, true
	case !endedAt.IsZero():
		return endedAt, endedAt, false
	case opts.Duration > 0:
		return now.Add(-opts.Duration), now, true
	}
	return now, now, false
}

// End finishes the trace and sends it to Lemma in one request. It returns the
// delivery error, which the caller may ignore: a failed send never panics and
// never changes the caller's result.
//
// End blocks until the trace is delivered or the delivery budget runs out
// (three sends of at most 10s each). Call it after the response is written,
// or in a goroutine, when that wait must stay out of the request path.
//
// The trace is sent exactly once. A second End sends nothing and returns the
// first call's result. Children still open are closed as failed, and spans
// started after End are dropped.
func (t *Trace) End(end TraceEnd) error {
	if t == nil {
		return nil
	}
	t.sendOnce.Do(func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				t.sendErr = fmt.Errorf("lemma: dropped trace %s: panic while sending: %v", t.id, recovered)
			}
		}()
		t.sendErr = t.send(end)
	})
	return t.sendErr
}

func (t *Trace) send(end TraceEnd) error {
	output := snapshot(end.Output)
	endedAt := end.EndedAt
	if endedAt.IsZero() {
		endedAt = t.client.now()
	}

	t.mu.Lock()
	if output != nil {
		t.output = output
	}
	if end.Error != nil {
		t.failure = failureMessage(end.Error)
	}
	t.ended = true
	for _, span := range t.spans {
		if !span.ended {
			span.data.failure = openSpanError
			span.finish(endedAt, true)
		}
	}
	// Spans go out in start order whatever order they were recorded in.
	// The sort is stable, so spans that started together keep call order.
	spans := make([]*Span, len(t.spans))
	copy(spans, t.spans)
	sort.SliceStable(spans, func(i, j int) bool {
		return spans[i].startedAt.Before(spans[j].startedAt)
	})
	payload := wirePayload{
		ProjectID: t.client.projectID,
		Trace: wireTrace{
			ID:         t.id,
			Name:       t.name,
			Input:      t.input,
			Output:     t.output,
			Metadata:   t.metadata,
			ThreadID:   t.threadID,
			UserID:     t.userID,
			Release:    t.client.release,
			StartedAt:  formatTime(t.startedAt),
			EndedAt:    formatTime(laterOf(t.startedAt, endedAt)),
			DurationMs: elapsedMs(t.startedAt, endedAt),
			Error:      t.failure,
			Spans:      make([]*wireSpan, 0, len(spans)),
		},
	}
	if t.failure != "" {
		payload.Trace.Status = statusError
	}
	for _, span := range spans {
		payload.Trace.Spans = append(payload.Trace.Spans, span.wire)
	}
	t.mu.Unlock()

	body, err := marshalJSON(payload)
	if err != nil {
		return fmt.Errorf("lemma: dropped trace %s before sending: %w", t.id, err)
	}
	return t.client.deliver(t.id, body)
}

// SpanOptions describes a child of a trace: a plain span, a generation, or a
// tool call. The Start and Record method chosen sets the type.
type SpanOptions struct {
	// ID identifies the span. Defaults to a random UUID.
	ID string
	// ParentID nests the span under another span of the same trace. Starting
	// from a *Span or from a context that carries a span sets it for you.
	ParentID string
	// Name is the operation name: the tool identifier for a tool call.
	// Defaults to the span type.
	Name string
	// Input is the operation's arguments. For a generation it is the full
	// ordered message list sent to the model.
	Input any
	// Output is the operation's result. Usually passed to [Span.End].
	Output any
	// Error marks the span failed. Usually passed to [Span.End].
	Error error
	// Metadata is arbitrary JSON attached to the span.
	Metadata map[string]any
	// Attributes are raw attribute keys for fields without a native option.
	Attributes map[string]any

	// StartedAt overrides the start time. A live handle defaults to the Start
	// call. A Record helper uses it with EndedAt or Duration.
	StartedAt time.Time
	// EndedAt is the end time of a recorded span. Start methods ignore it.
	EndedAt time.Time
	// Duration is how long a recorded span took. Start methods ignore it.
	Duration time.Duration

	// Model is the model a generation called.
	Model string
	// Usage is the token usage the provider returned. Leave it nil when the
	// provider returned none.
	Usage *Usage
	// LLMProvider names the model provider, such as "openai".
	LLMProvider string
	// LLMSystem names the model system when it differs from the provider.
	LLMSystem string
	// LLMModelName overrides the model name written to attributes.
	LLMModelName string
	// LLMInputMessages is the slice of messages sent to the model. A
	// generation defaults it to Input when Input is a JSON array, and
	// defaults Input to it when Input is nil.
	LLMInputMessages any
	// LLMOutputMessages is the slice of messages the model returned.
	LLMOutputMessages any
	// LLMInvocationParameters are the request parameters, such as temperature.
	LLMInvocationParameters any
	// LLMTools are the tool definitions offered to the model.
	LLMTools any
	// LLMPromptTemplate, LLMPromptTemplateVariables, and
	// LLMPromptTemplateVersion describe the prompt template.
	LLMPromptTemplate          string
	LLMPromptTemplateVariables any
	LLMPromptTemplateVersion   string

	// ToolName overrides the tool identifier; the span Name is used otherwise.
	ToolName string
	// ToolDescription and ToolParameters describe the tool's schema.
	ToolDescription string
	ToolParameters  any

	// InputMimeType and OutputMimeType describe Input and Output.
	InputMimeType  string
	OutputMimeType string
}

// SpanEnd carries what is known only when the work finishes. A field left at
// its zero value keeps what the Start call set.
type SpanEnd struct {
	// Output is the operation's result.
	Output any
	// Error marks the span failed. Pass it instead of inventing an output.
	Error error
	// Input sets the input when it was not known at start.
	Input any
	// Model is the model that answered, used when the Start call set none.
	Model string
	// Usage is the token usage the provider returned.
	Usage *Usage
	// LLMInputMessages and LLMOutputMessages are the messages sent to and
	// returned by the model.
	LLMInputMessages  any
	LLMOutputMessages any
	// Metadata replaces the span metadata.
	Metadata map[string]any
	// Attributes are merged over the span's raw attributes.
	Attributes map[string]any
	// EndedAt overrides the end time. Defaults to the End call.
	EndedAt time.Time
}

// Span is the live handle for one child of a trace. All methods are safe for
// concurrent use, and all are no-ops on a nil *Span.
type Span struct {
	trace     *Trace
	id        string
	parentID  string
	name      string
	spanType  string
	startedAt time.Time

	// Guarded by trace.mu.
	data  spanData
	ended bool
	wire  *wireSpan
}

// ID returns the span ID, or "" for a nil span.
func (s *Span) ID() string {
	if s == nil {
		return ""
	}
	return s.id
}

// End records the end time and the result. Ending a span twice is a no-op:
// the first call wins.
func (s *Span) End(end SpanEnd) {
	if s == nil {
		return
	}
	endedAt := end.EndedAt
	if endedAt.IsZero() {
		endedAt = s.trace.client.now()
	}
	overlay := normalizeOptions(SpanOptions{
		Output:            end.Output,
		Error:             end.Error,
		Input:             end.Input,
		Model:             end.Model,
		Usage:             end.Usage,
		LLMInputMessages:  end.LLMInputMessages,
		LLMOutputMessages: end.LLMOutputMessages,
		Metadata:          end.Metadata,
		Attributes:        end.Attributes,
	})
	s.trace.mu.Lock()
	defer s.trace.mu.Unlock()
	if s.ended {
		return
	}
	s.data.merge(overlay)
	s.finish(endedAt, true)
}

// finish seals the span. The caller holds trace.mu.
func (s *Span) finish(endedAt time.Time, measured bool) {
	s.ended = true
	s.wire = s.data.wire(s, endedAt, measured)
}

// StartSpan starts a plain span nested under s.
func (s *Span) StartSpan(opts SpanOptions) *Span { return s.child(opts, typeSpan, false) }

// StartGeneration starts a generation nested under s.
func (s *Span) StartGeneration(opts SpanOptions) *Span { return s.child(opts, typeGeneration, false) }

// StartTool starts a tool call nested under s.
func (s *Span) StartTool(opts SpanOptions) *Span { return s.child(opts, typeTool, false) }

// RecordSpan records a completed plain span nested under s. See
// [Trace.RecordSpan].
func (s *Span) RecordSpan(opts SpanOptions) *Span { return s.child(opts, typeSpan, true) }

// RecordGeneration records a completed generation nested under s. See
// [Trace.RecordSpan].
func (s *Span) RecordGeneration(opts SpanOptions) *Span { return s.child(opts, typeGeneration, true) }

// RecordTool records a completed tool call nested under s. See
// [Trace.RecordSpan].
func (s *Span) RecordTool(opts SpanOptions) *Span { return s.child(opts, typeTool, true) }

func (s *Span) child(opts SpanOptions, spanType string, completed bool) *Span {
	if s == nil {
		return nil
	}
	if opts.ParentID == "" {
		opts.ParentID = s.id
	}
	if completed {
		return s.trace.record(opts, spanType)
	}
	return s.trace.start(opts, spanType)
}
