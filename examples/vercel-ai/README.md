# Vercel AI SDK

Pass `vercelAI()` on `generateText` telemetry.

## Run

```bash
cp examples/.env.example examples/.env
pnpm install
pnpm --filter @lemma/example-vercel-ai start "How do I instrument a Vercel AI agent?"
```

Standalone install:

```bash
npm install @uselemma/tracing ai @ai-sdk/openai zod
```

## Instrumentation

```ts
const lemmaTelemetry = vercelAI();

try {
  const result = await generateText({
    model,
    tools,
    runtimeContext: { threadId, userId },
    telemetry: {
      functionId: "lemma-docs-agent",
      includeRuntimeContext: { threadId: true, userId: true },
      integrations: [lemmaTelemetry],
    },
  });
  return result.text;
} finally {
  await lemmaTelemetry.flush();
}
```

One `vercelAI()` serves every turn. Each turn passes its `threadId` / `userId` in `runtimeContext`, and `includeRuntimeContext` lets those two keys through to telemetry. Call `flush()` in short-lived CLIs. AI SDK v7 reports a thrown `generateText` error to the integration, which sends the trace as failed.

## Trace shape

```text
lemma-docs-agent
├── list_docs          tool
├── read_doc           tool
└── answer             generation
```
