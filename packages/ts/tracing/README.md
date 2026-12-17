# @uselemma/tracing

The Lemma SDK for JavaScript and TypeScript sends each completed agent trace as JSON to `POST /traces/ingest`. If you already send OpenTelemetry traces to Lemma, [switch from OTLP to the SDK](https://docs.uselemma.ai/guides/migrations/opentelemetry) to avoid duplicates.

## Installation

```bash
npm install @uselemma/tracing
```

## Quick Start

Set `LEMMA_API_KEY` and `LEMMA_PROJECT_ID` in your server’s environment. See [Set up manually](https://docs.uselemma.ai/tracing/instrumentation/setup#set-up-manually) for the project and ingest key.

This example wraps your existing document search and model call. Have the model helper return the ordered messages it sent as `response.messages` and the final answer as `response.text`.

```typescript
import { Lemma } from "@uselemma/tracing";

const lemma = new Lemma();

const answer = await lemma.trace(
  {
    name: "support-agent",
    input: userMessage,
    threadId: conversationId,
    userId: user.id,
  },
  async (trace) => {
    const docs = await searchDocs(userMessage);
    trace.recordRetrieval({
      name: "search-docs",
      input: userMessage,
      retrievalDocuments: docs.map((doc) => ({ id: doc.id, content: doc.text })),
    });

    const response = await callModel(userMessage, docs);
    trace.recordGeneration({
      name: "draft-reply",
      input: response.messages,
      llmInputMessages: response.messages,
      output: response.text,
      model: "gpt-4o",
    });

    return response.text;
  },
);
```

`trace()` creates one Lemma trace. The callback receives a context object; any child span, generation, or tool recorded through that context is attached to the trace.

Set `LEMMA_RELEASE` to the deployed version, such as the commit SHA, to stamp it on every ingest payload; that needs no code. To reuse a variable your host sets at runtime, pass it as `release`, for example Vercel's `VERCEL_GIT_COMMIT_SHA`, Render's `RENDER_GIT_COMMIT`, or Railway's `RAILWAY_GIT_COMMIT_SHA`. An explicit constructor value wins, and an unset one falls back to `LEMMA_RELEASE`. Empty or invalid values are omitted.

## One-Off Events

Use one-off calls when the work already happened and you want to record it:

```typescript
trace.recordReranker({
  name: "rerank-results",
  model: "rerank-v3.5",
  rerankerInputDocuments: candidates,
  rerankerOutputDocuments: ranked,
});

trace.recordTool({
  name: "lookup_order",
  input: { orderId },
  output: order,
});

trace.recordGeneration({
  name: "answer",
  input: messages,
  output: text,
  model: "gpt-4o",
  durationMs: measuredModelMs,
  llmInputMessages: messages,
  llmInvocationParameters: { temperature: 0.2 },
});
```

Pass contract fields as native props such as `llmInputMessages`, `llmInvocationParameters`, and `toolParameters`. Use `attributes` only when you need to send raw span attributes that do not yet have a native SDK prop.

### User-facing messaging tools

When a tool delivers the agent's response to the end user, pass the exact
display text as `userFacingMessage`. Lemma renders that text as an assistant
message while preserving the complete tool input and output in the span detail:

```typescript
const input = {
  message: "Your order arrives Friday.",
  sendAsVoiceNote: false,
  shouldTerminate: true,
};

trace.recordTool({
  name: "send_whatsapp",
  input,
  output: { delivered: true },
  userFacingMessage: input.message,
});
```

The tool's own schema can call the value `message`, `text`, `body`, or anything
else. Lemma never guesses which input field the user saw. Omit
`userFacingMessage` for internal tools; their payload and rendering are
unchanged.

## Live Spans

Use `startSpan()`, `startTool()`, `startGeneration()`, or a typed span helper such as `startRetrieval()` when you want the SDK to measure work from a handle and finish it later. Retrieval, embedding, reranking, and guardrail checks use `startRetrieval()`, `startEmbedding()`, `startReranker()`, and `startGuardrail()`; `startSpan()` is for other app logic:

```typescript
const span = trace.startRetrieval({ name: "search-knowledge-base", input: query });
try {
  const docs = await retrieve(query);
  span.end({
    output: { count: docs.length },
    retrievalDocuments: docs.map((doc) => ({ id: doc.id, content: doc.text })),
  });
} catch (error) {
  span.end({ error });
  throw error;
}
```

```typescript
const tool = trace.startTool({ name: "lookup_order", input: { orderId } });
const order = await lookupOrder(orderId);
tool.end({ output: order });

const generation = trace.startGeneration({
  name: "answer",
  input: messages,
  model: "gpt-4o",
});
const response = await callModel(messages);
generation.end({ output: response.text });
```

The SDK measures live handle durations from start and end timestamps. Pass `durationMs` only when replaying historical work or overriding the measured duration with a value from another timer. When child spans, generations, or tools omit `durationMs`, Lemma derives timing from timestamps during ingest.

You can also create a trace handle first and record work on it over time:

```typescript
const trace = lemma.trace({ name: "support-agent", input: userMessage });

const span = trace.startSpan("handle-refund");
const order = await lookupOrder(orderId);
span.recordTool({
  name: "lookup_order",
  input: { orderId },
  output: order,
  toolParameters: { orderId: "string" },
});
span.end({
  output: { status: order.status },
});

await trace.end({ output: "final answer" });
```

For live trace handles, `trace.end({ output })` is usually enough. Pass `durationMs` to `trace.end()` only when you need to override the measured trace duration.

## Sending a Trace You Built Yourself

`trace()` and handles assume the client owns the trace lifecycle within a single process. When the producer lives elsewhere — a cross-process buffer, a queue worker, a batch backfill — build a `TraceContext` yourself and deliver it with `ingest()`:

```typescript
import { Lemma, TraceContext } from "@uselemma/tracing";

const lemma = new Lemma();

const context = new TraceContext({
  id: turnId, // stable id for this execution (use for retries)
  name: prompt,
  input: prompt,
  threadId: conversationId,
});
context.recordTool({ name: "lookup_order", input, output, durationMs });
context.recordGeneration({ name: "answer", model: "gpt-4o", output });
context.output(finalAnswer);

await lemma.ingest(context, { startedAt });
```

`ingest()` POSTs one payload. Deliver **one complete trace** when the execution (agent turn) finishes: root input/output, thread/user, and all child spans in one call. This is required — patching a trace over time is not currently supported.

`ingest()` is not an incremental merge API: omitted root fields do not preserve prior values, and after Lemma processes the trace once, a later re-delivery does not re-run issue extraction (occasional late child spans may still append to the tree for display). Retries of the same complete payload are safe — already-stored span IDs are skipped — so a failed send can be retried as-is. It throws on a non-2xx response and never mutates the trace's status.

Automatic delivery (`trace(options, fn)` and `TraceHandle.end()`) fails open so it cannot fail the caller's application. A request can wait on `TraceHandle.end()` and on `trace(options, fn)` when `fn` doesn't return a stream, so each of their sends times out after 4 seconds and delivery stops after 10 seconds in total, backoff included. A callback trace held open by its returned stream, and a trace a framework integration starts itself, are sent after the run, so each of their sends times out after 10 seconds. A handle you pass to an integration keeps the shorter budget. A network error, timeout, 408, 429, or 5xx is retried twice with backoff; when every attempt fails, or Lemma rejects the trace with another 4xx, the trace is dropped with a `console.warn`. The first drop names the trace ID and the reason: the status, a hint and what ingest said, such as `ingest returned 404 (check LEMMA_PROJECT_ID, and that the API key can access that project): Project not found`, or a network error with its cause; drops in the minute after a warning are counted, and the next warning, a flush after that minute, or the process exiting says how many; `LEMMA_DEBUG=1` logs each one. Framework integrations inherit the retry and drop behavior. `trace(options, fn)` waits for delivery, retries included, before it returns, unless `fn` returns a plain `ReadableStream` or a native async generator: then it returns a wrapper of the same type at once and sends the trace when the stream ends; if your own timeout ends the call while delivery runs, that call's result is lost, though the trace is still delivered. Use `ingest()` when you need a failed send to throw so you can retry: it sends once and does not retry. When Lemma rejects the trace, it throws an `IngestError` with the HTTP `status`, the response `body`, and `retryable` (`true` for 408, 429 and 5xx); a network error or timeout is thrown as it is.

## Serverless and edge runtimes

A runtime that stops once the response is sent can cut a trace's delivery short. Once your traces have ended, pass `lemma.flush()` to its `waitUntil()`, call it inside `after()`, or await it last: it waits until every trace the client has started sending is delivered or dropped, including a callback trace held open by a returned plain `ReadableStream` or native async generator, and never rejects.

```typescript
ctx.waitUntil(lemma.flush()); // Cloudflare Workers
after(() => lemma.flush()); // Next.js, `after` from "next/server"
await lemma.flush(); // AWS Lambda, last thing before returning
```

`lemma.droppedTraceCount()` returns how many traces the client's automatic delivery has dropped since you created it; read it after `await lemma.flush()` to check delivery in code. It counts that one client, while the dropped-trace warnings and their "more traces dropped" counts cover every client in the process, so the two numbers can differ. It doesn't count `ingest()` failures, which throw, or traces `beforeSend` drops. An integration you create without a `lemma` option builds its own client, which you can't read, so pass `lemma` to count its drops.

See [Send traces from serverless and edge runtimes](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge).

## Long-running servers

A server can lose traces when it stops. Node.js ends the process at once on `SIGTERM` or `SIGINT` unless your app listens for the signal. `process.exit()` also stops it without waiting for a send in flight. The SDK never sends a trace handle that hasn't ended when the process stops.

When the process gets a stop signal, stop taking work, then await `lemma.shutdown()` before you exit. It ends every trace handle still open and sends each as a partial trace, then waits up to 5 seconds for every send to finish. It never rejects, and the client keeps working afterwards.

A partial trace's open spans close without an error, and its metadata gets `lemma.cancelled: true`, so Lemma doesn't judge it as an agent failure. `shutdown()` sends a handle you called `fail()` on as failed instead.

Here `server` is your `http.Server`. Closing it first lets requests in flight end their traces:

```typescript
async function stop() {
  await new Promise((resolve) => server.close(resolve));
  await lemma.shutdown();
  process.exit(0);
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
```

Listening for a signal replaces Node's default exit, so your handler has to exit. Before any other `process.exit()`, await `lemma.flush()`: `exit` listeners can't wait for a send.

The SDK doesn't listen for signals or crashes itself. To send open traces when the process crashes, listen for `uncaughtException`. That listener replaces Node's default print and exit, so log the error and exit yourself:

```typescript
process.on("uncaughtException", async (error) => {
  console.error(error);
  await lemma.shutdown();
  process.exit(1);
});
```

`lemma.shutdown()` doesn't end a callback trace whose callback is still running, or reach an integration that built its own client. Call each framework integration's `shutdown()` first, so it ends its own runs, then `lemma.shutdown()`.

## Cross-process turns

When a user turn spans a host and a sandbox such as E2B, record one trace. Export a context token on the host. The child records a journal with no API key. The host applies the journal and `ingest()`s once.

```typescript
import { Lemma, attachTurn, startTurn } from "@uselemma/tracing";

const lemma = new Lemma();
const turn = startTurn(lemma, {
  name: "agent-turn",
  input: userMessage,
  threadId: conversationId,
});
const sandbox = turn.startSpan({ name: "e2b-sandbox" });

await e2b.run({
  env: {
    LEMMA_TURN: JSON.stringify(turn.export({ parentSpanId: sandbox.id })),
  },
});
for (const event of e2b.events) turn.apply(event);

sandbox.end();
await turn.end({ output }); // strict: a failed send throws (an IngestError when Lemma rejects it); call end() again to retry
```

In the child process, do not construct `Lemma` and do not call `/traces/ingest`:

```typescript
import { attachTurn } from "@uselemma/tracing";

const local = attachTurn(process.env.LEMMA_TURN);
local.recordTool({ name: "lookup_order", input: { orderId }, output: order });
const generation = local.startGeneration({ name: "answer", model: "gpt-4o" });
generation.end({ output: answer });
process.stdout.write(JSON.stringify(local.records()));
```

Re-applying the same journal is idempotent (stable span ids). If the sandbox dies before a clean journal, end the host sandbox span as `ERROR`. Tools that started and never ended stay incomplete. `assembleTurn(token, journal)` builds a `TraceContext` when you already have the journal.

A longer host and child sample is in [`examples/cross-process-turn.ts`](./examples/cross-process-turn.ts).

## Coding Agent Harness Turns

Harness adapters receive prompts, tools, and responses as separate lifecycle
events, often in separate processes. The coding-agent helpers reduce those
events into a serializable turn and materialize one complete trace only after
the assistant response arrives:

```typescript
import {
  codingAgentTurnTrace,
  completeCodingAgentTurn,
  recordCodingAgentToolResult,
  recordCodingAgentToolStart,
  startCodingAgentTurn,
} from "@uselemma/tracing";

let turn = startCodingAgentTurn({
  harness: "codex",
  sessionId,
  turnId,
  prompt,
  startedAt,
});
turn = recordCodingAgentToolStart(turn, toolStart);
turn = recordCodingAgentToolResult(turn, toolResult);
const completed = completeCodingAgentTurn(turn, { response, endedAt });
const trace = codingAgentTurnTrace(completed);

await lemma.ingest(trace.context, {
  startedAt: new Date(trace.startedAt),
  endedAt: new Date(trace.endedAt),
});
```

Each user turn is its own trace. `sessionId` becomes `thread_id`, so the turns
remain one conversation without delaying delivery until the harness session
closes. Persist the turn between events and retry only the same completed turn;
do not send partial snapshots to the append-only ingest endpoint. Default trace
and generation IDs are deterministic for the harness, session, and turn, so
replaying the same lifecycle stream produces the same payload identity.

Pass `generationStartedAt` and `generationEndedAt` to
`completeCodingAgentTurn` only when the harness exposes exact model-call
bounds. Without both values, the root still records the final response and the
assembler emits the typed generation with `timing_missing` metadata and omits
its timestamps instead of counting the whole turn as model latency. Missing
tool starts and results likewise omit unavailable timestamps and carry
`start_time_missing` or `result_missing` metadata; missing results are not
treated as execution errors unless the harness reports an error.

## Vercel AI SDK

Pass `vercelAI()` to the AI SDK telemetry integrations option. The integration creates and closes one Lemma trace per AI SDK run, puts the current user turn on the root, promotes the call's `threadId` / `userId`, and records model calls and tool executions as child spans. AI SDK v7 uses `telemetry`; AI SDK v6 uses `experimental_telemetry`. AI SDK v7 has no `telemetry.metadata`, so pass `threadId` / `userId` in the call's `runtimeContext` and set both keys to `true` in `telemetry.includeRuntimeContext`. The `threadId` / `userId` in `vercelAI({ metadata })` apply to calls that don't set their own.

```typescript
import { generateText } from "ai";
import { vercelAI } from "@uselemma/tracing";

// Created once and shared by every request.
const lemmaTelemetry = vercelAI({
  apiKey: process.env.LEMMA_API_KEY,
  projectId: process.env.LEMMA_PROJECT_ID,
});

try {
  const result = await generateText({
    model,
    prompt: userMessage,
    runtimeContext: {
      threadId: conversationId,
      userId: user.id,
    },
    telemetry: {
      functionId: "support-agent",
      includeRuntimeContext: { threadId: true, userId: true },
      integrations: [lemmaTelemetry],
    },
  });
  return result.text;
} finally {
  await lemmaTelemetry.flush();
}
```

For AI SDK v6, pass the same helper through `experimental_telemetry`. It needs 6.0.111 or newer; see [Version requirements](https://docs.uselemma.ai/integrations/vercel-ai#version-requirements):

```typescript
await generateText({
  model,
  prompt: userMessage,
  experimental_telemetry: {
    functionId: "support-agent",
    metadata: {
      threadId: conversationId,
      userId: user.id,
    },
    integrations: [lemmaTelemetry],
  },
});
```

Use `telemetry.functionId` / `experimental_telemetry.functionId` for the agent name. `vercelAI({ agentName: "support-agent" })` names the traces of calls that don't set `functionId`. A call's own `functionId` wins, as its `threadId` and `userId` do.

Prompts, tool inputs, outputs, model output text, and error messages are always recorded.

AI SDK v7 reports failed calls (`onError`) and stopped streams (`onAbort`) to the integration. On AI SDK v6, call `fail(error)` when the call throws, then `flush()` to send the trace. A run the caller stops through `abortSignal` is sent as a normal trace with `lemma.cancelled: true` in its metadata, not as an error (an app's own `cancelled` key is sent unchanged; `lemma` and keys starting with `lemma.`, in metadata and attributes, are reserved); a `TimeoutError` is sent as an error. On AI SDK v6 the integration listens to that signal. AI SDK v7 doesn't pass it to telemetry, so pass `lemmaTelemetry.withAbortSignal(signal)` in `telemetry.integrations`, in place of `lemmaTelemetry`, to record a stop with any reason other than a `TimeoutError`. Keep calling `flush()` and `shutdown()` on the integration itself.

On AI SDK v7 one integration can serve every request, since each call's events carry its call ID and its own `runtimeContext`. AI SDK v6 sends no call ID, so create one integration per concurrent v6 call.

When one user turn makes more than one AI SDK call, each `vercelAI()` call is its own trace. To keep the turn in one trace, wrap it in the callback form of `lemma.trace()` and pass the callback's `trace` to a new `vercelAI({ trace })` on every call, including calls that run in parallel:

```typescript
const answer = await lemma.trace(
  { name: "support-agent", input: userMessage, threadId, userId },
  async (trace) => {
    const plan = await generateText({
      model,
      prompt: userMessage,
      telemetry: {
        functionId: "support-agent",
        integrations: [vercelAI({ trace })],
      },
    });
    const reply = await generateText({
      model,
      prompt: plan.text,
      telemetry: {
        functionId: "support-agent",
        integrations: [vercelAI({ trace })],
      },
    });
    return reply.text;
  },
);
```

The callback owns trace closure: its return value is the root output. Inside the callback, a plain `vercelAI()` without `trace` starts a separate trace and leaves the callback's trace empty. A trace handle you pass to `vercelAI({ trace })` without the callback is ended from the AI SDK terminal callback (`onEnd` in AI SDK v7, `onFinish` in AI SDK v6), so use it for one call only.

## OpenAI Agents SDK

Register the Lemma processor with the OpenAI Agents SDK tracing provider:

```typescript
import { addTraceProcessor } from "@openai/agents";
import { openAIAgents } from "@uselemma/tracing";

const processor = openAIAgents({
  metadata: { service: "support" },
});
addTraceProcessor(processor);
```

The processor creates one Lemma trace for each OpenAI Agents trace with root
current-turn input, final output or terminal error, promoted `threadId` /
`userId`, and wall-clock bounds from child spans. OpenAI generation/response
spans become Lemma generations, function spans become Lemma tool spans, and
other OpenAI Agents spans are preserved as regular spans.

Put conversation identity on the OpenAI Agents trace (`groupId` → `thread_id`,
metadata `userId` → `user_id`). Call `forceFlush()` after the trace ends (after
`run()` returns, after `await result.completed` for a streamed run, or after
`withTrace()` returns) to send it. It waits only for traces that already
ended, so concurrent traces on the same processor stay intact; call
`shutdown()` before the process exits to also send traces still open.

Function spans stay nested under their OpenAI parent span. To verify nesting
locally, enable debug mode and check that the tool span log includes the
generation span ID as `parentId`:

```typescript
import { enableDebugMode } from "@uselemma/tracing";

enableDebugMode();
```

Prompts, tool inputs, outputs, model output text, and error messages are always
recorded.

## LangChain and LangGraph

Pass `langChain()` as a LangChain callback handler. Each root run (chain, standalone
LLM/tool/retriever) owns one Lemma trace with current-turn input, final output or
root error, promoted `threadId` / `userId`, and real wall-clock bounds. Nested
chains, generations, tools, and retrievers keep typed parent IDs with orphan-safe
fallback. Call `flush()` after a run to send its trace. It waits only for
traces whose root run already ended, so concurrent traces on the same handler
stay intact; call `shutdown()` before the process exits to also send traces
still open. A trace whose root never ends, such as an abandoned stream, is sent
as a partial trace by a start callback once it has been idle for
`openTraceTtlMs` (default 2 hours; `null` disables). Start callbacks check at
most once per `evictionIntervalMs` (default 5 minutes).

```typescript
import { ChatOpenAI } from "@langchain/openai";
import { langChain } from "@uselemma/tracing";

const callbacks = [
  langChain({
    agentName: "support-agent",
    threadIdKey: "conversation_id",
    userIdKey: "user_id",
  }),
];

const model = new ChatOpenAI({
  model: "gpt-4o",
  callbacks,
});

const response = await model.invoke(userMessage, {
  metadata: { conversation_id: threadId, user_id: userId },
});
await callbacks[0].flush();
```

`langGraph()` is the same LangChain callback adapter with a LangGraph default
trace name (`langgraph-agent`):

```typescript
import { langGraph } from "@uselemma/tracing";

const result = await graph.invoke(
  { input: userMessage },
  { callbacks: [langGraph({ agentName: "support-graph" })] },
);
```

Prompts, tool inputs, outputs, model output text, and error messages are always
recorded.

When a helper only has IDs, use the client-level methods:

```typescript
const trace = lemma.trace();

const span = lemma.startSpan({ traceId: trace.id });
lemma.recordTool({
  traceId: trace.id,
  parentSpanId: span.id,
  name: "tool call",
});

await trace.end();
```

Each detached call needs the `traceId` of a trace this client started and hasn't ended. Otherwise, the call warns and records nothing. To nest a detached observation under a span, pass that span's ID as `parentSpanId` or `parentId`. When you pass both, `parentSpanId` wins.

## Passing Trace Context

```typescript
import type { TraceContext } from "@uselemma/tracing";

export function recordSearch(trace: TraceContext, docs: string[]) {
  trace.recordRetrieval({
    name: "search-docs",
    retrievalDocuments: docs,
  });
}
```

Pass the `trace` or span handle into helpers that need to record child work. The SDK does not use ambient trace context because one process can coordinate multiple traces at once.

## Configuration

| Option      | Environment variable | Default                       |
| ----------- | -------------------- | ----------------------------- |
| `apiKey`    | `LEMMA_API_KEY`      | Required                      |
| `projectId` | `LEMMA_PROJECT_ID`   | Required                      |
| `baseUrl`   | `LEMMA_BASE_URL`     | `https://api.uselemma.ai`     |
| `userAgent` | none                 | `@uselemma/tracing/<version>` |

The SDK sends to `${baseUrl}/traces/ingest`. A `baseUrl` you pass wins over `LEMMA_BASE_URL`; an empty `LEMMA_BASE_URL` counts as unset.

You can pass configuration directly to the constructor instead of using
environment variables:

```typescript
const lemma = new Lemma({
  apiKey: "sk_...",
  projectId: "12345678-1234-1234-1234-123456789012",
  baseUrl: "https://api.uselemma.ai",
});
```

## Trace and Span Size Limits

Lemma truncates the largest content fields of any span over 5 MiB as ingest stores it, and rejects the whole trace with `413` only when the span still doesn't fit. Ingest refuses an ID, `tool_name`, `tool_call_id`, `model`, or `provider` longer than 1,024 characters with a `400` that names the field, rather than a `413`. Ingest stores a generation's messages twice when the span has no `input` or `output`, and a tool's or the root's `input` and `output` twice. A long message history can push one span past that limit even when the whole request is under 5 MiB.

Before sending, the client measures each span as sent and trims any span over 2 MiB. The root counts without its child spans, and tool definitions, invocation parameters, prompt template variables, and tool parameters count twice. Other spans are sent unchanged, and debug mode logs each span the client trims. Trimming replaces the span's largest content fields until it fits:

- String fields, such as message text, keep their first 256 characters and end with `…[truncated N chars]`
- JSON values, such as `input` or a metadata entry, become a `__lemma_truncated__` marker with `kind: "span_cap"`

Each string value longer than 65,536 characters also keeps its start and ends with `…[truncated N chars]`.

`maxPayloadBytes` is an optional byte budget for the whole payload, trimmed the same way with `kind: "payload_cap"`. It measures the payload as sent, not each span as ingest stores it, so on its own it can't keep a span under ingest's 5 MiB limit; the per-span trim runs after it either way.

```typescript
const lemma = new Lemma({ maxPayloadBytes: 1_000_000 });
```

## Debug Mode

Debug mode logs trace starts, span starts, span completions, send attempts, and
send results as they happen:

```typescript
import { enableDebugMode } from "@uselemma/tracing";

enableDebugMode();
```

You can also set `LEMMA_DEBUG=1` (`true` also works). Use this when validating that spans arrive
in the expected order, parent IDs are attached, and the SDK is sending to the
right URL.

## Supported Contract Fields

Use native SDK props for OpenInference-style fields:

- LLM: `model`, `provider`, `llmInvocationParameters`, `llmInputMessages`,
  `llmOutputMessages`, `llmTools`, `usage` (token counts when the provider
  supplies them — omit when unknown; never invent zeros), and prompt template
  fields. `llmModelName`, `llmProvider`, and `llmSystem` are deprecated
  aliases of `model` and `provider`, ignored when the same call sets those.
- provenance: every child span includes `lemma.sdk.language` and
  `lemma.sdk.integration` (`manual` by default; framework integrations override)
- metadata: each `metadata` key becomes an attribute on its span. `lemma`
  and keys starting with `lemma.`, in metadata and attributes, are reserved
  for Lemma. Lemma sets keys such as `lemma.thread_id` and `lemma.release`
  on the root, so give your own keys another prefix. [Reserved keys](https://docs.uselemma.ai/reference/trace-contract#reserved-keys)
  lists every key Lemma sets
- tools: `toolName`, `toolDescription`, `toolParameters`, `userFacingMessage`
- embeddings and rerankers: `embeddingModelName`,
  `embeddingInvocationParameters`, `embeddingEmbeddings`,
  `rerankerModelName`, `rerankerInputDocuments`, `rerankerOutputDocuments`

Use `attributes` for raw attributes that do not yet have a native SDK prop.

## Documentation

- [Quickstart](https://docs.uselemma.ai/tracing/instrumentation/setup)
- [Trace contract](https://docs.uselemma.ai/reference/trace-contract)

## Examples

Runnable docs-chat agents for every first-party stack live in the repo-root
[`examples/`](../../../examples) directory. See
[Runnable examples](https://docs.uselemma.ai/guides/examples).

This package also ships SDK API snippets in [`examples/`](./examples) (callback
tracing, trace handles, record-by-ID, cross-process turns, and per-integration
wiring).

## License

MIT
