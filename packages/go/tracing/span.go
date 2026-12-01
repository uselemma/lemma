package lemma

import "time"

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
	s.trace.mu.Lock()
	if s.ended {
		s.trace.mu.Unlock()
		return
	}
	data := s.data
	s.trace.mu.Unlock()

	// Serialize outside the lock: a large output must not stall other spans.
	data.mergeEnd(end)

	s.trace.mu.Lock()
	defer s.trace.mu.Unlock()
	if s.ended {
		// Another End, or the trace's End, finished the span meanwhile.
		return
	}
	s.data = data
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
