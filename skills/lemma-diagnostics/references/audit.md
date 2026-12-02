# Audit local instrumentation

Read-only. Do not create, edit, or delete files.

## Confirm traces exist

Call `query_traces` with no window, so a project that has been quiet lately
still counts:

```json
{
  "operation_id": "query_traces",
  "input": {
    "project_id": "11111111-1111-4111-8111-111111111111",
    "match": { "kind": "none", "fields": ["timestamp", "agent_name"] },
    "limit": 1
  }
}
```

- A hit: continue.
- No hits: stop. Tell the user to use `lemma-tracing` for setup
  and delivery. Do not enable debug mode, do not suggest `LEMMA_DEBUG`, and do
  not call ingest-status tools.
- The tool missing or rejecting its input (core rule 4 in
  [SKILL.md](../SKILL.md)): say so and stop. That is a skill problem, not
  missing traces.
- Lemma refuses the call, or MCP is disconnected (core rule 6): follow
  [When Lemma refuses a call](../../lemma-mcp/references/refusals.md). That is
  a connection problem, not missing traces.

## Detect the harness

Inspect imports, startup files, agent handlers, and model/tool call sites.
Do not modify them.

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
| Tool call | functions passed as tools, MCP calls, retrieval/search/order/payment helpers |
| Existing tracing | Langfuse, OpenTelemetry, OpenInference, Arize/Phoenix, Braintrust |

Ask one focused clarification question only when the agent boundary is
genuinely ambiguous.

## Name the supported path

Match what you found to a first-wave path from [SKILL.md](../SKILL.md).
Recommend that adapter. Do not recommend forwarding generic OTLP.

If nothing matches, say so and plan a direct `@uselemma/tracing` /
`uselemma-tracing` integration. Do not invent a framework helper.

Then continue to [verify.md](verify.md).
