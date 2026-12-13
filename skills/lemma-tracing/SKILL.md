---
name: lemma-tracing
description: >-
  Integrate Lemma AI observability tracing into a codebase. Use when adding
  Lemma tracing, fixing missing or malformed traces, adding tool calls,
  generations, trace handles, thread/user context, Vercel AI SDK, OpenAI
  Agents SDK, LangChain, LangGraph, Langfuse side-by-side installs, or
  debugging Lemma trace delivery and trace shape.
metadata:
  version: 1.3.0
---

# Lemma Tracing

## Operating Mode

Integrate Lemma with the direct tracing SDK by default. The SDK sends trace JSON to Lemma and emits the trace shape Lemma understands.

Work in this order:

1. Detect the app language, framework, runtime, agent entry points, model calls, tool calls, streaming/finalization path, and any existing tracing.
2. Choose the smallest integration path that produces the Lemma trace contract.
3. Read the relevant docs/reference files before editing.
4. Present a concise plan when the user asks for one or when the integration touches multiple files.
5. Implement, verify with tests or, with the user's consent, a smoke trace, and use debug mode for delivery or shape issues.

## Contract First

Every integration must satisfy this product contract:

- One agent execution becomes one Lemma root trace.
- The root trace has a stable `name`, user input, final output or error, and `threadId` / `userId` when available.
- Custom keys are never `lemma` and never start with `lemma.`, in metadata and attributes: Lemma reserves them for keys it sets itself, such as `lemma.thread_id`, `lemma.release` and `lemma.harness.*`, and reads a reserved key as its own; [Reserved keys](https://docs.uselemma.ai/reference/trace-contract#reserved-keys) lists them. Move an app's `lemma.thread_id` / `lemma.release` metadata to `threadId` / `thread_id` or the client `release` option. Rename any other reserved metadata or attribute key, including a top-level `lemma` object, to another prefix and tell the user, since saved filters on the old key stop matching.
- When the user supplies an agent name (Lemma's onboarding prompt does: "Name the agent `…`"), that exact string is the root trace `name` — the `functionId` / `agentName` / `agent_name` / `name` the integration reads. Lemma files the agent's context and artifacts under it, so do not rename or restyle it. The precedence between a user-supplied name, existing instrumentation, and names already in Lemma is owned by [lemma-artifacts › discover › The agent's name](../lemma-artifacts/references/discover.md#the-agents-name).
- LLM calls are generation children: `recordGeneration(...)` / `record_generation(...)` or `startGeneration(...)` / `start_generation(...)`.
- Tool invocations are tool children: `recordTool(...)` / `record_tool(...)` or `startTool(...)` / `start_tool(...)`.
- A background tool's answer that arrives in a later trace is `recordToolResult(...)` / `record_tool_result(...)` with the same tool call ID as the original call. It takes no input.
- Retrieval, embedding, reranking, and guardrail checks are typed spans: `startRetrieval(...)` / `recordRetrieval(...)` (Python `start_retrieval` / `record_retrieval`, Go `StartRetrieval` / `RecordRetrieval`) and the matching `Embedding`, `Reranker`, and `Guardrail` helpers. Pass the documents a search returned as `retrievalDocuments` / `retrieval_documents`, the embedding or reranker model as `model`, the reranker's documents as `rerankerInputDocuments` / `rerankerOutputDocuments`, and a guardrail's result as `guardrailTriggered` / `guardrail_triggered`. See [Typed Spans](references/direct-sdk.md#typed-spans).
- Planning, routing, and other app logic are generic spans: `recordSpan(...)` / `record_span(...)` or `startSpan(...)` / `start_span(...)`. Do not record retrieval, embedding, reranking, or a guardrail check as a generic span.
- Nested work is recorded on the parent span handle when it should appear under that parent.

If the app cannot produce this shape at the exact call site, pass IDs and record from the coordinator that knows the full trace. For a host and sandbox that are one turn, use `startTurn` / `attachTurn` / `apply`. See [references/direct-sdk.md](references/direct-sdk.md) and [Cross-process turns](https://docs.uselemma.ai/tracing/instrumentation/cross-process-turns).

When you assemble a trace yourself and deliver it with `ingest()` (queues, workers, backfills), send one complete payload (root input/output, thread/user, and all child spans) when the turn finishes. This is required; patching a trace over time is not currently supported. Retries of the same payload are safe (stable span IDs are skipped). `ingest()` is not an incremental merge API: omitted root fields do not preserve prior values, and analysis runs once after an idle debounce.

## Choose the Integration Path

| Situation | Preferred path |
| --- | --- |
| New or manually instrumented TypeScript app | Use `@uselemma/tracing` directly. See [references/direct-sdk.md](references/direct-sdk.md). |
| New or manually instrumented Python app | Use `uselemma-tracing` directly. See [references/direct-sdk.md](references/direct-sdk.md). |
| Vercel AI SDK v7 or v6 | Use `vercelAI()` in AI SDK telemetry and let it create/finalize the Lemma trace. AI SDK v6 needs `ai` 6.0.111 or newer; on an older v6 release, upgrade `ai` first (see the reference). Do not wrap a turn that makes one AI SDK call in `lemma.trace(...)`. When one turn makes several AI SDK calls, wrap the turn in callback-form `lemma.trace(...)` and pass `vercelAI({ trace })` on every call. See [references/vercel-ai-sdk.md](references/vercel-ai-sdk.md). |
| OpenAI Agents SDK | Use the built-in Lemma OpenAI Agents integration. Do not wrap normal agent runs in `lemma.trace(...)`; the processor/instrumentor creates the Lemma trace from Agents SDK events. |
| LangChain | Use the built-in Lemma LangChain callback handler. |
| LangGraph | Use the built-in Lemma LangGraph callback handler; it follows LangChain callback semantics with LangGraph defaults. |
| Mastra | Use the built-in Lemma Mastra exporter (`LemmaMastraExporter` / `mastra()`). Do not wrap normal Mastra agent/workflow runs in `lemma.trace(...)`; register the exporter in Mastra `Observability` and let it create one Lemma trace per run. See [Mastra](https://docs.uselemma.ai/integrations/mastra). |
| Streaming or callbacks where one function does not own the whole run | In TypeScript, use a trace handle and call/await `trace.end(...)` from the terminal callback or finalization path. In Python, a callback trace is sent when the callback returns, before a returned generator is read, so for a streamed response create a `TraceHandle` and end it after the last chunk. See [references/direct-sdk.md](references/direct-sdk.md). |
| Host and sandbox such as E2B that are one user turn | TypeScript `startTurn` / `attachTurn` / `apply` (Python `start_turn` / `attach_turn`). Child records a journal; host `ingest()`s one root. See [references/direct-sdk.md](references/direct-sdk.md) and [Cross-process turns](https://docs.uselemma.ai/tracing/instrumentation/cross-process-turns). |
| App already has Langfuse | Keep Langfuse only if the customer still needs it, and add Lemma SDK tracing alongside it. Langfuse instrumentation is not sufficient for Lemma because it usually does not produce the Lemma trace contract. Do not route new Lemma work through Langfuse. |
| Existing OpenTelemetry only | Do not tear it out. Keep it if the user needs it, but use the Lemma SDK for the product trace contract unless the user explicitly asks for OTel export compatibility work. |

## Docs

Base URL: `https://docs.uselemma.ai`

Use docs in this order:

1. Fetch `https://docs.uselemma.ai/llms.txt` when live docs are needed.
2. Read the relevant current page before editing:
   - Step-by-step agent instrumentation: `https://docs.uselemma.ai/tracing/instrumentation/instrument-an-agent.md`
   - Traces and handles: `https://docs.uselemma.ai/tracing/instrumentation/traces.md`
   - Cross-process turns: `https://docs.uselemma.ai/tracing/instrumentation/cross-process-turns.md`
   - Serverless and edge runtimes (Workers, Durable Objects, Next.js, Vercel, Lambda): `https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge.md`
   - Generations: `https://docs.uselemma.ai/tracing/instrumentation/generations.md`
   - Tool calls: `https://docs.uselemma.ai/tracing/instrumentation/tool-calls.md`
   - Spans: `https://docs.uselemma.ai/tracing/instrumentation/spans.md`
   - Context: `https://docs.uselemma.ai/tracing/instrumentation/context.md`
   - Vercel AI SDK: `https://docs.uselemma.ai/integrations/vercel-ai.md`
   - OpenAI Agents SDK: `https://docs.uselemma.ai/integrations/openai-agents.md`
   - LangChain: `https://docs.uselemma.ai/integrations/langchain.md`
   - LangGraph: `https://docs.uselemma.ai/integrations/langgraph.md`
   - Mastra: `https://docs.uselemma.ai/integrations/mastra.md`
   - Trace contract: `https://docs.uselemma.ai/reference/trace-contract.md`
   - Troubleshooting: `https://docs.uselemma.ai/tracing/troubleshooting/common-issues.md`
   - Debug mode: `https://docs.uselemma.ai/tracing/troubleshooting/debug-mode.md`

Prefer local package types/tests over memory when the SDK API is available in the workspace.

## Detection Checklist

Inspect imports, startup files, agent handlers, and model/tool call sites:

| Signal | How to detect |
| --- | --- |
| Lemma SDK already present | `@uselemma/tracing`, `uselemma_tracing`, `Lemma`, `vercelAI`, `lemma.trace` |
| Agent boundary | request handler, job processor, CLI command, workflow step, streaming route |
| Vercel AI SDK | `generateText`, `streamText`, `generateObject`, `tool`, `telemetry`, `experimental_telemetry` from `ai` |
| OpenAI Agents SDK | `@openai/agents`, `openai-agents`, `Agent`, `Runner`, `run`, `addTraceProcessor` |
| LangChain | `langchain`, `@langchain/*`, `ChatOpenAI`, chains, callbacks |
| LangGraph | `langgraph`, `@langchain/langgraph`, graph `invoke`/`stream`, callbacks |
| Mastra | `@mastra/core`, `@mastra/observability`, `new Mastra(...)`, `Observability`, `agent.generate` |
| Model call | `openai`, `anthropic`, provider adapters, AI SDK model calls |
| Tool call | functions passed to the model as tools, MCP calls, search/order/payment helpers the model invokes |
| Retrieval, embedding, reranking, guardrail | vector store or search queries the app runs itself, `embed` / `embeddings.create` calls, rerank calls, moderation or policy checks |
| Trace finalization | callback return, `onEnd`, `onFinish`, SSE close, queue completion, background job completion |
| Existing tracing | Langfuse, OpenTelemetry, OpenInference, Arize/Phoenix, Braintrust |

Ask one focused clarification question only when the agent boundary or finalization path is genuinely ambiguous.

## Implementation Rules

- Create one shared `Lemma` client on the server side.
- Use `LEMMA_API_KEY` and `LEMMA_PROJECT_ID`. The SDK sends to `LEMMA_BASE_URL` when it is set, otherwise to `https://api.uselemma.ai`. Set `LEMMA_BASE_URL`, or pass `baseUrl` / `base_url` (which wins over it), only for staging or self-hosted deployments.
- Never expose `LEMMA_API_KEY` in browser code or `NEXT_PUBLIC_*` variables.
- Never write the value of `LEMMA_API_KEY` into any file, tracked or not, and do not ask the user to paste it into the conversation. A placeholder line such as `LEMMA_API_KEY=` in an env example is fine. `LEMMA_PROJECT_ID` is not a secret; fill it in when you know it.
- Use callback traces when one function owns the whole run.
- In TypeScript, use trace handles when the run is coordinated across callbacks, streaming, or helpers; do not set final duration until `trace.end(...)`.
- In Python, use callback traces as the root boundary and use `start_generation`, `start_tool`, the typed span helpers such as `start_retrieval`, and `start_span` on the active trace context for work in progress. If the callback is `async def`, use `await lemma.async_trace(...)`; see [Callback Trace](references/direct-sdk.md#callback-trace). For a response you stream, use a `TraceHandle` instead: a callback trace whose callback returns a generator is sent before the stream is read, with the generator object as its output and no spans. See [Python Streaming With a Trace Handle](references/direct-sdk.md#python-streaming-with-a-trace-handle).
- In Python async code on a serverless runtime that freezes the process once the handler returns, such as AWS Lambda, put any timeout inside the `async_trace` callback (`await asyncio.wait_for(run_agent(...), timeout=...)`), never around the `lemma.async_trace(...)` call. A cancelled `async_trace` uploads its trace in the background, which the frozen process can lose; a timeout inside the callback raises `TimeoutError`, which `async_trace` records and uploads before it re-raises. That upload can add up to 34 seconds while Lemma is unreachable, so leave that headroom under the runtime's own timeout.
- For Vercel AI SDK and OpenAI Agents SDK, do not wrap normal runs in `lemma.trace(...)`; use the integration so it creates and closes the trace from framework lifecycle events. The exception is a Vercel AI SDK turn that makes several AI SDK calls: wrap the turn in callback-form `lemma.trace(...)` and pass `vercelAI({ trace })` on every call, as in [references/vercel-ai-sdk.md](references/vercel-ai-sdk.md).
- The TypeScript LangChain and LangGraph handlers set up LangChain's `AsyncLocalStorage` so calls that don't receive `config`, such as a model call inside a graph node, stay traced. That needs Node 20.16+ or 22.3+, an edge runtime, or Cloudflare Workers with `nodejs_compat` and a compatibility date of 2024-09-23 or later (`nodejs_als` alone isn't enough). Elsewhere, pass the enclosing runnable's `config` to those calls.
- In TypeScript, the LangChain handler's `flush()` and the OpenAI Agents processor's `forceFlush()` send only traces that already ended, so await them after each run: after `await result.completed` for a streamed run, and after `withTrace()` returns when you wrap runs in it. Call `shutdown()` before the process exits to also send traces still open.
- Record completed work with `recordGeneration`, `recordTool`, the typed span helpers (`recordRetrieval`, `recordEmbedding`, `recordReranker`, `recordGuardrail`), and `recordSpan` for other app logic.
- Use `startGeneration`, `startTool`, `startRetrieval`, `startEmbedding`, `startReranker`, `startGuardrail`, and `startSpan` when you need a handle before the work finishes.
- Use `traceId` and `parentSpanId` for detached recording by ID in the **same** process.
- For a host and sandbox that are one user turn, use `startTurn` / `attachTurn` / `apply` (Python `start_turn` / `attach_turn`). The child records a journal with no API key; the host `ingest()`s once.
- On a TypeScript serverless or edge runtime, pass `lemma.flush()` to the runtime so delivery outlives the response: `ctx.waitUntil(lemma.flush())` on Cloudflare Workers, `after(() => lemma.flush())` in Next.js, `waitUntil(lemma.flush())` from `@vercel/functions`, and `await lemma.flush()` last in an AWS Lambda handler. Call it after the traces end (or inside `after()`): it waits for sends in flight and for callback traces held open by a returned plain `ReadableStream` or native async generator, not for handles nobody has ended. Call an integration's flush (`lemmaTelemetry.flush()`, `processor.forceFlush()`, `lemmaHandler.flush()`) once the response is complete: each waits only for finished runs, so one called earlier finds nothing to wait for. For a streamed response on Workers or Vercel Functions, pipe the body through a `TransformStream` and flush when the pipe settles (`pipeTo(writable).then(flush, flush)`). See [Send traces from serverless and edge runtimes](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge.md).
- On Cloudflare Workers and Durable Objects (TypeScript), also:
  - Node.js compatibility is required (a compatibility date of 2024-09-23 or later, plus the `nodejs_compat` flag when the compatibility date is before 2026-08-04).
  - Build the client from the handler's `env` bindings, not `process.env`. Up to `@uselemma/tracing` 7.14.0, also pass `fetch: (input, init) => fetch(input, init)`, or the SDK drops every trace with `Illegal invocation`.
  - For a Durable Object run that outlives its request, store each step with a stable span `id` and the run's start and end times, then `ingest()` once in the alarm that finishes it.
  - Verify from the Worker (`wrangler dev`), never from a Node test or script. [Send the first trace from the Worker](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge#send-the-first-trace-from-the-worker) shows how to turn on debug mode for a local run.
- Prefer native contract props such as `toolParameters`, `llmInputMessages`, `llmInvocationParameters`, `model`, `retrievalDocuments`, and `rerankerOutputDocuments`; use raw `attributes` only as an escape hatch. For an embedding span, pass the model as `model`: `embeddingModelName` is only an older alias of it.
- Redact secrets and sensitive payloads before recording inputs or outputs.

## Debugging

Use debug mode whenever traces are missing, delayed, split into separate roots, individual spans show up as separate traces, spans are not nested under the expected parent, trace children are missing, tools/generations are missing, or input/output is blank. For the full diagnostic workflow, read [references/debug-mode.md](references/debug-mode.md).

Enable it before creating the client:

```typescript
import { enableDebugMode, Lemma } from "@uselemma/tracing";

enableDebugMode();
const lemma = new Lemma();
```

or:

```bash
LEMMA_DEBUG=1
```

(`LEMMA_DEBUG=true` also works.)

Expected successful sequence:

```text
[LEMMA:client] initialized
[LEMMA:client] trace started
[LEMMA:client] sending trace
[LEMMA:client] trace sent
```

`initialized` prints once when the client is created and lists any config `warnings`. For TypeScript trace handles and the TypeScript integrations (`vercelAI()` outside `lemma.trace()`, `openAIAgents()`, `langChain()`, `mastra()`), expect `trace handle created`, span-level debug logs as each handle starts/ends, then `sending trace` when the handle ends. Use the `spanCount` (`span_count` in Python) on `sending trace` to confirm children are actually included.

Common reads:

- No Lemma logs: debug mode is not enabled in the running process, or the traced path is not executing.
- `trace started` but no `sending trace`: callback did not finish, or a handle was never ended.
- `sending trace` then `trace ingest failed`: read the status and body, and match them to the list in [Debug Missing Traces](references/debug-mode.md#debug-missing-traces).
- Individual spans show up as traces: the child work is being recorded outside the root trace context; move it inside the callback or pass `traceId` / `parentSpanId`.
- Host and sandbox show up as two traces: use `startTurn` / `attachTurn` / `apply` so the child's journal nests under one root.
- Spans are not nested properly: record nested work on the parent span handle or pass the correct `parentSpanId` to detached helpers.
- Trace is missing spans: compare expected children to debug `span started` / `span ended` / `span recorded` logs and the final `spanCount`.
- `trace sent` but dashboard shape is wrong: compare the trace against the contract and record missing children with typed helpers.

## Verification

Use the strongest available evidence:

- Type-check and run focused tests for changed code.
- With the user's consent, run a smoke trace from the same runtime that handles real traffic; it sends a real trace.
- With debug mode enabled, confirm `trace sent` and the expected child count.

Validation checklist before considering an integration complete:

- One trace per agent run: one root trace, not sibling traces per model/tool call.
- Root trace has a stable `name`.
- Root trace records the user input.
- Root trace records the final output or error.
- LLM calls are typed generation children with `model`, input/messages, and output text when available.
- Tool calls are typed tool children with input arguments and output/error.
- A background tool result that arrives in a later trace is recorded with `recordToolResult(...)` / `record_tool_result(...)` / `RecordToolResult(...)` and the original call's tool call ID. The original call, in its own trace, still carries the arguments. Do not use it to skip arguments on an ordinary tool call.
- Retrieval, embedding, reranking, and guardrail checks are typed spans with their documents, `model`, or triggered flag.
- Other app work is recorded as generic spans, nested under the correct parent when relevant.
- Related conversation turns share `threadId` / `thread_id`.
- Host and sandbox work that is one user turn is one root via `startTurn` / `attachTurn` / `apply`.
- TypeScript trace handles are ended from the terminal callback, `finally` block, or job completion path.
- Debug logs show `trace sent` and a final `spanCount` / `span_count` that matches the expected child records.
- The dashboard trace shape matches the code path: root, generations, tools, spans, parent/child nesting, and thread/user context when expected.

## Handing Back

If `lemma-setup` sent you here, `npx @uselemma/setup` already wrote `LEMMA_API_KEY` and `LEMMA_PROJECT_ID` to `.env`, or to a private file for the user to copy, and `LEMMA_BASE_URL` when setup ran against a Lemma API other than production. Don't tell the user to fetch or set a key. Say the app reads them from `.env`, or from the file the user copied them into when setup saved them to a private file, and leave deployment to the `lemma-setup` hand-back.

Otherwise, end by telling the user what to set before they run the app: `LEMMA_API_KEY`, an ingest-scoped key, and `LEMMA_PROJECT_ID`. [Set up manually](https://docs.uselemma.ai/tracing/instrumentation/setup#set-up-manually) shows where both come from. Set both in every environment that creates a Lemma client or integration, including preview and CI, not only production. Without them, some setups stop the app from starting and others run but send nothing; [Install and Client](references/direct-sdk.md#install-and-client) lists which. For deployment, also set `LEMMA_RELEASE` to the deployed version, such as the commit SHA. If the user arrived here from `lemma-artifacts`, the agent name you used is the one they chose in onboarding; say so, so they can see the two line up.

## Skill Feedback

If this skill gives incorrect guidance, references a page that does not exist, or misses a scenario, offer to submit feedback. See [references/skill-feedback.md](references/skill-feedback.md).
