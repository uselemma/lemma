# Lemma docs-agent examples

The same chat agent, instrumented once per first-party stack. Each folder answers questions about Lemma by reading [the live docs](https://docs.uselemma.ai/llms.txt). Open the folder that matches your framework and copy the tracing setup.

SDK-level API snippets still live next to the packages: [`packages/ts/tracing/examples`](../packages/ts/tracing/examples) and [`packages/py/tracing/examples`](../packages/py/tracing/examples). Those are not runnable agents.

Harness plugins (Claude Code, Cursor, Codex, Hermes, OpenClaw, OpenCode, Pi) are not in this directory. They instrument an existing coding harness rather than an agent you build.

Each framework integration starts a Lemma trace for you. The direct SDK examples start one trace per turn with `lemma.trace()` in TypeScript or `await lemma.async_trace()` in Python. If you already export OpenTelemetry traces to Lemma, [switch the Lemma destination](https://docs.uselemma.ai/guides/migrations/opentelemetry) to avoid duplicates.

## Credentials

```bash
cp examples/.env.example examples/.env
```

Fill in `LEMMA_API_KEY`, `LEMMA_PROJECT_ID`, and `OPENAI_API_KEY`. Optional: `LEMMA_RELEASE`, `LEMMA_USER_ID`, `LEMMA_DEBUG=1`.

Then `pnpm install` and `uv sync` from the repo root. Run a TypeScript example with `pnpm example <name>`, where `<name>` is its folder: it builds the local `@uselemma/tracing` package first (cached after the first run), then asks the example your question. For an interactive prompt, see [Interactive prompt](#interactive-prompt). To type-check the examples, run `pnpm type-check` from the repo root, which builds the package first.

## TypeScript

| Folder | When to use | Lemma wiring |
| --- | --- | --- |
| [`direct-sdk`](direct-sdk) | No agent framework | `lemma.trace()` + `recordTool` / `recordGeneration` |
| [`vercel-ai`](vercel-ai) | Vercel AI SDK | `vercelAI()` on `generateText` telemetry |
| [`openai-agents`](openai-agents) | OpenAI Agents SDK | `openAIAgents()` processor |
| [`langchain`](langchain) | LangChain | `langChain()` callback handler |
| [`langgraph`](langgraph) | LangGraph | `langGraph()` callback handler |
| [`mastra`](mastra) | Mastra | `LemmaMastraExporter` |

```bash
pnpm example direct-sdk "How do I instrument a Vercel AI agent?"
```

### Interactive prompt

Start an example without a question to chat with it over several turns. Turbo doesn't pass typed input to a task, so build what the example depends on with Turbo (cached after the first run), then start it directly:

```bash
pnpm turbo run build --filter=@lemma/example-direct-sdk^...
pnpm --filter @lemma/example-direct-sdk start
```

## Python

| Folder | When to use | Lemma wiring |
| --- | --- | --- |
| [`python/direct-sdk`](python/direct-sdk) | No agent framework | `lemma.async_trace()` + `record_tool` / `record_generation` |
| [`python/openai-agents`](python/openai-agents) | OpenAI Agents SDK | `instrument_openai_agents()` |
| [`python/langchain`](python/langchain) | LangChain | `langchain()` callback handler |
| [`python/langgraph`](python/langgraph) | LangGraph | `langgraph()` callback handler |

```bash
uv run --project examples/python/direct-sdk python examples/python/direct-sdk/main.py \
  "How do I instrument a Python agent with Lemma?"
```

## Go

| Folder | When to use | Lemma wiring |
| --- | --- | --- |
| [`go/direct-sdk`](go/direct-sdk) | A Go service | `client.StartTrace()` + `StartTool` / `StartGeneration` |

```bash
go -C examples/go/direct-sdk run . "How do I instrument a Go agent with Lemma?"
```

The Go example needs Go 1.21 or later and no `pnpm install` or `uv sync`.

## Agent contract

Every example is `lemma-docs-agent`:

- Tools: `list_docs` (fetches `https://docs.uselemma.ai/llms.txt`) and `read_doc` (fetches a `.md` docs page)
- Model: `gpt-4o-mini` via `OPENAI_API_KEY`
- One root trace per user turn, shared `threadId` / `thread_id` / `ThreadID` for the REPL session

```text
lemma-docs-agent
├── list_docs          tool
├── read_doc           tool
└── answer             generation
```

After a turn, open [Traces](https://platform.uselemma.ai) and confirm that shape. See [Runnable examples](https://docs.uselemma.ai/guides/examples) in the docs.
