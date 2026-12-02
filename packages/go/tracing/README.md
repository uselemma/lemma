# Lemma tracing for Go

Go client for [Lemma](https://docs.uselemma.ai). It builds one trace per agent run and sends it to Lemma once, when the run ends. Standard library only, Go 1.21 or later.

## Install

```bash
go get github.com/uselemma/lemma/packages/go/tracing
```

The package name is `lemma`:

```go
import lemma "github.com/uselemma/lemma/packages/go/tracing"
```

Set the ingest key and project ID in the environment, or pass them in `lemma.Config`:

```bash
LEMMA_API_KEY=sk_your_api_key_here
LEMMA_PROJECT_ID=12345678-1234-1234-1234-123456789012
```

`LEMMA_BASE_URL` overrides the API (default `https://api.uselemma.ai`). `LEMMA_RELEASE` stamps the deployed version, such as the commit SHA, on every trace.

## Minimal example

Create one client per process. Start a trace where the agent run starts, and end it where the run ends:

```go
client, err := lemma.NewClient(lemma.Config{})
if err != nil {
	log.Printf("lemma disabled: %v", err) // a nil client is a no-op
}

func handle(ctx context.Context, conversationID, question string) string {
	ctx, trace := client.StartTrace(ctx, lemma.TraceOptions{
		Name:     "support-agent",
		ThreadID: conversationID,
		Input:    question,
	})
	answer := runAgent(ctx, question)
	trace.End(lemma.TraceEnd{Output: answer})
	return answer
}
```

`StartTrace` returns a context that carries the trace. Code that receives the context attaches children to it without receiving the handle.

## An agent loop with a tool call

Wrap each model call and each tool call in a live handle. The handle records the start time when you create it and the end time when you call `End`:

```go
func runAgent(ctx context.Context, question string) string {
	messages := []Message{{Role: "user", Content: question}}
	for {
		_, generation := lemma.StartGeneration(ctx, lemma.SpanOptions{
			Name:        "chat",
			Model:       "gpt-4o",
			LLMProvider: "openai",
			Input:       messages, // every message this call sends
		})
		reply, err := callModel(ctx, messages)
		if err != nil {
			generation.End(lemma.SpanEnd{Error: err})
			lemma.TraceFromContext(ctx).Fail(err)
			return ""
		}
		generation.End(lemma.SpanEnd{
			Output: reply.Message,
			Usage: &lemma.Usage{
				InputTokens:  lemma.Tokens(reply.Usage.PromptTokens),
				OutputTokens: lemma.Tokens(reply.Usage.CompletionTokens),
			},
		})
		messages = append(messages, reply.Message)
		if len(reply.ToolCalls) == 0 {
			return reply.Message.Content
		}

		for _, call := range reply.ToolCalls {
			_, tool := lemma.StartTool(ctx, lemma.SpanOptions{
				Name:  call.Name,
				Input: call.Arguments,
			})
			result, err := runTool(ctx, call)
			if err != nil {
				tool.End(lemma.SpanEnd{Error: err})
				result = "tool failed: " + err.Error()
			} else {
				tool.End(lemma.SpanEnd{Output: result})
			}
			messages = append(messages, toolMessage(call, result))
		}
	}
}
```

`Message`, `callModel`, `runTool`, and `toolMessage` are yours. Inputs and outputs can be any value `encoding/json` serializes: your provider's message structs work as they are.

For a generation, pass the full ordered message list as `Input`. The client also writes it as per-message attributes, so `LLMInputMessages` is needed only when the two differ.

### Nesting

A child started from a context nests under that context's current span. To group work under a step, start a span and pass its context down:

```go
stepCtx, step := lemma.StartSpan(ctx, lemma.SpanOptions{Name: "retrieve-context", Input: query})
_, tool := lemma.StartTool(stepCtx, lemma.SpanOptions{Name: "search_docs", Input: query})
docs := searchDocs(query)
tool.End(lemma.SpanEnd{Output: docs})
step.End(lemma.SpanEnd{Output: len(docs)})
```

Handles work without a context too: `trace.StartTool(...)` attaches under the root, and `step.StartTool(...)` nests under `step`.

## Thread IDs for multi-turn agents

One user turn is one trace. Give every turn of a conversation a new trace with the same `ThreadID`, and Lemma groups them into one thread. Don't reuse a trace ID across turns.

```go
ctx, trace := client.StartTrace(ctx, lemma.TraceOptions{
	Name:     "support-agent",
	ThreadID: conversationID, // the same value on every turn
	UserID:   userID,
	Input:    question, // this turn only; history goes on the generations
})
```

Set it later with `trace.SetThreadID(id)` when the ID is known only after the run starts.

## Errors

Record a failure on the handle where it happened, and keep the input that led to it:

- **A child failed**: `span.End(lemma.SpanEnd{Error: err})`. Lemma stores status `ERROR` and the message. Don't invent an output
- **The run failed**: `trace.Fail(err)`, or `trace.End(lemma.TraceEnd{Error: err})`. The trace is still sent
- **The agent recovered**: end the failed child with its error and leave the trace alone

A child still open when the trace ends is sent as failed, with the error `span was still open when the trace ended` and the trace's end time. Ending a span twice does nothing: the first call wins. Only a trace's first `End` applies its arguments.

## Delivery

`trace.End` sends the complete trace in one `POST /traces/ingest` and returns the delivery error. You can ignore it: a failed send never panics and never changes your result.

- **Resend on failure**: a delivered trace is never sent again, and a later `End` returns `nil`. After a failed send, call `End` again to resend the same request; Lemma skips span IDs it already stored. An `End` called while a send is in flight waits for it and returns its result
- **Retries**: a network error, a timeout, a 408, a 429, or a 5xx is retried twice, waiting at most 2 seconds between tries
- **Bounded**: each request times out after 4 seconds, and `End` returns within about 10 seconds when Lemma is unreachable, the same budget as an awaited `trace.end()` in the TypeScript client
- **Typed rejection**: when Lemma answers with a non-2xx status, the returned error wraps an `*IngestError` with `Status`, `Retryable` and `Body`; find it with `errors.As`
- **Blocking**: `End` waits for delivery. To keep that wait out of a request path, call `End` after you write the response, or in a goroutine that your shutdown waits for. This client has no background queue and no `Flush`

Pass your own `*http.Client` in `Config.HTTPClient` for a proxy or custom transport.

### Long strings and binary data

The client cuts every string longer than 65,536 characters (Unicode code points, as the Python client counts them) and ends it with `…[truncated N chars]`, as the TypeScript and Python clients do. Lemma drops a whole trace when any one span is over 5 MiB, and the cap makes it far less likely that one huge value pushes a span past that. The cap applies to every serialized value and attribute, error messages, the prompt template and the tool description; names, IDs and model names are sent as given. A string that holds JSON text, such as a serialized attribute, is no longer valid JSON once cut. A `[]byte` passed as a value, or inside a `map[string]any` or `[]any`, is sent as `[binary N bytes]`; a `[]byte` field of a struct is still sent as base64. Every value is serialized when you pass it, so later changes to a message slice don't alter a span that already captured it.

A value `encoding/json` can't serialize, such as a channel, a reference cycle, or anything that contains `NaN` or an infinity, is sent as the string `[unserializable: <type>]`, and the rest of the trace is kept. Unlike the other clients, this one doesn't turn a nested `NaN` into `null`: replace it before you trace the value. Redact secrets before you trace them.

## Record work that already happened

Use a live handle whenever the work happens in your process. When you only learn about the work afterward, such as a tool call a provider ran for you, record it with its real timing:

```go
trace.RecordTool(lemma.SpanOptions{
	Name:      "web_search",
	Input:     call.Arguments,
	Output:    call.Result,
	StartedAt: call.StartedAt,
	Duration:  call.Elapsed,
})
```

`RecordSpan`, `RecordGeneration`, and `RecordTool` take `StartedAt` with `EndedAt` or `Duration`. `Duration` alone is counted back from the call. With no timing, the span is stamped at the call and its duration is left for Lemma to infer, which is the least accurate option.

## What not to do

- **Don't stamp spans when you send**: creating every span at the end of the run gives them all the same start time. Start the handle before the work and end it after
- **Don't reorder**: the client sends spans in start order. Don't collect calls and record them in another order with made-up times
- **Don't send one trace per model call**: one agent run is one trace, and its model and tool calls are children
- **Don't trim generation input**: send every message the model received. Lemma can't diagnose a call whose prompt is missing
- **Don't invent token counts**: set only the `Usage` fields the provider returned. A nil field means "not reported", and `lemma.Tokens(0)` means zero

## Reference

| API | Use |
| --- | --- |
| `NewClient(Config)` | Create the client. Returns an error when the key or project ID is missing |
| `client.StartTrace(ctx, TraceOptions)` | Start one trace for one agent run |
| `trace.End(TraceEnd)` | Finish and send the trace |
| `trace.Fail(err)`, `SetInput`, `SetOutput`, `SetThreadID`, `SetUserID` | Update the trace before it ends |
| `StartSpan`, `StartGeneration`, `StartTool` | Live handles, from a context, a trace, or a parent span |
| `span.End(SpanEnd)` | Record the end time, output or error, model, and usage |
| `RecordSpan`, `RecordGeneration`, `RecordTool` | Work that already happened, from a trace or a parent span |
| `TraceFromContext`, `SpanFromContext`, `ContextWithTrace`, `ContextWithSpan` | Read or set the current trace and span |
| `Usage`, `Tokens(n)` | Token usage in the trace contract's shape |

The wire format is the [trace contract](https://docs.uselemma.ai/reference/trace-contract). `testdata/sample-trace.json` is the request body for a complete agent run.

## Development

```bash
cd packages/go/tracing
gofmt -l . && go vet ./... && go test ./... -race
```

`go test -run TestSampleTraceGoldenFile -update` rewrites `testdata/sample-trace.json`.

## Release

Go modules in a subdirectory are released by git tag. Bump `Version` in `version.go`, merge to `main`, then tag that commit `packages/go/tracing/v<Version>` and push the tag.
