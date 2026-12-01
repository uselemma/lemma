import { generateText } from "ai";
import { vercelAI } from "@uselemma/tracing";

// One integration serves every call: AI SDK v7 tags each call's events.
const lemmaTelemetry = vercelAI({
  apiKey: process.env.LEMMA_API_KEY,
  projectId: process.env.LEMMA_PROJECT_ID,
});

export async function runVercelAIV7(
  model: Parameters<typeof generateText>[0]["model"],
  userMessage: string,
  options?: {
    threadId?: string;
    userId?: string;
  },
) {
  // AI SDK v7 reports a failed call to the integration through onError;
  // flushing in finally sends that trace before the caller sees the error.
  try {
    const result = await generateText({
      model,
      prompt: userMessage,
      // AI SDK v7 has no `telemetry.metadata`; identity goes in
      // `runtimeContext`, and telemetry only sees the keys included below.
      runtimeContext: { threadId: options?.threadId, userId: options?.userId },
      telemetry: {
        functionId: "support-agent",
        includeRuntimeContext: { threadId: true, userId: true },
        integrations: [lemmaTelemetry],
      },
    });
    return result.text;
  } finally {
    await lemmaTelemetry.flush();
  }
}
