# Verify received-trace quality

Use this after [audit.md](audit.md) confirmed traces exist. Still read-only.

## Crawl live docs

Fetch `https://docs.uselemma.ai/llms.txt`, then the pages listed in
[SKILL.md](../SKILL.md) that match the harness you detected. Always fetch
the trace contract and the high-quality traces guide before scoring.

Do not restate a cached rubric. Quality criteria live on those pages.

## Fetch received traces

Call, in order, replacing the placeholder ids:

1. `query_traces` to pick recent traces. With no window it returns the
   newest traces, as in [audit.md](audit.md):

   ```json
   {
     "operation_id": "query_traces",
     "input": {
       "project_id": "11111111-1111-4111-8111-111111111111",
       "match": {
         "kind": "none",
         "fields": ["timestamp", "agent_name", "span_count"]
       },
       "limit": 20
     }
   }
   ```

2. `get_trace` with the chosen trace and the fields you need:

   ```json
   {
     "operation_id": "get_trace",
     "input": {
       "trace_id": "44444444-4444-4444-8444-444444444444",
       "fields": ["agent_name", "agent_input", "agent_output", "tool_calls"]
     }
   }
   ```

3. `query_trace_spans` when the tree is incomplete or children are missing;
   follow its `next_request` until it is null. Join `parent_otel_span_id` to
   `otel_span_id`; the returned `id` is Lemma's own span id:

   ```json
   {
     "operation_id": "query_trace_spans",
     "input": {
       "trace_id": "44444444-4444-4444-8444-444444444444",
       "fields": [
         "otel_span_id",
         "parent_otel_span_id",
         "name",
         "kind",
         "status_code"
       ]
     }
   }
   ```

Never dump the raw payload to the user. Render each trace as an 8-char id
prefix plus a list ordinal.

If Lemma refuses a call or MCP is disconnected, follow
[When Lemma refuses a call](../../lemma-mcp/references/refusals.md) (core rule 6 in
[SKILL.md](../SKILL.md)). Do not invent dashboard results.

## Cross-reference

Score the received tree against the crawled pages, not against memory.

For each finding, cite the docs URL and heading that it comes from. Typical
questions the live docs will answer: one root per execution, stable name,
input plus output or error, typed generations and tools, nesting,
`threadId` / `userId`, timing, multi-turn continuity, and host + sandbox
turns assembled with `startTurn` / `attachTurn` / `apply` as one root.

If the traces look healthy against the crawled headings, say so and stop.

## Plan, do not apply

Name the smallest quality change that would satisfy the current docs.
Recommend the matching first-wave adapter from [SKILL.md](../SKILL.md).
Never recommend generic OTLP.

If a code change is required, stop and point at `lemma-tracing`. Do not
edit the app.
