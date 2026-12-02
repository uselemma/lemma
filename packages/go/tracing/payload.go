package lemma

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	statusError = "ERROR"

	sdkLanguageAttr    = "lemma.sdk.language"
	sdkIntegrationAttr = "lemma.sdk.integration"
	sdkLanguage        = "go"
	sdkIntegration     = "manual"

	genericErrorMessage = "Error"

	// traceStringMaxLength is the longest string a trace sends, in Unicode
	// code points, the same limit as the Python client (the TypeScript client
	// counts UTF-16 code units; the two differ only outside the Basic
	// Multilingual Plane). A longer string keeps its start and ends with
	// "…[truncated N chars]", so one huge value can't push a span past
	// ingest's per-span size limit, which drops the whole trace.
	traceStringMaxLength = 65_536
)

// rawJSON is a value already serialized. Inputs and outputs are serialized
// when they are recorded, so a caller that later mutates a message slice
// cannot change, or race with, a span that already captured it.
type rawJSON = json.RawMessage

// Usage is the token usage of one generation. Set only the fields the
// provider returned, with [Tokens]: a nil field is omitted, and an explicit
// zero is sent, so Lemma can tell "zero tokens" from "not reported".
type Usage struct {
	InputTokens              *int64
	OutputTokens             *int64
	CacheReadInputTokens     *int64
	CacheCreationInputTokens *int64
	ReasoningOutputTokens    *int64
}

// Tokens returns a pointer to n for a [Usage] field.
func Tokens[T ~int | ~int32 | ~int64 | ~uint32 | ~uint64](n T) *int64 {
	value := int64(n)
	return &value
}

type wireUsage struct {
	InputTokens              *int64 `json:"input_tokens,omitempty"`
	OutputTokens             *int64 `json:"output_tokens,omitempty"`
	CacheReadInputTokens     *int64 `json:"cache_read_input_tokens,omitempty"`
	CacheCreationInputTokens *int64 `json:"cache_creation_input_tokens,omitempty"`
	ReasoningOutputTokens    *int64 `json:"reasoning_output_tokens,omitempty"`
}

type wirePayload struct {
	ProjectID string    `json:"project_id"`
	Trace     wireTrace `json:"trace"`
}

type wireTrace struct {
	ID         string      `json:"id"`
	Name       string      `json:"name"`
	Input      rawJSON     `json:"input,omitempty"`
	Output     rawJSON     `json:"output,omitempty"`
	Metadata   rawJSON     `json:"metadata,omitempty"`
	ThreadID   string      `json:"thread_id,omitempty"`
	UserID     string      `json:"user_id,omitempty"`
	Release    string      `json:"release,omitempty"`
	StartedAt  string      `json:"started_at"`
	EndedAt    string      `json:"ended_at"`
	DurationMs int64       `json:"duration_ms"`
	Status     string      `json:"status,omitempty"`
	Error      string      `json:"error,omitempty"`
	Spans      []*wireSpan `json:"spans"`
}

type wireSpan struct {
	ID         string         `json:"id"`
	ParentID   string         `json:"parent_id,omitempty"`
	Name       string         `json:"name"`
	Type       string         `json:"type"`
	Input      rawJSON        `json:"input,omitempty"`
	Output     rawJSON        `json:"output,omitempty"`
	Metadata   rawJSON        `json:"metadata,omitempty"`
	Attributes map[string]any `json:"attributes"`
	StartedAt  string         `json:"started_at"`
	EndedAt    string         `json:"ended_at"`
	DurationMs *int64         `json:"duration_ms,omitempty"`
	Status     string         `json:"status,omitempty"`
	Error      string         `json:"error,omitempty"`
	Model      string         `json:"model,omitempty"`
	ToolName   string         `json:"tool_name,omitempty"`
	Usage      *wireUsage     `json:"usage,omitempty"`
}

// spanData is a span's content, already serialized.
type spanData struct {
	input, output, metadata             rawJSON
	attributes                          map[string]rawJSON
	failure                             string
	model, toolName                     string
	usage                               *wireUsage
	llmProvider, llmSystem              string
	llmModelName                        string
	llmInputMessages, llmOutputMessages rawJSON
	llmInvocationParameters, llmTools   rawJSON
	llmPromptTemplate                   string
	llmPromptTemplateVariables          rawJSON
	llmPromptTemplateVersion            string
	toolDescription                     string
	toolParameters                      rawJSON
	inputMimeType, outputMimeType       string
}

func normalizeOptions(opts SpanOptions) spanData {
	data := spanData{
		input:                      snapshot(opts.Input),
		output:                     snapshot(opts.Output),
		failure:                    failureMessage(opts.Error),
		model:                      opts.Model,
		toolName:                   opts.ToolName,
		usage:                      toWireUsage(opts.Usage),
		llmProvider:                opts.LLMProvider,
		llmSystem:                  opts.LLMSystem,
		llmModelName:               opts.LLMModelName,
		llmInputMessages:           snapshot(opts.LLMInputMessages),
		llmOutputMessages:          snapshot(opts.LLMOutputMessages),
		llmInvocationParameters:    snapshot(opts.LLMInvocationParameters),
		llmTools:                   snapshot(opts.LLMTools),
		llmPromptTemplate:          capText(opts.LLMPromptTemplate),
		llmPromptTemplateVariables: snapshot(opts.LLMPromptTemplateVariables),
		llmPromptTemplateVersion:   opts.LLMPromptTemplateVersion,
		toolDescription:            capText(opts.ToolDescription),
		toolParameters:             snapshot(opts.ToolParameters),
		inputMimeType:              opts.InputMimeType,
		outputMimeType:             opts.OutputMimeType,
	}
	if len(opts.Metadata) > 0 {
		data.metadata = snapshot(opts.Metadata)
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
	if len(end.Metadata) > 0 {
		d.metadata = snapshot(end.Metadata)
	}
	if message := failureMessage(end.Error); message != "" {
		d.failure = message
	}
	// A model named at start is the one requested; fill in from the response
	// only when none was.
	if d.model == "" {
		d.model = end.Model
	}
	if usage := toWireUsage(end.Usage); usage != nil {
		d.usage = usage
	}
	if raw := snapshot(end.LLMInputMessages); raw != nil {
		d.llmInputMessages = raw
	}
	if raw := snapshot(end.LLMOutputMessages); raw != nil {
		d.llmOutputMessages = raw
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

// wire builds the ingest record for a finished span.
func (d *spanData) wire(s *Span, endedAt time.Time, measured bool) *wireSpan {
	input, inputMessages := d.input, d.llmInputMessages
	if s.spanType == typeGeneration {
		// One message list fills both the input and the per-message
		// attributes, so a generation never ships without its prompt.
		if inputMessages == nil && isJSONArray(input) {
			inputMessages = input
		}
		if input == nil {
			input = inputMessages
		}
	}

	attributes := make(map[string]any, len(d.attributes)+8)
	for key, value := range d.attributes {
		attributes[key] = value
	}
	setString(attributes, "input.mime_type", d.inputMimeType)
	setString(attributes, "output.mime_type", d.outputMimeType)
	modelIdentity := firstNonEmpty(d.llmModelName, d.model)
	setString(attributes, "llm.model_name", modelIdentity)
	setString(attributes, "gen_ai.request.model", modelIdentity)
	setString(attributes, "ai.model.id", modelIdentity)
	setString(attributes, "llm.provider", d.llmProvider)
	setString(attributes, "llm.system", d.llmSystem)
	setString(attributes, "gen_ai.system", firstNonEmpty(d.llmSystem, d.llmProvider))
	if d.usage != nil {
		setTokens(attributes, d.usage.InputTokens, "gen_ai.usage.input_tokens", "llm.token_count.prompt")
		setTokens(attributes, d.usage.OutputTokens, "gen_ai.usage.output_tokens", "llm.token_count.completion")
		setTokens(attributes, d.usage.CacheReadInputTokens, "gen_ai.usage.cache_read.input_tokens")
		setTokens(attributes, d.usage.CacheCreationInputTokens, "gen_ai.usage.cache_creation.input_tokens")
		setTokens(attributes, d.usage.ReasoningOutputTokens, "gen_ai.usage.reasoning.output_tokens")
	}
	setAttribute(attributes, "llm.invocation_parameters", d.llmInvocationParameters)
	setAttribute(attributes, "llm.tools", d.llmTools)
	setString(attributes, "llm.prompt_template.template", d.llmPromptTemplate)
	setAttribute(attributes, "llm.prompt_template.variables", d.llmPromptTemplateVariables)
	setString(attributes, "llm.prompt_template.version", d.llmPromptTemplateVersion)
	setString(attributes, "tool.description", d.toolDescription)
	setAttribute(attributes, "tool.parameters", d.toolParameters)
	flattenMessages(attributes, "llm.input_messages", inputMessages)
	flattenMessages(attributes, "llm.output_messages", d.llmOutputMessages)
	attributes[sdkLanguageAttr] = sdkLanguage
	// An integration built on this client names itself; everything else is
	// manual instrumentation.
	if raw, ok := attributes[sdkIntegrationAttr].(rawJSON); !ok || !isJSONString(raw) {
		attributes[sdkIntegrationAttr] = sdkIntegration
	}

	wire := &wireSpan{
		ID:         s.id,
		ParentID:   s.parentID,
		Name:       s.name,
		Type:       s.spanType,
		Input:      input,
		Output:     d.output,
		Metadata:   d.metadata,
		Attributes: attributes,
		StartedAt:  formatTime(s.startedAt),
		EndedAt:    formatTime(laterOf(s.startedAt, endedAt)),
		Error:      d.failure,
		Model:      d.model,
		ToolName:   d.toolName,
		Usage:      d.usage,
	}
	if measured {
		duration := elapsedMs(s.startedAt, endedAt)
		wire.DurationMs = &duration
	}
	if d.failure != "" {
		wire.Status = statusError
	}
	return wire
}

func toWireUsage(usage *Usage) *wireUsage {
	if usage == nil {
		return nil
	}
	wire := wireUsage{
		InputTokens:              copyTokens(usage.InputTokens),
		OutputTokens:             copyTokens(usage.OutputTokens),
		CacheReadInputTokens:     copyTokens(usage.CacheReadInputTokens),
		CacheCreationInputTokens: copyTokens(usage.CacheCreationInputTokens),
		ReasoningOutputTokens:    copyTokens(usage.ReasoningOutputTokens),
	}
	if wire == (wireUsage{}) {
		return nil
	}
	return &wire
}

func copyTokens(value *int64) *int64 {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}

func setString(attributes map[string]any, key, value string) {
	if value != "" {
		attributes[key] = value
	}
}

func setTokens(attributes map[string]any, value *int64, keys ...string) {
	if value == nil {
		return
	}
	for _, key := range keys {
		attributes[key] = *value
	}
}

// setAttribute writes a string, number, or boolean as itself and an object
// or array as its JSON text, the form Lemma expects for attribute values.
func setAttribute(attributes map[string]any, key string, raw rawJSON) {
	switch {
	case len(raw) == 0 || string(raw) == "null":
	case raw[0] == '{' || raw[0] == '[':
		text, _ := capString(string(raw))
		attributes[key] = text
	default:
		attributes[key] = raw
	}
}

// flattenMessages writes llm.*_messages.{index}.message.{field} attributes.
// A message that is not an object is written as its content.
func flattenMessages(attributes map[string]any, prefix string, raw rawJSON) {
	var messages []rawJSON
	if !isJSONArray(raw) || json.Unmarshal(raw, &messages) != nil {
		return
	}
	for index, message := range messages {
		base := prefix + "." + strconv.Itoa(index) + ".message."
		var fields map[string]rawJSON
		if len(message) > 0 && message[0] == '{' && json.Unmarshal(message, &fields) == nil {
			for field, value := range fields {
				setAttribute(attributes, base+field, value)
			}
			continue
		}
		setAttribute(attributes, base+"content", message)
	}
}

func isJSONArray(raw rawJSON) bool  { return len(raw) > 0 && raw[0] == '[' }
func isJSONString(raw rawJSON) bool { return len(raw) > 0 && raw[0] == '"' }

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
