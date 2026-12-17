package lemma

import (
	"fmt"
	"sort"
	"sync"
	"time"
)

const (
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
	// and [TraceEnd] replace it. Omitted on error.
	Output any
	// Status is the explicit status ("OK" or "ERROR"). Leave empty for unset;
	// a non-empty error always forces StatusError and omits output.
	Status Status
	// Metadata is arbitrary JSON attached to the trace.
	Metadata map[string]any
	// ThreadID groups the traces of one multi-turn conversation.
	ThreadID string
	// UserID identifies the end user.
	UserID string
	// Release overrides [Config.Release] for this trace.
	Release string
	// Environment overrides [Config.Environment] for this trace (for example
	// "production", "staging", or "dev").
	Environment string
	// Tags are flat filter tags (up to 32 trimmed single-line strings, each at
	// most 64 characters).
	Tags []string
	// StartedAt overrides the start time. Defaults to the StartTrace call.
	StartedAt time.Time
}

// TraceEnd carries what is known only when the execution finishes.
type TraceEnd struct {
	// Output is the final answer. Nil keeps the output already set. Omitted on
	// error.
	Output any
	// Error marks the trace failed, the same as [Trace.Fail].
	Error error
	// Status sets the explicit status ("OK" or "ERROR"). A non-empty error
	// always takes precedence and forces StatusError.
	Status Status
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

	mu          sync.Mutex
	input       rawJSON
	output      rawJSON
	status      Status
	metadata    rawJSON
	threadID    string
	userID      string
	release     string
	environment string
	tags        []string
	startedAt   time.Time
	failure     string
	spans       []*Span

	// delivery changes only through deliveryTransition. Once it leaves
	// unsent, the trace is sealed: body is the request every send uses.
	delivery deliveryState
	attempt  *sendAttempt
	body     []byte
}

func newTrace(c *Client, opts TraceOptions) *Trace {
	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = c.now()
	}
	return &Trace{
		client:      c,
		id:          firstNonEmpty(normalizeNonBlank(opts.ID), c.newID()),
		name:        firstNonEmpty(normalizeNonBlank(opts.Name), defaultTraceName),
		input:       snapshot(opts.Input),
		output:      snapshot(opts.Output),
		status:      normalizeStatus(opts.Status),
		metadata:    snapshotMapObject(opts.Metadata),
		threadID:    normalizeNonBlank(opts.ThreadID),
		userID:      normalizeNonBlank(opts.UserID),
		release:     firstNonEmpty(normalizeRelease(opts.Release), c.release),
		environment: firstNonEmpty(normalizeEnvironment(opts.Environment), c.environment),
		tags:        normalizeTags(opts.Tags),
		startedAt:   startedAt,
	}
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
	normalized := normalizeNonBlank(value)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.threadID = normalized
}

// SetUserID sets the end user the trace belongs to.
func (t *Trace) SetUserID(value string) {
	if t == nil {
		return
	}
	normalized := normalizeNonBlank(value)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.userID = normalized
}

// SetEnvironment sets the deployment environment for the trace.
func (t *Trace) SetEnvironment(value string) {
	if t == nil {
		return
	}
	normalized := normalizeEnvironment(value)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.environment = normalized
}

// SetTags replaces the filter tags attached to the trace.
func (t *Trace) SetTags(tags []string) {
	if t == nil {
		return
	}
	normalized := normalizeTags(tags)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.tags = normalized
}

// Fail marks the trace failed. The trace is still sent by [Trace.End], with
// status "ERROR", the error message, and no output. A nil error is ignored.
func (t *Trace) Fail(err error) {
	if t == nil || err == nil {
		return
	}
	message := failureMessage(err)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.failure = message
}

// StartSpan starts a span under the trace root. If opts.Type is a valid
// [SpanType], that type is used; otherwise it defaults to [SpanTypeSpan].
func (t *Trace) StartSpan(opts SpanOptions) *Span { return t.start(opts, resolveSpanType(opts.Type)) }

// StartGeneration starts a generation under the trace root: one LLM call.
func (t *Trace) StartGeneration(opts SpanOptions) *Span { return t.start(opts, SpanTypeGeneration) }

// StartTool starts a tool call under the trace root.
func (t *Trace) StartTool(opts SpanOptions) *Span { return t.start(opts, SpanTypeTool) }

// StartRetrieval starts a retrieval span under the trace root.
func (t *Trace) StartRetrieval(opts SpanOptions) *Span { return t.start(opts, SpanTypeRetrieval) }

// StartEmbedding starts an embedding span under the trace root.
func (t *Trace) StartEmbedding(opts SpanOptions) *Span { return t.start(opts, SpanTypeEmbedding) }

// StartReranker starts a reranker span under the trace root.
func (t *Trace) StartReranker(opts SpanOptions) *Span { return t.start(opts, SpanTypeReranker) }

// StartGuardrail starts a guardrail span under the trace root.
func (t *Trace) StartGuardrail(opts SpanOptions) *Span { return t.start(opts, SpanTypeGuardrail) }

// RecordSpan records a span whose work already happened. Prefer
// [Trace.StartSpan]: a live handle measures the real start and end. Pass
// StartedAt, EndedAt, or Duration so the span is not stamped at record time.
func (t *Trace) RecordSpan(opts SpanOptions) *Span { return t.record(opts, resolveSpanType(opts.Type)) }

// RecordGeneration records a generation whose call already happened. Prefer
// [Trace.StartGeneration]; see [Trace.RecordSpan] for timing.
func (t *Trace) RecordGeneration(opts SpanOptions) *Span { return t.record(opts, SpanTypeGeneration) }

// RecordTool records a tool call that already happened. Prefer
// [Trace.StartTool]; see [Trace.RecordSpan] for timing.
func (t *Trace) RecordTool(opts SpanOptions) *Span { return t.record(opts, SpanTypeTool) }

// ToolResult is the result of a background tool call that an earlier trace
// recorded with its arguments. It has no input field: the arguments are on
// that earlier tool span.
type ToolResult struct {
	// Name is the tool identifier, the same one the original call used.
	Name string
	// ToolCallID is the ID of the original call. Required.
	ToolCallID string
	// Output is what the tool returned. Omit it when Error is set.
	Output any
	// Error marks the result as a failure.
	Error error
	// ID identifies the span. Defaults to a random UUID.
	ID string
	// ParentID nests the span under another span of the same trace.
	ParentID string
	// Metadata is arbitrary JSON attached to the span.
	Metadata map[string]any
}

// RecordToolResult records the result of a background tool call that arrives
// after the trace that made the call has ended. Record the call itself with
// [Trace.RecordTool] or [Trace.StartTool] in the trace where the model
// requested it, with its arguments, and pass the same ToolCallID here.
//
// Use it only for such results. A tool that starts and finishes inside one
// trace is a single tool span with both input and output.
//
// A result with a blank ToolCallID, or with neither Output nor Error, is
// recorded as an ordinary tool span.
func (t *Trace) RecordToolResult(result ToolResult) *Span {
	if t == nil {
		return nil
	}
	startedAt, endedAt, measured := recordedTiming(SpanOptions{}, t.client.now())
	opts := SpanOptions{
		ID:         result.ID,
		ParentID:   result.ParentID,
		Name:       result.Name,
		ToolName:   result.Name,
		ToolCallID: result.ToolCallID,
		Output:     result.Output,
		Error:      result.Error,
		Metadata:   result.Metadata,
		StartedAt:  startedAt,
	}
	return t.addSpan(opts, SpanTypeTool, true, func(span *Span) { span.finish(endedAt, measured) })
}

// RecordRetrieval records a retrieval span whose work already happened.
func (t *Trace) RecordRetrieval(opts SpanOptions) *Span { return t.record(opts, SpanTypeRetrieval) }

// RecordEmbedding records an embedding span whose work already happened.
func (t *Trace) RecordEmbedding(opts SpanOptions) *Span { return t.record(opts, SpanTypeEmbedding) }

// RecordReranker records a reranker span whose work already happened.
func (t *Trace) RecordReranker(opts SpanOptions) *Span { return t.record(opts, SpanTypeReranker) }

// RecordGuardrail records a guardrail span whose work already happened.
func (t *Trace) RecordGuardrail(opts SpanOptions) *Span { return t.record(opts, SpanTypeGuardrail) }

func resolveSpanType(spanType SpanType) SpanType {
	if isValidSpanType(spanType) {
		return spanType
	}
	return SpanTypeSpan
}

// start opens a live span.
func (t *Trace) start(opts SpanOptions, spanType SpanType) *Span {
	if t == nil {
		return nil
	}
	if opts.StartedAt.IsZero() {
		opts.StartedAt = t.client.now()
	}
	return t.add(opts, spanType, nil)
}

// record adds a span that is already complete.
func (t *Trace) record(opts SpanOptions, spanType SpanType) *Span {
	if t == nil {
		return nil
	}
	startedAt, endedAt, measured := recordedTiming(opts, t.client.now())
	opts.StartedAt = startedAt
	return t.add(opts, spanType, func(span *Span) { span.finish(endedAt, measured) })
}

// add appends a span, sealing it first when seal is set. It returns nil once
// the trace has ended: the first End fixes the request every send uses, so a
// later child could never be delivered.
func (t *Trace) add(opts SpanOptions, spanType SpanType, seal func(*Span)) *Span {
	return t.addSpan(opts, spanType, false, seal)
}

// addSpan is add with the deferred-result marker, which only
// [Trace.RecordToolResult] sets.
func (t *Trace) addSpan(opts SpanOptions, spanType SpanType, deferredResult bool, seal func(*Span)) *Span {
	span := &Span{
		trace:     t,
		id:        firstNonEmpty(normalizeNonBlank(opts.ID), t.client.newID()),
		parentID:  normalizeNonBlank(opts.ParentID),
		name:      firstNonEmpty(normalizeNonBlank(opts.Name), string(spanType)),
		spanType:  spanType,
		startedAt: opts.StartedAt,
		data:      normalizeOptions(opts),
	}
	span.data.deferredResult = deferredResult
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.delivery != deliveryUnsent {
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
// (up to three sends within 10s). Use [Trace.EndAsync] when that wait must
// stay out of the request path. A rejection by Lemma is an [*IngestError]
// inside the returned error.
//
// A send that fails is also logged as a warning through [Config.Logger], at
// most once a minute, so a caller that ignores the returned error still sees
// that traces are being dropped.
//
// A delivered trace (or one dropped by [Config.BeforeSend]) is never sent
// again: a later End returns nil. After a failed send, a later End resends the
// same request, with the same span IDs, which Lemma deduplicates. Only the
// first End's arguments apply. An End that arrives while a send is in flight
// waits for it and returns its result. Children still open at the first End
// are closed as failed, and spans started after it are dropped.
func (t *Trace) End(end TraceEnd) (err error) {
	if t == nil {
		return nil
	}
	defer t.recoverEnd(&err)
	attempt, send := t.startEnd(end)
	if send != nil {
		send()
	}
	<-attempt.done
	return attempt.err
}

// EndAsync finishes the trace as [Trace.End] does, but sends it in the
// background and returns without waiting for delivery. The trace is closed
// and its request is built before EndAsync returns, so later changes to the
// output, and spans started afterwards, are not part of it.
//
// There is no error to return: a send that fails is logged as a warning
// through [Config.Logger]. Call [Client.Flush] before the process exits to
// wait for the sends still in flight; a process that exits first loses them.
//
// EndAsync follows End's rules for repeated calls: a delivered trace is not
// sent again, a failed one is resent, and a call that arrives while a send is
// in flight does nothing.
func (t *Trace) EndAsync(end TraceEnd) {
	if t == nil {
		return
	}
	var err error
	defer t.recoverEnd(&err)
	if _, send := t.startEnd(end); send != nil {
		go send()
	}
}

// recoverEnd keeps the promise that ending a trace never panics. Only a
// broken invariant in this package's delivery state can panic there; it is
// reported as a dropped trace and stored in err.
func (t *Trace) recoverEnd(err *error) {
	if recovered := recover(); recovered != nil {
		*err = fmt.Errorf("lemma: dropped trace %s: %v", t.id, recovered)
		t.client.reportDroppedTrace(*err)
	}
}

// startEnd applies one End up to the send: it closes the trace and, on the
// first End, builds the request. It runs the caller's code but no I/O.
//
// attempt is the send whose result this End shares. send is nil when there is
// nothing left to send: another End's attempt is in flight or finished, or
// this one ended without a request. Otherwise this End owns the attempt and
// send delivers it. Only the owner reports a failure, so Ends that share the
// result don't count one drop again. send is already counted in the client's
// pending sends, so a [Client.Flush] that follows waits for it.
func (t *Trace) startEnd(end TraceEnd) (attempt *sendAttempt, send func()) {
	attempt, action, body := t.beginEnd()
	if action == actionAwait {
		return attempt, nil
	}
	if action == actionSeal {
		sealed, dropped, err := t.build(end)
		if err != nil {
			t.finishAttempt(attempt, eventUnbuildable, err)
			t.client.reportDroppedTrace(err)
			return attempt, nil
		}
		if dropped {
			t.finishAttempt(attempt, eventSent, nil)
			return attempt, nil
		}
		body = sealed
	}
	done := t.client.sends.begin()
	return attempt, func() {
		defer done()
		if err := t.send(attempt, body); err != nil {
			t.client.reportDroppedTrace(err)
		}
	}
}

// build seals the trace with the first End's values and returns its request.
// Only the End that claimed the seal runs the caller's code (MarshalJSON,
// Error, BeforeSend) and reads the clock, and it does so outside the lock, as
// everywhere else in this package. A panic becomes the error, so the attempt
// ends as unbuildable.
func (t *Trace) build(end TraceEnd) (body []byte, dropped bool, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			body, dropped, err = nil, false, fmt.Errorf("lemma: dropped trace %s: %v", t.id, recovered)
		}
	}()
	endedAt := end.EndedAt
	if endedAt.IsZero() {
		endedAt = t.client.now()
	}
	return t.seal(snapshot(end.Output), failureMessage(end.Error), normalizeStatus(end.Status), endedAt)
}

// send delivers one attempt's request and records how it ended. It never
// panics, so it is safe on a goroutine of its own.
func (t *Trace) send(attempt *sendAttempt, body []byte) (err error) {
	defer func() {
		// Only an internal invariant violation can panic here.
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("lemma: dropped trace %s: %v", t.id, recovered)
		}
	}()
	err = t.deliverRecovered(body)
	event := eventSent
	if err != nil {
		event = eventFailed
	}
	t.finishAttempt(attempt, event, err)
	return err
}

// beginEnd applies an End to the delivery state. Leaving unsent closes the
// trace to new children at once, even before the seal runs. For a seal or a
// resend it starts a new attempt; a resend gets the stored request.
func (t *Trace) beginEnd() (*sendAttempt, endAction, []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	step := deliveryTransition(t.delivery, eventEnd)
	t.delivery = step.next
	if step.action == actionSeal || step.action == actionResend {
		t.attempt = &sendAttempt{done: make(chan struct{})}
	}
	return t.attempt, step.action, t.body
}

// seal applies the first End's values, closes children still open, shapes the
// payload outside t.mu (dedup, BeforeSend, payload cap, optional gzip), and
// stores the request every send of this trace uses.
func (t *Trace) seal(output rawJSON, failure string, status Status, endedAt time.Time) ([]byte, bool, error) {
	t.mu.Lock()
	body, err := t.sealLocked(output, failure, status, endedAt)
	t.mu.Unlock()
	if err != nil {
		return nil, false, err
	}

	body, dropped, err := t.client.shapeAndEncode(t.id, body)
	if err != nil {
		return nil, false, err
	}
	if dropped {
		return nil, true, nil
	}

	t.mu.Lock()
	t.body = body
	t.mu.Unlock()
	return body, false, nil
}

// finishAttempt records how a send ended and releases its waiters.
func (t *Trace) finishAttempt(attempt *sendAttempt, event deliveryEvent, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	defer close(attempt.done)
	attempt.err = err
	t.delivery = deliveryTransition(t.delivery, event).next
}

// deliverRecovered sends the request, turning a panic in the caller's
// transport into an error.
func (t *Trace) deliverRecovered(body []byte) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("lemma: dropped trace %s: panic while sending: %v", t.id, recovered)
		}
	}()
	return t.client.deliver(t.id, body)
}

// sealLocked applies the first End (the output, the failure, the status, and
// the end time), closes children still open, and marshals the canonical
// payload. It runs none of the caller's code. The caller holds t.mu.
func (t *Trace) sealLocked(output rawJSON, failure string, status Status, endedAt time.Time) (body []byte, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			body, err = nil, fmt.Errorf("lemma: dropped trace %s before sending: panic: %v", t.id, recovered)
		}
	}()
	if output != nil {
		t.output = output
	}
	if status != "" {
		t.status = status
	}
	if failure != "" {
		t.failure = failure
	}
	for _, span := range t.spans {
		if !span.ended {
			span.data.failure = openSpanError
			span.finish(endedAt, true)
		}
	}

	spans := make([]*Span, len(t.spans))
	copy(spans, t.spans)

	byID := make(map[string]*Span, len(spans))
	for _, span := range spans {
		if span.id != "" {
			if _, exists := byID[span.id]; !exists {
				byID[span.id] = span
			}
		}
	}

	// Normalize parent links first: strip dangling, self-referential, and
	// cyclic parent_id references deterministically and emit a valid
	// parent-before-child forest before propagating temporal containment.
	spans = normalizeSpanTree(spans)

	// Enforce parent-child temporal containment: extend ancestor windows when a
	// descendant starts earlier or ends later, recomputing duration_ms and TTFT.
	// Because spans is already in parent-before-child order, walking backwards
	// propagates descendant bounds all the way to each root in a single pass.
	for i := len(spans) - 1; i >= 0; i-- {
		span := spans[i]
		if span.parentID == "" {
			continue
		}
		parent := byID[span.parentID]
		if parent == nil {
			continue
		}
		changed := false
		if span.startedAt.Before(parent.startedAt) {
			parent.startedAt = span.startedAt
			changed = true
		}
		if span.endedAt.After(parent.endedAt) {
			parent.endedAt = span.endedAt
			changed = true
		}
		if changed {
			parent.measured = true
			parent.syncWireTimingLocked()
		}
	}

	// Extend trace root bounds so every span fits within [started_at, ended_at].
	rootStartedAt := t.startedAt
	rootEndedAt := laterOf(t.startedAt, endedAt)
	for _, span := range spans {
		if span.startedAt.Before(rootStartedAt) {
			rootStartedAt = span.startedAt
		}
		if span.endedAt.After(rootEndedAt) {
			rootEndedAt = span.endedAt
		}
	}

	// Spans go out in start order with parents guaranteed before children even
	// when timestamps match. Because spans is already parent-before-child and
	// temporal containment ensures parent.startedAt <= child.startedAt, a
	// stable sort by startedAt preserves parent-before-child order as well as
	// call order for siblings with matching timestamps.
	sort.SliceStable(spans, func(i, j int) bool {
		return spans[i].startedAt.Before(spans[j].startedAt)
	})

	resolvedStatus := t.status
	resolvedOutput := t.output
	if t.failure != "" {
		resolvedStatus = StatusError
	}
	if resolvedStatus == StatusError {
		// Error precedence: omit output when status is ERROR or error is set.
		resolvedOutput = nil
	}

	payload := wirePayload{
		SchemaVersion: SchemaVersion,
		ProjectID:     t.client.projectID,
		Trace: wireTrace{
			ID:          t.id,
			Name:        t.name,
			Input:       t.input,
			Output:      resolvedOutput,
			Status:      string(resolvedStatus),
			Error:       t.failure,
			ThreadID:    t.threadID,
			UserID:      t.userID,
			Release:     t.release,
			Environment: t.environment,
			Tags:        t.tags,
			StartedAt:   formatTime(rootStartedAt),
			EndedAt:     formatTime(rootEndedAt),
			DurationMs:  elapsedMs(rootStartedAt, rootEndedAt),
			Metadata:    t.metadata,
			Spans:       make([]*wireSpan, 0, len(spans)),
		},
	}
	for _, span := range spans {
		payload.Trace.Spans = append(payload.Trace.Spans, span.wire)
	}
	if body, err = marshalJSON(payload); err != nil {
		return nil, fmt.Errorf("lemma: dropped trace %s before sending: %w", t.id, err)
	}
	return body, nil
}
