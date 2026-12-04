# Direct SDK (Go)

Manual Lemma instrumentation around an OpenAI tool loop, written with the Go standard library and the [Go client](../../../packages/go/tracing).

## Run

From the repo root, with Go 1.21 or later:

```bash
cp examples/.env.example examples/.env   # then fill in keys
go -C examples/go/direct-sdk run . "How do I instrument a Go agent with Lemma?"
```

Start it without a question to chat over several turns:

```bash
go -C examples/go/direct-sdk run .
```

The example's `go.mod` points at the client in this repository. In a standalone app you would install the released module instead:

```bash
go get github.com/uselemma/lemma/packages/go/tracing
```

## Instrumentation

```go
ctx, trace := client.StartTrace(ctx, lemma.TraceOptions{
	Name: "lemma-docs-agent", Input: message, ThreadID: threadID, UserID: userID,
})

// traceMessages converts the example's OpenAI messages to []lemma.LLMMessage.
_, generation := lemma.StartGeneration(ctx, lemma.SpanOptions{Name: "answer", Model: model, LLMInputMessages: traceMessages(messages)})
generation.End(lemma.SpanEnd{LLMOutputMessages: traceMessages([]message{reply}), Usage: usage})

_, tool := lemma.StartTool(ctx, lemma.SpanOptions{Name: "list_docs", Input: args})
tool.End(lemma.SpanEnd{Output: output})

trace.End(lemma.TraceEnd{Output: answer})
```

Each handle starts before the work and ends after it, so every span carries its real timing. `trace.End` sends the trace and waits for delivery. Each REPL turn is a new root trace. Turns in the same session share `ThreadID`.

## Trace shape

```text
lemma-docs-agent
├── list_docs          tool
├── read_doc           tool
└── answer             generation
```
