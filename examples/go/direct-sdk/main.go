// The Lemma docs agent on the Go client: an OpenAI tool loop with one trace
// per user turn, a generation around each model call, and a tool span around
// each tool call.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	lemma "github.com/uselemma/lemma/packages/go/tracing"
)

const maxSteps = 8

type agent struct {
	lemma  *lemma.Client
	openai *openAI
}

func main() {
	loadExampleEnv()

	client, err := lemma.NewClient(lemma.Config{})
	if err != nil {
		fmt.Fprintln(os.Stderr, "lemma disabled:", err) // a nil client is a no-op
	}
	apiKey, err := requireOpenAIKey()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	a := &agent{lemma: client, openai: newOpenAI(apiKey)}
	if err := runCLI(context.Background(), a.runTurn); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// runTurn answers one user turn. One turn is one Lemma trace.
func (a *agent) runTurn(ctx context.Context, turn chatTurn) (string, error) {
	ctx, trace := a.lemma.StartTrace(ctx, lemma.TraceOptions{
		Name:     agentName,
		Input:    turn.message,
		ThreadID: turn.threadID,
		UserID:   turn.userID,
	})

	answer, err := a.answer(ctx, turn)

	// End sends the trace and waits for delivery. A failed send never changes
	// the answer.
	end := lemma.TraceEnd{Output: answer}
	if err != nil {
		end = lemma.TraceEnd{Error: err}
	}
	if sendErr := trace.End(end); sendErr != nil {
		fmt.Fprintln(os.Stderr, "trace not delivered:", sendErr)
	}
	return answer, err
}

func (a *agent) answer(ctx context.Context, turn chatTurn) (string, error) {
	messages := append([]message{{Role: "system", Content: systemPrompt}}, modelMessages(turn)...)

	for step := 0; step < maxSteps; step++ {
		// Start the generation before the call and end it after, so the span
		// carries the call's real timing.
		_, generation := lemma.StartGeneration(ctx, lemma.SpanOptions{
			Name:                    "answer",
			Model:                   model,
			LLMProvider:             "openai",
			LLMInputMessages:        traceMessages(messages), // every message this call sends
			LLMInvocationParameters: map[string]any{"model": model},
		})
		reply, usage, err := a.openai.chat(ctx, messages)
		if err != nil {
			generation.End(lemma.SpanEnd{Error: err})
			return "", err
		}
		generation.End(lemma.SpanEnd{LLMOutputMessages: traceMessages([]message{reply}), Usage: usage})

		messages = append(messages, reply)
		if len(reply.ToolCalls) == 0 {
			return reply.Content, nil
		}

		for _, call := range reply.ToolCalls {
			output, err := runTool(ctx, call)
			if err != nil {
				return "", err
			}
			messages = append(messages, message{Role: "tool", ToolCallID: call.ID, Content: output})
		}
	}
	return "Stopped after the tool-call limit.", nil
}

func runTool(ctx context.Context, call toolCall) (string, error) {
	args := map[string]any{}
	if call.Function.Arguments != "" {
		if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil {
			return "", fmt.Errorf("%s arguments are not a JSON object: %w", call.Function.Name, err)
		}
	}

	ctx, tool := lemma.StartTool(ctx, lemma.SpanOptions{
		Name:           call.Function.Name,
		Input:          args,
		ToolParameters: toolParameters(call.Function.Name),
	})
	output, err := executeDocsTool(ctx, call.Function.Name, args)
	if err != nil {
		tool.End(lemma.SpanEnd{Error: err})
		return "", err
	}
	tool.End(lemma.SpanEnd{Output: output})
	return output, nil
}

func toolParameters(name string) map[string]any {
	if name == "read_doc" {
		return map[string]any{"url": "string"}
	}
	return map[string]any{}
}

func requireOpenAIKey() (string, error) {
	key := os.Getenv("OPENAI_API_KEY")
	if key == "" {
		return "", errors.New("Set OPENAI_API_KEY. Copy examples/.env.example to examples/.env.")
	}
	return key, nil
}
