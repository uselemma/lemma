import { randomUUID } from "node:crypto";

import type {
  AgentEndEvent,
  AgentSettledEvent,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";

import {
  completeCodingAgentTurn,
  recordCodingAgentToolResult,
  recordCodingAgentToolStart,
  startCodingAgentTurn,
  type OpenCodingAgentTurn,
} from "@uselemma/tracing";

import {
  LEMMA_PI_CREDENTIALS_HELP,
  LEMMA_PI_SETUP_COMMAND,
  readCredentialsSync,
  resolveDataDir,
  type LemmaPiCredentials,
} from "./credentials.js";
import {
  claimSessionStartNotice,
  readSessionStartNotice,
} from "../../../packages/ts/tracing/src/coding-agent-backlog.js";
import {
  rejectedCredentialStatus,
} from "../../../packages/ts/tracing/src/coding-agent-delivery.js";
import type { RetainedTurn } from "../../../packages/ts/tracing/src/coding-agent-queue.js";
import {
  flushPendingTurns,
  writePendingTurn,
  type SendPiTrace,
} from "./pending.js";
import { sanitizeValue } from "./sanitize.js";

type ExtensionDependencies = {
  now?: () => Date;
  createId?: () => string;
  dataDir?: string;
  readCredentials?: () => LemmaPiCredentials | null;
  sendTrace?: SendPiTrace;
};

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const content = (value as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
        ? [(part as { text: string }).text]
        : [],
    )
    .join("");
}

function extractPiToolError(result: unknown): string {
  const sanitized = sanitizeValue(result);
  if (typeof sanitized === "string" && sanitized.trim()) {
    return sanitized.trim();
  }
  if (sanitized && typeof sanitized === "object") {
    const fromText = messageText(sanitized).trim();
    if (fromText) return fromText;
    const record = sanitized as Record<string, unknown>;
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error.trim();
    }
    if (record.error && typeof record.error === "object") {
      const nestedMessage = (record.error as { message?: unknown }).message;
      if (typeof nestedMessage === "string" && nestedMessage.trim()) {
        return nestedMessage.trim();
      }
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
    if (typeof record.details === "string" && record.details.trim()) {
      return record.details.trim();
    }
    if (record.details && typeof record.details === "object") {
      const detailRecord = record.details as Record<string, unknown>;
      for (const key of ["error", "message", "stderr", "reason"]) {
        const value = detailRecord[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
    try {
      const serialized = JSON.stringify(sanitized);
      if (serialized && serialized !== "{}" && serialized !== "[]") {
        return serialized;
      }
    } catch {
      // Fall through to default message.
    }
  }
  return "Pi tool execution failed";
}

function assistantResponse(event: AgentEndEvent): string {
  for (let index = event.messages.length - 1; index >= 0; index -= 1) {
    const message = event.messages[index] as { role?: unknown };
    if (message.role === "assistant") return messageText(message);
  }
  return "";
}

/**
 * Only a failed send is worth a notice; a turn queued for another project
 * waits silently until setup points back at it, and a rejected key has its
 * own notice.
 */
function retryWarning(retained: RetainedTurn[]): string | undefined {
  const failures = retained.flatMap((reason) =>
    reason.kind === "failed" && !rejectedCredentialStatus(reason.error)
      ? [reason.error]
      : [],
  );
  if (failures.length === 0) return undefined;
  const latest = failures.at(-1);
  const count = failures.length === 1 ? "1 trace" : `${failures.length} traces`;
  const cause = latest instanceof Error ? latest.message : String(latest);
  return `Lemma Pi will retry ${count} after the next turn: ${cause}.`;
}

function warn(ctx: ExtensionContext, message: string): void {
  // A context goes stale when the session is replaced; its ui getter then
  // throws, and a rejection from the background flush would end Pi.
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // The session that would show the notice is gone.
  }
}

export function createLemmaPiExtension(
  dependencies: ExtensionDependencies = {},
): (pi: ExtensionAPI) => void {
  const now = dependencies.now ?? (() => new Date());
  const createId = dependencies.createId ?? randomUUID;
  const storage = { dataDir: dependencies.dataDir };
  const readCredentials =
    dependencies.readCredentials ?? (() => readCredentialsSync(storage));
  let activeTurn: OpenCodingAgentTurn | undefined;
  let latestAssistantResponse = "";

  async function warnSessionNotice(ctx: ExtensionContext): Promise<void> {
    const credentials = readCredentials();
    if (!credentials) return;
    const dataDir = resolveDataDir(storage);
    const notice = await readSessionStartNotice(
      dataDir,
      credentials.credentialId,
      { harness: "Pi", setupCommand: LEMMA_PI_SETUP_COMMAND },
    );
    if (notice && (await claimSessionStartNotice(dataDir, notice))) {
      warn(ctx, notice.message);
    }
  }

  async function flush(ctx: ExtensionContext): Promise<void> {
    try {
      const { retained } = await flushPendingTurns({
        ...storage,
        readCredentials,
        sendTrace: dependencies.sendTrace,
      });
      const message = retryWarning(retained);
      if (message) warn(ctx, message);
      if (
        retained.some(
          (reason) =>
            reason.kind === "failed" && rejectedCredentialStatus(reason.error),
        )
      ) {
        await warnSessionNotice(ctx);
      }
    } catch (error) {
      warn(
        ctx,
        `Lemma Pi could not send queued traces: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return (pi) => {
    // Pi waits for session_start handlers before it finishes starting, so
    // the backlog is sent in the background.
    pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
      void warnSessionNotice(ctx)
        .catch(() => undefined)
        .then(() => flush(ctx));
    });

    pi.on(
      "before_agent_start",
      (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
        latestAssistantResponse = "";
        activeTurn = startCodingAgentTurn({
          harness: "pi",
          sessionId: ctx.sessionManager.getSessionId(),
          turnId: createId(),
          prompt: event.prompt,
          startedAt: now().toISOString(),
          model: ctx.model?.id,
          provider: ctx.model?.provider,
          metadata: {
            "lemma.harness.session_event_source": "native-lifecycle",
            "pi.compatibility_source": "extension-events",
          },
        });
      },
    );

    pi.on("tool_execution_start", (event: ToolExecutionStartEvent) => {
      if (!activeTurn) return;
      activeTurn = recordCodingAgentToolStart(activeTurn, {
        toolUseId: event.toolCallId,
        toolName: event.toolName,
        input: sanitizeValue(event.args),
        startedAt: now().toISOString(),
      });
    });

    pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
      if (!activeTurn) return;
      activeTurn = recordCodingAgentToolResult(activeTurn, {
        toolUseId: event.toolCallId,
        toolName: event.toolName,
        output: event.isError ? undefined : sanitizeValue(event.result),
        error: event.isError ? extractPiToolError(event.result) : undefined,
        endedAt: now().toISOString(),
      });
    });

    pi.on("agent_end", (event: AgentEndEvent) => {
      if (!activeTurn) return;
      latestAssistantResponse = assistantResponse(event);
    });

    pi.on(
      "agent_settled",
      async (_event: AgentSettledEvent, ctx: ExtensionContext) => {
        const open = activeTurn;
        activeTurn = undefined;
        if (!open) return;
        let credentials: LemmaPiCredentials | null;
        try {
          credentials = readCredentials();
        } catch {
          warn(ctx, LEMMA_PI_CREDENTIALS_HELP);
          return;
        }
        if (!credentials) {
          warn(ctx, LEMMA_PI_CREDENTIALS_HELP);
          return;
        }
        const completed = completeCodingAgentTurn(open, {
          response: latestAssistantResponse,
          endedAt: now().toISOString(),
          model: ctx.model?.id,
          provider: ctx.model?.provider,
        });
        try {
          await writePendingTurn(completed, credentials, storage);
        } catch (error) {
          warn(
            ctx,
            `Lemma Pi could not queue the completed turn: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
        await flush(ctx);
      },
    );
  };
}
