# Direct Lemma SDK Integration

Use this reference for manual TypeScript or Python integrations.

## Goal Shape

Produce one root trace per agent execution:

```text
support-agent              <- trace root (input, output, name, thread/user)
├── retrieve-context       <- span
│   └── search_docs        <- tool
└── answer                 <- generation
```

Required for useful Lemma analysis:

- Root trace has `name`, `input`, and final output or error.
- LLM calls are recorded as generations.
- Tool calls are recorded as tools.
- App work is recorded as spans.
- Related conversation turns share `threadId` / `thread_id`.

## Install and Client

TypeScript:

```bash
npm install @uselemma/tracing
```

```typescript
import { Lemma } from "@uselemma/tracing";

export const lemma = new Lemma();
```

Python:

```bash
pip install uselemma-tracing
```

```python
from uselemma_tracing import Lemma

lemma = Lemma()
```

Set:

```bash
LEMMA_API_KEY=...
LEMMA_PROJECT_ID=...
```

The client reads both when it's created and throws `Missing LEMMA_API_KEY` or `Missing LEMMA_PROJECT_ID` if either is missing (an `Error` in TypeScript, a `ValueError` in Python). A module-level client like the ones above runs on import, so a missing variable stops the app from starting. The OpenAI Agents integration and the Python LangChain/LangGraph handler create a client the same way. The TypeScript `langChain()` / `langGraph()` handler creates its client on first use, so the app keeps running and LangChain logs `Error in handler LemmaLangChainCallbackHandler … Missing LEMMA_API_KEY` on every run. `vercelAI()` and the Mastra exporter don't throw either: they log `can't send traces: Missing LEMMA_API_KEY` (or `LEMMA_PROJECT_ID`) once and send nothing.

The SDK sends to `https://api.uselemma.ai/traces/ingest` by default, or to `LEMMA_BASE_URL` when it is set. Set `LEMMA_BASE_URL`, or pass `baseUrl` / `base_url` (which wins over it), only for staging or self-hosted deployments.

## Callback Trace

Use this when one function owns the whole run.

```typescript
const answer = await lemma.trace(
  {
    name: "support-agent",
    input: userMessage,
    threadId,
    userId,
  },
  async (trace) => {
    const docs = await searchDocs(userMessage);
    trace.recordTool({
      name: "search_docs",
      input: { query: userMessage },
      output: docs,
    });

    const response = await callModel(userMessage, docs);
    trace.recordGeneration({
      name: "answer",
      model: response.model,
      input: response.messages,
      output: response.text,
    });

    return response.text;
  },
);
```

Python:

```python
def run(trace):
    docs = search_docs(message)
    trace.record_tool(
        name="search_docs",
        input={"query": message},
        output=docs,
    )

    response = call_model(message, docs)
    trace.record_generation(
        name="answer",
        model=response.model,
        input=response.messages,
        output=response.text,
    )
    return response.text

answer = lemma.trace(
    "support-agent",
    run,
    input=message,
    thread_id=thread_id,
    user_id=user_id,
)
```

For an `async def` agent, use `async_trace` and await it. From Python SDK 7.15.0, sync `lemma.trace()` raises a `TypeError` when the callback is async; older versions send an empty trace:

```python
async def run(trace):
    docs = await search_docs(message)
    trace.record_tool(
        name="search_docs",
        input={"query": message},
        output=docs,
    )
    response = await call_model(message, docs)
    trace.record_generation(
        name="answer",
        model=response.model,
        input=response.messages,
        output=response.text,
    )
    return response.text

answer = await lemma.async_trace(
    "support-agent",
    run,
    input=message,
    thread_id=thread_id,
    user_id=user_id,
)
```

Callback traces measure duration automatically. Pass `durationMs` / `duration_ms` only when there is an external measurement you need to preserve.

## TypeScript Trace Handles

Use a TypeScript trace handle when the run is coordinated across helpers, streaming callbacks, or finalization hooks.

```typescript
const trace = lemma.trace({
  name: "support-agent",
  input: userMessage,
  threadId,
  userId,
});

const retrieve = trace.startSpan({
  name: "retrieve-context",
  input: { query: userMessage },
});

const docs = await searchDocs(userMessage);
retrieve.recordTool({
  name: "search_docs",
  input: { query: userMessage },
  output: docs,
});
retrieve.end({ output: { count: docs.length } });

const response = await callModel(userMessage, docs);
trace.recordGeneration({
  name: "answer",
  model: response.model,
  input: response.messages,
  output: response.text,
});

await trace.end({ output: response.text });
```

Do not invent a final trace duration before the work is done. The SDK knows the final elapsed time when `trace.end(...)` runs. Pass `durationMs` only if the application has already measured the completed operation.

## Python Streaming With a Trace Handle

A Python callback trace (`lemma.trace` or `lemma.async_trace`) is sent when the callback returns. When the callback returns a generator, which is how Python streams a response, that happens before any chunk is read: the trace arrives with the generator object as its output and no spans, and nothing reports an error. For a streamed response, create a `TraceHandle` inside the generator and end it after the last chunk.

Follow [`examples/streaming_trace_handle.py`](https://github.com/uselemma/lemma/blob/main/packages/py/tracing/examples/streaming_trace_handle.py), which the Python SDK's tests run. The docs show the same code in [Streaming in Python](https://docs.uselemma.ai/tracing/instrumentation/traces.md#streaming-in-python); fetch it before writing the generator. Its rules:

- End the trace in `finally`, so a stream that fails or that the client stops reading is still sent, with what was streamed so far as its output. When the server cancels the request instead, as some frameworks do on a client disconnect, the send is best effort.
- Unlike a callback trace, `trace.end()` sends once with no retry and raises when the send fails. Catch and log it: a Lemma outage must not break the user's stream.
- The send runs before the response closes, so while Lemma is slow it can hold the end of the response for up to the 10-second send timeout.
- `trace.end()` sends synchronously. In async code, run it with `asyncio.to_thread` so the send doesn't block the event loop. In a sync generator, call `trace.end()` directly.
- Pass the generator to the framework as the response, for example FastAPI's `StreamingResponse(stream_answer(...))`.

## Live Handles for Work in Progress

Use start helpers when the work has not finished yet. These are available on the TypeScript trace handle, the Python callback trace context and the Python `TraceHandle`.

```typescript
const tool = trace.startTool({
  name: "search_docs",
  input: { query },
});

try {
  const docs = await searchDocs(query);
  tool.end({ output: docs });
  return docs;
} catch (error) {
  tool.end({ error });
  throw error;
}
```

Equivalent helpers:

- TypeScript: `startSpan`, `startTool`, `startGeneration`
- Python: `start_span`, `start_tool`, `start_generation`

For already-completed work, use record helpers:

- TypeScript: `recordSpan`, `recordTool`, `recordGeneration`
- Python: `record_span`, `record_tool`, `record_generation`

## Detached Recording by ID

Use this TypeScript client pattern only when a helper cannot receive the trace object but can receive IDs.

```typescript
const trace = lemma.trace({ name: "support-agent", input });
const span = lemma.startSpan({
  traceId: trace.id,
  name: "retrieve-context",
});

lemma.recordTool({
  traceId: trace.id,
  parentSpanId: span.id,
  name: "search_docs",
  input: { query },
  output: docs,
});

span.end({ output: { count: docs.length } });
await trace.end({ output });
```

Detached child records require `traceId`. Pass `parentSpanId` when the record belongs under a span; otherwise the SDK cannot safely preserve nesting.

## Cross-process turns

Export a context token on the host. Call `attachTurn` / `attach_turn` in the child and record a journal with no API key. Apply on the host and `ingest()` once. Docs: [Cross-process turns](https://docs.uselemma.ai/tracing/instrumentation/cross-process-turns).

```typescript
import { Lemma, attachTurn, startTurn } from "@uselemma/tracing";

const lemma = new Lemma();
const turn = startTurn(lemma, {
  name: "agent-turn",
  input: userMessage,
  threadId,
});
const sandbox = turn.startSpan({ name: "e2b-sandbox" });

const local = attachTurn(turn.export({ parentSpanId: sandbox.id }));
local.recordTool({
  name: "lookup_order",
  input: { orderId: "1843" },
  output: { status: "shipped" },
});
turn.apply(local.records());

sandbox.end();
await turn.end({ output: answer });
```

```python
from uselemma_tracing import Lemma, attach_turn

lemma = Lemma()
turn = lemma.start_turn("agent-turn", input=user_message, thread_id=thread_id)
sandbox = turn.start_span(name="e2b-sandbox")

local = attach_turn(turn.export(parent_span_id=sandbox.id))
local.record_tool(
    name="lookup_order",
    input={"orderId": "1843"},
    output={"status": "shipped"},
)
turn.apply(local.records())

sandbox.end()
turn.end(output=answer)
```

`assembleTurn(token, journal)` / `assemble_turn(token, journal)` builds a `TraceContext` when you already have a journal and no live handle. Then `ingest()` once. `turn.end()` is strict so a failed send can be retried. In TypeScript, call `turn.end()` again to resend the same payload. Await it: a failed `end()` nobody awaits loses the trace. When Lemma rejects the trace, TypeScript's `ingest()` and `turn.end()` throw an `IngestError` with `status` and `retryable`: log and drop one whose `retryable` is `false`, and retry the rest, network errors and timeouts included.

## Native Contract Props

Prefer SDK props over hand-built attribute names:

- Generation: `model`, `llmInputMessages`, `llmOutputMessages`, `llmTools`, `llmInvocationParameters`, `llmPromptTemplate`, `llmPromptTemplateVariables`.
- Tool: `toolDescription`, `toolParameters`.
- Span: `embeddingModelName`, `embeddingInvocationParameters`, `rerankerInputDocuments`, `rerankerOutputDocuments`.
- Shared: `inputMimeType`, `outputMimeType`, `attributes`.

Python uses snake_case versions, for example `llm_input_messages` and `tool_parameters`.

## Debug Checklist

For missing traces, missing children, bad nesting, blank input/output, serverless finalization, or ingest failures, read [debug-mode.md](debug-mode.md). Use it as the diagnostic playbook before changing the integration shape.
