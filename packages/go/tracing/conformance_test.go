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
	validator.assertValidBehavioralPayload(t, rawBody)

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

	_, gen1 := StartGeneration(ctx, SpanOptions{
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
	toolsCtx, runTools := StartSpan(ctx, SpanOptions{
		Name:  "run-tools",
		Input: assistantCalls.ToolCalls,
	})
	_, weatherTool := StartTool(toolsCtx, SpanOptions{
		Name:       "get_weather",
		ToolName:   "get_weather",
		ToolCallID: "  call_weather_1  ",
		Input:      map[string]any{"city": "Paris"},
	})
	_, orderTool := StartTool(toolsCtx, SpanOptions{
		Name:       "lookup_order",
		ToolName:   "lookup_order",
		ToolCallID: "call_order_1",
		Input:      map[string]any{"orderId": "1843"},
	})
	_, blankIDTool := StartTool(toolsCtx, SpanOptions{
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
	runTools.End(SpanEnd{Status: StatusOK})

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
	validator.assertValidBehavioralPayload(t, rawBody)

	payload := fake.payload(t)
	gen1Span := payload.span(t, "chat gpt-4o")
	runToolsSpan := payload.span(t, "run-tools")
	if gen1Span.DurationMs == nil || *gen1Span.DurationMs != 500 {
		t.Errorf("gen1 duration_ms = %v, want 500", gen1Span.DurationMs)
	}
	if runToolsSpan.DurationMs == nil || *runToolsSpan.DurationMs != 180 {
		t.Errorf("run-tools duration_ms = %v, want 180", runToolsSpan.DurationMs)
	}
	w := payload.span(t, "get_weather")
	o := payload.span(t, "lookup_order")
	a := payload.span(t, "audit_log")
	if w.ParentID != runToolsSpan.ID || o.ParentID != runToolsSpan.ID || a.ParentID != runToolsSpan.ID {
		t.Errorf("parallel tools must nest under run-tools (%s): got %q, %q, %q", runToolsSpan.ID, w.ParentID, o.ParentID, a.ParentID)
	}
	if w.ToolCallID != "call_weather_1" {
		t.Errorf("weather tool_call_id = %q, want call_weather_1", w.ToolCallID)
	}
	if o.ToolCallID != "call_order_1" || o.Status != "ERROR" || o.Error != "order not found" || o.Output != nil {
		t.Errorf("failed order tool = %+v", o)
	}
	if a.ToolCallID != "" {
		t.Errorf("blank tool_call_id must be omitted, got %q", a.ToolCallID)
	}
	gen2Span := payload.span(t, "chat gpt-4o final")
	if len(gen2Span.LLMInputMessages) != 5 {
		t.Fatalf("gen2 llm_input_messages len = %d, want 5", len(gen2Span.LLMInputMessages))
	}
	// Verify full 3-way causal chain: gen1 assistant tool_calls <-> tool spans <-> gen2 replayed role: "tool".
	gen1ToolCalls := gen1Span.LLMOutputMessages[0]["tool_calls"].([]any)
	if len(gen1ToolCalls) != 2 {
		t.Fatalf("gen1 tool_calls len = %d, want 2", len(gen1ToolCalls))
	}
	if tc0 := gen1ToolCalls[0].(map[string]any); tc0["id"] != w.ToolCallID || tc0["name"] != w.ToolName {
		t.Errorf("gen1 tool_call[0] = %v does not match executed weather tool %+v", tc0, w)
	}
	if tc1 := gen1ToolCalls[1].(map[string]any); tc1["id"] != o.ToolCallID || tc1["name"] != o.ToolName {
		t.Errorf("gen1 tool_call[1] = %v does not match executed order tool %+v", tc1, o)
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
	validator.assertValidBehavioralPayload(t, rawBody)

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
	validator.assertValidBehavioralPayload(t, rawBody)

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
		InvocationParameters:    []string{"not-an-object"},              // must be omitted
		PromptTemplateVariables: "not-an-object",                        // must be omitted
		FinishReason:            FinishReason("provider_custom_reason"), // normalized to "other"
		TimeToFirstTokenMs:      Float64(-10),                           // negative -> omitted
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
	validator.assertValidBehavioralPayload(t, rawBody)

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

	t.Run("dedup -> before_send -> payload cap (preview/item_count/key_count/tools/docs) and gzip retry", func(t *testing.T) {
		fake := newIngest(t, http.StatusServiceUnavailable)
		hookCalls := 0
		sawDedupInHook := false
		sawUncappedParentOutputInHook := false
		client, err := NewClient(Config{
			APIKey:                "sk_test_key",
			ProjectID:             testProjectID,
			BaseURL:               fake.server.URL,
			Environment:           "production",
			DeduplicateSpanInputs: true,
			MaxPayloadBytes:       3700,
			Gzip:                  true,
			BeforeSend: func(payload map[string]any) map[string]any {
				hookCalls++
				traceMap := payload["trace"].(map[string]any)
				traceMap["user_id"] = "redacted-user"
				// Verify pipeline order: dedup already ran, payload cap has NOT run yet.
				for _, rawSpan := range traceMap["spans"].([]any) {
					sp := rawSpan.(map[string]any)
					if sp["name"] == "classify" {
						if in, ok := sp["input"].(map[string]any); ok && in["__lemma_deduplicated__"] == true {
							sawDedupInHook = true
						}
					}
					if sp["name"] == "analyze-bundle" {
						if _, isString := sp["output"].(string); isString {
							sawUncappedParentOutputInHook = true
						}
					}
				}
				// Even if BeforeSend adds a large field, MaxPayloadBytes runs after
				// BeforeSend and guarantees the final wire budget.
				meta := traceMap["metadata"].(map[string]any)
				meta["hook_added_blob"] = strings.Repeat("h", 1500)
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
		guard := parent.StartGuardrail(SpanOptions{
			Name:               "policy-gate",
			GuardrailTriggered: Bool(false),
		})
		guard.End(SpanEnd{})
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
			LLMOutputMessages:  []LLMMessage{{Role: RoleAssistant, Content: "Three root causes."}},
			TimeToFirstTokenMs: Float64(0),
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
		if !sawDedupInHook {
			t.Errorf("expected DeduplicateSpanInputs to run before BeforeSend")
		}
		if !sawUncappedParentOutputInHook {
			t.Errorf("expected BeforeSend to run before MaxPayloadBytes capping")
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
		if len(decompressed) > 3700 {
			t.Errorf("decompressed payload is %d bytes, expected <= 3700", len(decompressed))
		}

		validator.assertValidBehavioralPayload(t, decompressed)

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
		// Large field added by BeforeSend must be capped by MaxPayloadBytes running afterwards.
		hookBlob, ok := payload.Trace.Metadata["hook_added_blob"].(map[string]any)
		if !ok || hookBlob["__lemma_truncated__"] != true {
			t.Errorf("expected hook_added_blob to be capped after BeforeSend, got %v", payload.Trace.Metadata["hook_added_blob"])
		}
		// Object truncation sentinel with key_count on trace.metadata["name"].
		metaObj, ok := payload.Trace.Metadata["name"].(map[string]any)
		if !ok || metaObj["__lemma_truncated__"] != true || metaObj["key_count"] != float64(2) {
			t.Errorf("expected truncation sentinel with key_count=2 on trace.metadata.name, got %v", payload.Trace.Metadata["name"])
		}

		parentSpan := payload.span(t, "analyze-bundle")
		childSpan := payload.span(t, "classify")
		genSpan := payload.span(t, "summarize")
		guardSpan := payload.span(t, "policy-gate")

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
		// Structural keys preserved on generation and guardrail spans.
		if genSpan.Model != "gpt-4o" || genSpan.Provider != "openai" || genSpan.Type != "generation" ||
			genSpan.TimeToFirstTokenMs == nil || *genSpan.TimeToFirstTokenMs != 0 {
			t.Errorf("structural keys damaged on generation span: %+v", genSpan)
		}
		if guardSpan.GuardrailTriggered == nil || *guardSpan.GuardrailTriggered != false {
			t.Errorf("guardrail_triggered damaged on guardrail span: %+v", guardSpan)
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

// TestFinishReasonAliasNormalization verifies that provider stop-reason aliases
// normalize consistently with the TypeScript and Python SDKs before falling
// back to "other".
func TestFinishReasonAliasNormalization(t *testing.T) {
	cases := []struct {
		in   FinishReason
		want FinishReason
	}{
		{"", ""},
		{"   \t\uFEFF  ", ""},
		{"stop", FinishReasonStop},
		{"end_turn", FinishReasonStop},
		{"End Turn", FinishReasonStop},
		{"stop_sequence", FinishReasonStop},
		{"stop-sequence", FinishReasonStop},
		{"completed", FinishReasonStop},
		{"complete", FinishReasonStop},
		{"finish", FinishReasonStop},
		{"eos", FinishReasonStop},
		{"length", FinishReasonLength},
		{"max_tokens", FinishReasonLength},
		{"max-tokens", FinishReasonLength},
		{"max_output_tokens", FinishReasonLength},
		{"incomplete", FinishReasonLength},
		{"token_limit", FinishReasonLength},
		{"tool_calls", FinishReasonToolCalls},
		{"tool-calls", FinishReasonToolCalls},
		{"tool_use", FinishReasonToolCalls},
		{"function_call", FinishReasonToolCalls},
		{"function_calls", FinishReasonToolCalls},
		{"content_filter", FinishReasonContentFilter},
		{"content-filter", FinishReasonContentFilter},
		{"safety", FinishReasonContentFilter},
		{"recitation", FinishReasonContentFilter},
		{"refusal", FinishReasonContentFilter},
		{"guardrail", FinishReasonContentFilter},
		{"blocklist", FinishReasonContentFilter},
		{"prohibited_content", FinishReasonContentFilter},
		{"error", FinishReasonError},
		{"failed", FinishReasonError},
		{"cancelled", FinishReasonError},
		{"canceled", FinishReasonError},
		{"other", FinishReasonOther},
		{"unknown", FinishReasonOther},
		{"provider_custom_reason", FinishReasonOther},
	}
	for _, tc := range cases {
		if got := normalizeFinishReason(tc.in); got != tc.want {
			t.Errorf("normalizeFinishReason(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// Verify end-to-end wire emission and error precedence for normalized aliases.
	validator := loadTraceContractValidator(t)
	fake := newIngest(t)
	client, clock := newTestClient(t, fake)

	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "alias-agent"})
	g1 := trace.StartGeneration(SpanOptions{Name: "anthropic-stop", Model: "claude-sonnet-4-5", Provider: "anthropic"})
	clock.advance(50 * time.Millisecond)
	g1.End(SpanEnd{FinishReason: FinishReason("end_turn")})

	g2 := trace.StartGeneration(SpanOptions{Name: "anthropic-tool", Model: "claude-sonnet-4-5", Provider: "anthropic"})
	clock.advance(50 * time.Millisecond)
	g2.End(SpanEnd{FinishReason: FinishReason("tool_use")})

	g3 := trace.StartGeneration(SpanOptions{Name: "provider-failed", Model: "gpt-4o", Provider: "openai"})
	clock.advance(50 * time.Millisecond)
	g3.End(SpanEnd{FinishReason: FinishReason("failed"), Output: "must be omitted"})

	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}

	validator.assertValidBehavioralPayload(t, fake.sent()[0].body)
	payload := fake.payload(t)
	if got := payload.span(t, "anthropic-stop").FinishReason; got != "stop" {
		t.Errorf("end_turn emitted %q, want stop", got)
	}
	if got := payload.span(t, "anthropic-tool").FinishReason; got != "tool_calls" {
		t.Errorf("tool_use emitted %q, want tool_calls", got)
	}
	failedSpan := payload.span(t, "provider-failed")
	if failedSpan.FinishReason != "error" || failedSpan.Status != "ERROR" || failedSpan.Error == "" || failedSpan.Output != nil {
		t.Errorf("failed alias must trigger error precedence: %+v", failedSpan)
	}
}

// TestConformanceTemporalContainmentOrderingAndTTFT verifies parent-child
// temporal containment (including EnsureEndedAt, multi-level ancestor
// extension, and root bound expansion), parent-before-child span ordering even
// when timestamps match or spans are recorded out of order, and TTFT clamping
// to [0, duration_ms] when duration_ms is known.
func TestConformanceTemporalContainmentOrderingAndTTFT(t *testing.T) {
	validator := loadTraceContractValidator(t)

	t.Run("parent and root bounds expand to contain descendants, and TTFT clamps to duration_ms", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "containment-agent",
			StartedAt: t0.Add(100 * time.Millisecond),
		})

		// Parent generation ends at +200ms with TTFT=250ms (> 100ms initial duration).
		parent := trace.StartGeneration(SpanOptions{
			Name:               "outer-gen",
			Model:              "gpt-4o",
			Provider:           "openai",
			StartedAt:          t0.Add(100 * time.Millisecond),
			TimeToFirstTokenMs: Float64(250),
		})
		parent.End(SpanEnd{EndedAt: t0.Add(200 * time.Millisecond)})

		// Child ends at +450ms (after parent), and grandchild starts at +50ms (before
		// parent and trace root) and ends at +600ms (after child, parent, and trace end).
		child := parent.StartSpan(SpanOptions{
			Name:      "mid-step",
			StartedAt: t0.Add(150 * time.Millisecond),
		})
		child.End(SpanEnd{EndedAt: t0.Add(450 * time.Millisecond)})

		child.RecordTool(SpanOptions{
			Name:      "deep-tool",
			StartedAt: t0.Add(50 * time.Millisecond),
			EndedAt:   t0.Add(600 * time.Millisecond),
		})

		// Explicit generation with TTFT > duration_ms must be clamped to duration_ms.
		clampedGen := trace.StartGeneration(SpanOptions{
			Name:      "clamped-ttft",
			Model:     "gpt-4o",
			Provider:  "openai",
			StartedAt: t0.Add(120 * time.Millisecond),
		})
		clampedGen.End(SpanEnd{
			EndedAt:            t0.Add(220 * time.Millisecond), // 100ms duration
			TimeToFirstTokenMs: Float64(400),                   // exceeds 100ms -> clamped to 100
		})

		// Recorded generation without timing bounds has unknown duration_ms -> TTFT preserved.
		clock.advance(150 * time.Millisecond)
		trace.RecordGeneration(SpanOptions{
			Name:               "unmeasured-ttft",
			Model:              "gpt-4o",
			Provider:           "openai",
			TimeToFirstTokenMs: Float64(175),
		})

		// End trace earlier (+300ms) than grandchild (+600ms): root must expand to [50ms, 600ms].
		if err := trace.End(TraceEnd{EndedAt: t0.Add(300 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		payload := fake.payload(t)
		if payload.Trace.StartedAt != formatTime(t0.Add(50*time.Millisecond)) ||
			payload.Trace.EndedAt != formatTime(t0.Add(600*time.Millisecond)) ||
			*payload.Trace.DurationMs != 550 {
			t.Errorf("trace bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)",
				payload.Trace.StartedAt, payload.Trace.EndedAt, payload.Trace.DurationMs)
		}

		outer := payload.span(t, "outer-gen")
		mid := payload.span(t, "mid-step")
		deep := payload.span(t, "deep-tool")
		if outer.StartedAt != formatTime(t0.Add(50*time.Millisecond)) ||
			outer.EndedAt != formatTime(t0.Add(600*time.Millisecond)) ||
			outer.DurationMs == nil || *outer.DurationMs != 550 {
			t.Errorf("outer-gen bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)",
				outer.StartedAt, outer.EndedAt, outer.DurationMs)
		}
		if mid.StartedAt != formatTime(t0.Add(50*time.Millisecond)) ||
			mid.EndedAt != formatTime(t0.Add(600*time.Millisecond)) ||
			mid.DurationMs == nil || *mid.DurationMs != 550 {
			t.Errorf("mid-step bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)",
				mid.StartedAt, mid.EndedAt, mid.DurationMs)
		}
		// Because outer-gen expanded to 550ms, its 250ms TTFT fits without clamping!
		if outer.TimeToFirstTokenMs == nil || *outer.TimeToFirstTokenMs != 250 {
			t.Errorf("outer-gen TTFT = %v, want 250 after window expansion", outer.TimeToFirstTokenMs)
		}
		clamped := payload.span(t, "clamped-ttft")
		if clamped.DurationMs == nil || *clamped.DurationMs != 100 ||
			clamped.TimeToFirstTokenMs == nil || *clamped.TimeToFirstTokenMs != 100 {
			t.Errorf("clamped-ttft duration/ttft = %v/%v, want 100/100", clamped.DurationMs, clamped.TimeToFirstTokenMs)
		}
		unmeasured := payload.span(t, "unmeasured-ttft")
		if unmeasured.DurationMs != nil || unmeasured.TimeToFirstTokenMs == nil || *unmeasured.TimeToFirstTokenMs != 175 {
			t.Errorf("unmeasured-ttft duration/ttft = %v/%v, want nil/175", unmeasured.DurationMs, unmeasured.TimeToFirstTokenMs)
		}

		// Verify parent-before-child ordering even though outer, mid, and deep all share startedAt=+50ms.
		names := payload.names()
		indexOf := func(target string) int {
			for idx, n := range names {
				if n == target {
					return idx
				}
			}
			return -1
		}
		if !(indexOf("outer-gen") < indexOf("mid-step") && indexOf("mid-step") < indexOf("deep-tool")) {
			t.Errorf("expected outer-gen < mid-step < deep-tool in %v", names)
		}
		if deep.ParentID != mid.ID || mid.ParentID != outer.ID {
			t.Errorf("broken parent chain: deep->%q mid->%q outer=%q", deep.ParentID, mid.ParentID, outer.ID)
		}
	})

	t.Run("EnsureEndedAt extends parent and grandparent and child recorded before parent sorts after parent", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "ensure-ended-agent", StartedAt: t0})
		// Record child BEFORE parent with identical StartedAt to verify topological tie-breaking.
		trace.RecordSpan(SpanOptions{
			ID:        "child-first",
			ParentID:  "parent-second",
			Name:      "child-recorded-first",
			StartedAt: t0.Add(10 * time.Millisecond),
			EndedAt:   t0.Add(40 * time.Millisecond),
		})
		parent := trace.RecordSpan(SpanOptions{
			ID:        "parent-second",
			Name:      "parent-recorded-second",
			StartedAt: t0.Add(10 * time.Millisecond),
			EndedAt:   t0.Add(30 * time.Millisecond),
		})
		// Explicit EnsureEndedAt extends parent to +120ms and recomputes duration_ms to 110ms.
		parent.EnsureEndedAt(t0.Add(120 * time.Millisecond))
		// No-op on nil span or earlier timestamp.
		var nilSpan *Span
		nilSpan.EnsureEndedAt(t0.Add(500 * time.Millisecond))
		parent.EnsureEndedAt(t0.Add(50 * time.Millisecond))

		if err := trace.End(TraceEnd{EndedAt: t0.Add(200 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		validator.assertValidBehavioralPayload(t, fake.sent()[0].body)
		payload := fake.payload(t)
		equalStrings(t, payload.names(), []string{"parent-recorded-second", "child-recorded-first"})
		gotParent := payload.span(t, "parent-recorded-second")
		if gotParent.EndedAt != formatTime(t0.Add(120*time.Millisecond)) || gotParent.DurationMs == nil || *gotParent.DurationMs != 110 {
			t.Errorf("parent after EnsureEndedAt = %s (%v ms), want +120ms (110 ms)", gotParent.EndedAt, gotParent.DurationMs)
		}
	})
}

// TestConformanceSpanTreeParentIDNormalization verifies that Go SDK normalizes
// dangling, self-referencing, cyclic, and out-of-order parent_id references
// with the same semantics as the TypeScript and Python SDKs, preserving valid
// non-cycle edges, temporal containment, root bounds, and v1 schema +
// behavioral conformance.
func TestConformanceSpanTreeParentIDNormalization(t *testing.T) {
	validator := loadTraceContractValidator(t)

	indexOfID := func(spans []decodedSpan, target string) int {
		for idx, s := range spans {
			if s.ID == target {
				return idx
			}
		}
		return -1
	}

	rawSpansByID := func(t *testing.T, rawBody []byte) map[string]map[string]any {
		t.Helper()
		var doc map[string]any
		if err := json.Unmarshal(rawBody, &doc); err != nil {
			t.Fatalf("unmarshal raw payload: %v", err)
		}
		traceObj := doc["trace"].(map[string]any)
		rawSpans := traceObj["spans"].([]any)
		out := make(map[string]map[string]any, len(rawSpans))
		for _, item := range rawSpans {
			sp := item.(map[string]any)
			out[sp["id"].(string)] = sp
		}
		return out
	}

	t.Run("strips dangling, self-referential, and 2-node cyclic parent_id and orders child after parent", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			ID:        "trace-tree-go",
			Name:      "tree-norm",
			Input:     "hi",
			StartedAt: t0,
		})
		// 1) Child recorded before its parent
		trace.RecordTool(SpanOptions{
			ID:        "child-1",
			ParentID:  "parent-1",
			Name:      "lookup",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 2) Dangling parent_id (not in trace.spans)
		trace.RecordSpan(SpanOptions{
			ID:        "orphan-1",
			ParentID:  "missing-parent",
			Name:      "orphan",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 3) Self-referential parent_id
		trace.RecordSpan(SpanOptions{
			ID:        "self-1",
			ParentID:  "self-1",
			Name:      "self-loop",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 4) Two-node cycle + non-cycle descendant whose valid parent must be kept
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-a",
			ParentID:  "cyc-b",
			Name:      "cycle-a",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-b",
			ParentID:  "cyc-a",
			Name:      "cycle-b",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-leaf",
			ParentID:  "cyc-b",
			Name:      "cycle-leaf",
			StartedAt: t0.Add(1 * time.Second),
			EndedAt:   t0.Add(2 * time.Second),
		})
		// 5) Parent recorded last
		trace.RecordSpan(SpanOptions{
			ID:        "parent-1",
			Name:      "parent",
			StartedAt: t0.Add(500 * time.Millisecond),
			EndedAt:   t0.Add(3 * time.Second),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(4 * time.Second)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		rawByID := rawSpansByID(t, rawBody)
		for _, clearedID := range []string{"orphan-1", "self-1", "cyc-a", "parent-1"} {
			if _, hasParent := rawByID[clearedID]["parent_id"]; hasParent {
				t.Errorf("span %q must omit parent_id on the wire, got %v", clearedID, rawByID[clearedID]["parent_id"])
			}
		}

		payload := fake.payload(t)
		spans := payload.Trace.Spans
		if !(indexOfID(spans, "parent-1") < indexOfID(spans, "child-1")) {
			t.Errorf("expected parent-1 before child-1, got %v", payload.names())
		}
		if !(indexOfID(spans, "cyc-a") < indexOfID(spans, "cyc-b") && indexOfID(spans, "cyc-b") < indexOfID(spans, "cyc-leaf")) {
			t.Errorf("expected cyc-a < cyc-b < cyc-leaf, got %v", payload.names())
		}
		if got := payload.span(t, "lookup").ParentID; got != "parent-1" {
			t.Errorf("child-1 parent_id = %q, want parent-1", got)
		}
		if got := payload.span(t, "cycle-b").ParentID; got != "cyc-a" {
			t.Errorf("cyc-b parent_id = %q, want cyc-a", got)
		}
		if got := payload.span(t, "cycle-leaf").ParentID; got != "cyc-b" {
			t.Errorf("cyc-leaf parent_id = %q, want cyc-b", got)
		}
	})

	t.Run("breaks 3-node cycle at smallest cycle index, keeps leading non-cycle child, and preserves temporal containment and TTFT clamping", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "three-cycle-agent",
			StartedAt: t0.Add(150 * time.Millisecond),
		})
		// Non-cycle child recorded BEFORE the cycle nodes, with wider bounds than both
		// the cycle nodes and the trace root.
		trace.RecordTool(SpanOptions{
			ID:        "tail-leaf",
			ParentID:  "cyc-b",
			Name:      "tail-leaf",
			StartedAt: t0.Add(50 * time.Millisecond),
			EndedAt:   t0.Add(600 * time.Millisecond),
		})
		// 3-node cycle: cyc-a -> cyc-c -> cyc-b -> cyc-a.
		// cyc-a is index 1 (smallest index ON the cycle), so cyc-a becomes the root.
		trace.RecordGeneration(SpanOptions{
			ID:                 "cyc-a",
			ParentID:           "cyc-c",
			Name:               "cycle-a",
			Model:              "gpt-4o",
			Provider:           "openai",
			StartedAt:          t0.Add(200 * time.Millisecond),
			EndedAt:            t0.Add(300 * time.Millisecond),
			TimeToFirstTokenMs: Float64(250), // > 100ms initial duration, fits 550ms expanded duration
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-b",
			ParentID:  "cyc-a",
			Name:      "cycle-b",
			StartedAt: t0.Add(250 * time.Millisecond),
			EndedAt:   t0.Add(350 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-c",
			ParentID:  "cyc-b",
			Name:      "cycle-c",
			StartedAt: t0.Add(100 * time.Millisecond),
			EndedAt:   t0.Add(500 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(400 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		rawByID := rawSpansByID(t, rawBody)
		if _, hasParent := rawByID["cyc-a"]["parent_id"]; hasParent {
			t.Errorf("cyc-a must omit parent_id after breaking 3-node cycle, got %v", rawByID["cyc-a"]["parent_id"])
		}

		payload := fake.payload(t)
		spans := payload.Trace.Spans
		if !(indexOfID(spans, "cyc-a") < indexOfID(spans, "cyc-b") &&
			indexOfID(spans, "cyc-b") < indexOfID(spans, "cyc-c") &&
			indexOfID(spans, "cyc-b") < indexOfID(spans, "tail-leaf")) {
			t.Errorf("parent-before-child ordering violated: %v", payload.names())
		}

		cycA := payload.span(t, "cycle-a")
		cycB := payload.span(t, "cycle-b")
		cycC := payload.span(t, "cycle-c")
		tail := payload.span(t, "tail-leaf")
		if cycA.ParentID != "" || cycB.ParentID != "cyc-a" || cycC.ParentID != "cyc-b" || tail.ParentID != "cyc-b" {
			t.Errorf("unexpected parents: cyc-a=%q cyc-b=%q cyc-c=%q tail=%q", cycA.ParentID, cycB.ParentID, cycC.ParentID, tail.ParentID)
		}

		wantStart := formatTime(t0.Add(50 * time.Millisecond))
		wantEnd := formatTime(t0.Add(600 * time.Millisecond))
		if payload.Trace.StartedAt != wantStart || payload.Trace.EndedAt != wantEnd || *payload.Trace.DurationMs != 550 {
			t.Errorf("trace bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)", payload.Trace.StartedAt, payload.Trace.EndedAt, payload.Trace.DurationMs)
		}
		if cycA.StartedAt != wantStart || cycA.EndedAt != wantEnd || cycA.DurationMs == nil || *cycA.DurationMs != 550 {
			t.Errorf("cyc-a bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)", cycA.StartedAt, cycA.EndedAt, cycA.DurationMs)
		}
		if cycB.StartedAt != wantStart || cycB.EndedAt != wantEnd || cycB.DurationMs == nil || *cycB.DurationMs != 550 {
			t.Errorf("cyc-b bounds = %s -> %s (%v ms), want +50ms -> +600ms (550 ms)", cycB.StartedAt, cycB.EndedAt, cycB.DurationMs)
		}
		if cycA.TimeToFirstTokenMs == nil || *cycA.TimeToFirstTokenMs != 250 {
			t.Errorf("cyc-a TTFT = %v, want 250 after window expansion", cycA.TimeToFirstTokenMs)
		}
	})

	t.Run("child recorded before parent with wider bounds expands parent and trace root and sorts parent first", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		t0 := clock.now()

		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "reverse-bounds-agent",
			StartedAt: t0.Add(100 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "early-child",
			ParentID:  "late-parent",
			Name:      "early-child",
			StartedAt: t0.Add(50 * time.Millisecond),
			EndedAt:   t0.Add(500 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "late-parent",
			Name:      "late-parent",
			StartedAt: t0.Add(120 * time.Millisecond),
			EndedAt:   t0.Add(220 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(300 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		validator.assertValidBehavioralPayload(t, fake.sent()[0].body)
		payload := fake.payload(t)
		equalStrings(t, payload.names(), []string{"late-parent", "early-child"})
		wantStart := formatTime(t0.Add(50 * time.Millisecond))
		wantEnd := formatTime(t0.Add(500 * time.Millisecond))
		parent := payload.span(t, "late-parent")
		if parent.StartedAt != wantStart || parent.EndedAt != wantEnd || parent.DurationMs == nil || *parent.DurationMs != 450 {
			t.Errorf("late-parent bounds = %s -> %s (%v ms), want +50ms -> +500ms (450 ms)", parent.StartedAt, parent.EndedAt, parent.DurationMs)
		}
		if payload.Trace.StartedAt != wantStart || payload.Trace.EndedAt != wantEnd || *payload.Trace.DurationMs != 450 {
			t.Errorf("trace bounds = %s -> %s (%v ms), want +50ms -> +500ms (450 ms)", payload.Trace.StartedAt, payload.Trace.EndedAt, payload.Trace.DurationMs)
		}
	})

	t.Run("strips invalid parent_id before span input deduplication runs", func(t *testing.T) {
		fake := newIngest(t)
		client, err := NewClient(Config{
			APIKey:                "sk_test_key",
			ProjectID:             testProjectID,
			BaseURL:               fake.server.URL,
			DeduplicateSpanInputs: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		clock := &fakeClock{current: time.Date(2026, 7, 13, 20, 0, 0, 0, time.UTC)}
		client.now = clock.now
		t0 := clock.now()

		sharedInput := map[string]any{"query": "same input"}
		_, trace := client.StartTrace(context.Background(), TraceOptions{
			Name:      "dedup-norm-agent",
			StartedAt: t0,
		})
		trace.RecordSpan(SpanOptions{
			ID:        "orphan",
			ParentID:  "missing",
			Name:      "orphan",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "self",
			ParentID:  "self",
			Name:      "self",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-a",
			ParentID:  "cyc-b",
			Name:      "cyc-a",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-b",
			ParentID:  "cyc-a",
			Name:      "cyc-b",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})
		trace.RecordSpan(SpanOptions{
			ID:        "cyc-leaf",
			ParentID:  "cyc-b",
			Name:      "cyc-leaf",
			Input:     sharedInput,
			StartedAt: t0,
			EndedAt:   t0.Add(50 * time.Millisecond),
		})

		if err := trace.End(TraceEnd{EndedAt: t0.Add(100 * time.Millisecond)}); err != nil {
			t.Fatal(err)
		}

		rawBody := fake.sent()[0].body
		validator.assertValidBehavioralPayload(t, rawBody)

		payload := fake.payload(t)
		for _, rootName := range []string{"orphan", "self", "cyc-a"} {
			sp := payload.span(t, rootName)
			if sp.ParentID != "" {
				t.Errorf("%s parent_id = %q, want empty", rootName, sp.ParentID)
			}
			equalJSON(t, sp.Input, `{"query":"same input"}`)
		}
		cycB := payload.span(t, "cyc-b")
		equalJSON(t, cycB.Input, `{"__lemma_deduplicated__":true,"identical_to":"parent.input","parent_id":"cyc-a"}`)
		cycLeaf := payload.span(t, "cyc-leaf")
		equalJSON(t, cycLeaf.Input, `{"__lemma_deduplicated__":true,"identical_to":"parent.input","parent_id":"cyc-b"}`)
	})
}
