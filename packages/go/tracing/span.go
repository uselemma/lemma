package lemma

import "time"

// SpanOptions describes a child of a trace. The Start or Record method chosen
// sets the span type; [Trace.StartSpan], [Span.StartSpan], [StartSpan],
// [Trace.RecordSpan], and [Span.RecordSpan] honor Type when it is a valid
// [SpanType] and default to [SpanTypeSpan].
type SpanOptions struct {
	// ID identifies the span. Defaults to a random UUID.
	ID string
	// ParentID nests the span under another span of the same trace. Starting
	// from a *Span or from a context that carries a span sets it for you.
	ParentID string
	// Name is the operation name: the tool identifier for a tool call.
	// Defaults to the span type.
	Name string
	// Type selects one of the 7 closed span kinds when calling StartSpan or
	// RecordSpan. Typed helpers (StartGeneration, StartTool, etc.) override it.
	Type SpanType
	// Input is the operation's arguments. Optional on generation spans when
	// LLMInputMessages is supplied.
	Input any
	// Output is the operation's result. Usually passed to [Span.End]. Omitted
	// on error.
	Output any
	// Status is the explicit status ("OK" or "ERROR"). Leave empty for unset;
	// a non-empty error always forces StatusError and omits output.
	Status Status
	// Error marks the span failed. Usually passed to [Span.End].
	Error error
	// Metadata is arbitrary JSON attached to the span.
	Metadata map[string]any
	// Attributes are SDK provenance and customer escape-hatch attributes.
	Attributes map[string]any

	// StartedAt overrides the start time. A live handle defaults to the Start
	// call. A Record helper uses it with EndedAt or Duration.
	StartedAt time.Time
	// EndedAt is the end time of a recorded span. Start methods ignore it.
	EndedAt time.Time
	// Duration is how long a recorded span took. Start methods ignore it.
	Duration time.Duration

	// InputMimeType and OutputMimeType describe Input and Output.
	InputMimeType  string
	OutputMimeType string

	// Model is the model identifier for generation, embedding, or reranker spans.
	Model string
	// Provider is the single canonical provider identifier (for example
	// "openai", "anthropic", "google", or "bedrock") for generation, embedding,
	// or reranker spans. Replaces LLMProvider and LLMSystem.
	Provider string
	// InvocationParameters are request parameters (such as temperature,
	// max_tokens, or embedding dimensions) as a JSON object.
	InvocationParameters any
	// Tools are normalized tool definitions exposed to the model during a
	// generation.
	Tools []LLMToolDefinition
	// LLMInputMessages is the canonical ordered message list sent to the model.
	LLMInputMessages []LLMMessage
	// LLMOutputMessages is the canonical ordered message list returned by the
	// model.
	LLMOutputMessages []LLMMessage
	// Usage is the token usage the provider returned for a generation or
	// embedding span. Leave it nil when the provider returned none.
	Usage *Usage
	// FinishReason is the normalized stop reason for a generation span.
	FinishReason FinishReason
	// TimeToFirstTokenMs is the streaming latency from request start to first
	// output token in milliseconds.
	TimeToFirstTokenMs *float64
	// PromptTemplate, PromptTemplateVariables, and PromptTemplateVersion
	// describe the prompt template used by a generation span.
	PromptTemplate          string
	PromptTemplateVariables any
	PromptTemplateVersion   string

	// Deprecated aliases kept for source compatibility. Prefer Provider, Model,
	// InvocationParameters, Tools, and PromptTemplate*.
	LLMProvider                string
	LLMSystem                  string
	LLMModelName               string
	LLMInvocationParameters    any
	LLMTools                   []LLMToolDefinition
	LLMPromptTemplate          string
	LLMPromptTemplateVariables any
	LLMPromptTemplateVersion   string

	// ToolName overrides the tool identifier on a tool span; span Name is used
	// at ingest otherwise.
	ToolName string
	// ToolCallID links an executed tool span to assistant tool_calls[].id and
	// replayed role: "tool" messages. Trimmed non-blank; omitted when blank.
	ToolCallID string
	// ToolDescription and ToolParameters describe the tool's schema.
	ToolDescription string
	ToolParameters  any
	// UserFacingMessage is the exact text a tool delivered directly to the end
	// user.
	UserFacingMessage string

	// RetrievalDocuments are the documents returned by a retrieval span.
	RetrievalDocuments []Document

	// EmbeddingModelName and EmbeddingInvocationParameters are optional aliases
	// for Model and InvocationParameters on embedding spans.
	EmbeddingModelName            string
	EmbeddingInvocationParameters any

	// RerankerModelName is an optional alias for Model on reranker spans.
	RerankerModelName string
	// RerankerInputDocuments are candidate documents supplied to a reranker.
	RerankerInputDocuments []Document
	// RerankerOutputDocuments are ranked documents returned by a reranker.
	RerankerOutputDocuments []Document

	// GuardrailTriggered reports whether a guardrail safety or policy check
	// tripped (true) or passed (false).
	GuardrailTriggered *bool
}

// SpanEnd carries what is known only when the work finishes. A field left at
// its zero value keeps what the Start call set.
type SpanEnd struct {
	// Output is the operation's result. Omitted when Error is set or Status is
	// StatusError.
	Output any
	// Error marks the span failed. Pass it instead of inventing an output.
	Error error
	// Status sets the explicit status ("OK" or "ERROR"). A non-empty Error
	// always forces StatusError.
	Status Status
	// Input sets the input when it was not known at start.
	Input any
	// InputMimeType and OutputMimeType override MIME types when set.
	InputMimeType  string
	OutputMimeType string

	// Model is the model that answered, used when the Start call set none.
	Model string
	// Provider sets the provider when not set at start.
	Provider string
	// InvocationParameters sets request parameters when set.
	InvocationParameters any
	// Tools sets normalized tool definitions when non-empty.
	Tools []LLMToolDefinition
	// Usage is the token usage the provider returned.
	Usage *Usage
	// LLMInputMessages and LLMOutputMessages are the canonical messages sent to
	// and returned by the model.
	LLMInputMessages  []LLMMessage
	LLMOutputMessages []LLMMessage
	// FinishReason is the normalized generation stop reason.
	FinishReason FinishReason
	// TimeToFirstTokenMs is the streaming latency to first token in ms.
	TimeToFirstTokenMs *float64

	// ToolName, ToolCallID, ToolDescription, ToolParameters, and
	// UserFacingMessage update tool span fields when set.
	ToolName          string
	ToolCallID        string
	ToolDescription   string
	ToolParameters    any
	UserFacingMessage string

	// RetrievalDocuments sets retrieval span results when non-empty.
	RetrievalDocuments []Document
	// RerankerInputDocuments and RerankerOutputDocuments set reranker documents
	// when non-empty.
	RerankerInputDocuments  []Document
	RerankerOutputDocuments []Document
	// GuardrailTriggered records whether a guardrail check tripped.
	GuardrailTriggered *bool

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
	spanType  SpanType
	startedAt time.Time

	// Guarded by trace.mu.
	endedAt  time.Time
	measured bool
	data     spanData
	ended    bool
	wire     *wireSpan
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

// EnsureEndedAt extends an already-ended span's end time (and recomputes
// duration_ms) when endedAt is later than its current end time, propagating
// upward to any ended ancestor spans so parent windows contain their children.
// It is a no-op on a nil span, zero time, unended span, or already-sealed trace.
func (s *Span) EnsureEndedAt(endedAt time.Time) {
	if s == nil || endedAt.IsZero() {
		return
	}
	s.trace.mu.Lock()
	defer s.trace.mu.Unlock()
	if s.trace.delivery != deliveryUnsent {
		return
	}
	s.ensureEndedAtLocked(endedAt)
}

// finish seals the span. The caller holds trace.mu.
func (s *Span) finish(endedAt time.Time, measured bool) {
	s.ended = true
	s.endedAt = laterOf(s.startedAt, endedAt)
	s.measured = measured
	s.wire = s.data.wire(s, s.endedAt, measured)
}

// syncWireTimingLocked updates the sealed wire timing fields after startedAt
// or endedAt shifts due to child containment. The caller holds trace.mu.
func (s *Span) syncWireTimingLocked() {
	if s.wire == nil {
		return
	}
	s.wire.StartedAt = formatTime(s.startedAt)
	s.wire.EndedAt = formatTime(s.endedAt)
	if s.measured {
		duration := elapsedMs(s.startedAt, s.endedAt)
		s.wire.DurationMs = &duration
	}
	if s.spanType == SpanTypeGeneration {
		s.wire.TimeToFirstTokenMs = clampTTFT(s.data.timeToFirstTokenMs, s.wire.DurationMs)
	}
}

// ensureEndedAtLocked extends s.endedAt and propagates upward to ended
// ancestors. The caller holds trace.mu.
func (s *Span) ensureEndedAtLocked(endedAt time.Time) {
	if !s.ended || !endedAt.After(s.endedAt) {
		return
	}
	s.endedAt = endedAt
	s.measured = true
	s.syncWireTimingLocked()
	if s.parentID == "" {
		return
	}
	byID := make(map[string]*Span, len(s.trace.spans))
	for _, candidate := range s.trace.spans {
		if _, exists := byID[candidate.id]; !exists {
			byID[candidate.id] = candidate
		}
	}
	visited := map[string]bool{s.id: true}
	for parentID := s.parentID; parentID != ""; {
		if visited[parentID] {
			break
		}
		visited[parentID] = true
		parent := byID[parentID]
		if parent == nil {
			break
		}
		if parent.ended && endedAt.After(parent.endedAt) {
			parent.endedAt = endedAt
			parent.measured = true
			parent.syncWireTimingLocked()
		}
		parentID = parent.parentID
	}
}

// StartSpan starts a span nested under s. Honors valid opts.Type; defaults to
// [SpanTypeSpan].
func (s *Span) StartSpan(opts SpanOptions) *Span {
	return s.child(opts, resolveSpanType(opts.Type), false)
}

// StartGeneration starts a generation nested under s.
func (s *Span) StartGeneration(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeGeneration, false)
}

// StartTool starts a tool call nested under s.
func (s *Span) StartTool(opts SpanOptions) *Span { return s.child(opts, SpanTypeTool, false) }

// StartRetrieval starts a retrieval span nested under s.
func (s *Span) StartRetrieval(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeRetrieval, false)
}

// StartEmbedding starts an embedding span nested under s.
func (s *Span) StartEmbedding(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeEmbedding, false)
}

// StartReranker starts a reranker span nested under s.
func (s *Span) StartReranker(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeReranker, false)
}

// StartGuardrail starts a guardrail span nested under s.
func (s *Span) StartGuardrail(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeGuardrail, false)
}

// RecordSpan records a completed span nested under s. See [Trace.RecordSpan].
func (s *Span) RecordSpan(opts SpanOptions) *Span {
	return s.child(opts, resolveSpanType(opts.Type), true)
}

// RecordGeneration records a completed generation nested under s. See
// [Trace.RecordSpan].
func (s *Span) RecordGeneration(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeGeneration, true)
}

// RecordTool records a completed tool call nested under s. See
// [Trace.RecordSpan].
func (s *Span) RecordTool(opts SpanOptions) *Span { return s.child(opts, SpanTypeTool, true) }

// RecordToolResult records a deferred tool result nested under s. See
// [Trace.RecordToolResult].
func (s *Span) RecordToolResult(result ToolResult) *Span {
	if s == nil {
		return nil
	}
	if normalizeNonBlank(result.ParentID) == "" {
		result.ParentID = s.id
	}
	return s.trace.RecordToolResult(result)
}

// RecordRetrieval records a completed retrieval span nested under s.
func (s *Span) RecordRetrieval(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeRetrieval, true)
}

// RecordEmbedding records a completed embedding span nested under s.
func (s *Span) RecordEmbedding(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeEmbedding, true)
}

// RecordReranker records a completed reranker span nested under s.
func (s *Span) RecordReranker(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeReranker, true)
}

// RecordGuardrail records a completed guardrail span nested under s.
func (s *Span) RecordGuardrail(opts SpanOptions) *Span {
	return s.child(opts, SpanTypeGuardrail, true)
}

func (s *Span) child(opts SpanOptions, spanType SpanType, completed bool) *Span {
	if s == nil {
		return nil
	}
	if normalizeNonBlank(opts.ParentID) == "" {
		opts.ParentID = s.id
	}
	if completed {
		return s.trace.record(opts, spanType)
	}
	return s.trace.start(opts, spanType)
}
