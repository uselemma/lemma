package lemma

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	sdkLanguageAttr    = "lemma.sdk.language"
	sdkIntegrationAttr = "lemma.sdk.integration"
	sdkLanguage        = "go"
	sdkIntegration     = "manual"

	genericErrorMessage      = "Error"
	finishReasonErrorMessage = "generation finished with error"

	// traceStringMaxLength is the longest string a trace sends, in Unicode
	// code points, the same limit as the Python client (the TypeScript client
	// counts UTF-16 code units; the two differ only outside the Basic
	// Multilingual Plane). A longer string keeps its start and ends with
	// "…[truncated N chars]", so one huge value can't push a span past
	// ingest's per-span size limit, which drops the whole trace.
	traceStringMaxLength = 65_536

	truncationMarkerKey   = "__lemma_truncated__"
	dedupMarkerKey        = "__lemma_deduplicated__"
	truncationPreviewLen  = 256
	truncationKindCap     = "payload_cap"
	dedupIdenticalToValue = "parent.input"
)

// structuralPayloadKeys lists identity, timing, classification, and contract
// framing keys that payload capping must never replace.
var structuralPayloadKeys = map[string]struct{}{
	"schema_version":         {},
	"project_id":             {},
	"id":                     {},
	"parent_id":              {},
	"name":                   {},
	"type":                   {},
	"status":                 {},
	"started_at":             {},
	"ended_at":               {},
	"duration_ms":            {},
	"model":                  {},
	"provider":               {},
	"tool_name":              {},
	"tool_call_id":           {},
	"thread_id":              {},
	"user_id":                {},
	"release":                {},
	"environment":            {},
	"tags":                   {},
	"role":                   {},
	"is_error":               {},
	"finish_reason":          {},
	"time_to_first_token_ms": {},
	"guardrail_triggered":    {},
	"lemma.sdk.language":     {},
	"lemma.sdk.integration":  {},
}

// rawJSON is a value already serialized. Inputs and outputs are serialized
// when they are recorded, so a caller that later mutates a message slice
// cannot change, or race with, a span that already captured it.
type rawJSON = json.RawMessage

type wireUsage struct {
	InputTokens              *int64 `json:"input_tokens,omitempty"`
	OutputTokens             *int64 `json:"output_tokens,omitempty"`
	CacheReadInputTokens     *int64 `json:"cache_read_input_tokens,omitempty"`
	CacheCreationInputTokens *int64 `json:"cache_creation_input_tokens,omitempty"`
	ReasoningOutputTokens    *int64 `json:"reasoning_output_tokens,omitempty"`
	AudioInputTokens         *int64 `json:"audio_input_tokens,omitempty"`
	AudioOutputTokens        *int64 `json:"audio_output_tokens,omitempty"`
}

type wirePayload struct {
	SchemaVersion int       `json:"schema_version"`
	ProjectID     string    `json:"project_id"`
	Trace         wireTrace `json:"trace"`
}

type wireTrace struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Input       rawJSON     `json:"input,omitempty"`
	Output      rawJSON     `json:"output,omitempty"`
	Status      string      `json:"status,omitempty"`
	Error       string      `json:"error,omitempty"`
	ThreadID    string      `json:"thread_id,omitempty"`
	UserID      string      `json:"user_id,omitempty"`
	Release     string      `json:"release,omitempty"`
	Environment string      `json:"environment,omitempty"`
	Tags        []string    `json:"tags,omitempty"`
	StartedAt   string      `json:"started_at"`
	EndedAt     string      `json:"ended_at"`
	DurationMs  int64       `json:"duration_ms"`
	Metadata    rawJSON     `json:"metadata,omitempty"`
	Spans       []*wireSpan `json:"spans"`
}

type wireSpan struct {
	ID             string         `json:"id"`
	ParentID       string         `json:"parent_id,omitempty"`
	Name           string         `json:"name"`
	Type           SpanType       `json:"type"`
	Input          rawJSON        `json:"input,omitempty"`
	Output         rawJSON        `json:"output,omitempty"`
	StartedAt      string         `json:"started_at"`
	EndedAt        string         `json:"ended_at"`
	DurationMs     *int64         `json:"duration_ms,omitempty"`
	Status         string         `json:"status,omitempty"`
	Error          string         `json:"error,omitempty"`
	InputMimeType  string         `json:"input_mime_type,omitempty"`
	OutputMimeType string         `json:"output_mime_type,omitempty"`
	Metadata       rawJSON        `json:"metadata,omitempty"`
	Attributes     map[string]any `json:"attributes"`

	// Generation / embedding / reranker fields (gated by Type in wire()).
	Model                   string       `json:"model,omitempty"`
	Provider                string       `json:"provider,omitempty"`
	InvocationParameters    rawJSON      `json:"invocation_parameters,omitempty"`
	Tools                   rawJSON      `json:"tools,omitempty"`
	LLMInputMessages        rawJSON      `json:"llm_input_messages,omitempty"`
	LLMOutputMessages       rawJSON      `json:"llm_output_messages,omitempty"`
	Usage                   *wireUsage   `json:"usage,omitempty"`
	FinishReason            FinishReason `json:"finish_reason,omitempty"`
	TimeToFirstTokenMs      *float64     `json:"time_to_first_token_ms,omitempty"`
	PromptTemplate          string       `json:"prompt_template,omitempty"`
	PromptTemplateVariables rawJSON      `json:"prompt_template_variables,omitempty"`
	PromptTemplateVersion   string       `json:"prompt_template_version,omitempty"`

	// Tool fields (gated by Type == SpanTypeTool in wire()).
	ToolName          string  `json:"tool_name,omitempty"`
	ToolCallID        string  `json:"tool_call_id,omitempty"`
	ToolDescription   string  `json:"tool_description,omitempty"`
	ToolParameters    rawJSON `json:"tool_parameters,omitempty"`
	UserFacingMessage string  `json:"user_facing_message,omitempty"`
	DeferredResult    bool    `json:"deferred_result,omitempty"`

	// Retrieval fields (gated by Type == SpanTypeRetrieval in wire()).
	RetrievalDocuments rawJSON `json:"retrieval_documents,omitempty"`

	// Reranker fields (gated by Type == SpanTypeReranker in wire()).
	RerankerInputDocuments  rawJSON `json:"reranker_input_documents,omitempty"`
	RerankerOutputDocuments rawJSON `json:"reranker_output_documents,omitempty"`

	// Guardrail fields (gated by Type == SpanTypeGuardrail in wire()).
	GuardrailTriggered *bool `json:"guardrail_triggered,omitempty"`
}

// spanData is a span's content, already serialized.
type spanData struct {
	input, output, metadata       rawJSON
	attributes                    map[string]rawJSON
	status                        Status
	failure                       string
	inputMimeType, outputMimeType string

	model                   string
	endModel                string
	llmModelName            string
	embeddingModelName      string
	rerankerModelName       string
	provider                string
	invocationParameters    rawJSON
	embeddingParameters     rawJSON
	tools                   rawJSON
	llmInputMessages        rawJSON
	llmOutputMessages       rawJSON
	usage                   *wireUsage
	finishReason            FinishReason
	timeToFirstTokenMs      *float64
	promptTemplate          string
	promptTemplateVariables rawJSON
	promptTemplateVersion   string

	toolName          string
	toolCallID        string
	toolDescription   string
	toolParameters    rawJSON
	userFacingMessage string
	deferredResult    bool

	retrievalDocuments      rawJSON
	rerankerInputDocuments  rawJSON
	rerankerOutputDocuments rawJSON
	guardrailTriggered      *bool
}

func normalizeOptions(opts SpanOptions) spanData {
	invParams := opts.InvocationParameters
	if invParams == nil {
		invParams = opts.LLMInvocationParameters
	}
	promptVars := opts.PromptTemplateVariables
	if promptVars == nil {
		promptVars = opts.LLMPromptTemplateVariables
	}
	tools := opts.Tools
	if len(tools) == 0 {
		tools = opts.LLMTools
	}
	data := spanData{
		input:                   snapshot(opts.Input),
		output:                  snapshot(opts.Output),
		status:                  normalizeStatus(opts.Status),
		failure:                 failureMessage(opts.Error),
		metadata:                snapshotMapObject(opts.Metadata),
		inputMimeType:           normalizeSingleLine(opts.InputMimeType),
		outputMimeType:          normalizeSingleLine(opts.OutputMimeType),
		model:                   normalizeNonBlank(opts.Model),
		llmModelName:            normalizeNonBlank(opts.LLMModelName),
		embeddingModelName:      normalizeNonBlank(opts.EmbeddingModelName),
		rerankerModelName:       normalizeNonBlank(opts.RerankerModelName),
		provider:                firstNonEmpty(normalizeSingleLine(opts.Provider), normalizeSingleLine(opts.LLMProvider), normalizeSingleLine(opts.LLMSystem)),
		invocationParameters:    snapshotObject(invParams),
		embeddingParameters:     snapshotObject(opts.EmbeddingInvocationParameters),
		tools:                   snapshotToolDefinitions(tools),
		llmInputMessages:        snapshotMessages(opts.LLMInputMessages),
		llmOutputMessages:       snapshotMessages(opts.LLMOutputMessages),
		usage:                   toWireUsage(opts.Usage),
		finishReason:            normalizeFinishReason(opts.FinishReason),
		timeToFirstTokenMs:      copyNonNegativeFloat64(opts.TimeToFirstTokenMs),
		promptTemplate:          capText(firstNonEmpty(opts.PromptTemplate, opts.LLMPromptTemplate)),
		promptTemplateVariables: snapshotObject(promptVars),
		promptTemplateVersion:   firstNonEmpty(normalizeSingleLine(opts.PromptTemplateVersion), normalizeSingleLine(opts.LLMPromptTemplateVersion)),
		toolName:                normalizeSingleLine(opts.ToolName),
		toolCallID:              normalizeSingleLine(opts.ToolCallID),
		toolDescription:         capText(opts.ToolDescription),
		toolParameters:          snapshotObject(opts.ToolParameters),
		userFacingMessage:       capText(opts.UserFacingMessage),
		retrievalDocuments:      snapshotDocuments(opts.RetrievalDocuments),
		rerankerInputDocuments:  snapshotDocuments(opts.RerankerInputDocuments),
		rerankerOutputDocuments: snapshotDocuments(opts.RerankerOutputDocuments),
		guardrailTriggered:      copyBool(opts.GuardrailTriggered),
	}
	if len(opts.Attributes) > 0 {
		data.attributes = make(map[string]rawJSON, len(opts.Attributes))
		for key, value := range opts.Attributes {
			if raw := snapshot(value); raw != nil {
				data.attributes[key] = raw
			}
		}
	}
	return data
}

// mergeEnd lays what End supplied over what Start supplied. A field left at
// its zero value keeps the start value. The receiver is a copy of the span's
// data, so the attributes map it shares with the span is replaced, not
// written.
func (d *spanData) mergeEnd(end SpanEnd) {
	if raw := snapshot(end.Input); raw != nil {
		d.input = raw
	}
	if raw := snapshot(end.Output); raw != nil {
		d.output = raw
	}
	if status := normalizeStatus(end.Status); status != "" {
		d.status = status
	}
	if len(end.Metadata) > 0 {
		d.metadata = snapshotMapObject(end.Metadata)
	}
	if message := failureMessage(end.Error); message != "" {
		d.failure = message
	}
	if mime := normalizeSingleLine(end.InputMimeType); mime != "" {
		d.inputMimeType = mime
	}
	if mime := normalizeSingleLine(end.OutputMimeType); mime != "" {
		d.outputMimeType = mime
	}
	// A model named at start is the one requested; fill in from the response
	// only when none was (checked per span kind in wire()).
	if m := normalizeNonBlank(end.Model); m != "" && d.endModel == "" {
		d.endModel = m
	}
	if d.provider == "" {
		d.provider = normalizeSingleLine(end.Provider)
	}
	if raw := snapshotObject(end.InvocationParameters); raw != nil {
		d.invocationParameters = raw
	}
	if raw := snapshotToolDefinitions(end.Tools); raw != nil {
		d.tools = raw
	}
	if usage := toWireUsage(end.Usage); usage != nil {
		d.usage = usage
	}
	if raw := snapshotMessages(end.LLMInputMessages); raw != nil {
		d.llmInputMessages = raw
	}
	if raw := snapshotMessages(end.LLMOutputMessages); raw != nil {
		d.llmOutputMessages = raw
	}
	if fr := normalizeFinishReason(end.FinishReason); fr != "" {
		d.finishReason = fr
	}
	if ttft := copyNonNegativeFloat64(end.TimeToFirstTokenMs); ttft != nil {
		d.timeToFirstTokenMs = ttft
	}
	if name := normalizeSingleLine(end.ToolName); name != "" {
		d.toolName = name
	}
	if callID := normalizeSingleLine(end.ToolCallID); callID != "" {
		d.toolCallID = callID
	}
	if end.ToolDescription != "" {
		d.toolDescription = capText(end.ToolDescription)
	}
	if raw := snapshotObject(end.ToolParameters); raw != nil {
		d.toolParameters = raw
	}
	if end.UserFacingMessage != "" {
		d.userFacingMessage = capText(end.UserFacingMessage)
	}
	if raw := snapshotDocuments(end.RetrievalDocuments); raw != nil {
		d.retrievalDocuments = raw
	}
	if raw := snapshotDocuments(end.RerankerInputDocuments); raw != nil {
		d.rerankerInputDocuments = raw
	}
	if raw := snapshotDocuments(end.RerankerOutputDocuments); raw != nil {
		d.rerankerOutputDocuments = raw
	}
	if triggered := copyBool(end.GuardrailTriggered); triggered != nil {
		d.guardrailTriggered = triggered
	}
	if len(end.Attributes) > 0 {
		attributes := make(map[string]rawJSON, len(d.attributes)+len(end.Attributes))
		for key, value := range d.attributes {
			attributes[key] = value
		}
		for key, value := range end.Attributes {
			if raw := snapshot(value); raw != nil {
				attributes[key] = raw
			}
		}
		d.attributes = attributes
	}
}

// wire builds the canonical v1 ingest record for a finished span.
// Native span fields are emitted strictly as typed top-level fields gated by
// span type — never pre-flattened into attributes.
func (d *spanData) wire(s *Span, endedAt time.Time, measured bool) *wireSpan {
	attributes := make(map[string]any, len(d.attributes)+2)
	for key, value := range d.attributes {
		attributes[key] = value
	}
	attributes[sdkLanguageAttr] = sdkLanguage
	// An integration built on this client names itself; everything else is
	// manual instrumentation.
	if raw, ok := attributes[sdkIntegrationAttr].(rawJSON); !ok || !isNonBlankJSONString(raw) {
		attributes[sdkIntegrationAttr] = sdkIntegration
	}

	resolvedFailure := d.failure
	resolvedStatus := d.status
	if s.spanType == SpanTypeGeneration && d.finishReason == FinishReasonError {
		if resolvedFailure == "" {
			resolvedFailure = finishReasonErrorMessage
		}
		resolvedStatus = StatusError
	}
	if resolvedFailure != "" {
		resolvedStatus = StatusError
	}
	resolvedOutput := d.output
	if resolvedStatus == StatusError {
		// Error precedence: omit output whenever status is ERROR or error is set.
		resolvedOutput = nil
	}

	wire := &wireSpan{
		ID:             s.id,
		ParentID:       s.parentID,
		Name:           s.name,
		Type:           s.spanType,
		Input:          d.input,
		Output:         resolvedOutput,
		StartedAt:      formatTime(s.startedAt),
		EndedAt:        formatTime(laterOf(s.startedAt, endedAt)),
		Status:         string(resolvedStatus),
		Error:          resolvedFailure,
		InputMimeType:  d.inputMimeType,
		OutputMimeType: d.outputMimeType,
		Metadata:       d.metadata,
		Attributes:     attributes,
	}
	if measured {
		duration := elapsedMs(s.startedAt, endedAt)
		wire.DurationMs = &duration
	}

	// Emit only fields allowed for this span kind (enforced by schema
	// unevaluatedProperties: false).
	switch s.spanType {
	case SpanTypeGeneration:
		wire.Model = firstNonEmpty(d.model, d.llmModelName, d.endModel)
		wire.Provider = d.provider
		wire.InvocationParameters = d.invocationParameters
		wire.Tools = d.tools
		wire.LLMInputMessages = d.llmInputMessages
		wire.LLMOutputMessages = d.llmOutputMessages
		wire.Usage = d.usage
		wire.FinishReason = d.finishReason
		wire.TimeToFirstTokenMs = clampTTFT(d.timeToFirstTokenMs, wire.DurationMs)
		wire.PromptTemplate = d.promptTemplate
		wire.PromptTemplateVariables = d.promptTemplateVariables
		wire.PromptTemplateVersion = d.promptTemplateVersion
	case SpanTypeTool:
		wire.ToolName = d.toolName
		wire.ToolCallID = d.toolCallID
		wire.ToolDescription = d.toolDescription
		wire.ToolParameters = d.toolParameters
		wire.UserFacingMessage = d.userFacingMessage
		// The contract accepts the marker only with a call id, an output or
		// error, and no input or user-facing message. A result that lacks one
		// goes out as an ordinary tool span, so ingest keeps the trace.
		wire.DeferredResult = d.deferredResult && wire.ToolCallID != "" &&
			(wire.Output != nil || wire.Error != "") &&
			wire.Input == nil && wire.UserFacingMessage == ""
	case SpanTypeRetrieval:
		wire.RetrievalDocuments = d.retrievalDocuments
	case SpanTypeEmbedding:
		wire.Model = firstNonEmpty(d.model, d.embeddingModelName, d.endModel)
		wire.Provider = d.provider
		wire.InvocationParameters = firstNonNilJSON(d.invocationParameters, d.embeddingParameters)
		wire.Usage = d.usage
	case SpanTypeReranker:
		wire.Model = firstNonEmpty(d.model, d.rerankerModelName, d.endModel)
		wire.Provider = d.provider
		wire.RerankerInputDocuments = d.rerankerInputDocuments
		wire.RerankerOutputDocuments = d.rerankerOutputDocuments
	case SpanTypeGuardrail:
		wire.GuardrailTriggered = d.guardrailTriggered
	}

	return wire
}

func firstNonNilJSON(values ...rawJSON) rawJSON {
	for _, value := range values {
		if len(value) > 0 {
			return value
		}
	}
	return nil
}

func toWireUsage(usage *Usage) *wireUsage {
	if usage == nil {
		return nil
	}
	wire := wireUsage{
		InputTokens:              copyNonNegativeInt64(usage.InputTokens),
		OutputTokens:             copyNonNegativeInt64(usage.OutputTokens),
		CacheReadInputTokens:     copyNonNegativeInt64(usage.CacheReadInputTokens),
		CacheCreationInputTokens: copyNonNegativeInt64(usage.CacheCreationInputTokens),
		ReasoningOutputTokens:    copyNonNegativeInt64(usage.ReasoningOutputTokens),
		AudioInputTokens:         copyNonNegativeInt64(usage.AudioInputTokens),
		AudioOutputTokens:        copyNonNegativeInt64(usage.AudioOutputTokens),
	}
	if wire == (wireUsage{}) {
		return nil
	}
	return &wire
}

func isNonBlankJSONString(raw rawJSON) bool {
	if len(raw) < 2 || raw[0] != '"' {
		return false
	}
	var s string
	return json.Unmarshal(raw, &s) == nil && normalizeNonBlank(s) != ""
}

// snapshot serializes value now. Nil, and anything that serializes to null,
// is absent. A value encoding/json cannot serialize is replaced by a string
// that says so, instead of dropping the whole trace at send time.
func snapshot(value any) (raw rawJSON) {
	if value == nil {
		return nil
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			raw = unserializable(value)
		}
	}()
	encoded, err := marshalJSON(compactBinary(value))
	if err == nil {
		encoded, err = capStrings(encoded)
	}
	if err != nil {
		return unserializable(value)
	}
	if string(encoded) == "null" {
		return nil
	}
	return encoded
}

// snapshotMapObject snapshots each entry of a map[string]any so an
// unserializable leaf becomes "[unserializable: ...]" while the container
// remains a valid JSON object.
func snapshotMapObject(values map[string]any) rawJSON {
	if len(values) == 0 {
		return nil
	}
	out := make(map[string]rawJSON, len(values))
	for key, value := range values {
		if raw := snapshot(value); raw != nil {
			out[key] = raw
		}
	}
	if len(out) == 0 {
		return nil
	}
	encoded, err := marshalJSON(out)
	if err != nil {
		return nil
	}
	return encoded
}

// snapshotObject serializes value and returns it only when the serialized form
// is a JSON object, guaranteeing schema compliance for JsonObject fields.
func snapshotObject(value any) rawJSON {
	if value == nil {
		return nil
	}
	if m, ok := value.(map[string]any); ok {
		return snapshotMapObject(m)
	}
	raw := snapshot(value)
	if len(raw) > 0 && raw[0] == '{' {
		return raw
	}
	return nil
}

// compactBinary replaces each []byte with "[binary N bytes]", as the other
// clients do: raw bytes would otherwise be sent as base64, which is larger
// than the data and unreadable. It looks inside map[string]any and []any,
// the containers a caller builds by hand, copying them rather than changing
// the caller's. A []byte field of a struct is still sent as base64, bounded
// by the string cap. A nil []byte stays nil, which is sent as absent.
func compactBinary(value any) any {
	switch typed := value.(type) {
	case []byte:
		if typed == nil {
			return value
		}
		return fmt.Sprintf("[binary %d bytes]", len(typed))
	case map[string]any:
		if typed == nil {
			return value
		}
		copied := make(map[string]any, len(typed))
		for key, item := range typed {
			copied[key] = compactBinary(item)
		}
		return copied
	case []any:
		if typed == nil {
			return value
		}
		copied := make([]any, len(typed))
		for index, item := range typed {
			copied[index] = compactBinary(item)
		}
		return copied
	}
	return value
}

// capStrings cuts every string in one serialized value to
// traceStringMaxLength, object keys excepted. A value with no string that
// long is returned as it is. Otherwise it is decoded and encoded again, which
// keeps numbers exact but sorts object keys.
func capStrings(body []byte) ([]byte, error) {
	// A string longer than the cap needs more bytes than the cap.
	if len(body) <= traceStringMaxLength {
		return body, nil
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var document any
	if err := decoder.Decode(&document); err != nil {
		return nil, err
	}
	capped, changed := capValue(document)
	if !changed {
		return body, nil
	}
	return marshalJSON(capped)
}

func capValue(value any) (any, bool) {
	switch typed := value.(type) {
	case string:
		return capString(typed)
	case map[string]any:
		changed := false
		for key, item := range typed {
			if capped, ok := capValue(item); ok {
				typed[key] = capped
				changed = true
			}
		}
		return typed, changed
	case []any:
		changed := false
		for index, item := range typed {
			if capped, ok := capValue(item); ok {
				typed[index] = capped
				changed = true
			}
		}
		return typed, changed
	}
	return value, false
}

// capString keeps the first traceStringMaxLength code points of value.
func capString(value string) (string, bool) {
	// A string of no more bytes than the cap has no more code points.
	if len(value) <= traceStringMaxLength {
		return value, false
	}
	kept := 0
	for end := range value {
		if kept == traceStringMaxLength {
			dropped := utf8.RuneCountInString(value[end:])
			return fmt.Sprintf("%s…[truncated %d chars]", value[:end], dropped), true
		}
		kept++
	}
	return value, false
}

// capText is capString for a plain text field set by the caller. Trace and
// span names, IDs, model and provider names are short identifiers and are
// sent as given.
func capText(value string) string {
	capped, _ := capString(value)
	return capped
}

// unserializable is the same marker the Python client sends.
func unserializable(value any) rawJSON {
	encoded, _ := marshalJSON(fmt.Sprintf("[unserializable: %T]", value))
	return encoded
}

// marshalJSON is json.Marshal without HTML escaping, so "<" and "&" in
// prompts reach Lemma as written.
func marshalJSON(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buffer.Bytes(), "\n"), nil
}

// failureMessage is never empty for a non-nil error: Lemma derives the
// "ERROR" status from the presence of a message.
func failureMessage(err error) (message string) {
	if err == nil {
		return ""
	}
	defer func() {
		// A nil pointer stored in an error interface panics in Error().
		if recover() != nil {
			message = genericErrorMessage
		}
	}()
	if text := strings.TrimSpace(err.Error()); text != "" {
		return capText(text)
	}
	return genericErrorMessage
}

// formatTime renders UTC with millisecond precision, the same shape the
// other Lemma clients send.
func formatTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func elapsedMs(startedAt, endedAt time.Time) int64 {
	if elapsed := endedAt.UnixMilli() - startedAt.UnixMilli(); elapsed > 0 {
		return elapsed
	}
	return 0
}

func laterOf(a, b time.Time) time.Time {
	if b.Before(a) {
		return a
	}
	return b
}

// shapeAndEncode applies optional span input deduplication, BeforeSend
// redaction/drop, MaxPayloadBytes capping, and optional gzip compression.
// Runs outside Trace.mu so BeforeSend cannot deadlock on trace methods.
func (c *Client) shapeAndEncode(traceID string, body []byte) (out []byte, dropped bool, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			out, dropped, err = nil, false, fmt.Errorf("lemma: dropped trace %s before sending: panic in payload shaping: %v", traceID, recovered)
		}
	}()

	if c.deduplicateSpanInputs || c.maxPayloadBytes > 0 || c.beforeSend != nil {
		decoder := json.NewDecoder(bytes.NewReader(body))
		decoder.UseNumber()
		var payload map[string]any
		if err := decoder.Decode(&payload); err != nil {
			return nil, false, fmt.Errorf("lemma: dropped trace %s before sending: %w", traceID, err)
		}
		if c.deduplicateSpanInputs {
			applySpanInputDedup(payload)
		}
		if c.beforeSend != nil {
			payload = c.beforeSend(payload)
			if payload == nil {
				return nil, true, nil
			}
		}
		if c.maxPayloadBytes > 0 {
			applyPayloadCap(payload, c.maxPayloadBytes)
		}
		body, err = marshalJSON(payload)
		if err != nil {
			return nil, false, fmt.Errorf("lemma: dropped trace %s before sending: %w", traceID, err)
		}
	}

	if c.gzip {
		body, err = compressGzip(body)
		if err != nil {
			return nil, false, fmt.Errorf("lemma: dropped trace %s before sending: %w", traceID, err)
		}
	}
	return body, false, nil
}

func compressGzip(body []byte) ([]byte, error) {
	var buf bytes.Buffer
	writer := gzip.NewWriter(&buf)
	if _, err := writer.Write(body); err != nil {
		_ = writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func encodedByteSize(value any) int {
	encoded, err := marshalJSON(value)
	if err != nil {
		return 0
	}
	return len(encoded)
}

func truncationMarker(value any) map[string]any {
	marker := map[string]any{
		truncationMarkerKey: true,
		"kind":              truncationKindCap,
		"original_bytes":    encodedByteSize(value),
	}
	switch typed := value.(type) {
	case string:
		marker["preview"] = previewRunes(typed, truncationPreviewLen)
	case []any:
		marker["item_count"] = len(typed)
	case map[string]any:
		marker["key_count"] = len(typed)
	}
	return marker
}

func previewRunes(value string, maxRunes int) string {
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	count := 0
	for i := range value {
		if count == maxRunes {
			return value[:i] + "…"
		}
		count++
	}
	return value
}

func dedupMarker(parentID string) map[string]any {
	return map[string]any{
		dedupMarkerKey: true,
		"identical_to": dedupIdenticalToValue,
		"parent_id":    parentID,
	}
}

// applySpanInputDedup replaces any child span's input with a deduplication
// sentinel when it is byte-identical to its parent span's original input.
func applySpanInputDedup(payload map[string]any) {
	trace, ok := payload["trace"].(map[string]any)
	if !ok {
		return
	}
	spans, ok := trace["spans"].([]any)
	if !ok {
		return
	}

	originalInputs := make(map[string]string, len(spans))
	for _, item := range spans {
		span, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id, ok := span["id"].(string)
		if !ok || id == "" {
			continue
		}
		input, exists := span["input"]
		if !exists || input == nil {
			continue
		}
		if encoded, err := marshalJSON(input); err == nil {
			originalInputs[id] = string(encoded)
		}
	}

	for _, item := range spans {
		span, ok := item.(map[string]any)
		if !ok {
			continue
		}
		parentID, ok := span["parent_id"].(string)
		if !ok || parentID == "" {
			continue
		}
		if id, ok := span["id"].(string); ok && parentID == id {
			continue
		}
		parentEncoded, exists := originalInputs[parentID]
		if !exists {
			continue
		}
		childInput, exists := span["input"]
		if !exists || childInput == nil {
			continue
		}
		childEncoded, err := marshalJSON(childInput)
		if err != nil || string(childEncoded) != parentEncoded {
			continue
		}
		span["input"] = dedupMarker(parentID)
	}
}

type capCandidate struct {
	container map[string]any
	key       string
	value     any
	bytes     int
	stringHit bool // true for schema string-only fields; false for JsonValue fields
}

// applyPayloadCap replaces the largest non-structural content fields with
// truncation sentinels (for JsonValue fields) or truncated strings (for
// schema string-only fields) until the serialized payload fits within maxBytes.
// Structural keys are never replaced.
func applyPayloadCap(payload map[string]any, maxBytes int) {
	if maxBytes <= 0 {
		return
	}
	current := encodedByteSize(payload)
	if current <= maxBytes {
		return
	}

	var candidates []capCandidate
	addJSON := func(container map[string]any, key string, checkStructural bool) {
		if checkStructural {
			if _, structural := structuralPayloadKeys[key]; structural {
				return
			}
		}
		val, exists := container[key]
		if !exists || val == nil {
			return
		}
		if obj, ok := val.(map[string]any); ok {
			if _, isDedup := obj[dedupMarkerKey]; isDedup {
				return
			}
			if _, isTrunc := obj[truncationMarkerKey]; isTrunc {
				return
			}
		}
		candidates = append(candidates, capCandidate{
			container: container,
			key:       key,
			value:     val,
			bytes:     encodedByteSize(val),
		})
	}
	addString := func(container map[string]any, key string) {
		if _, structural := structuralPayloadKeys[key]; structural {
			return
		}
		val, ok := container[key].(string)
		if !ok || val == "" {
			return
		}
		candidates = append(candidates, capCandidate{
			container: container,
			key:       key,
			value:     val,
			bytes:     encodedByteSize(val),
			stringHit: true,
		})
	}
	addMapEntries := func(parent map[string]any, mapKey string, checkStructural bool) {
		nested, ok := parent[mapKey].(map[string]any)
		if !ok {
			return
		}
		keys := make([]string, 0, len(nested))
		for key := range nested {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			addJSON(nested, key, checkStructural)
		}
	}

	trace, ok := payload["trace"].(map[string]any)
	if !ok {
		return
	}
	addJSON(trace, "input", true)
	addJSON(trace, "output", true)
	addString(trace, "error")
	addMapEntries(trace, "metadata", false)

	if spans, ok := trace["spans"].([]any); ok {
		for _, item := range spans {
			span, ok := item.(map[string]any)
			if !ok {
				continue
			}
			addJSON(span, "input", true)
			addJSON(span, "output", true)
			addString(span, "error")
			addString(span, "prompt_template")
			addString(span, "tool_description")
			addString(span, "user_facing_message")
			addMapEntries(span, "metadata", false)
			addMapEntries(span, "attributes", true)
			addMapEntries(span, "invocation_parameters", false)
			addMapEntries(span, "tool_parameters", false)
			addMapEntries(span, "prompt_template_variables", false)

			if tools, ok := span["tools"].([]any); ok {
				for _, tItem := range tools {
					tool, ok := tItem.(map[string]any)
					if !ok {
						continue
					}
					addString(tool, "description")
					addMapEntries(tool, "parameters", false)
				}
			}

			for _, msgKey := range []string{"llm_input_messages", "llm_output_messages"} {
				msgs, ok := span[msgKey].([]any)
				if !ok {
					continue
				}
				for _, mItem := range msgs {
					msg, ok := mItem.(map[string]any)
					if !ok {
						continue
					}
					switch content := msg["content"].(type) {
					case string:
						addString(msg, "content")
					case []any:
						for _, bItem := range content {
							block, ok := bItem.(map[string]any)
							if !ok {
								continue
							}
							addString(block, "text")
						}
					}
					if calls, ok := msg["tool_calls"].([]any); ok {
						for _, cItem := range calls {
							call, ok := cItem.(map[string]any)
							if !ok {
								continue
							}
							addString(call, "arguments")
						}
					}
				}
			}

			for _, docKey := range []string{"retrieval_documents", "reranker_input_documents", "reranker_output_documents"} {
				docs, ok := span[docKey].([]any)
				if !ok {
					continue
				}
				for _, dItem := range docs {
					doc, ok := dItem.(map[string]any)
					if !ok {
						continue
					}
					addString(doc, "content")
					addMapEntries(doc, "metadata", false)
				}
			}
		}
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		return candidates[i].bytes > candidates[j].bytes
	})

	for _, c := range candidates {
		if current <= maxBytes {
			break
		}
		var replacement any
		if c.stringHit {
			str := c.value.(string)
			totalRunes := utf8.RuneCountInString(str)
			if totalRunes <= truncationPreviewLen {
				continue
			}
			kept := 0
			cut := len(str)
			for idx := range str {
				if kept == truncationPreviewLen {
					cut = idx
					break
				}
				kept++
			}
			replacement = fmt.Sprintf("%s…[truncated %d chars]", str[:cut], totalRunes-truncationPreviewLen)
		} else {
			replacement = truncationMarker(c.value)
		}
		replacementBytes := encodedByteSize(replacement)
		if c.bytes <= replacementBytes {
			continue
		}
		c.container[c.key] = replacement
		current += replacementBytes - c.bytes
	}
}
