# Lemma tracing for Go

Go client for [Lemma](https://docs.uselemma.ai). It builds one trace per agent run and sends it to Lemma once, when the run ends, using the canonical `schema_version: 1` trace wire contract. Standard library only, Go 1.21 or later.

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

`LEMMA_BASE_URL` overrides the API (default `https://api.uselemma.ai`). `LEMMA_RELEASE` stamps the deployed version, such as the commit SHA, on every trace. `LEMMA_ENVIRONMENT` stamps the deployment environment (for example `production`, `staging`, or `dev`).

## Minimal example

Create one client per process. Start a trace where the agent run starts, and end it where the run ends:

```go
client, err := lemma.NewClient(lemma.Config{})
if err != nil {
	log.Printf("lemma disabled: %v", err) // a nil client is a no-op
}

func handle(ctx context.Context, conversationID, question string) string {
	ctx, trace := client.StartTrace(ctx, lemma.TraceOptions{
		Name:        "support-agent",
		ThreadID:    conversationID,
		Environment: "production",
		Tags:        []string{"support"},
		Input:       question,
	})
	answer := runAgent(ctx, question)
	trace.EndAsync(lemma.TraceEnd{Output: answer})
	return answer
}
```

`StartTrace` returns a context that carries the trace. Code that receives the context attaches children to it without receiving the handle.

`EndAsync` closes the trace and sends it in the background, so `handle` returns without waiting for Lemma. Before the process exits, wait for the sends still in flight:

```go
ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
defer cancel()
client.Flush(ctx)
```

## An agent loop with a tool call

Wrap each model call and each tool call in a live handle. The handle records the start time when you create it and the end time when you call `End`:

```go
func runAgent(ctx context.Context, question string) string {
	messages := []lemma.LLMMessage{{Role: lemma.RoleUser, Content: question}}
	for {
		_, generation := lemma.StartGeneration(ctx, lemma.SpanOptions{
			Name:             "chat",
			Model:            "gpt-4o",
			Provider:         "openai",
			LLMInputMessages: messages,
		})
		reply, err := callModel(ctx, messages)
		if err != nil {
			generation.End(lemma.SpanEnd{Error: err})
			lemma.TraceFromContext(ctx).Fail(err)
			return ""
		}
		generation.End(lemma.SpanEnd{
			LLMOutputMessages: []lemma.LLMMessage{reply.Message},
			FinishReason:      reply.FinishReason,
			Usage: &lemma.Usage{
				InputTokens:  lemma.Tokens(reply.Usage.PromptTokens),
				OutputTokens: lemma.Tokens(reply.Usage.CompletionTokens),
			},
		})
		messages = append(messages, reply.Message)
		if len(reply.Message.ToolCalls) == 0 {
			return reply.Message.Content
		}

		for _, call := range reply.Message.ToolCalls {
			_, tool := lemma.StartTool(ctx, lemma.SpanOptions{
				Name:       call.Name,
				ToolName:   call.Name,
				ToolCallID: call.ID,
				Input:      call.Arguments,
			})
			result, err := runTool(ctx, call)
			if err != nil {
				tool.End(lemma.SpanEnd{Error: err})
				messages = append(messages, lemma.LLMMessage{
					Role:       lemma.RoleTool,
					ToolCallID: call.ID,
					Name:       call.Name,
					Content:    err.Error(),
					IsError:    true,
				})
			} else {
				tool.End(lemma.SpanEnd{Output: result})
				messages = append(messages, lemma.LLMMessage{
					Role:       lemma.RoleTool,
					ToolCallID: call.ID,
					Name:       call.Name,
					Content:    result,
					IsError:    false,
				})
			}
		}
	}
}
```

Use `ContentBlocks` on `LLMMessage` with `TextBlock`, `ReasoningBlock`, `ImageBlock`, `FileBlock`, and `AudioBlock` for structured reasoning and metadata-only multimodal content.

### Span kinds & nesting

Seven closed span kinds are supported via context, `*Trace`, and `*Span` helpers:

- `StartGeneration` / `RecordGeneration` (`generation`)
- `StartTool` / `RecordTool` (`tool`)
- `StartRetrieval` / `RecordRetrieval` (`retrieval`)
- `StartEmbedding` / `RecordEmbedding` (`embedding`)
- `StartReranker` / `RecordReranker` (`reranker`)
- `StartGuardrail` / `RecordGuardrail` (`guardrail`)
- `StartSpan` / `RecordSpan` (`span`, or any valid `SpanOptions.Type`)

A child started from a context nests under that context's current span:

```go
stepCtx, step := lemma.StartSpan(ctx, lemma.SpanOptions{Name: "answer-question", Input: query})
_, retrieval := lemma.StartRetrieval(stepCtx, lemma.SpanOptions{Name: "vector-search", Input: query})
docs := searchDocs(query)
retrieval.End(lemma.SpanEnd{RetrievalDocuments: docs})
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

- **A child failed**: `span.End(lemma.SpanEnd{Error: err})`. Lemma stores status `ERROR`, records the message, and omits `output`
- **The run failed**: `trace.Fail(err)`, or `trace.End(lemma.TraceEnd{Error: err})`. The trace is still sent, with `output` omitted
- **The agent recovered**: end the failed child with its error and leave the trace alone

A child still open when the trace ends is sent as failed, with the error `span was still open when the trace ended` and the trace's end time. Ending a span twice does nothing: the first call wins. Only a trace's first `End` applies its arguments.

## Delivery, redaction, payload caps, and gzip

Ending a trace sends it complete in one `POST /traces/ingest`. `trace.EndAsync` sends in the background and returns nothing. `trace.End` waits for delivery and returns the delivery error, which you can ignore: a failed send never panics and never changes your result.

- **Resend on failure**: a delivered trace is never sent again, and a later `End` returns `nil`. After a failed send, call `End` again to resend the same request; Lemma skips span IDs it already stored. An `End` called while a send is in flight waits for it and returns its result
- **Retries**: a network error, a timeout, a 408, a 429, or a 5xx is retried twice, waiting at most 2 seconds between tries
- **Bounded**: each request times out after 4 seconds, and `End` returns within about 10 seconds when Lemma is unreachable, the same budget as an awaited `trace.end()` in the TypeScript client
- **Dropped-trace warning**: a send that fails also logs a `dropped trace <id>` warning with the cause through `slog.Default()`. It is the only report of a failed `EndAsync`, and it covers an `End` whose error the caller ignores. After a warning, drops in the next 60 seconds are counted, not logged, and the next warning says how many. Set `Config.Logger` to use your own `*slog.Logger`; pass one whose handler discards, such as `slog.New(slog.NewTextHandler(io.Discard, nil))`, to silence the warnings
- **Typed rejection**: when Lemma answers with a non-2xx status, the returned error wraps an `*IngestError` with `Status`, `Retryable` and `Body`; find it with `errors.As`
- **Redaction & dropping**: set `Config.BeforeSend` to redact or mutate the canonical payload map before sending, or return `nil` to drop the trace silently
- **Payload capping & deduplication**: set `Config.MaxPayloadBytes` to replace the largest non-structural content fields with `__lemma_truncated__` sentinels (preserving IDs, timings, roles, `tool_call_id`, `is_error`, and `schema_version`), and `Config.DeduplicateSpanInputs` to replace child inputs identical to their parent's input with `__lemma_deduplicated__` sentinels
- **Compression**: set `Config.Gzip` to `true` to compress request bodies with `Content-Encoding: gzip`
- **Blocking**: `End` waits for delivery. To keep that wait out of a request path, call `EndAsync`, which builds the request before it returns and sends it on a goroutine. It follows `End`'s rules for repeated calls, and a call made while a send is in flight does nothing
- **Flush**: `client.Flush(ctx)` waits until no send is in flight: every `EndAsync` already called, and every `End` running in another goroutine. It returns `ctx`'s error when `ctx` ends first, and never a delivery error. A process that exits without it loses the traces still being sent

Pass your own `*http.Client` in `Config.HTTPClient` for a proxy or custom transport.

### Long strings and binary data

The client cuts every content string longer than 65,536 characters (Unicode code points, as the Python client counts them) and ends it with `…[truncated N chars]`, as the TypeScript and Python clients do. It sends identifier fields such as names, IDs, `model`, and `provider` as given; Lemma refuses an ID, `model`, or `provider` longer than 1,024 characters with a `400` that names the field, and truncates a trace or span name longer than the ingest name cap. [Size caps and serialization](https://docs.uselemma.ai/reference/trace-contract#size-caps-and-serialization) lists every SDK and ingest cap.

A `[]byte` passed as a value, or inside a `map[string]any` or `[]any`, is sent as `[binary N bytes]`; a `[]byte` field of a struct is still sent as base64. Every value is serialized when you pass it, so later changes to a message slice don't alter a span that already captured it.

A value `encoding/json` can't serialize, such as a channel, a reference cycle, or anything that contains `NaN` or an infinity, is sent as the string `[unserializable: <type>]`, and the rest of the trace is kept.

## Record work that already happened

Use a live handle whenever the work happens in your process. When you only learn about the work afterward, such as a tool call a provider ran for you, record it with its real timing:

```go
trace.RecordTool(lemma.SpanOptions{
	Name:       "web_search",
	ToolCallID: call.ID,
	Input:      call.Arguments,
	Output:     call.Result,
	StartedAt:  call.StartedAt,
	Duration:   call.Elapsed,
})
```

`RecordSpan`, `RecordGeneration`, `RecordTool`, `RecordRetrieval`, `RecordEmbedding`, `RecordReranker`, and `RecordGuardrail` take `StartedAt` with `EndedAt` or `Duration`. `Duration` alone is counted back from the call. With no timing, the span is stamped at the call and its duration is left for Lemma to infer, which is the least accurate option.

## Reference

| API | Use |
| --- | --- |
| `NewClient(Config)` | Create the client (supports `BeforeSend`, `MaxPayloadBytes`, `DeduplicateSpanInputs`, `Gzip`, `Environment`, `Release`) |
| `client.StartTrace(ctx, TraceOptions)` | Start one trace for one agent run |
| `trace.End(TraceEnd)` | Finish and send the trace |
| `trace.Fail(err)`, `SetInput`, `SetOutput`, `SetThreadID`, `SetUserID`, `SetEnvironment`, `SetTags` | Update the trace before it ends |
| `StartSpan`, `StartGeneration`, `StartTool`, `StartRetrieval`, `StartEmbedding`, `StartReranker`, `StartGuardrail` | Live handles, from a context, a trace, or a parent span |
| `span.End(SpanEnd)` | Record the end time, output or error, messages, usage, finish reason, TTFT, documents, or guardrail flag |
| `RecordSpan`, `RecordGeneration`, `RecordTool`, `RecordRetrieval`, `RecordEmbedding`, `RecordReranker`, `RecordGuardrail` | Work that already happened, from a trace or a parent span |
| `RecordToolResult(ToolResult)` | The result of a background tool call that an earlier trace recorded, from a trace or a parent span |
| `LLMMessage`, `LLMToolCall`, `ContentBlock`, `LLMToolDefinition`, `Document`, `FinishReason`, `SpanType`, `Status` | Canonical v1 trace contract types |
| `TraceFromContext`, `SpanFromContext`, `ContextWithTrace`, `ContextWithSpan` | Read or set the current trace and span |
| `Usage`, `Tokens(n)`, `Bool(v)`, `Float64(v)` | Pointer-typed optional fields preserving explicit zeros and booleans |

The wire format is the [trace contract](https://docs.uselemma.ai/reference/trace-contract). `testdata/sample-trace.json` is the request body for a complete agent run.

## Development

```bash
cd packages/go/tracing
gofmt -l . && go vet ./... && go test ./... -race
```

`go test -run TestSampleTraceGoldenFile -update` rewrites `testdata/sample-trace.json`.

## Release

Go modules in a subdirectory are released by git tag. Bump `Version` in `version.go`, merge to `main`, then tag that commit `packages/go/tracing/v<Version>` and push the tag.
