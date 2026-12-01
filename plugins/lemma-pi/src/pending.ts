import { Lemma, codingAgentTurnTrace } from "@uselemma/tracing";
import type { CompletedCodingAgentTurn } from "@uselemma/tracing";

import {
  createDeliveryFetch,
  deliverTrace,
} from "../../../packages/ts/tracing/src/coding-agent-delivery.js";
import {
  DEFAULT_FLUSH_TIMEOUT_MS,
  flushPendingTurns as flushQueuedTurns,
  writePendingTurn as writeQueuedTurn,
  type RetainedTurn,
} from "../../../packages/ts/tracing/src/coding-agent-queue.js";
import {
  resolveDataDir,
  type CredentialOptions,
  type LemmaPiCredentials,
} from "./credentials.js";
import { PLUGIN_USER_AGENT } from "./user-agent.js";

export type SendPiTrace = (
  turn: CompletedCodingAgentTurn,
  credentials: LemmaPiCredentials,
  remainingMilliseconds: number,
) => Promise<void>;

export type FlushOptions = CredentialOptions & {
  readCredentials: () => LemmaPiCredentials | null;
  sendTrace?: SendPiTrace;
};

export type FlushResult = {
  sent: number;
  /** Why turns were kept for the next flush, latest last. */
  retained: RetainedTurn[];
};

const defaultSendTrace: SendPiTrace = (
  turn,
  credentials,
  remainingMilliseconds,
) => {
  const trace = codingAgentTurnTrace(turn);
  return deliverTrace(
    createDeliveryFetch(fetch, remainingMilliseconds),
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
};

export function writePendingTurn(
  turn: CompletedCodingAgentTurn,
  credentials: LemmaPiCredentials,
  options: CredentialOptions = {},
): Promise<void> {
  return writeQueuedTurn(resolveDataDir(options), turn, credentials);
}

export async function flushPendingTurns(
  options: FlushOptions,
): Promise<FlushResult> {
  const retained: RetainedTurn[] = [];
  const sent = await flushQueuedTurns({
    dataDir: resolveDataDir(options),
    harness: "pi",
    deadline: Date.now() + DEFAULT_FLUSH_TIMEOUT_MS,
    credentials: async () => options.readCredentials(),
    send: options.sendTrace ?? defaultSendTrace,
    retained: (_name, reason) => retained.push(reason),
  });
  return { sent, retained };
}
