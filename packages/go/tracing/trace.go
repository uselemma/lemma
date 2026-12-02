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
// (up to three sends within 10s). Call it after the response is written, or
// in a goroutine, when that wait must stay out of the request path. A
// rejection by Lemma is an [*IngestError] inside the returned error.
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
