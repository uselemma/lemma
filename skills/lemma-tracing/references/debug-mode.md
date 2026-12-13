# Debug Mode

Use this reference when a Lemma trace is missing, delayed, split into separate traces, individual spans show up as traces, spans are not nested properly, child spans are missing, tool/generation data is missing, or input/output is blank.

Debug mode is not just a switch to turn on. Use it to answer a sequence of questions:

1. Did the process that handles traffic create a trace?
2. Did the SDK try to send the completed payload?
3. Did ingest accept or reject it?
4. Did the payload include the child spans the user expected?
5. Are child spans attached to the correct parent?
6. If delivery worked, does the trace shape match the contract?

## Enable It

Enable debug mode before creating the Lemma client.

TypeScript:

```typescript
import { enableDebugMode, Lemma } from "@uselemma/tracing";

enableDebugMode();
const lemma = new Lemma();
```

Python:

```python
from uselemma_tracing import Lemma, enable_debug_mode

enable_debug_mode()
lemma = Lemma()
```

Environment:

```bash
LEMMA_DEBUG=1
```

`LEMMA_DEBUG=true` is also accepted for backwards compatibility.

Make sure the variable is set in the same runtime that serves traffic. In Next.js, serverless, workers, queues, and job processors, local shell variables often do not apply to the deployed process. For a Cloudflare Worker, [Send the first trace from the Worker](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge#send-the-first-trace-from-the-worker) shows how to turn on debug mode for a local run.

## Read the Startup Banner

When a Lemma client is created with debug mode on, it prints one `initialized` line with the `baseUrl`, `projectId`, the last characters of the API key, and the ingest path. An integration such as `vercelAI()` creates its client on its first run, so its banner appears then. Check it before anything else:

```text
[LEMMA:client] initialized
```

- It includes `warnings` when `baseUrl` is not production or `projectId` is not a valid UUID. A wrong project ID needs fixing; a non-production `baseUrl` is fine only if the user means to use a proxy or another Lemma environment.
- No `initialized` line: debug mode is off in this process, no Lemma client was created, or debug mode was turned on after the client was created.
- If the app stops with `Missing LEMMA_API_KEY` or `Missing LEMMA_PROJECT_ID` before any banner, set the variable where the app runs; see [Install and Client](direct-sdk.md#install-and-client).

## Start With a Smoke Test

`debugSmokeTest()` (`debug_smoke_test()` in Python) checks the configuration and sends one small trace named `lemma-debug-smoke-test` to the user's project. It sends a real trace into the user's project, so ask the user before running it.

TypeScript:

```typescript
const result = await lemma.debugSmokeTest();
```

Python:

```python
result = lemma.debug_smoke_test()
```

Read the result (in Python it's a dict with the same camelCase keys, for example `result["ingest"]["status"]`):

- `ingest.status` is `201`: ingest accepted the trace. The user can find it on the project's Traces page by the ID in `ingest.traceId`.
- Any other status: match `ingest.status` to the list in [Debug Missing Traces](#debug-missing-traces), and check `config.warnings`. From `@uselemma/tracing` 7.15.3 and `uselemma-tracing` 7.15.3, `hints` names the cause and adds `ingest said: <detail>` from the response body. Earlier versions leave the body out, and their `hints` have the same caveat as the log's `hint`: for a `404`, check the project ID before `baseUrl`.
- No `ingest` key: the request got no response (network, DNS or TLS). Read `hints`; from 7.15.3 its network line names the cause, such as `ECONNREFUSED` in TypeScript or `[Errno 61] Connection refused` in Python.
- Judge by `ingest.status`, not `ok`. In `@uselemma/tracing` 7.15.0 and `uselemma-tracing` 7.15.1 and earlier, `ok` is `false` and `hints` says the ingest-status check failed even when ingest returned `201`; later versions report `ok: true` on a `201`.

The smoke test prints no `sending trace` or `trace sent` lines. For ordinary traces, a `trace sent` line with status `201` is the delivery signal. `LEMMA_DEBUG_VERIFY` adds nothing; don't set it.

If the user declines the smoke test, send nothing extra: read the banner, then the debug logs of a real request, starting at [Read the First Missing Log](#read-the-first-missing-log). If they agree to a test trace but want to see the full log sequence, run the smallest trace from the same runtime where the real agent runs. It also sends a real trace:

TypeScript:

```typescript
await lemma.trace({ name: "smoke-test", input: "hello" }, async () => "ok");
```

Python:

```python
lemma.trace("smoke-test", lambda trace: "ok", input="hello")
```

Expected callback trace:

```text
[LEMMA:client] initialized
[LEMMA:client] trace started
[LEMMA:client] sending trace
[LEMMA:client] trace sent
```

Expected TypeScript trace handle. The TypeScript integrations (`vercelAI()`, `openAIAgents()`, `langChain()` / `langGraph()`, `mastra()`) log this too, not `trace started`. Mastra builds its trace when the root span ends, so its `trace handle created` comes just before `sending trace`:

```text
[LEMMA:client] initialized
[LEMMA:client] trace handle created
[LEMMA:client] sending trace
[LEMMA:client] trace sent
```

In Python, the OpenAI Agents integration logs `trace started`; the LangChain handler and trace handles log no start line, so look for `sending trace`.

If the smoke test or trace succeeds but the real agent does not, credentials and networking are probably fine. Move the debug check to the real code path and find the first missing log line.

## Read the First Missing Log

| What you see | What it means | What to do |
| --- | --- | --- |
| No Lemma logs | Debug mode is not enabled in this process, or the traced path is not running | Confirm env/config in the running server, job worker, or route handler; add a temporary app log next to `lemma.trace(...)` |
| `trace started`, but no `sending trace` | The callback did not finish, threw before send, or an open handle was not ended | Await `lemma.trace(...)` ([`lemma.async_trace(...)`](direct-sdk.md#callback-trace) in Python async code); call and await `trace.end(...)`; inspect thrown errors and finalization callbacks |
| `trace handle created`, but no `sending trace` | A TypeScript handle exists but never reaches terminal finalization | End it from the final callback, stream terminal event, queue completion, or `finally` block |
| `sending trace`, then `trace ingest failed` | The SDK reached Lemma, but ingest rejected the request | Match the status and body to the list in [Debug Missing Traces](#debug-missing-traces) |
| `trace sent`, but dashboard is wrong | Delivery worked; the payload shape is wrong or incomplete | Compare child count, parent IDs, and contract fields, then fix recording calls |

## Debug Missing Traces

1. With the user's consent, run the [smoke test](#start-with-a-smoke-test) in the target runtime. Without it, read the banner and a real request's logs.
2. If there are no SDK logs, not even `initialized`, the process is wrong or debug mode is not enabled.
3. If there is `trace ingest failed`, read the status and the response body in the log. From `@uselemma/tracing` 7.15.3 and `uselemma-tracing` 7.15.3, the `hint` names the cause from both and the drop warning repeats the body's `detail`. On earlier versions, trust the status and body over the `hint`, which names the wrong cause for some codes, such as a `404`:
   - `401`: the API key is missing, invalid or revoked.
   - `404` "Project not found": the project ID is wrong, or this key can't see it (another organization's project, or a key limited to a different project). A `404` with any other body means `baseUrl` / `base_url` isn't a Lemma API.
   - `400`: ingest rejected the payload; the body's `detail` names why, such as a project ID that isn't a UUID, an empty trace or span name, a duplicate span ID, or invalid JSON.
   - `402` "Active subscription required": the organization has no active plan.
   - `403`: rare; for example a coding-agent plugin credential used for a different project. The body names the cause.
   - `429` "Ingest rate limit exceeded": the project is sending traces faster than its ingest limit. The SDK already retries twice; if traces are still dropped, lower the trace rate.
   - `5xx`: a Lemma-side failure the SDK retries; not a configuration problem.
   - Network/DNS errors: egress or runtime network policy.
4. If `trace sent` appears but no dashboard trace appears, confirm the project ID and dashboard project match.

## Debug Span Shape Problems

Use this section first when the dashboard shows any of these:

- individual spans showing up as separate traces
- spans missing from the expected trace
- spans nested under the wrong parent
- tools or generations appearing as root-level siblings when they should be children
- a trace that has fewer children than the code path should produce

Debug mode is especially useful here because it logs span lifecycle events as
they happen, not only at final trace send time.

Run the real code path with debug mode enabled and compare:

1. The number of `span started`, `span ended`, and `span recorded` logs.
2. The `parentId` / `parent_id` shown in each span summary.
3. The final `spanCount` / `span_count` in the `sending trace` log.

Interpret the logs:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| A child span appears as its own trace | The child was recorded outside the active root trace, or a helper created a new trace | Move the child recording inside `lemma.trace(...)`, pass the trace/span handle, or pass `traceId` and `parentSpanId` to detached helpers |
| A span is present but root-level instead of nested | The record call did not use the parent span handle and no `parentSpanId` was provided | Call `parent.recordTool(...)`, `parent.recordGeneration(...)`, or `parent.recordSpan(...)`; for detached helpers, pass `parentSpanId` |
| Expected span is absent and `spanCount` is too low | The recording code did not run, ran after the trace ended, or ran in a different async context | Add a temporary app log next to the recording call, keep it inside the trace callback, or end only after child work completes |
| Debug logs show the span, but dashboard shape is still wrong | The span type or contract fields are wrong | Use typed helpers: `recordTool`, `recordGeneration`, `recordRetrieval`, `recordEmbedding`, `recordReranker`, `recordGuardrail`, and `recordSpan` only for other app logic; include native fields like `model`, `input`, `output`, `toolParameters`, and `retrievalDocuments` |

Correct nested handle pattern:

```typescript
const refund = trace.startSpan({ name: "handle-refund" });
const order = await lookupOrder(orderId);
refund.recordTool({ name: "lookup_order", input: { orderId }, output: order });
refund.end({ output: { status: order.status } });
```

Correct detached pattern:

```typescript
const refund = lemma.startSpan({
  traceId: trace.id,
  name: "handle-refund",
});

lemma.recordTool({
  traceId: trace.id,
  parentSpanId: refund.id,
  name: "lookup_order",
  input: { orderId },
  output: order,
});
```

## Debug Split Traces or Lost Context

Symptom: each model/tool call appears as its own trace, or child work is missing from the root.

Use debug mode like this:

1. Confirm the real request logs one root `trace started` or `trace handle created`.
2. Confirm `sending trace` happens after the child work ran.
3. Check `spanCount` (`span_count` in Python). If the count is too low, the child recording code did not execute inside the active trace.
4. Check each span summary's `parentId` / `parent_id`. A missing parent ID means the span will be root-level inside the trace.
5. Move `recordTool(...)`, `recordGeneration(...)`, the typed span helpers such as `recordRetrieval(...)`, and `recordSpan(...)` inside the `lemma.trace(...)` callback, record from the parent span handle, or pass `traceId` / `parentSpanId` to detached helpers.

For TypeScript handles, make sure helpers receive the handle or IDs from the same root trace. For Python, keep the callback trace as the root boundary and record children on the callback trace context.

## Debug Missing Tools

Symptom: model calls show up, but tools are invisible or generic.

Use debug mode like this:

1. Add a temporary app log immediately before/after the tool function.
2. Add or inspect `trace.recordTool(...)` / `trace.record_tool(...)` after the tool returns.
3. Re-run with debug mode and check whether `spanCount` / `span_count` increases.
4. If the count increases but the dashboard still does not show a tool, confirm it uses the typed helper, not a generic span.

Correct shape:

```typescript
const order = await lookupOrder(orderId);
trace.recordTool({
  name: "lookup_order",
  input: { orderId },
  output: order,
});
```

For nested tools, call the helper from the parent span handle:

```typescript
const refund = trace.startSpan({ name: "handle-refund" });
const order = await lookupOrder(orderId);
refund.recordTool({ name: "lookup_order", input: { orderId }, output: order });
refund.end({ output: { status: order.status } });
```

## Debug Missing Generations or Content

Symptom: the trace exists, but model name, prompt/completion, or output text is missing.

Use debug mode like this:

1. Confirm the model call path runs before `sending trace`.
2. Check whether `spanCount` / `span_count` increases for the model call.
3. If it does not increase, add `recordGeneration(...)` / `record_generation(...)` or the Vercel AI `vercelAI()` integration.
4. If it increases but metadata is absent, include `model`, `input`, and `output`, or use native props such as `llmInputMessages` / `llm_input_messages`.

Correct shape:

```typescript
trace.recordGeneration({
  name: "answer",
  model: response.model,
  input: messages,
  output: response.text,
});
```

## Debug Blank Input or Output

Symptom: the trace renders but the root input/output is empty.

Use debug mode like this:

1. Confirm `sending trace` includes the expected trace name.
2. Inspect the call to `lemma.trace(...)` and verify `input` is set.
3. Verify the callback returns the user-visible final answer, or calls `trace.output(...)`.
4. For streaming, verify final output is set from the terminal event before the handle ends.
5. A TypeScript callback trace that returns a plain, unlocked `ReadableStream` or a native async generator stays open until the stream is read to the end, cancelled, or fails (`trace stays open until the returned stream ends`). Any other streaming result, such as a `streamText()` result, a `Response`, a LangChain stream or an OpenAI SDK stream, ends the trace on return; later work logs `trace changed after its final payload was built; not delivered`. Use `vercelAI()` or a trace handle ended from `onFinish` there.

Correct callback shape:

```typescript
await lemma.trace({ name: "support-agent", input: userMessage }, async () => {
  const answer = await runAgent(userMessage);
  return answer;
});
```

Correct handle shape:

```typescript
const trace = lemma.trace({ name: "support-agent", input: userMessage });
const answer = await runAgent(userMessage, trace);
await trace.end({ output: answer });
```

## Debug Vercel AI SDK

First check the resolved `ai` version. On an AI SDK v6 release below 6.0.111, no trace is sent and debug mode prints nothing for the call; see [Version Requirements](vercel-ai-sdk.md#version-requirements).

For AI SDK v7, `vercelAI({ trace })` closes a trace handle from `onEnd`. For AI SDK v6, it closes from `onFinish`.

Use debug mode like this:

1. Confirm the trace start line. A `vercelAI()` run on its own, or with `trace` set to a handle, logs `trace handle created`. Inside a `lemma.trace()` callback whose context is passed as `vercelAI({ trace })`, only the callback's `trace started` appears. Seeing both `trace started` and `trace handle created` for one request means the context wasn't passed and the run became a second trace.
2. Confirm the AI SDK call includes the integration:
   - v7: `telemetry.integrations: [vercelAI()]`
   - v6: `experimental_telemetry.integrations: [vercelAI()]`
3. For streaming handles, confirm the terminal callback runs. If `sending trace` never appears, the stream did not reach `onEnd` / `onFinish` or the response path exited too early.
4. Check `spanCount` for one generation plus tool executions.

## Debug Serverless and Background Jobs

Symptom: traces are delayed, inconsistent, or missing only in production.

Use debug mode like this:

1. Confirm `trace sent` appears before the handler returns or the job exits.
2. Await the trace; do not fire and forget. In TypeScript, `await lemma.trace(...)`. In Python, use `await lemma.async_trace(...)` for an `async def` callback; see [Callback Trace](direct-sdk.md#callback-trace).
3. For TypeScript handles, call and await `trace.end(...)` in `finally` or the terminal callback.
4. Avoid recording child work after the root callback has returned unless using detached recording by ID and an explicit `trace.end(...)` path.
5. In Python async code, move a timeout that wraps `lemma.async_trace(...)` inside the callback. A cancelled `async_trace` uploads in the background, so the runtime can freeze before `trace sent` appears; a timeout inside the callback raises `TimeoutError`, and `async_trace` uploads the run before it re-raises.

## Finish With the Contract

After delivery works, debug mode has done its job. Finish by checking the trace shape:

- One root trace for one agent execution.
- Root has stable `name`, input, output or error, `threadId` / `userId` when available.
- LLM calls are typed generations with model, input/messages, and output text when available.
- Tool calls are typed tools with arguments and results.
- App work is spans, nested under the correct parent when relevant.
- `spanCount` / `span_count` roughly matches the number of child records expected.
