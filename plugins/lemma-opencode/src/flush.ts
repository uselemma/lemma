import { codingAgentTurnTrace, Lemma } from "@uselemma/tracing";

import {
  claimSessionStartNotice,
  readSessionStartNotice,
} from "../../../packages/ts/tracing/src/coding-agent-backlog.js";
import {
  createDeliveryFetch,
  deliverTrace,
} from "../../../packages/ts/tracing/src/coding-agent-delivery.js";
import {
  DEFAULT_FLUSH_TIMEOUT_MS,
  flushPendingTurns as flushQueuedTurns,
  describeRetained,
} from "../../../packages/ts/tracing/src/coding-agent-queue.js";
import {
  LEMMA_OPENCODE_CREDENTIALS_HELP,
  LEMMA_OPENCODE_SETUP_COMMAND,
  readCredentials,
  resolveDataDir,
  type StorageOptions,
} from "./storage.js";
import { PLUGIN_USER_AGENT } from "./user-agent.js";

export { DEFAULT_FLUSH_TIMEOUT_MS };

/** The notice to show when OpenCode starts, marked shown; null if none. */
export async function startupNotice(
  options: StorageOptions = {},
): Promise<string | null> {
  const dataDir = resolveDataDir(options);
  const credentials = await readCredentials({ ...options, dataDir });
  if (!credentials) return null;
  const notice = await readSessionStartNotice(
    dataDir,
    credentials.credentialId,
    { harness: "OpenCode", setupCommand: LEMMA_OPENCODE_SETUP_COMMAND },
  );
  if (!notice || !(await claimSessionStartNotice(dataDir, notice))) return null;
  return notice.message;
}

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
      await deliverTrace(
        createDeliveryFetch(options.fetch ?? fetch, remainingMilliseconds),
        (deliveryFetch) =>
          new Lemma({
            apiKey: credentials.accessToken,
            projectId: credentials.projectId,
            baseUrl: credentials.apiUrl,
            fetch: deliveryFetch,
            userAgent: PLUGIN_USER_AGENT,
          }).ingest(trace.context, {
            startedAt: new Date(trace.startedAt),
            endedAt: new Date(trace.endedAt),
          }),
      );
    },
    retained: (name, reason) => {
      options.warn?.(
        `Lemma OpenCode retained a trace for retry (${name}): ${describeRetained(reason)}.`,
      );
    },
  });
}
