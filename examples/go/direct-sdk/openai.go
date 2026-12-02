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

// message is one OpenAI chat message. Lemma serializes it as it is, so the
// structs you send your provider are the structs you trace.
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
