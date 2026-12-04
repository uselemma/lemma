package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	lemma "github.com/uselemma/lemma/packages/go/tracing"
)

const defaultOpenAIBaseURL = "https://api.openai.com/v1"

// message is one OpenAI chat message. traceMessages converts it to the
// message type Lemma records on a generation.
type message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type toolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// traceMessages converts OpenAI chat messages to Lemma's message type. Pass
// the result as LLMInputMessages or LLMOutputMessages, so Lemma stores each
// message with its role and tool calls.
func traceMessages(messages []message) []lemma.LLMMessage {
	traced := make([]lemma.LLMMessage, 0, len(messages))
	for _, m := range messages {
		traced = append(traced, lemma.LLMMessage{
			Role:       lemma.MessageRole(m.Role),
			Content:    m.Content,
			ToolCalls:  traceToolCalls(m.ToolCalls),
			ToolCallID: m.ToolCallID,
		})
	}
	return traced
}

func traceToolCalls(calls []toolCall) []lemma.LLMToolCall {
	traced := make([]lemma.LLMToolCall, 0, len(calls))
	for _, call := range calls {
		traced = append(traced, lemma.LLMToolCall{
			ID:        call.ID,
			Name:      call.Function.Name,
			Arguments: call.Function.Arguments,
		})
	}
	return traced
}

var tools = []map[string]any{
	functionTool("list_docs", listDocsDescription, map[string]any{
		"type":       "object",
		"properties": map[string]any{},
	}),
	functionTool("read_doc", readDocDescription, map[string]any{
		"type":       "object",
		"properties": map[string]any{"url": map[string]any{"type": "string"}},
		"required":   []string{"url"},
	}),
}

func functionTool(name, description string, parameters map[string]any) map[string]any {
	return map[string]any{
		"type": "function",
		"function": map[string]any{
			"name":        name,
			"description": description,
			"parameters":  parameters,
		},
	}
}

// openAI calls the Chat Completions API with the standard library.
type openAI struct {
	apiKey string
	// baseURL is the API root. OPENAI_BASE_URL overrides it, as it does in
	// OpenAI's own clients.
	baseURL string
}

func newOpenAI(apiKey string) *openAI {
	baseURL := strings.TrimRight(os.Getenv("OPENAI_BASE_URL"), "/")
	if baseURL == "" {
		baseURL = defaultOpenAIBaseURL
	}
	return &openAI{apiKey: apiKey, baseURL: baseURL}
}

// chat sends messages and returns the assistant's reply and the token usage
// OpenAI reported, or nil when it reported none.
func (o *openAI) chat(ctx context.Context, messages []message) (message, *lemma.Usage, error) {
	body, err := json.Marshal(map[string]any{
		"model":    model,
		"messages": messages,
		"tools":    tools,
	})
	if err != nil {
		return message{}, nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, o.baseURL+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return message{}, nil, err
	}
	request.Header.Set("Authorization", "Bearer "+o.apiKey)
	request.Header.Set("Content-Type", "application/json")

	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return message{}, nil, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		return message{}, nil, err
	}
	if response.StatusCode != http.StatusOK {
		return message{}, nil, fmt.Errorf("OpenAI returned %s: %s", response.Status, raw)
	}

	var completion struct {
		Choices []struct {
			Message message `json:"message"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens     int64 `json:"prompt_tokens"`
			CompletionTokens int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &completion); err != nil {
		return message{}, nil, err
	}
	if len(completion.Choices) == 0 {
		return message{}, nil, errors.New("OpenAI returned no message")
	}

	var usage *lemma.Usage
	if completion.Usage != nil {
		usage = &lemma.Usage{
			InputTokens:  lemma.Tokens(completion.Usage.PromptTokens),
			OutputTokens: lemma.Tokens(completion.Usage.CompletionTokens),
		}
	}
	return completion.Choices[0].Message, usage, nil
}
