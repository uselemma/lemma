import { randomUUID } from "node:crypto";

import type {
  SpanAttributes,
  SpanOptions,
  SpanStatus,
  TelemetryContext,
  TelemetrySpan,
} from "@earendil-works/pi-telemetry";

import {
  Lemma,
  normalizeMessages,
  TraceContext,
  type LemmaClientOptions,
  type NormalizeMessagesOptions,
  type SpanOptions as LemmaSpanOptions,
} from "@uselemma/tracing";

import {
  requireCredentials,
  type CredentialOptions,
  type LemmaPiCredentials,
} from "./credentials.js";
import { sanitizeRecord } from "./sanitize.js";
import { PLUGIN_USER_AGENT } from "./user-agent.js";
import { credentialRejectedWarning } from "./warnings.js";

type TelemetryEvent = {
  name: string;
  attributes: Record<string, unknown>;
};

type TelemetryNode = {
  id: string;
  parentId?: string;
  name: string;
  attributes: Record<string, unknown>;
  events: TelemetryEvent[];
  status: SpanStatus;
  startedAt: Date;
  endedAt?: Date;
  children: TelemetryNode[];
};

export type LemmaPiTelemetryOptions = CredentialOptions & {
  credentials?: LemmaPiCredentials;
  fetch?: typeof fetch;
  now?: () => Date;
  createId?: () => string;
  onDeliveryError?: (message: string) => void;
};

const HARNESS_ATTRIBUTES = {
  "lemma.harness.id": "pi",
  "lemma.sdk.integration": "coding-agent",
  "lemma.harness.session_event_source": "telemetry-interface",
} as const;

function optionalString(
  attributes: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = attributes[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalNumber(
  attributes: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = attributes[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function errorMessage(status: SpanStatus): string | undefined {
  return status.status === "error"
    ? (status.error?.message ??
        status.error?.name ??
        "Pi telemetry span failed")
    : undefined;
}

function metadata(node: TelemetryNode): Record<string, unknown> {
  return {
    ...HARNESS_ATTRIBUTES,
    "pi.telemetry.span_name": node.name,
    ...(node.events.length > 0 ? { "pi.telemetry.events": node.events } : {}),
  };
}

function usage(attributes: Record<string, unknown>) {
  const inputTokens = optionalNumber(attributes, "pi.ai.usage.input_tokens");
  const outputTokens = optionalNumber(attributes, "pi.ai.usage.output_tokens");
  const cacheReadInputTokens = optionalNumber(
    attributes,
    "pi.ai.usage.cache_read_tokens",
  );
  const cacheCreationInputTokens = optionalNumber(
    attributes,
    "pi.ai.usage.cache_write_tokens",
  );
  const reasoningOutputTokens = optionalNumber(
    attributes,
    "pi.ai.usage.reasoning_tokens",
  );
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadInputTokens === undefined &&
    cacheCreationInputTokens === undefined &&
    reasoningOutputTokens === undefined
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    reasoningOutputTokens,
  };
}

function spanDurationMs(node: TelemetryNode): number | undefined {
  if (!node.endedAt) return undefined;
  return Math.max(0, node.endedAt.getTime() - node.startedAt.getTime());
}

const PROMOTED_TELEMETRY_KEYS = new Set([
  "pi.ai.input_messages",
  "pi.ai.messages",
  "pi.ai.output_messages",
  "pi.ai.prompt",
  "pi.ai.input",
  "pi.ai.output",
  "pi.ai.response.text",
  "pi.tool.input",
  "pi.tool.arguments",
  "pi.tool.args",
  "pi.tool.output",
  "pi.tool.result",
  "pi.input",
  "pi.output",
]);

function filteredSpanAttributes(
  attributes: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...HARNESS_ATTRIBUTES };
  for (const [key, value] of Object.entries(attributes)) {
    if (!PROMOTED_TELEMETRY_KEYS.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

function commonSpanOptions(
  node: TelemetryNode,
  parentId: string | undefined,
): LemmaSpanOptions {
  return {
    id: node.id,
    parentId,
    name: node.name,
    error: errorMessage(node.status),
    status: node.status.status === "error" ? "ERROR" : "OK",
    startedAt: node.startedAt,
    endedAt: node.endedAt ?? null,
    durationMs: spanDurationMs(node),
    attributes: filteredSpanAttributes(node.attributes),
    metadata: metadata(node),
  };
}

function parseJsonArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value.length > 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function generationInputMessages(
  attributes: Record<string, unknown>,
): unknown[] | undefined {
  const messages = parseJsonArray(
    attributes["pi.ai.input_messages"] ?? attributes["pi.ai.messages"],
  );
  if (messages) return messages;
  const prompt = optionalString(attributes, "pi.ai.prompt");
  if (prompt) return [{ role: "user", content: prompt }];
  return undefined;
}

function generationOutputMessages(
  attributes: Record<string, unknown>,
): unknown[] | undefined {
  const messages = parseJsonArray(attributes["pi.ai.output_messages"]);
  if (messages) return messages;
  const text =
    optionalString(attributes, "pi.ai.response.text") ??
    optionalString(attributes, "pi.ai.output");
  if (text) return [{ role: "assistant", content: text }];
  return undefined;
}

function collectToolContext(root: TelemetryNode): NormalizeMessagesOptions {
  const failedToolCallIds = new Set<string>();
  const toolNamesByCallId = new Map<string, string>();
  const visit = (node: TelemetryNode) => {
    if (node.name === "pi.harness.tool") {
      const toolCallId =
        optionalString(node.attributes, "pi.tool.call_id") ??
        optionalString(node.attributes, "pi.tool.callId");
      if (toolCallId) {
        const toolName = optionalString(node.attributes, "pi.tool.name");
        if (toolName) toolNamesByCallId.set(toolCallId, toolName);
        if (node.status.status === "error") {
          failedToolCallIds.add(toolCallId);
        }
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return { failedToolCallIds, toolNamesByCallId };
}

function recordNode(
  trace: TraceContext,
  node: TelemetryNode,
  parentId: string | undefined,
  messageOptions: NormalizeMessagesOptions,
): void {
  const options = commonSpanOptions(node, parentId);
  const isError = node.status.status === "error";
  if (node.name === "pi.ai.request") {
    const rawInputMessages = generationInputMessages(node.attributes);
    const rawOutputMessages = isError
      ? undefined
      : generationOutputMessages(node.attributes);
    const llmInputMessages = rawInputMessages
      ? normalizeMessages(rawInputMessages, messageOptions)
      : undefined;
    const llmOutputMessages = rawOutputMessages
      ? normalizeMessages(rawOutputMessages, {
          ...messageOptions,
          defaultRole: "assistant",
        })
      : undefined;
    const finishReason =
      optionalString(node.attributes, "pi.ai.response.finish_reason") ??
      optionalString(node.attributes, "pi.ai.finish_reason") ??
      optionalString(node.attributes, "pi.ai.stop_reason");
    const timeToFirstTokenMs =
      optionalNumber(node.attributes, "pi.ai.time_to_first_token_ms") ??
      optionalNumber(node.attributes, "pi.ai.ttft_ms");
    trace.recordGeneration({
      ...options,
      name: "pi model request",
      model:
        optionalString(node.attributes, "pi.ai.response.model") ??
        optionalString(node.attributes, "pi.ai.model"),
      provider: optionalString(node.attributes, "pi.ai.provider"),
      usage: usage(node.attributes),
      ...(finishReason ? { finishReason } : {}),
      ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
      ...(llmInputMessages && llmInputMessages.length > 0
        ? { llmInputMessages }
        : node.attributes["pi.ai.input"] !== undefined
          ? { input: node.attributes["pi.ai.input"] }
          : {}),
      ...(llmOutputMessages && llmOutputMessages.length > 0
        ? { llmOutputMessages }
        : !isError && node.attributes["pi.ai.output"] !== undefined
          ? { output: node.attributes["pi.ai.output"] }
          : {}),
    });
  } else if (node.name === "pi.harness.tool") {
    const toolName = optionalString(node.attributes, "pi.tool.name") ?? "tool";
    const toolCallId =
      optionalString(node.attributes, "pi.tool.call_id") ??
      optionalString(node.attributes, "pi.tool.callId");
    const input =
      node.attributes["pi.tool.input"] ??
      node.attributes["pi.tool.arguments"] ??
      node.attributes["pi.tool.args"];
    const output = isError
      ? undefined
      : (node.attributes["pi.tool.output"] ??
        node.attributes["pi.tool.result"]);
    trace.recordTool({
      ...options,
      name: toolName,
      toolName,
      toolCallId,
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
    });
  } else {
    const input = node.attributes["pi.input"];
    const output = isError ? undefined : node.attributes["pi.output"];
    trace.recordSpan({
      ...options,
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
    });
  }
  for (const child of node.children) {
    recordNode(trace, child, node.id, messageOptions);
  }
}

function traceForRoot(root: TelemetryNode): TraceContext {
  const sessionId = optionalString(root.attributes, "pi.session.id");
  const operationId = optionalString(root.attributes, "pi.operation.id");
  const isError = root.status.status === "error";
  const rootInput =
    root.attributes["pi.prompt"] ??
    root.attributes["pi.input"] ??
    (operationId ? { operationId } : undefined);
  const rootOutput = isError
    ? undefined
    : (root.attributes["pi.response"] ?? root.attributes["pi.output"]);
  const messageOptions = collectToolContext(root);
  const trace = new TraceContext({
    name: "pi coding agent",
    ...(rootInput !== undefined ? { input: rootInput } : {}),
    ...(rootOutput !== undefined ? { output: rootOutput } : {}),
    status: isError ? "ERROR" : "OK",
    error: errorMessage(root.status),
    threadId: sessionId,
    metadata: {
      ...HARNESS_ATTRIBUTES,
      ...(sessionId ? { "lemma.harness.session_id": sessionId } : {}),
      ...(operationId ? { "lemma.harness.turn_id": operationId } : {}),
      "pi.telemetry.root_span": root.name,
    },
  });
  if (root.name === "pi.harness.run") {
    for (const child of root.children) {
      recordNode(trace, child, undefined, messageOptions);
    }
  } else {
    recordNode(trace, root, undefined, messageOptions);
  }
  return trace;
}

class LemmaTelemetrySpan implements TelemetrySpan {
  constructor(
    private readonly context: LemmaTelemetryContext,
    private readonly node: TelemetryNode,
  ) {}

  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    return this.context.startChild(this.node, options, callback);
  }

  addEvent(name: string, attributes: SpanAttributes = {}): void {
    this.node.events.push({
      name,
      attributes: sanitizeRecord(attributes as Record<string, unknown>),
    });
  }

  setAttributes(attributes: SpanAttributes): void {
    Object.assign(
      this.node.attributes,
      sanitizeRecord(attributes as Record<string, unknown>),
    );
  }

  setStatus(status: SpanStatus): void {
    this.node.status = status;
  }
}

function deliveryFailureMessage(
  status: number | undefined,
  error: unknown,
): string {
  if (status === 401 || status === 403) {
    return credentialRejectedWarning(status);
  }
  const reason =
    status !== undefined
      ? `Lemma answered HTTP ${status}`
      : error instanceof Error && error.name === "TimeoutError"
        ? "the request to Lemma timed out"
        : "Lemma could not be reached";
  return `Lemma Pi trace delivery failed: ${reason}.`;
}

class LemmaTelemetryContext implements TelemetryContext {
  private readonly clientOptions: LemmaClientOptions;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly onDeliveryError: (message: string) => void;

  constructor(
    credentials: LemmaPiCredentials,
    options: LemmaPiTelemetryOptions,
  ) {
    this.clientOptions = {
      apiKey: credentials.accessToken,
      projectId: credentials.projectId,
      baseUrl: credentials.apiUrl,
      userAgent: PLUGIN_USER_AGENT,
    };
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.onDeliveryError =
      options.onDeliveryError ?? ((message) => console.warn(message));
  }

  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    return this.startChild(undefined, options, callback);
  }

  async startChild<T>(
    parent: TelemetryNode | undefined,
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    const node: TelemetryNode = {
      id: this.createId(),
      parentId: parent?.id,
      name: options.name,
      attributes: sanitizeRecord(
        (options.attributes ?? {}) as Record<string, unknown>,
      ),
      events: [],
      status: { status: "ok" },
      startedAt: this.now(),
      children: [],
    };
    parent?.children.push(node);
    const span = new LemmaTelemetrySpan(this, node);
    try {
      return await callback(span);
    } catch (error) {
      if (node.status.status !== "error") {
        node.status = {
          status: "error",
          error: {
            name: error instanceof Error ? error.name : "Error",
            message:
              error instanceof Error ? error.message : "Pi operation failed",
          },
        };
      }
      throw error;
    } finally {
      node.endedAt = this.now();
      if (!parent) await this.deliver(node);
    }
  }

  private async deliver(root: TelemetryNode): Promise<void> {
    // The SDK's error carries the response body, which can echo request
    // content, so the warning names only the status.
    let status: number | undefined;
    try {
      await new Lemma({
        ...this.clientOptions,
        fetch: async (request, init) => {
          const response = await this.fetch(request, init);
          status = response.status;
          return response;
        },
      }).ingest(traceForRoot(root), {
        startedAt: root.startedAt,
        endedAt: root.endedAt,
      });
    } catch (error) {
      this.onDeliveryError(deliveryFailureMessage(status, error));
    }
  }
}

export function createLemmaPiTelemetryContext(
  options: LemmaPiTelemetryOptions = {},
): TelemetryContext {
  return new LemmaTelemetryContext(requireCredentials(options), options);
}
