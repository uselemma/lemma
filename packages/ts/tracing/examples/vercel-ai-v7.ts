import { generateText } from "ai";
import { vercelAI } from "@uselemma/tracing";

export async function runVercelAIV7(
  model: Parameters<typeof generateText>[0]["model"],
  userMessage: string,
  options?: {
    threadId?: string;
    userId?: string;
  },
) {
  // Per call because the metadata is per user; an integration without
  // per-call options can be shared, since AI SDK v7 tags each call's events.
  const lemmaTelemetry = vercelAI({
    apiKey: process.env.LEMMA_API_KEY,
    projectId: process.env.LEMMA_PROJECT_ID,
    // AI SDK v7 has no `telemetry.metadata`; pass identity to `vercelAI()`.
    metadata: {
      ...(options?.threadId ? { threadId: options.threadId } : {}),
      ...(options?.userId ? { userId: options.userId } : {}),
    },
  });

  // AI SDK v7 reports a failed call to the integration through onError;
  // flushing in finally sends that trace before the caller sees the error.
  try {
    const result = await generateText({
      model,
      prompt: userMessage,
      telemetry: {
        functionId: "support-agent",
        integrations: [lemmaTelemetry],
      },
    });
    return result.text;
  } finally {
    await lemmaTelemetry.flush();
  }
}
