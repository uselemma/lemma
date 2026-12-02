# Vercel AI SDK

Use this reference when the app uses Vercel AI SDK v7 or v6. AI SDK v6 needs 6.0.111 or newer: see [Version Requirements](#version-requirements).

## Version Requirements

`vercelAI()` needs AI SDK v7, or v6 6.0.111 or newer.

- Check the resolved `ai` version, not the `package.json` range: the lockfile, or the project's package manager (`npm ls ai`, `pnpm why ai`, `yarn why ai`, `bun pm ls`). In a monorepo, check the workspace that runs the agent.
- On v6 6.0.108 to 6.0.110 the app runs normally, but the AI SDK never calls the integration, so no trace is sent and nothing is logged, even in debug mode. On 6.0.107 and earlier, TypeScript rejects `integrations` (TS2353); don't cast around it.
- On a v6 release below 6.0.111, upgrade `ai` with the project's package manager (for example `npm install 'ai@^6.0.111'`), stay on v6, run the project's type check or tests, and tell the user the old and new versions and why.
- Releases of `@uselemma/tracing` after 7.15.1 declare `ai` as an optional peer dependency that excludes 6.0.0 to 6.0.110. Next to those releases, pnpm and Yarn 4 warn; npm either raises `ai` within the project's range, which changes the lockfile, or fails with `ERESOLVE`; Yarn 1 and Bun say nothing, so still check the resolved version. Fix a warning or `ERESOLVE` by upgrading `ai` as above, not with `--legacy-peer-deps` or `--force`.

## Decision Path

1. Detect the resolved AI SDK version. On a v6 release below 6.0.111, upgrade it first, as [Version Requirements](#version-requirements) says.
2. Use `vercelAI()` so the AI SDK run becomes one Lemma trace, model calls become Lemma generations, and tool executions become Lemma tool calls.
3. On AI SDK v7, create one `vercelAI()` and share it across concurrent calls; each call ID gets its own trace. On AI SDK v6, which sends no call ID, create one per concurrent call.
4. Provide a stable agent name through the AI SDK `functionId` or `vercelAI({ agentName })`.
5. Pass `threadId` and `userId` so Lemma promotes them onto the root trace: the call's `runtimeContext`, with both keys set to `true` in `telemetry.includeRuntimeContext`, on v7; `experimental_telemetry.metadata` on v6. AI SDK v7 has no `telemetry.metadata`. The `threadId` / `userId` in `vercelAI({ metadata })` apply to calls that don't set their own.
6. Call `flush()` after the operation (especially streaming / serverless). On AI SDK v6, call `fail(error)` when the call throws; AI SDK v7 reports failures to the integration itself. On AI SDK v7, pass `lemmaTelemetry.withAbortSignal(signal)` in place of `lemmaTelemetry` for a call that takes an `abortSignal`, so stops are recorded as stops.
7. If one user turn makes more than one AI SDK call, keep the turn in one trace: wrap it in callback-form `lemma.trace(...)` and pass `vercelAI({ trace })` on every call. See [One Turn, Several AI SDK Calls](#one-turn-several-ai-sdk-calls).
8. Verify with debug mode and a real AI SDK call.

Do not use Langfuse as the integration layer for Lemma work. If the app already has Langfuse, keep it only if the customer still needs Langfuse data, and add Lemma SDK tracing alongside it. Langfuse instrumentation alone is not sufficient for Lemma because it usually does not produce the Lemma trace contract.

Docs:

- `https://docs.uselemma.ai/integrations/vercel-ai.md`
- `https://docs.uselemma.ai/tracing/instrumentation/traces.md`
- `https://docs.uselemma.ai/tracing/troubleshooting/debug-mode.md`
- `https://docs.uselemma.ai/reference/trace-contract.md`

## Install

```bash
npm install @uselemma/tracing ai zod
```

Use server-side environment variables:

```bash
LEMMA_API_KEY=...
LEMMA_PROJECT_ID=...
```

Never expose `LEMMA_API_KEY` to browser code or `NEXT_PUBLIC_*`.

## AI SDK v7

Use `telemetry.integrations` with one `vercelAI()` shared by every request. Pass each call's `threadId` / `userId` in `runtimeContext` and set both keys to `true` in `telemetry.includeRuntimeContext`; the AI SDK passes telemetry only the keys set to `true` there. An AI SDK agent returns the call's `runtimeContext` from its `prepareCall`.

```typescript
import { generateText, tool } from "ai";
import { z } from "zod";
import { vercelAI } from "@uselemma/tracing";

// Created once and shared by every request.
const lemmaTelemetry = vercelAI();

try {
  const result = await generateText({
    model,
    prompt: userMessage,
    tools: {
      searchDocs: tool({
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }) => searchDocs(query),
      }),
    },
    runtimeContext: { threadId: conversationId, userId },
    telemetry: {
      functionId: "support-agent",
      includeRuntimeContext: { threadId: true, userId: true },
      integrations: [lemmaTelemetry],
    },
  });
  const answer = result.text;
} finally {
  await lemmaTelemetry.flush();
}
```

AI SDK v7 calls the integration's `onError` when the call fails, so the trace is sent as `ERROR` without a `catch`. Flush in `finally` so serverless runtimes send failed and stopped runs too.

## AI SDK v6

Needs 6.0.111 or newer (see [Version Requirements](#version-requirements)). Use `experimental_telemetry.integrations`. AI SDK v6 doesn't report errors to telemetry integrations, so call `fail(error)` when the call throws.

```typescript
import { generateText, tool } from "ai";
import { z } from "zod";
import { vercelAI } from "@uselemma/tracing";

const lemmaTelemetry = vercelAI();

try {
  const result = await generateText({
    model,
    prompt: userMessage,
    tools: {
      searchDocs: tool({
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }) => searchDocs(query),
      }),
    },
    experimental_telemetry: {
      functionId: "support-agent",
      metadata: { threadId: conversationId, userId },
      integrations: [lemmaTelemetry],
    },
  });
  await lemmaTelemetry.flush();
  const answer = result.text;
} catch (error) {
  await lemmaTelemetry.fail(error);
  throw error;
}
```

## Streaming

For normal streaming, use `vercelAI()` in telemetry and let the integration close the trace from the AI SDK terminal callback:

- AI SDK v7: `onEnd`
- AI SDK v6: `onFinish`

Then `await lemmaTelemetry.flush()` after the stream completes. When the route returns the stream as its response (`toUIMessageStreamResponse()`), flush after the response is sent instead: `after(() => lemmaTelemetry.flush())` in Next.js, or on Workers and Vercel Functions pipe the body through a `TransformStream` and pass `pipeTo(writable).then(flush, flush)`, with `flush = () => lemmaTelemetry.flush()`, to `waitUntil`. See [Send traces from serverless and edge runtimes](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge.md).

```typescript
import { streamText } from "ai";
import { vercelAI } from "@uselemma/tracing";

const lemmaTelemetry = vercelAI();

const result = streamText({
  model,
  prompt: userMessage,
  abortSignal: request.signal,
  runtimeContext: { threadId: conversationId, userId },
  telemetry: {
    functionId: "support-agent",
    includeRuntimeContext: { threadId: true, userId: true },
    integrations: [lemmaTelemetry.withAbortSignal(request.signal)],
  },
});

for await (const part of result.fullStream) {
  // stream to the response
}

await lemmaTelemetry.flush();
```

On AI SDK v7, `streamText` sends `onEnd` only when its stream is read to the end, and `onAbort` only when a read finds the call's signal aborted. A stream the app stops reading or never reads can get neither. A stream whose provider stalls with nothing aborting the call, or whose body fails mid-stream, gets neither. Unless the signal passed to `withAbortSignal()` aborts, a run with no terminal event stays open on the integration, unsent, until `shutdown()` (process teardown for a shared integration), which sends it with no status or output. Read every stream to its end, calling `result.consumeStream()` without awaiting it when a framework reads the response (as with `toUIMessageStreamResponse()`), and pass the request's signal to `withAbortSignal()`.

If the app uses AI SDK v6 streaming syntax, keep its existing stream handling but put `vercelAI()` under `experimental_telemetry.integrations`.

A run the caller stops through `abortSignal` (Stop button, disconnect) is sent as a normal trace with the output of its last finished step and `lemma.cancelled: true` in the trace metadata, not as `ERROR`. An app's own `cancelled` metadata key is sent unchanged and doesn't mark the run; `lemma` and keys starting with `lemma.`, in metadata and attributes, are reserved for Lemma. On AI SDK v7, also pass the call's signal to the integration with `integrations: [lemmaTelemetry.withAbortSignal(request.signal)]`, in place of `lemmaTelemetry`, because AI SDK v7 doesn't give telemetry the signal. Without it, `streamText` still reports the stop through `onAbort`, with any reason, but `generateText` reports only the thrown error to `onError`, which counts as a stop only when it is an `AbortError` (abort without a reason) or `ResponseAborted`. A v7 `generateText` aborted with another reason is then sent as `ERROR`, and a stream whose body fails after such a stop is left open until `shutdown()`. An integration registered with `registerTelemetry()` or set on a shared `ToolLoopAgent` can't take each call's signal. On AI SDK v6 the integration listens to the call's `abortSignal` itself. `fail()` with an `AbortError` or `ResponseAborted` is treated as a stop too. A `TimeoutError` (the AI SDK `timeout` option, or a signal aborted with one) is a failure and is sent as `ERROR`.

## One Turn, Several AI SDK Calls

When one user turn makes more than one AI SDK call, such as a call that plans and a call that answers, a plain `vercelAI()` sends each call as its own trace. To keep the turn in one trace, wrap it in callback-form `lemma.trace(...)` and pass the callback's `trace` to a new `vercelAI({ trace })` on every call:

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

- The callback owns the trace. Its return value is the root output, and the trace is sent when the callback ends. Each AI SDK call adds its generations and tool calls to that trace.
- Create a new `vercelAI({ trace })` for each call. This also holds when the calls run in parallel, on AI SDK v7 and v6.
- On AI SDK v6, pass the integration in `experimental_telemetry` instead of `telemetry`.
- Inside the callback, a plain `vercelAI()` without `trace` starts a separate trace and leaves the callback's trace empty.
- Don't pass a bare trace handle (`lemma.trace("name")`, with no callback) to `vercelAI({ trace })` for several calls. The integration ends the handle when the first AI SDK operation ends, and the later calls are dropped.

Keep a plain `vercelAI()` for a turn that makes one AI SDK call. Don't wrap that call in `lemma.trace(...)`.

## What Gets Recorded

Prompts, tool inputs, tool outputs, model output text, and error messages are always recorded — there is no flag to suppress them. Redact sensitive values before they reach the AI SDK call.

## What Lemma Records

| AI SDK event | Lemma record |
| --- | --- |
| Run | Root with current-turn input, final answer or root error, `thread_id` / `user_id`, real wall times |
| Model call | Generation with model, provider, normalized messages, structured assistant output, and duration when available |
| Tool execution | Tool call with name, input, output or error, and duration when available |

A model call that ends with `finishReason: "error"` (for example a provider error mid-stream) is recorded as a failed generation that keeps its partial output. When that call is the run's last step, the root fails too. The AI SDK sends the provider's error only to the app's own `onError`, so the run is recorded as a success when the provider reports a different finish reason after the error part.

AI SDK v7 provides model and tool durations directly. AI SDK v6 provides tool execution durations; model-call durations may be inferred by Lemma from start/finish timestamps. `system` / `instructions` is prepended onto `messages` or `prompt` for that step.

## Debugging

Use [debug-mode.md](debug-mode.md) when Vercel AI traces are missing or incomplete.

For AI SDK-specific debugging:

- `vercelAI() can't send traces: Missing LEMMA_API_KEY` (or `LEMMA_PROJECT_ID`) in the console means the runtime lacks the variable and no `apiKey` / `projectId` was passed. The integration logs it once per process, keeps the AI SDK call running, and drops its traces until the variable is set where the app runs.
- Expect `trace handle created` when `vercelAI()` creates the trace itself or `trace` is a handle, and only `trace started` when the run is inside a `lemma.trace()` callback and gets its context through `vercelAI({ trace })`. Both lines for one request mean the context wasn't passed.
- Expect `sending trace` followed by `trace sent`.
- Confirm `spanCount` includes the model generation and any tool executions.
- Confirm root `thread_id` / `user_id`. On AI SDK v7, a missing one usually means `telemetry.includeRuntimeContext` doesn't set its key to `true`.
- If streaming never sends, confirm the terminal callback (`onEnd` in v7, `onFinish` in v6) runs and that `flush()` / `shutdown()` was awaited in short-lived runtimes. `shutdown()` ends every run in flight on the integration, so on a shared integration call it only at process teardown.
- An AI SDK v7 stream that gets no terminal event stays open and unsent until `shutdown()`, unless the signal passed to `withAbortSignal()` aborts; see the Streaming section for when that happens and the fix.
- `vercelAI() received an AI SDK 6 run while another was in flight` means two AI SDK 6 calls overlapped on one integration, so their spans got mixed into one trace and some were dropped; create one `vercelAI()` per concurrent AI SDK 6 call.
