package lemma_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"

	lemma "github.com/uselemma/lemma/packages/go/tracing"
)

// The minimal integration: start a trace for the agent run, wrap the model
// call in a live generation, and end the trace once.
func Example() {
	// A stand-in for the Lemma API. Leave BaseURL unset in your app.
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
	}))
	defer api.Close()

	// APIKey and ProjectID default to LEMMA_API_KEY and LEMMA_PROJECT_ID.
	client, err := lemma.NewClient(lemma.Config{
		APIKey:    "sk_your_api_key_here",
		ProjectID: "12345678-1234-1234-1234-123456789012",
		BaseURL:   api.URL,
	})
	if err != nil {
		fmt.Println(err)
		return
	}

	question := "Where is my order #1843?"
	ctx, trace := client.StartTrace(context.Background(), lemma.TraceOptions{
		Name:        "support-agent",
		ThreadID:    "conversation-42",
		Environment: "production",
		Input:       question,
	})

	messages := []lemma.LLMMessage{{Role: lemma.RoleUser, Content: question}}
	_, generation := lemma.StartGeneration(ctx, lemma.SpanOptions{
		Name:             "answer",
		Model:            "gpt-4o",
		Provider:         "openai",
		LLMInputMessages: messages,
	})
	answer := "It ships tomorrow and arrives Friday." // call your model here
	generation.End(lemma.SpanEnd{
		LLMOutputMessages: []lemma.LLMMessage{{Role: lemma.RoleAssistant, Content: answer}},
		FinishReason:      lemma.FinishReasonStop,
		Usage: &lemma.Usage{
			InputTokens:  lemma.Tokens(18),
			OutputTokens: lemma.Tokens(9),
		},
	})

	if err := trace.End(lemma.TraceEnd{Output: answer}); err != nil {
		fmt.Println("trace not delivered:", err)
		return
	}
	fmt.Println("trace delivered")
	// Output: trace delivered
}
