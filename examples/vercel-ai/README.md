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
const lemmaTelemetry = vercelAI({ metadata: { threadId, userId } });

try {
  const result = await generateText({
    model,
    tools,
    telemetry: {
      functionId: "lemma-docs-agent",
      integrations: [lemmaTelemetry],
    },
  });
  return result.text;
} finally {
  await lemmaTelemetry.flush();
}
```

Create one `vercelAI()` per turn here, because its `metadata` carries that turn's `threadId` / `userId`. Call `flush()` in short-lived CLIs. AI SDK v7 reports a thrown `generateText` error to the integration, which sends the trace as failed.

## Trace shape

```text
lemma-docs-agent
├── list_docs          tool
├── read_doc           tool
└── answer             generation
```
