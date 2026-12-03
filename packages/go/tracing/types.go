package lemma

import (
	"encoding/json"
	"math"
	"net/url"
	"strings"
)

// SchemaVersion is the canonical POST /traces/ingest wire contract version
// emitted by this SDK.
const SchemaVersion = 1

// Status is the exact wire status literal ("OK" or "ERROR"). Leave empty for
// unset; a non-empty error always forces StatusError and omits output.
type Status string

const (
	StatusOK    Status = "OK"
	StatusError Status = "ERROR"
)

// SpanType is the closed 7-kind semantic discriminator for child spans.
type SpanType string

const (
	SpanTypeGeneration SpanType = "generation"
	SpanTypeTool       SpanType = "tool"
	SpanTypeRetrieval  SpanType = "retrieval"
	SpanTypeEmbedding  SpanType = "embedding"
	SpanTypeReranker   SpanType = "reranker"
	SpanTypeGuardrail  SpanType = "guardrail"
	SpanTypeSpan       SpanType = "span"
)

func isValidSpanType(t SpanType) bool {
	switch t {
	case SpanTypeGeneration,
		SpanTypeTool,
		SpanTypeRetrieval,
		SpanTypeEmbedding,
		SpanTypeReranker,
		SpanTypeGuardrail,
		SpanTypeSpan:
		return true
	}
	return false
}

// FinishReason is the closed normalized stop reason for a generation span.
// When set to FinishReasonError, the SDK also sets status to ERROR and ensures
// error is non-empty while omitting output.
type FinishReason string

const (
	FinishReasonStop          FinishReason = "stop"
	FinishReasonLength        FinishReason = "length"
	FinishReasonToolCalls     FinishReason = "tool_calls"
	FinishReasonContentFilter FinishReason = "content_filter"
	FinishReasonError         FinishReason = "error"
	FinishReasonOther         FinishReason = "other"
)

func normalizeFinishReason(value FinishReason) FinishReason {
	trimmed := normalizeNonBlank(string(value))
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(trimmed))
	prevSep := false
	for _, r := range strings.ToLower(trimmed) {
		if isTrimSpaceRune(r) || r == '-' {
			if !prevSep {
				b.WriteByte('_')
				prevSep = true
			}
			continue
		}
		b.WriteRune(r)
		prevSep = false
	}
	switch b.String() {
	case "stop", "end_turn", "completed", "stop_sequence", "complete", "finish", "eos":
		return FinishReasonStop
	case "length", "max_tokens", "max_output_tokens", "incomplete", "token_limit":
		return FinishReasonLength
	case "tool_calls", "tool_use", "function_call", "function_calls":
		return FinishReasonToolCalls
	case "content_filter", "safety", "recitation", "refusal", "guardrail", "blocklist", "prohibited_content":
		return FinishReasonContentFilter
	case "error", "failed", "cancelled", "canceled":
		return FinishReasonError
	case "other", "unknown":
		return FinishReasonOther
	default:
		return FinishReasonOther
	}
}

func normalizeStatus(value Status) Status {
	switch value {
	case StatusOK, StatusError:
		return value
	default:
		return ""
	}
}

// MessageRole is the speaker role of a canonical chat message.
type MessageRole string

const (
	RoleSystem    MessageRole = "system"
	RoleDeveloper MessageRole = "developer"
	RoleUser      MessageRole = "user"
	RoleAssistant MessageRole = "assistant"
	RoleTool      MessageRole = "tool"
)

func normalizeMessageRole(role MessageRole) MessageRole {
	switch MessageRole(normalizeNonBlank(string(role))) {
	case RoleSystem:
		return RoleSystem
	case RoleDeveloper:
		return RoleDeveloper
	case RoleUser:
		return RoleUser
	case RoleAssistant:
		return RoleAssistant
	case RoleTool:
		return RoleTool
	default:
		return RoleUser
	}
}

// ContentBlockType discriminates structured content parts inside an [LLMMessage].
type ContentBlockType string

const (
	ContentBlockText      ContentBlockType = "text"
	ContentBlockReasoning ContentBlockType = "reasoning"
	ContentBlockImage     ContentBlockType = "image"
	ContentBlockFile      ContentBlockType = "file"
	ContentBlockAudio     ContentBlockType = "audio"
)

// ContentBlock is one structured content part inside an [LLMMessage].
// Multimodal blocks (image, file, audio) carry metadata only and never inline
// raw base64 bytes or data: URIs.
type ContentBlock struct {
	Type       ContentBlockType
	Text       string
	MimeType   string
	URL        string
	Filename   string
	ByteLength *int64
}

// TextBlock returns a text [ContentBlock].
func TextBlock(text string) ContentBlock {
	return ContentBlock{Type: ContentBlockText, Text: text}
}

// ReasoningBlock returns a reasoning/thinking [ContentBlock].
func ReasoningBlock(text string) ContentBlock {
	return ContentBlock{Type: ContentBlockReasoning, Text: text}
}

// ImageBlock returns a metadata-only image [ContentBlock]. Inline data: URIs
// are omitted automatically during serialization.
func ImageBlock(mimeType, imageURL string, byteLength *int64) ContentBlock {
	return ContentBlock{
		Type:       ContentBlockImage,
		MimeType:   mimeType,
		URL:        imageURL,
		ByteLength: copyNonNegativeInt64(byteLength),
	}
}

// FileBlock returns a metadata-only file [ContentBlock].
func FileBlock(mimeType, filename string, byteLength *int64) ContentBlock {
	return ContentBlock{
		Type:       ContentBlockFile,
		MimeType:   mimeType,
		Filename:   filename,
		ByteLength: copyNonNegativeInt64(byteLength),
	}
}

// AudioBlock returns a metadata-only audio [ContentBlock].
func AudioBlock(mimeType, filename string, byteLength *int64) ContentBlock {
	return ContentBlock{
		Type:       ContentBlockAudio,
		MimeType:   mimeType,
		Filename:   filename,
		ByteLength: copyNonNegativeInt64(byteLength),
	}
}

// MarshalJSON encodes ContentBlock using only the fields permitted for its Type
// under the canonical v1 contract.
func (b ContentBlock) MarshalJSON() ([]byte, error) {
	switch b.Type {
	case ContentBlockText, ContentBlockReasoning:
		return marshalJSON(struct {
			Type ContentBlockType `json:"type"`
			Text string           `json:"text"`
		}{
			Type: b.Type,
			Text: b.Text,
		})
	case ContentBlockImage:
		return marshalJSON(struct {
			Type       ContentBlockType `json:"type"`
			MimeType   string           `json:"mime_type,omitempty"`
			URL        string           `json:"url,omitempty"`
			ByteLength *int64           `json:"byte_length,omitempty"`
		}{
			Type:       ContentBlockImage,
			MimeType:   normalizeSingleLine(b.MimeType),
			URL:        normalizeExternalURI(b.URL),
			ByteLength: copyNonNegativeInt64(b.ByteLength),
		})
	case ContentBlockFile, ContentBlockAudio:
		return marshalJSON(struct {
			Type       ContentBlockType `json:"type"`
			MimeType   string           `json:"mime_type,omitempty"`
			Filename   string           `json:"filename,omitempty"`
			ByteLength *int64           `json:"byte_length,omitempty"`
		}{
			Type:       b.Type,
			MimeType:   normalizeSingleLine(b.MimeType),
			Filename:   normalizeSingleLine(b.Filename),
			ByteLength: copyNonNegativeInt64(b.ByteLength),
		})
	default:
		return marshalJSON(struct {
			Type ContentBlockType `json:"type"`
			Text string           `json:"text"`
		}{
			Type: ContentBlockText,
			Text: b.Text,
		})
	}
}

// isValidRFC3986URI validates strict RFC 3986 URI syntax matching JSON Schema
// format "uri" (ASCII printable chars only, no whitespace or disallowed
// delimiters, valid scheme, non-empty scheme-specific part).
func isValidRFC3986URI(s string) bool {
	if s == "" {
		return false
	}
	colon := strings.IndexByte(s, ':')
	if colon <= 0 || colon == len(s)-1 {
		return false
	}
	for i := 0; i < colon; i++ {
		c := s[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isAlpha {
			return false
		}
		if !isAlpha && !isDigit && c != '+' && c != '-' && c != '.' {
			return false
		}
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f {
			return false
		}
		switch c {
		case '<', '>', '"', '{', '}', '|', '\\', '^', '`':
			return false
		}
	}
	parsed, err := url.ParseRequestURI(s)
	return err == nil && parsed.Scheme != ""
}

func normalizeExternalURI(raw string) string {
	trimmed := normalizeNonBlank(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		return ""
	}
	if !isValidRFC3986URI(trimmed) {
		return ""
	}
	return trimmed
}

// LLMToolCall is a single tool call requested by an assistant message.
// Arguments is always a string: JSON-encoded when structured, or preserved
// verbatim if the model emitted invalid JSON.
type LLMToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

func normalizeToolCalls(calls []LLMToolCall) []LLMToolCall {
	if len(calls) == 0 {
		return nil
	}
	out := make([]LLMToolCall, 0, len(calls))
	for _, tc := range calls {
		id := normalizeSingleLine(tc.ID)
		name := normalizeSingleLine(tc.Name)
		if id == "" || name == "" {
			continue
		}
		out = append(out, LLMToolCall{
			ID:        id,
			Name:      name,
			Arguments: tc.Arguments,
		})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// LLMMessage is a canonical chat message in llm_input_messages or
// llm_output_messages.
//
// Set Content for plain text or ContentBlocks for structured reasoning and
// multimodal parts (ContentBlocks takes precedence when non-empty).
// For RoleTool messages, set ToolCallID, Name, Content, and IsError. When Name
// is left empty on a replayed RoleTool message in LLMInputMessages, the SDK
// resolves it from the matching earlier assistant ToolCalls entry by ToolCallID.
type LLMMessage struct {
	Role          MessageRole
	Content       string
	ContentBlocks []ContentBlock
	ToolCalls     []LLMToolCall
	ToolCallID    string
	Name          string
	IsError       bool
}

// MarshalJSON encodes LLMMessage using only the fields permitted for its Role
// under the canonical v1 contract.
func (m LLMMessage) MarshalJSON() ([]byte, error) {
	role := normalizeMessageRole(m.Role)
	switch role {
	case RoleSystem, RoleDeveloper, RoleUser:
		if len(m.ContentBlocks) > 0 {
			return marshalJSON(struct {
				Role    MessageRole    `json:"role"`
				Content []ContentBlock `json:"content"`
			}{
				Role:    role,
				Content: m.ContentBlocks,
			})
		}
		return marshalJSON(struct {
			Role    MessageRole `json:"role"`
			Content string      `json:"content"`
		}{
			Role:    role,
			Content: m.Content,
		})
	case RoleAssistant:
		toolCalls := normalizeToolCalls(m.ToolCalls)
		if len(m.ContentBlocks) > 0 {
			return marshalJSON(struct {
				Role      MessageRole    `json:"role"`
				Content   []ContentBlock `json:"content"`
				ToolCalls []LLMToolCall  `json:"tool_calls,omitempty"`
			}{
				Role:      RoleAssistant,
				Content:   m.ContentBlocks,
				ToolCalls: toolCalls,
			})
		}
		return marshalJSON(struct {
			Role      MessageRole   `json:"role"`
			Content   string        `json:"content"`
			ToolCalls []LLMToolCall `json:"tool_calls,omitempty"`
		}{
			Role:      RoleAssistant,
			Content:   m.Content,
			ToolCalls: toolCalls,
		})
	case RoleTool:
		return marshalJSON(struct {
			Role       MessageRole `json:"role"`
			ToolCallID string      `json:"tool_call_id"`
			Name       string      `json:"name"`
			Content    string      `json:"content"`
			IsError    bool        `json:"is_error"`
		}{
			Role:       RoleTool,
			ToolCallID: normalizeSingleLine(m.ToolCallID),
			Name:       normalizeSingleLine(m.Name),
			Content:    m.Content,
			IsError:    m.IsError,
		})
	default:
		return marshalJSON(struct {
			Role    MessageRole `json:"role"`
			Content string      `json:"content"`
		}{
			Role:    RoleUser,
			Content: m.Content,
		})
	}
}

// LLMToolDefinition describes a tool exposed to the model during a generation.
type LLMToolDefinition struct {
	Name        string
	Description string
	Parameters  map[string]any
}

type wireToolDefinition struct {
	Name        string  `json:"name"`
	Description string  `json:"description,omitempty"`
	Parameters  rawJSON `json:"parameters,omitempty"`
}

// Document is a document returned by retrieval or passed through a reranker.
type Document struct {
	ID       string
	Content  string
	Score    *float64
	Metadata map[string]any
}

type wireDocument struct {
	ID       string   `json:"id,omitempty"`
	Content  string   `json:"content"`
	Score    *float64 `json:"score,omitempty"`
	Metadata rawJSON  `json:"metadata,omitempty"`
}

// Usage is the token usage of one generation or embedding call. Set only the
// fields the provider returned, with [Tokens]: a nil field is omitted, and an
// explicit zero is sent, so Lemma can tell "zero tokens" from "not reported".
type Usage struct {
	InputTokens              *int64
	OutputTokens             *int64
	CacheReadInputTokens     *int64
	CacheCreationInputTokens *int64
	ReasoningOutputTokens    *int64
	AudioInputTokens         *int64
	AudioOutputTokens        *int64
}

// Tokens returns a pointer to n for a [Usage] field or [ContentBlock.ByteLength].
func Tokens[T ~int | ~int32 | ~int64 | ~uint | ~uint32 | ~uint64](n T) *int64 {
	value := int64(n)
	return &value
}

// Bool returns a pointer to v for optional boolean fields such as
// [SpanOptions.GuardrailTriggered].
func Bool(v bool) *bool {
	return &v
}

// Float64 returns a pointer to v for optional float fields such as
// [SpanOptions.TimeToFirstTokenMs] and [Document.Score].
func Float64(v float64) *float64 {
	return &v
}

// BeforeSend inspects or modifies a canonical ingest payload map before it is
// serialized and sent. Return nil to drop the trace without sending it.
type BeforeSend func(payload map[string]any) map[string]any

func copyNonNegativeInt64(value *int64) *int64 {
	if value == nil || *value < 0 {
		return nil
	}
	copied := *value
	return &copied
}

func copyNonNegativeFloat64(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	copied := *value
	return &copied
}

// clampTTFT enforces 0 <= time_to_first_token_ms <= duration_ms when duration
// is known, returning a fresh copy without mutating the source value.
func clampTTFT(ttft *float64, durationMs *int64) *float64 {
	copied := copyNonNegativeFloat64(ttft)
	if copied == nil {
		return nil
	}
	if durationMs != nil {
		maxTTFT := float64(*durationMs)
		if maxTTFT < 0 {
			maxTTFT = 0
		}
		if *copied > maxTTFT {
			*copied = maxTTFT
		}
	}
	return copied
}

func copyFiniteFloat64(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return nil
	}
	copied := *value
	return &copied
}

func copyBool(value *bool) *bool {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}

// snapshotMessages serializes canonical messages immediately, resolving any
// omitted role: "tool" name from earlier matching assistant tool_calls[].name,
// dropping tool messages whose required tool_call_id or name cannot be resolved,
// and applying the 65,536-rune string cap exactly once.
func snapshotMessages(messages []LLMMessage) rawJSON {
	if len(messages) == 0 {
		return nil
	}
	resolved := make([]LLMMessage, 0, len(messages))
	callNames := make(map[string]string)
	for _, msg := range messages {
		copyMsg := msg
		copyMsg.Role = normalizeMessageRole(msg.Role)
		if len(msg.ContentBlocks) > 0 {
			copyMsg.ContentBlocks = append([]ContentBlock(nil), msg.ContentBlocks...)
		}
		if len(msg.ToolCalls) > 0 {
			copyMsg.ToolCalls = normalizeToolCalls(msg.ToolCalls)
			if copyMsg.Role == RoleAssistant {
				for _, tc := range copyMsg.ToolCalls {
					callNames[tc.ID] = tc.Name
				}
			}
		}
		if copyMsg.Role == RoleTool {
			copyMsg.ToolCallID = normalizeSingleLine(copyMsg.ToolCallID)
			copyMsg.Name = normalizeSingleLine(copyMsg.Name)
			if copyMsg.Name == "" && copyMsg.ToolCallID != "" {
				if inferred, ok := callNames[copyMsg.ToolCallID]; ok {
					copyMsg.Name = inferred
				}
			}
			if copyMsg.ToolCallID == "" || copyMsg.Name == "" {
				continue
			}
		}
		resolved = append(resolved, copyMsg)
	}
	if len(resolved) == 0 {
		return nil
	}
	encoded, err := marshalJSON(resolved)
	if err != nil {
		return nil
	}
	capped, err := capStrings(encoded)
	if err != nil {
		return encoded
	}
	return capped
}

func snapshotToolDefinitions(tools []LLMToolDefinition) rawJSON {
	if len(tools) == 0 {
		return nil
	}
	wire := make([]wireToolDefinition, 0, len(tools))
	for _, tool := range tools {
		name := normalizeSingleLine(tool.Name)
		if name == "" {
			continue
		}
		wire = append(wire, wireToolDefinition{
			Name:        name,
			Description: capText(tool.Description),
			Parameters:  snapshotMapObject(tool.Parameters),
		})
	}
	if len(wire) == 0 {
		return nil
	}
	encoded, err := marshalJSON(wire)
	if err != nil {
		return nil
	}
	return encoded
}

func snapshotDocuments(docs []Document) rawJSON {
	if len(docs) == 0 {
		return nil
	}
	wire := make([]wireDocument, len(docs))
	for i, doc := range docs {
		wire[i] = wireDocument{
			ID:       normalizeNonBlank(doc.ID),
			Content:  capText(doc.Content),
			Score:    copyFiniteFloat64(doc.Score),
			Metadata: snapshotMapObject(doc.Metadata),
		}
	}
	encoded, err := marshalJSON(wire)
	if err != nil {
		return nil
	}
	return encoded
}

var _ json.Marshaler = ContentBlock{}
var _ json.Marshaler = LLMMessage{}
