import { codingAgentTurnTrace, Lemma } from "@uselemma/tracing";

import {
  DEFAULT_FLUSH_TIMEOUT_MS,
  createDeliveryFetch,
  flushPendingTurns as flushQueuedTurns,
} from "../../../packages/ts/tracing/src/coding-agent-queue.js";
import {
  LEMMA_OPENCODE_CREDENTIALS_HELP,
  readCredentials,
  resolveDataDir,
  type StorageOptions,
} from "./storage.js";
import { PLUGIN_USER_AGENT } from "./user-agent.js";

export { DEFAULT_FLUSH_TIMEOUT_MS };

export type FlushOptions = StorageOptions & {
  deadline?: number;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMilliseconds?: number;
  warn?: (message: string) => void;
};

export async function flushPendingTurns(
  options: FlushOptions = {},
): Promise<number> {
  const dataDir = resolveDataDir(options);
  const now = options.now ?? Date.now;
  return flushQueuedTurns({
    dataDir,
    harness: "opencode",
    now,
    deadline:
      options.deadline ??
      now() + (options.timeoutMilliseconds ?? DEFAULT_FLUSH_TIMEOUT_MS),
    credentials: async () => {
      const credentials = await readCredentials({ ...options, dataDir });
      if (!credentials) throw new Error(LEMMA_OPENCODE_CREDENTIALS_HELP);
      return credentials;
    },
    send: async (turn, credentials, remainingMilliseconds) => {
      const trace = codingAgentTurnTrace(turn);
      await new Lemma({
        apiKey: credentials.accessToken,
        projectId: credentials.projectId,
        baseUrl: credentials.apiUrl,
        fetch: createDeliveryFetch(options.fetch ?? fetch, remainingMilliseconds),
        userAgent: PLUGIN_USER_AGENT,
      }).ingest(trace.context, {
        startedAt: new Date(trace.startedAt),
        endedAt: new Date(trace.endedAt),
      });
    },
    retained: (name) => {
      options.warn?.(`Lemma OpenCode retained a trace for retry (${name}).`);
    },
  });
}
