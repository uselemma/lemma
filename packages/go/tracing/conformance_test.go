package lemma

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestConformanceAllSevenSpanKinds verifies that a single trace exercising all
// 7 closed span kinds emits clean top-level canonical v1 fields (no pre-flattened
// OpenInference/OTel attribute aliases) and validates against
// contract/trace-contract.v1.schema.json.
func TestConformanceAllSevenSpanKinds(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)

	ctx, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:        "docs-rag-agent",
		Input:       "How do I configure trace retention?",
		ThreadID:    "thread-docs-19",
		UserID:      "user-42",
		Environment: "staging",
		Tags:        []string{" rag ", "docs", "", "bad\ntag"},
		Metadata:    map[string]any{"surface": "web"},
	})

	clock.advance(10 * time.Millisecond)
	_, guard := StartGuardrail(ctx, SpanOptions{
		Name:  "prompt-injection-check",
		Input: "How do I configure trace retention?",
	})
	clock.advance(45 * time.Millisecond)
	guard.End(SpanEnd{
		Output:             map[string]any{"allowed": true, "category": "none"},
		GuardrailTriggered: Bool(false),
		Status:             StatusOK,
	})

	clock.advance(5 * time.Millisecond)
	stepCtx, step := StartSpan(ctx, SpanOptions{
		Name:          "retrieve-and-rank",
		Input:         map[string]any{"query": "trace retention configuration"},
		InputMimeType: "application/json",
	})

	clock.advance(5 * time.Millisecond)
	_, embed := StartEmbedding(stepCtx, SpanOptions{
		Name:                          "embed-query",
		EmbeddingModelName:            "text-embedding-3-small",
		Provider:                      "openai",
		EmbeddingInvocationParameters: map[string]any{"dimensions": 1536, "encoding_format": "float"},
		Input:                         "trace retention configuration",
	})
	clock.advance(120 * time.Millisecond)
	embed.End(SpanEnd{
		Model:  "should-not-override-start-alias",
		Usage:  &Usage{InputTokens: Tokens(18)},
		Status: StatusOK,
	})

	clock.advance(5 * time.Millisecond)
	_, retrieval := StartRetrieval(stepCtx, SpanOptions{
		Name:  "vector-search",
		Input: map[string]any{"query": "trace retention configuration", "top_k": 2},
	})
	clock.advance(150 * time.Millisecond)
	retrieval.End(SpanEnd{
		RetrievalDocuments: []Document{
			{
				ID:       "doc-retention-1",
				Content:  "Configure trace retention in Settings > Retention. Default is 30 days.",
				Score:    Float64(0.94),
				Metadata: map[string]any{"source": "/platform/traces", "section": "retention"},
			},
			{
				ID:       "   ", // blank ID must be omitted
				Content:  "Enterprise plans support custom retention windows up to 365 days.",
				Score:    Float64(-0.15), // negative finite score allowed
				Metadata: map[string]any{"source": "/platform/overview", "nan": math.NaN()},
			},
		},
		Status: StatusOK,
	})

	clock.advance(5 * time.Millisecond)
	_, rerank := StartReranker(stepCtx, SpanOptions{
		Name:              "rerank-candidates",
		RerankerModelName: "rerank-v3.5",
		Provider:          "cohere",
		Input:             "trace retention configuration",
		RerankerInputDocuments: []Document{
			{ID: "doc-retention-1", Content: "Configure trace retention in Settings > Retention.", Score: Float64(0.94)},
			{ID: "doc-pricing-2", Content: "Enterprise plans support custom retention.", Score: Float64(math.NaN())},
		},
	})
	clock.advance(160 * time.Millisecond)
	rerank.End(SpanEnd{
		RerankerOutputDocuments: []Document{
			{ID: "doc-retention-1", Content: "Configure trace retention in Settings > Retention.", Score: Float64(0.98)},
		},
		Status: StatusOK,
	})

	clock.advance(5 * time.Millisecond)
	step.End(SpanEnd{
		Output:         map[string]any{"selected_doc_ids": []string{"doc-retention-1"}},
		OutputMimeType: "application/json",
		Status:         StatusOK,
	})

	clock.advance(10 * time.Millisecond)
	_, gen := StartGeneration(ctx, SpanOptions{
		Name:                     "synthesize-answer",
		Model:                    "claude-sonnet-4-5",
		Provider:                 "anthropic",
		PromptTemplate:           "Answer using {{source}}.",
		PromptTemplateVariables:  map[string]any{"source": "docs"},
		PromptTemplateVersion:    "  ", // blank falls back to alias
		LLMPromptTemplateVersion: "v2",
		LLMInputMessages: []LLMMessage{
			{Role: RoleSystem, Content: "Answer using only the provided documentation excerpts."},
			{Role: RoleUser, Content: "How do I configure trace retention?"},
		},
	})
	clock.advance(1270 * time.Millisecond)
	gen.End(SpanEnd{
		LLMOutputMessages: []LLMMessage{
			{Role: RoleAssistant, Content: "Set retention per project under Settings > Retention."},
		},
		Usage:              &Usage{InputTokens: Tokens(185), OutputTokens: Tokens(22)},
		FinishReason:       FinishReasonStop,
		TimeToFirstTokenMs: Float64(240),
		Status:             StatusOK,
	})

	clock.advance(10 * time.Millisecond)
	_, tool := StartTool(ctx, SpanOptions{
		Name:            "send_user_reply",
		ToolName:        "send_user_reply",
		ToolCallID:      "  call_notify_1  ",
		ToolDescription: "Deliver final reply to user.",
		ToolParameters:  map[string]any{"type": "object"},
		Input:           map[string]any{"text": "Set retention per project under Settings > Retention."},
	})
	clock.advance(110 * time.Millisecond)
	tool.End(SpanEnd{
		Output:            map[string]any{"delivered": true},
		UserFacingMessage: "Set retention per project under Settings > Retention.",
		Status:            StatusOK,
	})

	clock.advance(10 * time.Millisecond)
	if err := trace.End(TraceEnd{
		Output: "Set retention per project under Settings > Retention.",
		Status: StatusOK,
	}); err != nil {
		t.Fatal(err)
	}

	rawBody := fake.sent()[0].body
	validator.assertValidPayload(t, rawBody)

	payload := fake.payload(t)
	if payload.SchemaVersion != 1 {
		t.Errorf("schema_version = %d, want 1", payload.SchemaVersion)
	}
	if payload.Trace.Environment != "staging" {
		t.Errorf("environment = %q, want staging", payload.Trace.Environment)
	}
	equalStrings(t, payload.Trace.Tags, []string{"rag", "docs"})

	seenTypes := map[string]bool{}
	forbiddenLegacyAttrs := []string{
		"llm.model_name", "gen_ai.request.model", "ai.model.id",
		"llm.provider", "llm.system", "gen_ai.system",
		"gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens",
		"llm.token_count.prompt", "llm.token_count.completion",
		"llm.invocation_parameters", "llm.tools",
		"llm.input_messages.0.message.role", "llm.output_messages.0.message.role",
		"llm.prompt_template.template", "tool.description", "tool.parameters",
		"lemma.tool.kind", "lemma.tool.message",
		"input.mime_type", "output.mime_type",
		"embedding.model_name", "reranker.model_name",
	}
	for _, span := range payload.Trace.Spans {
		seenTypes[span.Type] = true
		for _, legacyKey := range forbiddenLegacyAttrs {
			if _, present := span.Attributes[legacyKey]; present {
				t.Errorf("span %q must not pre-flatten legacy attribute %q", span.Name, legacyKey)
			}
		}
		if span.Attributes["lemma.sdk.language"] != "go" || span.Attributes["lemma.sdk.integration"] != "manual" {
			t.Errorf("span %q missing provenance attributes: %v", span.Name, span.Attributes)
		}
	}
	for _, wantType := range []SpanType{
		SpanTypeGeneration, SpanTypeTool, SpanTypeRetrieval,
		SpanTypeEmbedding, SpanTypeReranker, SpanTypeGuardrail, SpanTypeSpan,
	} {
		if !seenTypes[string(wantType)] {
			t.Errorf("missing span type %q", wantType)
		}
	}

	guardSpan := payload.span(t, "prompt-injection-check")
	if guardSpan.GuardrailTriggered == nil || *guardSpan.GuardrailTriggered != false {
		t.Errorf("guardrail_triggered = %v, want false", guardSpan.GuardrailTriggered)
	}
	embedSpan := payload.span(t, "embed-query")
	if embedSpan.Model != "text-embedding-3-small" || embedSpan.Provider != "openai" {
		t.Errorf("embedding model/provider = %q/%q (start alias must win over end.Model)", embedSpan.Model, embedSpan.Provider)
	}
	retrievalSpan := payload.span(t, "vector-search")
	if len(retrievalSpan.RetrievalDocuments) != 2 {
		t.Errorf("retrieval_documents len = %d, want 2", len(retrievalSpan.RetrievalDocuments))
	}
	if _, hasID := retrievalSpan.RetrievalDocuments[1]["id"]; hasID {
		t.Errorf("blank document id must be omitted")
	}
	if retrievalSpan.RetrievalDocuments[1]["score"] != -0.15 {
		t.Errorf("negative finite score = %v, want -0.15", retrievalSpan.RetrievalDocuments[1]["score"])
	}
	rerankSpan := payload.span(t, "rerank-candidates")
	if rerankSpan.Model != "rerank-v3.5" || rerankSpan.Provider != "cohere" ||
		len(rerankSpan.RerankerInputDocuments) != 2 || len(rerankSpan.RerankerOutputDocuments) != 1 {
		t.Errorf("reranker span = %+v", rerankSpan)
	}
	genSpan := payload.span(t, "synthesize-answer")
	if genSpan.Provider != "anthropic" || genSpan.FinishReason != "stop" ||
		genSpan.PromptTemplateVersion != "v2" ||
		genSpan.TimeToFirstTokenMs == nil || *genSpan.TimeToFirstTokenMs != 240 {
		t.Errorf("generation span = %+v", genSpan)
	}
	if genSpan.Input != nil || genSpan.Output != nil {
		t.Errorf("generation span should not duplicate llm_input/output_messages into input/output")
	}
	toolSpan := payload.span(t, "send_user_reply")
	if toolSpan.ToolCallID != "call_notify_1" || toolSpan.UserFacingMessage == "" {
		t.Errorf("tool span = %+v", toolSpan)
	}
}

// TestConformanceParallelToolCallsAndReplayedHistory verifies parallel tool
// calls with ToolCallID (trimmed non-blank; blank omitted), replayed role: "tool"
// messages with is_error: false and is_error: true, and automatic tool name
// resolution from the earlier assistant tool_calls entry.
func TestConformanceParallelToolCallsAndReplayedHistory(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)

	ctx, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:        "support-agent",
		Input:       "Weather in Paris and status of order #1843?",
		Environment: "production",
	})

	gen1Ctx, gen1 := StartGeneration(ctx, SpanOptions{
		Name:                 "chat gpt-4o",
		Model:                "gpt-4o",
		Provider:             "openai",
		InvocationParameters: map[string]any{"temperature": 0.2, "max_tokens": 1024},
		Tools: []LLMToolDefinition{
			{
				Name:        "get_weather",
				Description: "Fetch current weather for a city.",
				Parameters:  map[string]any{"type": "object", "properties": map[string]any{"city": map[string]any{"type": "string"}}},
			},
			{
				Name:        "lookup_order",
				Description: "Look up an order by ID.",
				Parameters:  map[string]any{"type": "object", "properties": map[string]any{"orderId": map[string]any{"type": "string"}}},
			},
		},
		LLMInputMessages: []LLMMessage{
			{Role: RoleSystem, Content: "You are a support agent."},
			{Role: RoleDeveloper, Content: "Call tools in parallel."},
			{Role: RoleUser, Content: "Weather in Paris and status of order #1843?"},
		},
	})
	clock.advance(500 * time.Millisecond)
	assistantCalls := LLMMessage{
		Role:    RoleAssistant,
		Content: "",
		ToolCalls: []LLMToolCall{
			{ID: " call_weather_1 ", Name: " get_weather ", Arguments: `{"city":"Paris"}`},
			{ID: "call_order_1", Name: "lookup_order", Arguments: `{"orderId":"1843"}`},
		},
	}
	gen1.End(SpanEnd{
		LLMOutputMessages:  []LLMMessage{assistantCalls},
		Usage:              &Usage{InputTokens: Tokens(410), OutputTokens: Tokens(48), CacheReadInputTokens: Tokens(0)},
		FinishReason:       FinishReasonToolCalls,
		TimeToFirstTokenMs: Float64(180),
		Status:             StatusOK,
	})

	clock.advance(10 * time.Millisecond)
	_, weatherTool := StartTool(gen1Ctx, SpanOptions{
		Name:       "get_weather",
		ToolName:   "get_weather",
		ToolCallID: "  call_weather_1  ",
		Input:      map[string]any{"city": "Paris"},
	})
	_, orderTool := StartTool(gen1Ctx, SpanOptions{
		Name:       "lookup_order",
		ToolName:   "lookup_order",
		ToolCallID: "call_order_1",
		Input:      map[string]any{"orderId": "1843"},
	})
	_, blankIDTool := StartTool(gen1Ctx, SpanOptions{
		Name:       "audit_log",
		ToolName:   "audit_log",
		ToolCallID: "   ", // blank must be omitted
		Input:      map[string]any{"event": "parallel_lookup"},
	})
	clock.advance(15 * time.Millisecond)
	orderTool.End(SpanEnd{Error: errors.New("order not found"), Output: "should be omitted"})
	clock.advance(165 * time.Millisecond)
	weatherTool.End(SpanEnd{Output: map[string]any{"temp": 18, "unit": "C"}, Status: StatusOK})
	blankIDTool.End(SpanEnd{Output: "logged", Status: StatusOK})

	clock.advance(10 * time.Millisecond)
	_, gen2 := StartGeneration(ctx, SpanOptions{
		Name:     "chat gpt-4o final",
		Model:    "gpt-4o",
		Provider: "openai",
		LLMInputMessages: []LLMMessage{
			{Role: RoleSystem, Content: "You are a support agent."},
			{Role: RoleUser, Content: "Weather in Paris and status of order #1843?"},
			assistantCalls,
			// Name omitted intentionally to verify automatic resolution from assistantCalls.
			{Role: RoleTool, ToolCallID: "call_weather_1", Content: `{"temp":18,"unit":"C"}`, IsError: false},
			{Role: RoleTool, ToolCallID: "call_order_1", Name: "lookup_order", Content: "order not found", IsError: true},
		},
	})
	clock.advance(600 * time.Millisecond)
	gen2.End(SpanEnd{
		LLMOutputMessages: []LLMMessage{
			{
				Role: RoleAssistant,
				ContentBlocks: []ContentBlock{
					ReasoningBlock("Weather succeeded; order lookup failed."),
					TextBlock("It is 18°C in Paris, and I could not find order #1843."),
				},
			},
		},
		Usage: &Usage{
			InputTokens:              Tokens(1200),
			OutputTokens:             Tokens(340),
			CacheReadInputTokens:     Tokens(800),
			CacheCreationInputTokens: Tokens(0),
			ReasoningOutputTokens:    Tokens(120),
		},
		FinishReason: FinishReasonStop,
		Status:       StatusOK,
	})

	if err := trace.End(TraceEnd{
		Output: "It is 18°C in Paris, and I could not find order #1843.",
		Status: StatusOK,
	}); err != nil {
		t.Fatal(err)
	}

	rawBody := fake.sent()[0].body
	validator.assertValidPayload(t, rawBody)

	payload := fake.payload(t)
	if w := payload.span(t, "get_weather"); w.ToolCallID != "call_weather_1" {
		t.Errorf("weather tool_call_id = %q, want call_weather_1", w.ToolCallID)
	}
	if o := payload.span(t, "lookup_order"); o.ToolCallID != "call_order_1" || o.Status != "ERROR" || o.Error != "order not found" || o.Output != nil {
		t.Errorf("failed order tool = %+v", o)
	}
	if a := payload.span(t, "audit_log"); a.ToolCallID != "" {
		t.Errorf("blank tool_call_id must be omitted, got %q", a.ToolCallID)
	}
	gen2Span := payload.span(t, "chat gpt-4o final")
	if len(gen2Span.LLMInputMessages) != 5 {
		t.Fatalf("gen2 llm_input_messages len = %d, want 5", len(gen2Span.LLMInputMessages))
	}
	replayedWeather := gen2Span.LLMInputMessages[3]
	if replayedWeather["name"] != "get_weather" || replayedWeather["is_error"] != false || replayedWeather["tool_call_id"] != "call_weather_1" {
		t.Errorf("replayed weather message = %v", replayedWeather)
	}
	replayedOrder := gen2Span.LLMInputMessages[4]
	if replayedOrder["name"] != "lookup_order" || replayedOrder["is_error"] != true || replayedOrder["tool_call_id"] != "call_order_1" {
		t.Errorf("replayed order message = %v", replayedOrder)
	}
}

// TestConformanceMultimodalBlocksAndOmitVsZeroUsage verifies all 5 content
// block types (including stripping inline data: URIs and invalid URIs on image
// blocks) and all 7 token usage fields with omit-vs-zero semantics.
func TestConformanceMultimodalBlocksAndOmitVsZeroUsage(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)

	_, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:  "claims-intake-agent",
		Input: "Summarize attachments.",
	})
	gen := trace.StartGeneration(SpanOptions{
		Name:     "analyze-attachments",
		Model:    "gpt-4o",
		Provider: "openai",
		LLMInputMessages: []LLMMessage{
			{
				Role: RoleUser,
				ContentBlocks: []ContentBlock{
					TextBlock("Summarize the photo, PDF, and voicemail."),
					ImageBlock("image/png", "https://storage.example.com/receipt.png", Tokens(48210)),
					// Inline data: URI and invalid space-containing URI must be stripped.
					ImageBlock("image/jpeg", "data:image/jpeg;base64,/9j/4AAQ", Tokens(1024)),
					ImageBlock("image/webp", "https://example.com/my photo.webp", Tokens(-5)),
					FileBlock("application/pdf", "invoice-1843.pdf", Tokens(120400)),
					AudioBlock("audio/mpeg", "voicemail-1843.mp3", Tokens(314572)),
				},
			},
		},
	})
	clock.advance(250 * time.Millisecond)
	gen.End(SpanEnd{
		LLMOutputMessages: []LLMMessage{
			{
				Role: RoleAssistant,
				ContentBlocks: []ContentBlock{
					ReasoningBlock("All three attachments match order #1843."),
					TextBlock("Receipt is $84.20 for order #1843."),
				},
			},
		},
		Usage: &Usage{
			InputTokens:           Tokens(940),
			OutputTokens:          Tokens(95),
			AudioInputTokens:      Tokens(310),
			AudioOutputTokens:     Tokens(0), // explicit zero preserved
			ReasoningOutputTokens: Tokens(42),
			// CacheReadInputTokens & CacheCreationInputTokens nil -> omitted
		},
		FinishReason:       FinishReasonStop,
		TimeToFirstTokenMs: Float64(0), // explicit zero preserved
	})
	if err := trace.End(TraceEnd{Output: "Receipt is $84.20 for order #1843."}); err != nil {
		t.Fatal(err)
	}

	rawBody := fake.sent()[0].body
	validator.assertValidPayload(t, rawBody)

	if bytes.Contains(rawBody, []byte("data:image/jpeg")) || bytes.Contains(rawBody, []byte("my photo.webp")) {
		t.Errorf("disallowed image URIs must never be emitted on the wire")
	}
	genSpan := fake.payload(t).span(t, "analyze-attachments")
	if _, ok := genSpan.Usage["cache_read_input_tokens"]; ok {
		t.Errorf("omitted usage field must not be present")
	}
	if v, ok := genSpan.Usage["audio_output_tokens"]; !ok || v != 0 {
		t.Errorf("explicit zero audio_output_tokens must be preserved, got %v (present=%v)", v, ok)
	}
	if genSpan.Usage["audio_input_tokens"] != 310 {
		t.Errorf("audio_input_tokens = %d, want 310", genSpan.Usage["audio_input_tokens"])
	}
	if genSpan.TimeToFirstTokenMs == nil || *genSpan.TimeToFirstTokenMs != 0 {
		t.Errorf("explicit zero TTFT must be preserved, got %v", genSpan.TimeToFirstTokenMs)
	}
}

// TestConformanceErrorPrecedence verifies that output is always omitted when
// status is ERROR or error is non-empty (on both trace and spans), that Error
// overrides StatusOK, and that finish_reason="error" sets status="ERROR" and
// non-empty error while omitting output.
func TestConformanceErrorPrecedence(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)

	_, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:   "checkout-agent",
		Input:  "Charge card",
		Output: "pre-populated output that must be omitted on error",
	})
	trace.RecordTool(SpanOptions{
		Name:       "charge_card",
		ToolCallID: "call_charge_1",
		Input:      map[string]any{"orderId": "1843"},
		Output:     "must be omitted",
		Status:     StatusOK, // error overrides StatusOK
		Error:      errors.New("gateway timeout"),
	})
	trace.RecordGeneration(SpanOptions{
		Name:             "draft-notice",
		Model:            "gpt-4o",
		Provider:         "openai",
		LLMInputMessages: []LLMMessage{{Role: RoleUser, Content: "Explain timeout"}},
		Output:           "must be omitted on finish_reason=error",
		FinishReason:     FinishReasonError,
	})
	trace.RecordGeneration(SpanOptions{
		Name:             "draft-notice-explicit-err",
		Model:            "gpt-4o",
		Provider:         "openai",
		LLMInputMessages: []LLMMessage{{Role: RoleUser, Content: "Retry"}},
		FinishReason:     FinishReasonError,
		Error:            errors.New("upstream reset"),
	})
	trace.RecordSpan(SpanOptions{
		Name:         "status-error-no-message",
		Output:       "must be omitted on StatusError",
		Status:       StatusError,
		FinishReason: FinishReasonError, // ignored on non-generation span
	})

	if err := trace.End(TraceEnd{
		Output: "must also be omitted",
		Status: StatusOK, // error overrides StatusOK
		Error:  errors.New("checkout failed"),
	}); err != nil {
		t.Fatal(err)
	}

	rawBody := fake.sent()[0].body
	validator.assertValidPayload(t, rawBody)

	payload := fake.payload(t)
	if payload.Trace.Status != "ERROR" || payload.Trace.Error != "checkout failed" || payload.Trace.Output != nil {
		t.Errorf("trace error precedence broken: status=%q error=%q output=%v", payload.Trace.Status, payload.Trace.Error, payload.Trace.Output)
	}
	if tool := payload.span(t, "charge_card"); tool.Status != "ERROR" || tool.Output != nil {
		t.Errorf("tool error precedence broken: %+v", tool)
	}
	if gen := payload.span(t, "draft-notice"); gen.Status != "ERROR" || gen.Error == "" || gen.Output != nil || gen.FinishReason != "error" {
		t.Errorf("generation finish_reason=error broken: %+v", gen)
	}
	if gen := payload.span(t, "draft-notice-explicit-err"); gen.Error != "upstream reset" {
		t.Errorf("explicit error must be kept on finish_reason=error, got %q", gen.Error)
	}
	if s := payload.span(t, "status-error-no-message"); s.Status != "ERROR" || s.Output != nil || s.FinishReason != "" {
		t.Errorf("status-error span must omit output and non-generation finish_reason: %+v", s)
	}
}

// TestConformanceAdversarialInputsStaySchemaValid feeds hostile/edge-case
// values (blank/multiline tool call IDs, unresolvable tool replay messages,
// unknown roles, >65k tool arguments, negative usage/TTFT, non-object params,
// empty integration attr, >32 tags, BOM-padded strings) and verifies the wire
// output remains 100% valid against contract/trace-contract.v1.schema.json.
func TestConformanceAdversarialInputsStaySchemaValid(t *testing.T) {
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)

	longArgs := `{"data":"` + strings.Repeat("a", traceStringMaxLength+50) + `"}`
	tags := make([]string, 0, 40)
	for i := 0; i < 40; i++ {
		tags = append(tags, fmt.Sprintf("tag-%02d", i))
	}
	tags = append(tags, strings.Repeat("x", 65), "\uFEFFtrimmed-bom")

	_, trace := client.StartTrace(context.Background(), TraceOptions{
		Name:        "\uFEFFadversarial-agent",
		Release:     strings.Repeat("é", 201), // >200 runes -> falls back to client.release
		Environment: "\uFEFFstaging",
		Tags:        tags,
	})

	parent := trace.StartSpan(SpanOptions{Name: "parent"})
	// Whitespace-only ParentID must still inherit parent.ID rather than detaching.
	child := parent.StartGeneration(SpanOptions{
		Name:                    "gen-adversarial",
		ParentID:                "   ",
		Model:                   "gpt-4o",
		Provider:                "openai",
		InvocationParameters:    []string{"not-an-object"}, // must be omitted
		PromptTemplateVariables: "not-an-object",           // must be omitted
		FinishReason:            FinishReason("end_turn"),  // normalized to "other"
		TimeToFirstTokenMs:      Float64(-10),              // negative -> omitted
		Usage: &Usage{
			InputTokens:  Tokens(-1),
			OutputTokens: Tokens(-5),
		},
		Attributes: map[string]any{
			"lemma.sdk.integration": "",   // empty -> fallback to "manual"
			"lemma.sdk.language":    "ts", // always forced to "go"
		},
		LLMInputMessages: []LLMMessage{
			{Role: MessageRole("unknown_role"), ContentBlocks: []ContentBlock{TextBlock("kept blocks")}},
			{Role: "", ContentBlocks: []ContentBlock{TextBlock("empty role blocks")}},
			{
				Role:    RoleAssistant,
				Content: "",
				ToolCalls: []LLMToolCall{
					{ID: "  ", Name: "bad_id", Arguments: "{}"},
					{ID: "call_bad_name", Name: "bad\nname", Arguments: "{}"},
					{ID: "call_big", Name: "big_tool", Arguments: longArgs},
				},
			},
			// Unresolvable tool message (no matching assistant call & blank Name) -> dropped.
			{Role: RoleTool, ToolCallID: "unknown_id", Name: "   ", Content: "dropped", IsError: false},
			// Blank tool_call_id -> dropped.
			{Role: RoleTool, ToolCallID: "  ", Name: "fn", Content: "dropped", IsError: true},
			// Valid resolved tool message -> kept.
			{Role: RoleTool, ToolCallID: "call_big", Content: "ok", IsError: false},
		},
	})
	child.End(SpanEnd{
		Usage: &Usage{
			InputTokens:  Tokens(-1), // negative omitted
			OutputTokens: Tokens(12), // valid kept
		},
	})
	parent.End(SpanEnd{})

	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}

	rawBody := fake.sent()[0].body
	validator.assertValidPayload(t, rawBody)

	payload := fake.payload(t)
	if payload.Trace.Name != "adversarial-agent" || payload.Trace.Environment != "staging" || payload.Trace.Release != "1.8.3" {
		t.Errorf("trace normalization failed: %+v", payload.Trace)
	}
	if len(payload.Trace.Tags) != 32 {
		t.Errorf("tags len = %d, want 32", len(payload.Trace.Tags))
	}
	gen := payload.span(t, "gen-adversarial")
	if gen.ParentID != parent.ID() {
		t.Errorf("whitespace ParentID should inherit parent.ID(), got %q want %q", gen.ParentID, parent.ID())
	}
	if gen.FinishReason != "other" {
		t.Errorf("finish_reason = %q, want other", gen.FinishReason)
	}
	if gen.TimeToFirstTokenMs != nil || gen.InvocationParameters != nil || gen.PromptTemplateVariables != nil {
		t.Errorf("invalid optional fields should be omitted: ttft=%v inv=%v vars=%v", gen.TimeToFirstTokenMs, gen.InvocationParameters, gen.PromptTemplateVariables)
	}
	if gen.Attributes["lemma.sdk.integration"] != "manual" || gen.Attributes["lemma.sdk.language"] != "go" {
		t.Errorf("provenance attributes = %v", gen.Attributes)
	}
	if len(gen.Usage) != 1 || gen.Usage["output_tokens"] != 12 {
		t.Errorf("usage = %v, want only output_tokens=12", gen.Usage)
	}
	// Expect 4 messages: unknown_role->user, empty->user, assistant (with only call_big), valid tool replay.
	if len(gen.LLMInputMessages) != 4 {
		t.Fatalf("llm_input_messages len = %d, want 4: %v", len(gen.LLMInputMessages), gen.LLMInputMessages)
	}
	assistantCalls := gen.LLMInputMessages[2]["tool_calls"].([]any)
	if len(assistantCalls) != 1 {
		t.Fatalf("expected 1 valid tool_call after filtering invalid ones, got %d", len(assistantCalls))
	}
	// Verify >65k tool call arguments were truncated ONCE (not double-truncated).
	gotArgs := assistantCalls[0].(map[string]any)["arguments"].(string)
	wantSuffix := fmt.Sprintf("…[truncated %d chars]", len(longArgs)-traceStringMaxLength)
	if !strings.HasSuffix(gotArgs, wantSuffix) {
		t.Errorf("tool_call arguments must be truncated exactly once with suffix %q, got tail %q",
			wantSuffix, gotArgs[len(gotArgs)-30:])
	}
}

// TestConformanceTruncationDedupBeforeSendAndGzip verifies MaxPayloadBytes
// (__lemma_truncated__), DeduplicateSpanInputs (__lemma_deduplicated__),
// BeforeSend (modify, drop, retry-once, concurrent End, unserializable return),
// and Gzip (Content-Encoding: gzip), ensuring every emitted payload validates
// against contract/trace-contract.v1.schema.json.
func TestConformanceTruncationDedupBeforeSendAndGzip(t *testing.T) {
	validator := loadTraceContractValidator(t)

	t.Run("dedup, payload cap (preview/item_count/key_count/tools/docs), before_send modify, and gzip retry", func(t *testing.T) {
		fake := newIngest(t, http.StatusServiceUnavailable)
		hookCalls := 0
		client, err := NewClient(Config{
			APIKey:                "sk_test_key",
			ProjectID:             testProjectID,
			BaseURL:               fake.server.URL,
			Environment:           "production",
			DeduplicateSpanInputs: true,
			MaxPayloadBytes:       3000,
			Gzip:                  true,
			BeforeSend: func(payload map[string]any) map[string]any {
				hookCalls++
				traceMap := payload["trace"].(map[string]any)
				traceMap["user_id"] = "redacted-user"
				return payload
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		client.sleep = func(time.Duration) {}

		sharedInput := map[string]any{"bundle_id": "bundle-9921", "blob": strings.Repeat("x", 600)}
		ctx, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:   "log-analyzer",
			Input:  "Inspect crash bundle",
			UserID: "real-user-123",
			Metadata: map[string]any{
				"attachment": []byte("0123456789"),
				// Customer metadata key named "name" must still be cappable!
				"name": map[string]any{"k1": strings.Repeat("m", 700), "k2": "v2"},
			},
		})
		parentCtx, parent := StartSpan(ctx, SpanOptions{
			Name:  "analyze-bundle",
			Input: sharedInput,
		})
		child := StartSpanChild(parentCtx, "classify", sharedInput)
		child.End(SpanEnd{
			Output: makeLargeSlice(250),
		})
		gen := parent.StartGeneration(SpanOptions{
			Name:     "summarize",
			Model:    "gpt-4o",
			Provider: "openai",
			Tools: []LLMToolDefinition{
				{Name: "inspect", Description: strings.Repeat("tool doc ", 150)},
			},
			LLMInputMessages: []LLMMessage{
				{
					Role: RoleUser,
					ContentBlocks: []ContentBlock{
						TextBlock(strings.Repeat("log line\n", 400)),
					},
				},
			},
		})
		gen.End(SpanEnd{
			LLMOutputMessages: []LLMMessage{{Role: RoleAssistant, Content: "Three root causes."}},
		})
		parent.End(SpanEnd{
			Output: strings.Repeat("Full parsed crash report ", 300),
		})
		if err := trace.End(TraceEnd{Output: "Done"}); err != nil {
			t.Fatal(err)
		}

		if hookCalls != 1 {
			t.Errorf("BeforeSend must run once even across retries, got %d", hookCalls)
		}
		sent := fake.sent()
		if len(sent) != 2 {
			t.Fatalf("expected 2 requests (1 retry), got %d", len(sent))
		}
		if !bytes.Equal(sent[0].body, sent[1].body) {
			t.Errorf("retried gzipped request must resend identical bytes")
		}
		if got := sent[1].header.Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("Content-Encoding = %q, want gzip", got)
		}
		gr, err := gzip.NewReader(bytes.NewReader(sent[1].body))
		if err != nil {
			t.Fatalf("body is not valid gzip: %v", err)
		}
		decompressed, err := io.ReadAll(gr)
		_ = gr.Close()
		if err != nil {
			t.Fatalf("gunzip body: %v", err)
		}
		if len(decompressed) > 3000 {
			t.Errorf("decompressed payload is %d bytes, expected <= 3000", len(decompressed))
		}

		validator.assertValidPayload(t, decompressed)

		var payload decodedPayload
		if err := json.Unmarshal(decompressed, &payload); err != nil {
			t.Fatal(err)
		}
		if payload.Trace.UserID != "redacted-user" {
			t.Errorf("before_send modification not applied: user_id = %q", payload.Trace.UserID)
		}
		if payload.Trace.Metadata["attachment"] != "[binary 10 bytes]" {
			t.Errorf("binary placeholder = %v", payload.Trace.Metadata["attachment"])
		}
		// Object truncation sentinel with key_count on trace.metadata["name"].
		metaObj, ok := payload.Trace.Metadata["name"].(map[string]any)
		if !ok || metaObj["__lemma_truncated__"] != true || metaObj["key_count"] != float64(2) {
			t.Errorf("expected truncation sentinel with key_count=2 on trace.metadata.name, got %v", payload.Trace.Metadata["name"])
		}

		parentSpan := payload.span(t, "analyze-bundle")
		childSpan := payload.span(t, "classify")
		genSpan := payload.span(t, "summarize")

		// Deduplication sentinel on child input (preserved, not overwritten by truncation).
		childInputMap, ok := childSpan.Input.(map[string]any)
		if !ok || childInputMap["__lemma_deduplicated__"] != true ||
			childInputMap["identical_to"] != "parent.input" || childInputMap["parent_id"] != parentSpan.ID {
			t.Errorf("expected dedup sentinel on child input, got %v", childSpan.Input)
		}
		// Truncation sentinel on parent string output (with preview) and child array output (with item_count).
		parentOutMap, ok := parentSpan.Output.(map[string]any)
		if !ok || parentOutMap["__lemma_truncated__"] != true || parentOutMap["kind"] != "payload_cap" || parentOutMap["preview"] == nil {
			t.Errorf("expected truncation sentinel with preview on parent output, got %v", parentSpan.Output)
		}
		childOutMap, ok := childSpan.Output.(map[string]any)
		if !ok || childOutMap["__lemma_truncated__"] != true || childOutMap["item_count"] != float64(250) {
			t.Errorf("expected truncation sentinel with item_count=250 on child output, got %v", childSpan.Output)
		}
		// Structural keys preserved on generation span.
		if genSpan.Model != "gpt-4o" || genSpan.Provider != "openai" || genSpan.Type != "generation" {
			t.Errorf("structural keys damaged on generation span: %+v", genSpan)
		}
		if genSpan.Attributes["lemma.sdk.language"] != "go" || genSpan.Attributes["lemma.sdk.integration"] != "manual" {
			t.Errorf("provenance attributes damaged: %v", genSpan.Attributes)
		}
	})

	t.Run("before_send returning nil drops trace cleanly under concurrent End", func(t *testing.T) {
		fake := newIngest(t)
		var mu sync.Mutex
		calls := 0
		client, err := NewClient(Config{
			APIKey:    "sk_test_key",
			ProjectID: testProjectID,
			BaseURL:   fake.server.URL,
			BeforeSend: func(payload map[string]any) map[string]any {
				mu.Lock()
				calls++
				mu.Unlock()
				return nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := trace.End(TraceEnd{Output: "secret"}); err != nil {
					t.Errorf("dropping via BeforeSend must return nil, got %v", err)
				}
			}()
		}
		wg.Wait()
		if calls != 1 {
			t.Errorf("BeforeSend called %d times, want 1", calls)
		}
		if len(fake.sent()) != 0 {
			t.Errorf("expected 0 requests when dropped, got %d", len(fake.sent()))
		}
	})

	t.Run("before_send runs outside trace lock and panic becomes error", func(t *testing.T) {
		fake := newIngest(t)
		var traceRef *Trace
		client, err := NewClient(Config{
			APIKey:    "sk_test_key",
			ProjectID: testProjectID,
			BaseURL:   fake.server.URL,
			BeforeSend: func(payload map[string]any) map[string]any {
				traceRef.SetUserID("from-hook")
				panic("hook exploded")
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, traceRef = client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		err = traceRef.End(TraceEnd{})
		if err == nil || !strings.Contains(err.Error(), "panic in payload shaping: hook exploded") {
			t.Errorf("expected panic error from BeforeSend, got %v", err)
		}
		if len(fake.sent()) != 0 {
			t.Errorf("expected 0 requests on BeforeSend panic, got %d", len(fake.sent()))
		}
	})

	t.Run("before_send returning unserializable map returns error", func(t *testing.T) {
		fake := newIngest(t)
		client, err := NewClient(Config{
			APIKey:    "sk_test_key",
			ProjectID: testProjectID,
			BaseURL:   fake.server.URL,
			BeforeSend: func(payload map[string]any) map[string]any {
				payload["bad"] = math.NaN()
				return payload
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		if err := trace.End(TraceEnd{}); err == nil {
			t.Errorf("expected error when BeforeSend returns unserializable map")
		}
		if len(fake.sent()) != 0 {
			t.Errorf("expected 0 requests when serialization fails")
		}
	})

	t.Run("negative MaxPayloadBytes rejected by NewClient", func(t *testing.T) {
		if _, err := NewClient(Config{
			APIKey:          "sk_test_key",
			ProjectID:       testProjectID,
			MaxPayloadBytes: -1,
		}); err == nil {
			t.Errorf("expected error for negative MaxPayloadBytes")
		}
	})
}

func StartSpanChild(ctx context.Context, name string, input any) *Span {
	_, span := StartSpan(ctx, SpanOptions{Name: name, Input: input})
	return span
}

func makeLargeSlice(n int) []any {
	out := make([]any, n)
	for i := 0; i < n; i++ {
		out[i] = "stack-frame-entry-payload-value"
	}
	return out
}
