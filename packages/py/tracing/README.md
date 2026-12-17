# uselemma-tracing

The Lemma SDK for Python sends each completed agent trace as JSON to `POST /traces/ingest`. If you already send OpenTelemetry traces to Lemma, [switch from OTLP to the SDK](https://docs.uselemma.ai/guides/migrations/opentelemetry) to avoid duplicates.

## Installation

```bash
pip install uselemma-tracing
```

## Quick Start

Set `LEMMA_API_KEY` and `LEMMA_PROJECT_ID` in your server’s environment. See [Set up manually](https://docs.uselemma.ai/tracing/instrumentation/setup#set-up-manually) for the project and ingest key.

This example wraps your existing document search and model call. Have the model helper return the ordered messages it sent as `response.messages` and the final answer as `response.text`.

```python
from uselemma_tracing import Lemma

lemma = Lemma()

def run(trace):
    docs = search_docs(user_message)
    trace.record_retrieval(
        name="search-docs",
        input=user_message,
        retrieval_documents=[
            {"id": doc.id, "content": doc.text} for doc in docs
        ],
    )

    response = call_model(user_message, docs)
    trace.record_generation(
        name="draft-reply",
        input=response.messages,
        output=response.text,
        model="gpt-4o",
        llm_input_messages=response.messages,
    )

    return response.text

answer = lemma.trace(
    "support-agent",
    run,
    input=user_message,
    thread_id=conversation_id,
    user_id=user.id,
)
```

`lemma.trace()` measures the trace from callback start to completion. Use
`await lemma.async_trace()` for async callbacks: `trace()` raises a `TypeError`
when its callback is async or returns an awaitable, and sends nothing. An
integer `thread_id` or `user_id`, such as a database primary key, is sent as a
string; so is one read from LangChain or OpenAI Agents metadata.

Set `LEMMA_RELEASE` to the deployed version, such as the commit SHA, to stamp
it on every ingest payload; that needs no code. To reuse a variable your host
sets at runtime, pass it as `release`, for example Vercel's
`VERCEL_GIT_COMMIT_SHA`, Render's `RENDER_GIT_COMMIT`, or Railway's
`RAILWAY_GIT_COMMIT_SHA`. An explicit constructor value wins, and an unset one
falls back to `LEMMA_RELEASE`. Empty or invalid values are omitted.

## Live Spans

```python
def run(trace):
    span = trace.start_retrieval(name="search-knowledge-base", input=query)
    try:
        docs = retrieve(query)
        span.end(
            output={"count": len(docs)},
            retrieval_documents=[
                {"id": doc.id, "content": doc.text} for doc in docs
            ],
        )
        return docs
    except Exception as error:
        span.end(status="ERROR", error=error)
        raise
```

Embedding, reranking, and guardrail checks have the same kind of helper:
`start_embedding` / `record_embedding`, `start_reranker` / `record_reranker`,
and `start_guardrail` / `record_guardrail`. Use `start_span` only for other app
logic. For example, a guardrail that already ran:

```python
trace.record_guardrail(
    name="check-policy",
    input=draft_answer,
    output=verdict,
    guardrail_triggered=verdict["blocked"],
)
```

Live handles know their start time when created and their end time when
`.end()` is called, so you usually do not pass `duration_ms`. Pass
`duration_ms` only when replaying historical work or overriding the measured
duration with a value from another timer.

For one-off records where you already measured the work, pass `duration_ms` on
the record call:

```python
trace.record_generation(
    name="answer",
    output=text,
    model="gpt-4o",
    duration_ms=measured_model_ms,
)
```

### User-facing messaging tools

When a tool delivers the agent's response to the end user, pass the exact
display text as `user_facing_message`. Lemma renders that text as an assistant
message while preserving the complete tool input and output in the span detail:

```python
tool_input = {
    "message": "Your order arrives Friday.",
    "send_as_voice_note": False,
    "should_terminate": True,
}

trace.record_tool(
    name="send_whatsapp",
    input=tool_input,
    output={"delivered": True},
    user_facing_message=tool_input["message"],
)
```

The tool's own schema can call the value `message`, `text`, `body`, or anything
else. Lemma never guesses which input field the user saw. Omit
`user_facing_message` for internal tools; their payload and rendering are
unchanged.

The same handle pattern is available for tool calls and generations:

```python
tool = trace.start_tool(name="lookup_order", input={"order_id": order_id})
order = lookup_order(order_id)
tool.end(output=order)

generation = trace.start_generation(name="answer", input=messages)
response = call_model(messages)
generation.end(output=response.text)
```

## Sending a Trace You Built Yourself

`trace()` assumes the client owns the trace lifecycle within a single process.
When the producer lives elsewhere — a cross-process buffer, a queue worker, a
batch backfill — build a `TraceContext` yourself and deliver it with `ingest()`:

```python
from uselemma_tracing import Lemma, TraceContext

lemma = Lemma()

context = TraceContext(
    id=turn_id,  # stable id for this execution (use for retries)
    name=prompt,
    input=prompt,
    thread_id=conversation_id,
)
context.record_tool(name="lookup_order", input=order_id, output=order, duration_ms=25)
context.record_generation(name="answer", model="gpt-4o", output=final_answer)
context.output(final_answer)

lemma.ingest(context, started_at=started_at)
```

`ingest()` POSTs one payload. Deliver **one complete trace** when the execution
(agent turn) finishes: root input/output, thread/user, and all child spans in
one call. This is required — patching a trace over time is not currently
supported.

`ingest()` is not an incremental merge API: omitted root fields do not preserve
prior values, and after Lemma processes the trace once, a later re-delivery does
not re-run issue extraction (occasional late child spans may still append to the
tree for display). Retries of the same complete payload are safe — already-stored
span IDs are skipped — so a failed send can be retried as-is. It raises on a
non-2xx response and never mutates the trace's status.

Automatic delivery (`trace` / `async_trace`) fails open so it cannot fail the
caller's application. The default transport times out a stalled socket after 10
seconds. A network error, timeout, 408, 429, or 5xx is retried twice with
backoff; when every attempt fails, or Lemma rejects the trace with another 4xx,
the trace is dropped with a warning on the `uselemma_tracing` logger. The first
drop names the trace ID and the reason: the status, a hint, and what ingest
said, such as `ingest returned 400 (project_id must be a UUID)` or
`ingest returned 402 (the organization has no active subscription): Active
subscription required`; drops in
the minute after a warning are counted, the next warning says how many, and
`LEMMA_DEBUG=1` logs each one.
LangChain and OpenAI Agents flush through this path. `trace` and `async_trace`
wait for delivery, retries included, before they return; `async_trace` waits on
the SDK's own worker threads, so retries block neither the event loop nor its
default executor. Up to `min(32, CPU count + 4)` of those deliveries run at
once; during an outage, more queue, and each is still delivered or reported. If
your own timeout or cancellation ends the call while delivery runs, that call's
result is lost, though the trace is still delivered. An `async_trace` cancelled
while its callback runs doesn't wait for delivery: the cancellation reaches you
at once and the trace is delivered in the background. Use `ingest()` when you
need a failed send to raise so you can retry: it sends once and does not retry.
`TraceHandle.end()` delivers through `ingest()`, so a failed send raises there
too. Call `end()` again to resend the same trace; once a send succeeds, later
calls do nothing.

A serverless runtime that freezes the process once your handler returns can
lose the background upload of a cancelled `async_trace`. Put the timeout inside
the callback instead, with `asyncio.wait_for()` (or `asyncio.timeout()` on
3.11+): `async_trace` then sees a `TimeoutError`, not a cancellation, and
uploads the failed run before it returns. That adds the upload to your
handler's run time, up to 34 seconds while Lemma is unreachable.

## Streaming responses

A callback trace is sent when the callback returns. When the callback returns a
generator, that happens before any chunk is read, so the trace arrives with the
generator object as its output and no spans. For a streamed response, create a
`TraceHandle` inside the generator and end it after the last chunk, as
[`examples/streaming_trace_handle.py`](./examples/streaming_trace_handle.py)
shows.

End the trace in `finally`, so a stream that fails or that the client stops
reading is still sent, with what was streamed so far. When the server cancels
the request instead, the send is best effort. `trace.end()` sends once with no
retry and raises when the send fails, so catch and log it to keep a Lemma
outage from breaking the stream, and run it with `asyncio.to_thread` in async
code so the send doesn't block the event loop.

## Cross-process turns

When a user turn spans a host and a sandbox such as E2B, record one
trace. Export a context token on the host. The child records a journal
with no API key. The host applies the journal and `ingest()`s once.

```python
import json
from uselemma_tracing import Lemma, attach_turn

lemma = Lemma()
turn = lemma.start_turn(
    "agent-turn",
    input=user_message,
    thread_id=conversation_id,
)
sandbox = turn.start_span(name="e2b-sandbox")
token = json.dumps(turn.export(parent_span_id=sandbox.id))
# pass token to the child on the existing channel, then:
turn.apply(child_journal)
sandbox.end()
turn.end(output=answer)  # strict ingest
```

In the child, do not construct `Lemma` and do not call `/traces/ingest`:

```python
import json
import os
from uselemma_tracing import attach_turn

local = attach_turn(os.environ["LEMMA_TURN"])
local.record_tool(name="lookup_order", input={"order_id": order_id}, output=order)
print(json.dumps(local.records()))
```

The journal uses the same camelCase schema as the TypeScript SDK, so a
TypeScript host can apply a Python child's journal. `assemble_turn(token,
journal)` builds a `TraceContext` when you already have the journal; then
call `ingest()` once. Re-applying the same journal is idempotent (stable
span ids). If the sandbox dies before a clean journal, end the host
sandbox span as `ERROR`. Tools that started and never ended stay
incomplete.

## OpenAI Agents SDK

Install the OpenAI Agents extra and register the Lemma processor:

```bash
pip install "uselemma-tracing[openai-agents]" openai-agents
```

```python
from agents import Agent, Runner
from uselemma_tracing import instrument_openai_agents

instrument_openai_agents()

agent = Agent(
    name="support-agent",
    instructions="Answer customer questions clearly and concisely.",
)

async def call_agent(user_message: str):
    result = await Runner.run(agent, user_message)
    return result.final_output
```

The processor creates one Lemma trace for each OpenAI Agents trace with root
current-turn input, final output or terminal error, promoted `thread_id` /
`user_id`, and wall-clock bounds from child spans. Generation/response spans
become Lemma generations, function spans become Lemma tool spans, and parent
IDs are preserved so tools stay nested under the generation or agent span that
called them.

Pass OpenAI Agents `group_id` for `thread_id` and metadata `user_id` / `userId`
for `user_id`. Call `force_flush()` / `shutdown()` to finalize open traces
once. In async code the processor hands each delivery to a worker pool, so
await `aforce_flush()` before a short-lived process returns; it waits without
blocking the event loop. `aforce_flush()` and `force_flush()` wait up to 34
seconds for deliveries still queued, then drop the rest with one warning; a
delivery already sending continues after they return. Process exit drops queued
deliveries at the same deadline, then lets a delivery already sending finish,
which can take up to 34 seconds more. At most 1,000 deliveries wait at once,
which bounds memory while Lemma is unreachable; a trace that finishes past that
is dropped with a warning.

`Runner.run_sync()` waits up to 34 seconds for its trace's delivery before it
returns, so a sync caller such as an AWS Lambda handler or an RQ (Redis Queue)
job doesn't need to flush. The SDK drops a trace that hasn't started sending by
then and logs a warning; one already sending continues in the background.

Enable debug mode to validate live span shape while developing:

```python
from uselemma_tracing import enable_debug_mode

enable_debug_mode()
```

Prompts, tool inputs, outputs, generated text, and error messages are always
recorded — Lemma cannot show what a run consumed, produced, or why it failed
without them.

## LangChain and LangGraph

Install the optional integration dependency and pass `langchain()` as a
callback handler. Each root run owns one Lemma trace with current-turn input,
final output or root error, promoted `thread_id` / `user_id`, typed nested
generations/tools/spans, and real wall-clock bounds. Call `flush()` /
`shutdown()` to finalize open traces immediately. In async code (`ainvoke()`,
or a sync `invoke()` inside an event loop), delivery goes to the worker pool
without waiting, so await `aflush()` before a short-lived process returns; it
waits for those deliveries as OpenAI Agents' `aforce_flush()` does, without
blocking the event loop. On long-lived hosts, traces that stay idle (no child
start/end) past `open_trace_ttl` (default 2 hours) are finalized and sent,
swept from every `on_*_start` at most every `eviction_interval` (default 5
minutes). A still-active long run is not evicted. Pass `open_trace_ttl=None` to
disable. Stale traces are sent (same payload as `flush()`), not dropped.

```bash
pip install "uselemma-tracing[langchain]" langchain-openai
```

```python
from langchain_openai import ChatOpenAI
from uselemma_tracing import langchain

handler = langchain(
    agent_name="support-agent",
    thread_id_key="conversation_id",
    user_id_key="user_id",
)
model = ChatOpenAI(model="gpt-4o", callbacks=[handler])
response = model.invoke(
    user_message,
    config={"metadata": {"conversation_id": thread_id, "user_id": user_id}},
)
handler.flush()
```

`langgraph()` is the same LangChain callback adapter with a LangGraph default
trace name (`langgraph-agent`):

```bash
pip install "uselemma-tracing[langgraph]"
```

```python
from uselemma_tracing import langgraph

result = graph.invoke(
    {"input": user_message},
    {"callbacks": [langgraph(agent_name="support-graph")]},
)
```

LangGraph middleware hooks often receive the full graph state, so one turn
can POST megabytes of duplicated history. Drop hook nodes by exact name,
fnmatch pattern, or predicate. Children nest under the nearest included
ancestor. `before_send`, `max_payload_bytes`, and
`deduplicate_span_content` are forwarded when the handler constructs
`Lemma`:

```python
handler = langgraph(
    exclude_span_names=["*.awrap_model_call"],
    # or include_span=lambda name: "awrap_model_call" not in name,
    max_payload_bytes=256_000,
)
```

Prompts, tool inputs, outputs, generated text, and error messages are recorded
unless you drop the span or redact them in `before_send`.

## Supported Contract Fields

Use native SDK keyword arguments for OpenInference-style fields:

- LLM: `llm_model_name`, `llm_provider`, `llm_system`,
  `llm_invocation_parameters`, `llm_input_messages`, `llm_output_messages`,
  `llm_tools`, `usage` / `input_tokens` / `output_tokens` / cache and
  reasoning kwargs (omit when the provider did not supply them — never
  invent zeros), and prompt template fields
- provenance: every child span includes `lemma.sdk.language` and
  `lemma.sdk.integration` (`manual` by default; framework integrations override)
- metadata: each `metadata` key becomes an attribute on its span. `lemma`
  and keys starting with `lemma.`, in metadata and attributes, are reserved
  for Lemma. Lemma sets keys such as `lemma.thread_id` and `lemma.release`
  on the root, so give your own keys another prefix. [Reserved keys](https://docs.uselemma.ai/reference/trace-contract#reserved-keys)
  lists every key Lemma sets
- tools: `tool_description`, `tool_parameters`, `user_facing_message`
- embeddings and rerankers: `embedding_model_name`,
  `embedding_invocation_parameters`, `embedding_embeddings`,
  `reranker_model_name`, `reranker_input_documents`,
  `reranker_output_documents`

Use `attributes` for raw attributes that do not yet have a native SDK keyword.

## How Values Are Sent

Inputs, outputs, metadata, and attributes are sent as JSON:

- pydantic models (v1 and v2) and dataclasses are sent as their fields; a
  pydantic v2 model or pydantic dataclass is sent as `model_dump(mode="json")`
  writes it, with any field value pydantic can't write as JSON sent by the
  rules below
- LangChain messages are sent as `{"role", "content"}`, plus `tool_calls`,
  `tool_call_id`, and a tool message's `name` when they are set, the shape
  generation spans use; LangChain documents are sent as
  `{"page_content", "metadata"}`, plus `id` when it is set. Messages inside a
  pydantic model, such as a LangGraph state model, are sent the way
  `model_dump` writes them, by their declared type: annotate a message list as
  `list[AnyMessage]`, not `list[BaseMessage]`, to keep an AI message's
  `tool_calls`
- datetimes, dates, and times are sent as ISO 8601 strings, enums as their
  values, and sets as lists
- bytes are sent as UTF-8 text, or as `"[binary <n> bytes]"` when they aren't
  UTF-8
- `NaN`, `inf`, and `-inf` are sent as `null`, as `JSON.stringify` does
- any other object JSON can't represent is sent as `str(value)`
- a string longer than 65,536 characters (code points), at any depth, keeps
  its first 65,536 and ends with `…[truncated N chars]`, where `N` is how many
  were cut, so one huge field can't push a trace past ingest's size limit. An
  attribute sent as encoded JSON, such as `llm.tools`, is a string too: when
  it's longer than the cap, it's cut as text and no longer parses as JSON
- a value that can't be encoded at all, such as a reference cycle, an object
  whose `str()` raises, or a pydantic model whose field serializer raises, is
  sent as `"[unserializable: <type>]"`, and the rest of the trace is kept

A field hidden from `repr()` (`field(repr=False)`, `Field(repr=False)`) is
still sent. Keep a secret out of a trace with pydantic's `SecretStr` or
`Field(exclude=True)`, or with `before_send`. A serializer marked
`when_used="json"` applies only while pydantic can write the whole model as
JSON. A model that can't be written that way, for example one that also holds
non-UTF-8 bytes, is sent in Python mode, where that serializer doesn't run.

## Configuration

| Option                      | Environment variable | Default                   |
| --------------------------- | -------------------- | ------------------------- |
| `api_key`                   | `LEMMA_API_KEY`      | Required                  |
| `project_id`                | `LEMMA_PROJECT_ID`   | Required                  |
| `base_url`                  | `LEMMA_BASE_URL`     | `https://api.uselemma.ai` |
| `before_send`               | none                 | none                      |
| `max_payload_bytes`         | none                 | none (no cap)             |
| `deduplicate_span_content`  | none                 | `False`                   |

The SDK sends to `{base_url}/traces/ingest`. A `base_url` you pass wins over `LEMMA_BASE_URL`; an empty `LEMMA_BASE_URL` counts as unset.

You can pass configuration directly to the constructor instead of using
environment variables:

```python
lemma = Lemma(
    api_key="sk_...",
    project_id="12345678-1234-1234-1234-123456789012",
    base_url="https://api.uselemma.ai",
)
```

### Redacting, dropping, and shrinking payloads

`before_send` runs on the assembled ingest dict after optional SDK shaping
(content dedup and payload cap) and before JSON serialization. Return a
payload to send, or `None` to drop the request. Transport, User-Agent, and
error handling stay with the SDK — you do not need a fake `transport` to
scrub PHI.

```python
from uselemma_tracing import STRUCTURAL_PAYLOAD_KEYS, Lemma

def scrub(payload):
    # Drop a trace you must not export:
    # return None
    payload["trace"]["input"] = "[redacted]"
    return payload

lemma = Lemma(before_send=scrub)
```

If `before_send` raises, `ingest()` raises so you can retry; automatic
delivery (`trace` / LangChain flush) fails open, does not send, and logs a
dropped-trace warning. Returning
`None` is a successful drop on both paths.

**Structural keys** identify, time, and classify the tree. Redactors must
keep them (and should leave `__lemma_truncated__` / `__lemma_deduplicated__`
markers in place, scrubbing only `preview` text if needed):

- envelope: `project_id`
- identities: `id`, `parent_id`, `thread_id`, `user_id`
- names: `name`, `model`, `tool_name`, `release`
- timing: `started_at`, `ended_at`, `duration_ms`
- classification: `type`, `status`, message `role`

`max_payload_bytes` replaces the largest `input` / `output` / `error` fields
and oversized `metadata` / `attributes` values with an explicit marker
(`__lemma_truncated__`, `kind`, `original_bytes`, plus `preview` or
`item_count` / `key_count`). `original_bytes` is the field's encoded size,
after the string cap. Structural keys are never replaced.

`deduplicate_span_content=True` replaces a span `input` that is
byte-identical to its parent's `input` with
`{__lemma_deduplicated__: true, identical_to: "parent.input", parent_id: ...}`.
Outputs are left alone so a rewritten hook result is not discarded.

## Debug Mode

Debug mode logs trace starts, span starts, span completions, send attempts, and
send results as they happen:

```python
from uselemma_tracing import enable_debug_mode

enable_debug_mode()
```

You can also set `LEMMA_DEBUG=1` (`true` also works). Use this when validating that spans are
created in the expected order and the SDK is sending to the intended URL.

## Examples

Runnable docs-chat agents for every Python stack live in
[`examples/python/`](../../../examples/python). See
[Runnable examples](https://docs.uselemma.ai/guides/examples).

This package also ships SDK API snippets in [`examples/`](./examples).

## License

MIT
