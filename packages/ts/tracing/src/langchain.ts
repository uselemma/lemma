import {
  Lemma,
  type LemmaClientOptions,
  type SpanHandle,
  type SpanOptions,
  startBackgroundTrace,
  type TraceHandle,
} from "./client";
import { reportPendingDroppedTraces } from "./dropped-traces";
import { describeError, failOpenGenerations } from "./error-message";
import { ensureLangChainAsyncContext } from "./langchain-context";
import { IdleTraceSweeper, type IdleTraceOptions } from "./langchain-eviction";
import {
  type CanonicalMessage,
  type FinishReason,
  normalizeDocuments,
  normalizeFinishReason,
  normalizeMessages as normalizeCanonicalMessages,
  type NormalizeMessagesOptions,
  normalizeToolDefinitions,
  type ToolDefinition,
} from "./messages";
import { pickGenerationModelIdentity, pickModelIdentity } from "./model";
import { readContentReply } from "./reply-text";
import { scheduleMacrotask } from "./schedule";
import {
  normalizeToolCallId,
  resolveToolCallIdFromSources,
  TOOL_CALL_ID_KEYS,
} from "./tool-call-id";
import { toolResultError } from "./tool-result";
import { normalizeTokenUsage, type TokenUsage } from "./usage";

const INTEGRATION_ATTRS = {
  "lemma.sdk.integration": "langchain",
} as const;

type RunId = string;

type Serialized = {
  id?: string[];
  name?: string;
  kwargs?: Record<string, unknown>;
  lc?: number;
  type?: string;
};

type LLMResult = {
  generations?: unknown[][];
  llmOutput?: Record<string, unknown>;
};

export type LangChainIntegrationOptions = IdleTraceOptions &
  Pick<
    LemmaClientOptions,
    | "apiKey"
    | "projectId"
    | "baseUrl"
    | "fetch"
    | "release"
    | "environment"
    | "tags"
    | "gzip"
    | "beforeSend"
    | "maxPayloadBytes"
    | "deduplicateSpanInputs"
  > & {
    lemma?: Lemma;
    agentName?: string;
    metadata?: Record<string, unknown>;
    /** Key looked up on run metadata / tags for threadId. Default: `threadId`. */
    threadIdKey?: string;
    /** Key looked up on run metadata / tags for userId. Default: `userId`, then `resourceId`. */
    userIdKey?: string;
  };

type RunKind = "chain" | "llm" | "tool" | "retriever";

type StoredRun = {
  owningTraceId: string;
  rootRunId: string;
  handle?: SpanHandle;
  kind: RunKind;
  startedAt: Date;
  startedMonoMs?: number;
  firstTokenMonoMs?: number;
  parentRunId?: string;
  toolCallId?: string;
  toolName?: string;
  /** True when this run created and owns the managed trace. */
  ownsTrace: boolean;
};

function monotonicNow(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

type StoredTrace = {
  handle: TraceHandle;
  ended: boolean;
  rootInput?: unknown;
  rootOutput?: unknown;
  rootError?: string;
  earliestStart?: Date;
  latestEnd?: Date;
  openedAt: Date;
  hasRootInput: boolean;
  failedToolCallIds: Set<string>;
  toolNamesByCallId: Map<string, string>;
};

const KNOWN_PROVIDERS = [
  "azure_openai",
  "azure",
  "openai",
  "anthropic",
  "google_genai",
  "google_vertexai",
  "vertexai",
  "google",
  "amazon_bedrock",
  "bedrock",
  "cohere",
  "mistralai",
  "mistral",
  "groq",
  "fireworks",
  "together",
  "ollama",
  "huggingface_hub",
  "huggingface",
  "deepseek",
  "xai",
  "perplexity",
] as const;

const CLASS_PROVIDER_HINTS: Array<[RegExp, string]> = [
  [/azure/i, "azure"],
  [/openai/i, "openai"],
  [/anthropic|claude/i, "anthropic"],
  [/vertex/i, "google"],
  [/google|gemini/i, "google"],
  [/bedrock|amazon/i, "bedrock"],
  [/cohere/i, "cohere"],
  [/mistral/i, "mistral"],
  [/groq/i, "groq"],
  [/fireworks/i, "fireworks"],
  [/together/i, "together"],
  [/ollama/i, "ollama"],
  [/hugging ?face|hf\b/i, "huggingface"],
  [/deepseek/i, "deepseek"],
  [/xai|grok/i, "xai"],
  [/perplexity/i, "perplexity"],
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function serializedName(serialized: Serialized | undefined, fallback: string) {
  if (typeof serialized?.name === "string" && serialized.name) {
    return serialized.name;
  }
  const id = serialized?.id;
  if (Array.isArray(id) && id.length > 0) {
    return String(id[id.length - 1]);
  }
  return fallback;
}

function lookupString(
  sources: Array<Record<string, unknown> | undefined>,
  keys: string[],
): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value) return value;
    }
  }
  return undefined;
}

function tagValue(
  tags: string[] | undefined,
  keys: string[],
): string | undefined {
  if (!tags?.length) return undefined;
  for (const key of keys) {
    const prefix = `${key}:`;
    for (const tag of tags) {
      if (typeof tag !== "string") continue;
      if (tag.startsWith(prefix)) {
        const value = tag.slice(prefix.length).trim();
        if (value) return value;
      }
      if (tag.startsWith(`${key}=`)) {
        const value = tag.slice(key.length + 1).trim();
        if (value) return value;
      }
    }
  }
  return undefined;
}

function messageContent(message: unknown): unknown {
  if (!message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if ("content" in record) return record.content;
  return message;
}

function messageRole(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  if (typeof record.role === "string" && record.role) return record.role;

  const rawType =
    (typeof record.type === "string" && record.type) ||
    (typeof record._type === "string" && record._type) ||
    (typeof (record as { getType?: () => string }).getType === "function"
      ? (record as { getType: () => string }).getType()
      : undefined);
  // Serialized LangChain messages use `{ lc: 1, type: "constructor", id: [..., "AIMessage"] }`.
  const type =
    rawType === "constructor" || rawType === "message" ? undefined : rawType;

  if (!type) {
    const kwargs = asRecord(record.kwargs);
    if (kwargs && typeof kwargs.role === "string" && kwargs.role) {
      return kwargs.role;
    }
    if (kwargs && typeof kwargs.type === "string" && kwargs.type) {
      return roleFromClassName(kwargs.type) ?? kwargs.type;
    }
    const id = record.id;
    if (Array.isArray(id) && id.length > 0) {
      return roleFromClassName(String(id[id.length - 1]));
    }
    const name =
      typeof record.name === "string"
        ? record.name
        : typeof record.constructor === "function" &&
            typeof (record.constructor as { name?: string }).name === "string"
          ? (record.constructor as { name: string }).name
          : undefined;
    return name ? roleFromClassName(name) : undefined;
  }

  switch (type) {
    case "human":
    case "user":
      return "user";
    case "ai":
    case "assistant":
      return "assistant";
    case "system":
      return "system";
    case "tool":
      return "tool";
    case "function":
      return "function";
    case "developer":
      return "developer";
    default:
      return roleFromClassName(type) ?? type;
  }
}

function roleFromClassName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.includes("human") || lower === "user") return "user";
  if (lower.includes("ai") || lower.includes("assistant")) return "assistant";
  if (lower.includes("system")) return "system";
  if (lower.includes("tool")) return "tool";
  if (lower.includes("function")) return "function";
  if (lower.includes("chat") && lower.includes("message")) return undefined;
  return undefined;
}

function toolCallsFromMessage(
  record: Record<string, unknown>,
): unknown[] | undefined {
  if (Array.isArray(record.tool_calls) && record.tool_calls.length) {
    return record.tool_calls;
  }
  if (Array.isArray(record.toolCalls) && record.toolCalls.length) {
    return record.toolCalls;
  }
  const additional = record.additional_kwargs;
  if (additional && typeof additional === "object") {
    const calls = (additional as Record<string, unknown>).tool_calls;
    if (Array.isArray(calls) && calls.length) return calls;
  }
  const kwargs = record.kwargs;
  if (kwargs && typeof kwargs === "object") {
    const calls = (kwargs as Record<string, unknown>).tool_calls;
    if (Array.isArray(calls) && calls.length) return calls;
  }
  return undefined;
}

/** Normalize LangChain message classes / dicts to a plain intermediate object. */
function unpackLangChainMessage(message: unknown): {
  role: string;
  content: unknown;
  [key: string]: unknown;
} {
  if (typeof message === "string") {
    return { role: "user", content: message };
  }
  if (!message || typeof message !== "object") {
    return { role: "user", content: message };
  }

  const record = message as Record<string, unknown>;
  // Serialized LangChain messages often nest fields under `kwargs`.
  const kwargs = asRecord(record.kwargs);
  const content =
    "content" in record
      ? record.content
      : kwargs && "content" in kwargs
        ? kwargs.content
        : messageContent(message);
  const role = messageRole(message) ?? messageRole(kwargs) ?? "user";
  const unpacked: { role: string; content: unknown; [key: string]: unknown } = {
    role,
    content,
  };

  const toolCalls =
    toolCallsFromMessage(record) ??
    (kwargs ? toolCallsFromMessage(kwargs) : undefined);
  if (toolCalls) unpacked.tool_calls = toolCalls;

  const toolCallId =
    normalizeToolCallId(record.tool_call_id) ??
    normalizeToolCallId(record.toolCallId) ??
    (kwargs
      ? (normalizeToolCallId(kwargs.tool_call_id) ??
        normalizeToolCallId(kwargs.toolCallId))
      : undefined);
  if (toolCallId) unpacked.tool_call_id = toolCallId;

  const name =
    (typeof record.name === "string" && record.name) ||
    (kwargs && typeof kwargs.name === "string" ? kwargs.name : undefined);
  if (name && (role === "tool" || role === "function")) {
    unpacked.name = name;
  }

  const status =
    (typeof record.status === "string" && record.status) ||
    (kwargs && typeof kwargs.status === "string" ? kwargs.status : undefined);
  if (status) unpacked.status = status;

  if (record.is_error === true || kwargs?.is_error === true) {
    unpacked.is_error = true;
  }

  return unpacked;
}

function asMessageList(input: unknown): unknown[] | undefined {
  if (Array.isArray(input)) return input;
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    if (Array.isArray(record.messages)) return record.messages;
    if (Array.isArray(record.input)) return record.input;
  }
  return undefined;
}

/** Prefer the current user turn for the Lemma root input. */
function rootTraceInput(input: unknown): unknown {
  if (typeof input === "string") return input;

  const messages = asMessageList(input);
  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const normalized = unpackLangChainMessage(messages[i]);
      if (normalized.role === "user") return normalized.content;
    }
    return unpackLangChainMessage(messages[messages.length - 1]).content;
  }

  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of [
      "input",
      "question",
      "query",
      "prompt",
      "text",
      "user_input",
      "userInput",
    ]) {
      const value = record[key];
      if (typeof value === "string" && value) return value;
    }
  }

  return input;
}

function textFromContentBlocks(content: unknown): string | undefined {
  const reply = readContentReply(content);
  if (!reply || reply.parts.length === 0) return undefined;
  return reply.parts.join("\n");
}

function flattenRootDisplay(value: unknown): unknown {
  const display = textFromContentBlocks(value);
  return display !== undefined ? display : value;
}

function rootTraceOutput(output: unknown): unknown {
  if (output == null) return output;
  if (typeof output === "string") return output;

  const display = textFromContentBlocks(output);
  if (display !== undefined) return display;

  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    // Preserve structured assistant payloads (e.g. tool_calls) already normalized.
    if (
      record.role === "assistant" &&
      (record.tool_calls != null || record.toolCalls != null)
    ) {
      return output;
    }
  }

  const messages = asMessageList(output);
  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const normalized = unpackLangChainMessage(messages[i]);
      if (normalized.role === "assistant") {
        return flattenRootDisplay(structuredAssistantOutput(normalized));
      }
    }
    return flattenRootDisplay(
      structuredAssistantOutput(
        unpackLangChainMessage(messages[messages.length - 1]),
      ),
    );
  }

  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    for (const key of ["output", "answer", "result", "text", "content"]) {
      const value = record[key];
      if (typeof value === "string" && value) return value;
      const fromBlocks = textFromContentBlocks(value);
      if (fromBlocks !== undefined) return fromBlocks;
      if (value && typeof value === "object") {
        const nested = value as Record<string, unknown>;
        if (typeof nested.content === "string") return nested.content;
        const nestedBlocks = textFromContentBlocks(nested.content);
        if (nestedBlocks !== undefined) return nestedBlocks;
      }
    }
  }

  return output;
}

function structuredAssistantOutput(message: {
  role: string;
  content: unknown;
  tool_calls?: unknown;
}): unknown {
  if (message.tool_calls) {
    return {
      role: "assistant",
      content: message.content,
      tool_calls: message.tool_calls,
    };
  }
  return message.content;
}

function firstText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  if (typeof record.content === "string") return record.content;
  const message = record.message;
  if (message && typeof message === "object") {
    return firstText(message);
  }
  return undefined;
}

function generationMessage(item: unknown): unknown | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  if (record.message != null) return record.message;
  // Prefer real chat messages; plain `{ text }` generation items are handled
  // via firstText so we don't re-wrap them as role/content objects incorrectly.
  if (
    typeof record.role === "string" ||
    typeof record.type === "string" ||
    typeof record._type === "string"
  ) {
    return record;
  }
  if ("content" in record && typeof record.text !== "string") return record;
  return undefined;
}

function llmStructuredOutput(result: LLMResult): unknown {
  const generations = result.generations;
  if (!Array.isArray(generations)) return result;

  const messages: Array<{ role: string; content: unknown }> = [];
  for (const group of generations) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      const message = generationMessage(item);
      if (message != null) {
        messages.push(unpackLangChainMessage(message));
        continue;
      }
      const text = firstText(item);
      if (text != null) {
        messages.push({ role: "assistant", content: text });
      }
    }
  }

  if (messages.length === 1) {
    return structuredAssistantOutput(
      messages[0] as {
        role: string;
        content: unknown;
        tool_calls?: unknown;
      },
    );
  }
  if (messages.length > 1) return messages;

  const text = generations.flat().map(firstText).filter(Boolean).join("");
  return text || generations;
}

function llmOutputMessages(
  result: LLMResult,
  options?: NormalizeMessagesOptions,
): CanonicalMessage[] | undefined {
  const generations = result.generations;
  if (!Array.isArray(generations)) return undefined;
  const rawMessages: unknown[] = [];
  for (const group of generations) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      const message = generationMessage(item);
      if (message != null) {
        rawMessages.push(unpackLangChainMessage(message));
        continue;
      }
      const text = firstText(item);
      if (text != null) rawMessages.push({ role: "assistant", content: text });
    }
  }
  if (rawMessages.length === 0) return undefined;
  const canonical = normalizeCanonicalMessages(rawMessages, {
    ...options,
    defaultRole: "assistant",
  });
  return canonical.length > 0 ? canonical : undefined;
}

function llmFinishReason(result: LLMResult): FinishReason | undefined {
  const llmOutput = result.llmOutput;
  if (llmOutput) {
    const direct = normalizeFinishReason(
      llmOutput.finish_reason ??
        llmOutput.finishReason ??
        llmOutput.stop_reason,
    );
    if (direct) return direct;
  }
  const generations = result.generations;
  if (!Array.isArray(generations)) return undefined;
  for (const group of generations) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      const record = asRecord(item);
      if (!record) continue;
      const genInfo = asRecord(record.generationInfo ?? record.generation_info);
      const fromGenInfo = normalizeFinishReason(
        genInfo?.finish_reason ??
          genInfo?.finishReason ??
          genInfo?.stop_reason,
      );
      if (fromGenInfo) return fromGenInfo;
      const message = asRecord(record.message);
      const responseMeta = asRecord(
        message?.response_metadata ?? message?.responseMetadata,
      );
      const fromMeta = normalizeFinishReason(
        responseMeta?.finish_reason ??
          responseMeta?.finishReason ??
          responseMeta?.stop_reason,
      );
      if (fromMeta) return fromMeta;
    }
  }
  return undefined;
}

function extractLangChainTools(
  serialized: Serialized | undefined,
  extraParams: Record<string, unknown> | undefined,
): ToolDefinition[] | undefined {
  const invocationParams = asRecord(extraParams?.invocation_params);
  const rawTools =
    invocationParams?.tools ??
    extraParams?.tools ??
    serialized?.kwargs?.tools ??
    invocationParams?.functions ??
    extraParams?.functions;
  return normalizeToolDefinitions(rawTools);
}

function extractLangChainInvocationParameters(
  extraParams: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!extraParams) return undefined;
  const result: Record<string, unknown> = {};
  const nested = asRecord(extraParams.invocation_params);
  for (const [key, value] of Object.entries(extraParams)) {
    if (
      key === "tools" ||
      key === "functions" ||
      key === "invocation_params"
    ) {
      continue;
    }
    if (value !== undefined) result[key] = value;
  }
  if (nested) {
    for (const [key, value] of Object.entries(nested)) {
      if (key === "tools" || key === "functions") continue;
      if (value !== undefined) result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function toolMessageStatusError(output: unknown): string | undefined {
  const record = asRecord(output);
  if (!record) return undefined;
  const kwargs = asRecord(record.kwargs);
  const status = record.status ?? kwargs?.status;
  if (typeof status === "string" && status.toLowerCase() === "error") {
    const content = record.content ?? kwargs?.content;
    if (typeof content === "string" && content.trim()) return content.trim();
    return "Tool execution failed";
  }
  return undefined;
}

function resolveToolCallId(
  explicit: unknown,
  sources: Array<Record<string, unknown> | undefined>,
): string | undefined {
  return (
    normalizeToolCallId(explicit) ??
    resolveToolCallIdFromSources(sources, TOOL_CALL_ID_KEYS)
  );
}

function providerFromId(id: unknown): string | undefined {
  if (!Array.isArray(id)) return undefined;
  // Walk from most-specific segment (class name, e.g. AzureChatOpenAI) to package name (e.g. langchain_openai).
  for (let index = id.length - 1; index >= 0; index -= 1) {
    const part = id[index];
    if (typeof part !== "string") continue;
    const lower = part.toLowerCase().replace(/-/g, "_");
    for (const provider of KNOWN_PROVIDERS) {
      if (lower === provider || lower.includes(provider)) {
        if (provider === "azure_openai") return "azure";
        if (provider === "google_genai" || provider === "google_vertexai") {
          return "google";
        }
        if (provider === "amazon_bedrock") return "bedrock";
        if (provider === "mistralai") return "mistral";
        if (provider === "huggingface_hub") return "huggingface";
        return provider;
      }
    }
    // langchain_openai / langchain_anthropic package ids
    const pkg = lower.match(/^langchain[_]?([a-z0-9]+)/);
    if (pkg?.[1] && pkg[1] !== "core" && pkg[1] !== "community") {
      return providerFromClassName(pkg[1]) ?? pkg[1];
    }
  }
  return undefined;
}

function providerFromClassName(name: string): string | undefined {
  for (const [pattern, provider] of CLASS_PROVIDER_HINTS) {
    if (pattern.test(name)) return provider;
  }
  return undefined;
}

function llmProvider(
  serialized: Serialized | undefined,
  extraParams?: Record<string, unknown>,
  metadata?: Record<string, unknown>,
): string | undefined {
  const kwargs = serialized?.kwargs;
  const sources: Array<Record<string, unknown> | undefined> = [
    kwargs,
    serialized as Record<string, unknown> | undefined,
    extraParams,
    metadata,
  ];
  for (const source of sources) {
    if (!source) continue;
    for (const key of [
      "provider",
      "ls_provider",
      "llm_provider",
      "llmProvider",
    ]) {
      const value = source[key];
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed && trimmed !== "langchain") {
          return trimmed;
        }
      }
    }
  }

  const fromId = providerFromId(serialized?.id);
  if (fromId) return fromId;

  const className = serializedName(serialized, "");
  const fromClass = className ? providerFromClassName(className) : undefined;
  if (fromClass) return fromClass;

  const type =
    (typeof extraParams?._type === "string" && extraParams._type) ||
    (typeof kwargs?._type === "string" && (kwargs._type as string));
  if (type) {
    const fromType = providerFromClassName(type);
    if (fromType) return fromType;
  }

  return undefined;
}

function resolveGenerationIdentity(
  serialized: Serialized | undefined,
  extraParams?: Record<string, unknown>,
  metadata?: Record<string, unknown>,
): { provider?: string; model?: string } {
  return {
    provider: llmProvider(serialized, extraParams, metadata),
    model:
      pickModelIdentity(serialized?.kwargs) ??
      pickModelIdentity(serialized) ??
      pickModelIdentity(extraParams) ??
      pickModelIdentity(metadata),
  };
}

function durationMs(start: Date, end: Date) {
  return Math.max(0, end.getTime() - start.getTime());
}

const NO_OUTPUT = { result: "none" } as const;

function recordedSpanOutput(
  output: unknown,
  run: StoredRun,
  options: Omit<SpanOptions, "id" | "name" | "type" | "startedAt">,
): unknown {
  if (options.status === "ERROR" || options.error !== undefined) {
    return undefined;
  }
  if (run.kind === "llm" && options.llmOutputMessages?.length) {
    return undefined;
  }
  if (run.kind === "retriever" && options.retrievalDocuments?.length) {
    return undefined;
  }
  if (output == null && !run.ownsTrace) {
    return { ...NO_OUTPUT };
  }
  return output;
}

function langchainAttributes(
  runId: RunId,
  parentRunId: RunId | undefined,
  runType: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({
      ...INTEGRATION_ATTRS,
      "langchain.run_id": runId,
      "langchain.parent_run_id": parentRunId,
      "langchain.run_type": runType,
    }).filter(([, value]) => value !== undefined && value !== null),
  );
}

/**
 * Extract token usage from LLMResult.llmOutput and/or generation message
 * usage_metadata. Prefers llmOutput.tokenUsage / token_usage, then the first
 * message-level usage_metadata that normalizes.
 */
function llmTokenUsage(result: LLMResult): TokenUsage | undefined {
  const llmOutput = result.llmOutput;
  if (llmOutput && typeof llmOutput === "object") {
    const fromOutput = normalizeTokenUsage(llmOutput);
    if (fromOutput) return fromOutput;
  }

  const generations = result.generations;
  if (!Array.isArray(generations)) return undefined;
  for (const group of generations) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const message = record.message;
      if (message && typeof message === "object") {
        const msg = message as Record<string, unknown>;
        const fromMessage =
          normalizeTokenUsage(msg.usage_metadata) ??
          normalizeTokenUsage(msg.usageMetadata) ??
          normalizeTokenUsage(msg.response_metadata) ??
          normalizeTokenUsage(msg);
        if (fromMessage) return fromMessage;
      }
      const fromItem =
        normalizeTokenUsage(record.usage_metadata) ??
        normalizeTokenUsage(record.generationInfo) ??
        normalizeTokenUsage(record);
      if (fromItem) return fromItem;
    }
  }
  return undefined;
}

export class LemmaLangChainCallbackHandler {
  name = "lemma";
  raise_error = false;
  run_inline = false;
  ignore_llm = false;
  ignore_chain = false;
  ignore_agent = false;
  ignore_retriever = false;
  /**
   * Callbacks only record in memory and schedule delivery, so LangChain runs
   * them inline instead of on its process-wide callback queue (concurrency 1).
   * A root's end callback has therefore run before `invoke()` resolves, and
   * `flush()` sees its send.
   */
  readonly awaitHandlers = true;
  private lemma: Lemma | undefined;
  private readonly runs = new Map<RunId, StoredRun>();
  private readonly traces = new Map<string, StoredTrace>();
  private readonly pending = new Set<Promise<void>>();
  private readonly idleTraces: IdleTraceSweeper;

  constructor(private readonly options: LangChainIntegrationOptions = {}) {
    ensureLangChainAsyncContext();
    this.lemma = options.lemma;
    this.idleTraces = new IdleTraceSweeper(options);
  }

  private getLemma() {
    this.lemma ??= new Lemma({
      apiKey: this.options.apiKey,
      projectId: this.options.projectId,
      baseUrl: this.options.baseUrl,
      fetch: this.options.fetch,
      release: this.options.release,
      environment: this.options.environment,
      tags: this.options.tags,
      gzip: this.options.gzip,
      beforeSend: this.options.beforeSend,
      maxPayloadBytes: this.options.maxPayloadBytes,
      deduplicateSpanInputs: this.options.deduplicateSpanInputs,
    });
    return this.lemma;
  }

  private resolveThreadId(
    metadata?: Record<string, unknown>,
    tags?: string[],
  ): string | undefined {
    const key = this.options.threadIdKey ?? "threadId";
    const keys = [
      key,
      "threadId",
      "thread_id",
      "conversation_id",
      "session_id",
    ];
    return (
      lookupString([metadata, this.options.metadata], keys) ??
      tagValue(tags, keys)
    );
  }

  private resolveUserId(
    metadata?: Record<string, unknown>,
    tags?: string[],
  ): string | undefined {
    if (this.options.userIdKey) {
      return (
        lookupString(
          [metadata, this.options.metadata],
          [this.options.userIdKey],
        ) ?? tagValue(tags, [this.options.userIdKey])
      );
    }
    const keys = ["userId", "user_id", "resourceId"];
    return (
      lookupString([metadata, this.options.metadata], keys) ??
      tagValue(tags, keys)
    );
  }

  private applyIdentity(
    stored: StoredTrace,
    metadata?: Record<string, unknown>,
    tags?: string[],
  ) {
    const threadId = this.resolveThreadId(metadata, tags);
    const userId = this.resolveUserId(metadata, tags);
    if (threadId) stored.handle.threadId(threadId);
    if (userId) stored.handle.userId(userId);
  }

  private noteBounds(stored: StoredTrace, start?: Date, end?: Date) {
    if (start) {
      stored.earliestStart =
        !stored.earliestStart || start < stored.earliestStart
          ? start
          : stored.earliestStart;
    }
    if (end) {
      stored.latestEnd =
        !stored.latestEnd || end > stored.latestEnd ? end : stored.latestEnd;
    }
  }

  private noteRootInput(stored: StoredTrace, input: unknown) {
    if (input == null || stored.hasRootInput) return;
    stored.rootInput = rootTraceInput(input);
    stored.hasRootInput = true;
    stored.handle.input(stored.rootInput);
  }

  private noteRootOutput(stored: StoredTrace, output: unknown) {
    if (output == null || stored.rootError) return;
    stored.rootOutput = rootTraceOutput(output);
  }

  private noteRootError(stored: StoredTrace, error: string | undefined) {
    if (!error || stored.rootError) return;
    stored.rootError = error;
  }

  private trackPending(promise: Promise<void>) {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
  }

  private createOwnedTrace(
    runId: RunId,
    name: string,
    input: unknown,
    kind: RunKind,
    metadata?: Record<string, unknown>,
    tags?: string[],
  ): { stored: StoredTrace; run: StoredRun } {
    const startedAt = new Date();
    const handle = startBackgroundTrace(this.getLemma(), {
      name,
      input: rootTraceInput(input),
      metadata: {
        ...this.options.metadata,
        ...(metadata ?? {}),
        langchainRunId: runId,
      },
      threadId: this.resolveThreadId(metadata, tags),
      userId: this.resolveUserId(metadata, tags),
      startedAt,
    });
    const stored: StoredTrace = {
      handle,
      ended: false,
      openedAt: startedAt,
      earliestStart: startedAt,
      hasRootInput: input != null,
      rootInput: rootTraceInput(input),
      failedToolCallIds: new Set(),
      toolNamesByCallId: new Map(),
    };
    this.traces.set(runId, stored);
    const run: StoredRun = {
      owningTraceId: runId,
      rootRunId: runId,
      kind,
      startedAt,
      ownsTrace: true,
    };
    this.runs.set(runId, run);
    return { stored, run };
  }

  private storedTrace(owningTraceId: string): StoredTrace | undefined {
    return this.traces.get(owningTraceId);
  }

  private parentRun(parentRunId: RunId | undefined): StoredRun | undefined {
    if (!parentRunId) return undefined;
    return this.runs.get(parentRunId);
  }

  /**
   * Resolve the parent attachment target.
   * - Known parent -> attach under that parent's owning trace.
   * - Missing / unknown parent -> create a NEW owned trace for this run
   *   (never overwrite another concurrent trace's state).
   */
  private resolveAttachment(
    runId: RunId,
    parentRunId: RunId | undefined,
    createRoot: () => { stored: StoredTrace; run: StoredRun },
  ): {
    stored: StoredTrace;
    parentId: string | undefined;
    ownsTrace: boolean;
    owningTraceId: string;
    rootRunId: string;
  } {
    const parent = this.parentRun(parentRunId);
    if (!parent) {
      const created = createRoot();
      return {
        stored: created.stored,
        parentId: undefined,
        ownsTrace: true,
        owningTraceId: runId,
        rootRunId: runId,
      };
    }

    const stored = this.storedTrace(parent.owningTraceId);
    if (!stored || stored.ended) {
      // Parent bookkeeping is gone — start a fresh owned trace rather than
      // leaking into / stealing another concurrent run's state.
      const created = createRoot();
      return {
        stored: created.stored,
        parentId: undefined,
        ownsTrace: true,
        owningTraceId: runId,
        rootRunId: runId,
      };
    }

    // Orphan-safe: only nest under a still-open parent handle; otherwise attach
    // at the root of the same owned trace (parentId undefined).
    return {
      stored,
      parentId: parent.handle?.id,
      ownsTrace: false,
      owningTraceId: parent.owningTraceId,
      rootRunId: parent.rootRunId,
    };
  }

  private forgetTraceRuns(owningTraceId: string) {
    for (const [runId, run] of this.runs) {
      if (run.owningTraceId === owningTraceId) this.runs.delete(runId);
    }
  }

  private endStoredRun(
    run: StoredRun,
    options: Omit<SpanOptions, "id" | "name" | "type" | "startedAt">,
  ) {
    if (!run.handle) return;
    run.handle.end({
      ...options,
      output: recordedSpanOutput(options.output, run, options),
    });
  }

  private async finalizeTrace(owningTraceId: string, stored: StoredTrace) {
    // A caller can reuse a root runId (config.runId) before this trace's
    // delayed send runs; the newer trace then owns the key and its runs.
    const ownsRuns = this.traces.get(owningTraceId) === stored;
    if (ownsRuns) this.traces.delete(owningTraceId);
    if (!stored.ended && ownsRuns) {
      // LangChain can report a failed run on the chain (or finalize on
      // shutdown/eviction) while child llm/tool/chain/retriever spans are
      // still in flight and have reported nothing.
      const closeAt = stored.latestEnd ?? new Date();
      const openRuns = [...this.runs.values()].filter(
        (run) => run.owningTraceId === owningTraceId && run.handle !== undefined,
      );
      if (stored.rootError) {
        failOpenGenerations(
          openRuns.map((run) => run.handle),
          stored.rootError,
          closeAt,
        );
        for (const run of openRuns) {
          const closedAt = run.startedAt > closeAt ? run.startedAt : closeAt;
          this.noteBounds(stored, run.startedAt, closedAt);
        }
      } else {
        for (const run of openRuns) {
          const closedAt = run.startedAt > closeAt ? run.startedAt : closeAt;
          run.handle?.end({
            endedAt: closedAt,
            durationMs: durationMs(run.startedAt, closedAt),
          });
          this.noteBounds(stored, run.startedAt, closedAt);
        }
      }
    }
    if (ownsRuns) this.forgetTraceRuns(owningTraceId);
    if (stored.ended) return;
    stored.ended = true;

    const endedAt = stored.latestEnd ?? new Date();
    const startedAt = stored.earliestStart ?? stored.openedAt ?? endedAt;
    const timing = {
      startedAt,
      endedAt,
      durationMs: durationMs(startedAt, endedAt),
    };

    if (stored.rootError) stored.handle.fail(stored.rootError);
    const output = stored.rootError ? undefined : stored.rootOutput;
    // Tracked so a flush or shutdown that overlaps this one waits for it.
    const sent = stored.handle.end(
      output === undefined ? timing : { output, ...timing },
    );
    this.trackPending(sent);
    await sent;
  }

  /** Send the partial trace of each root idle past `openTraceTtlMs`, and forget it. */
  private evictIdleTraces() {
    this.idleTraces.sweep(
      this.traces,
      this.runs.values(),
      (rootRunId, stored) => {
        void this.finalizeTrace(rootRunId, stored);
      },
    );
  }

  /**
   * Send an owner's trace on a later macrotask and track it in `pending`.
   * Callbacks never await delivery, and recordResult(invoke return) can still
   * stamp usage onto generations whose callback event omitted it.
   */
  private maybeFinalizeOwner(run: StoredRun) {
    if (!run.ownsTrace) return;
    const stored = this.traces.get(run.owningTraceId);
    if (!stored || stored.ended) return;
    const promise = new Promise<void>((resolve, reject) => {
      scheduleMacrotask(() => {
        this.finalizeTrace(run.owningTraceId, stored).then(resolve, reject);
      });
    });
    this.trackPending(promise);
  }

  /**
   * Copy token usage from an `invoke` / chain result onto generation spans
   * whose callback event omitted it. Call after the operation returns.
   */
  recordResult(result: unknown): number {
    let stamped = 0;
    for (const stored of this.traces.values()) {
      if (stored.ended) continue;
      stamped += stored.handle.applyGenerationUsage(result);
    }
    return stamped;
  }

  private traceName(serialized: Serialized | undefined, fallback: string) {
    return this.options.agentName ?? serializedName(serialized, fallback);
  }

  private noteToolCallsFromCanonical(
    stored: StoredTrace,
    messages: CanonicalMessage[] | undefined,
  ) {
    if (!messages) return;
    for (const msg of messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (call.id && call.name) {
            stored.toolNamesByCallId.set(call.id, call.name);
          }
        }
      }
    }
  }

  handleChainStart(
    serialized: Serialized,
    inputs: unknown,
    runId: RunId,
    parentRunId?: RunId,
    tags?: string[],
    metadata?: Record<string, unknown>,
    runType?: string,
    name?: string,
  ) {
    this.evictIdleTraces();
    const startedAt = new Date();
    const chainName = name ?? serializedName(serialized, "langchain-chain");

    const parent = this.parentRun(parentRunId);
    if (!parent) {
      this.createOwnedTrace(
        runId,
        this.traceName(
          { ...serialized, name: name ?? serialized?.name },
          "langchain-run",
        ),
        inputs,
        "chain",
        metadata,
        tags,
      );
      return;
    }

    const stored = this.storedTrace(parent.owningTraceId);
    if (!stored || stored.ended) {
      this.createOwnedTrace(
        runId,
        this.traceName(
          { ...serialized, name: name ?? serialized?.name },
          "langchain-run",
        ),
        inputs,
        "chain",
        metadata,
        tags,
      );
      return;
    }

    this.applyIdentity(stored, metadata, tags);
    this.noteBounds(stored, startedAt, undefined);
    // Nested chains (incl. LangGraph nodes) become child spans; do not steal
    // root input from intermediate node state after the root already set it.
    const handle = stored.handle.startSpan({
      name: chainName,
      parentId: parent.handle?.id,
      input: inputs,
      metadata: this.options.metadata,
      attributes: langchainAttributes(runId, parentRunId, runType || "chain"),
      startedAt,
    });
    this.runs.set(runId, {
      owningTraceId: parent.owningTraceId,
      rootRunId: parent.rootRunId,
      handle,
      kind: "chain",
      startedAt,
      parentRunId,
      ownsTrace: false,
    });
  }

  handleChainEnd(outputs: unknown, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const stored = this.storedTrace(run.owningTraceId);

    this.endStoredRun(run, {
      output: outputs,
      endedAt,
      durationMs: durationMs(run.startedAt, endedAt),
    });

    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) {
        this.noteRootOutput(stored, outputs);
      }
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleChainError(error: unknown, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const message = describeError(error);
    const stored = this.storedTrace(run.owningTraceId);

    this.endStoredRun(run, {
      status: "ERROR",
      error: message,
      endedAt,
      durationMs: durationMs(run.startedAt, endedAt),
    });

    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) {
        this.noteRootError(stored, message);
      }
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleLLMStart(
    serialized: Serialized,
    prompts: string[],
    runId: RunId,
    parentRunId?: RunId,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _runName?: string,
  ) {
    this.evictIdleTraces();
    const startedAt = new Date();
    const startedMonoMs = monotonicNow();
    const attachment = this.resolveAttachment(runId, parentRunId, () =>
      this.createOwnedTrace(
        runId,
        this.traceName(serialized, "langchain-llm"),
        prompts,
        "llm",
        metadata,
        tags,
      ),
    );

    if (attachment.ownsTrace) {
      this.noteRootInput(attachment.stored, prompts);
    }
    this.applyIdentity(attachment.stored, metadata, tags);
    this.noteBounds(attachment.stored, startedAt, undefined);

    const { provider, model } = resolveGenerationIdentity(
      serialized,
      extraParams,
      metadata,
    );
    const llmInputMessages = normalizeCanonicalMessages(
      prompts.map((content) => ({ role: "user", content })),
    );
    const tools = extractLangChainTools(serialized, extraParams);
    const invocationParameters = extractLangChainInvocationParameters(extraParams);
    const handle = attachment.stored.handle.startGeneration({
      name: serializedName(serialized, "langchain-llm"),
      parentId: attachment.parentId,
      metadata: this.options.metadata,
      model,
      provider,
      llmInputMessages,
      ...(invocationParameters ? { invocationParameters } : {}),
      ...(tools ? { tools } : {}),
      attributes: langchainAttributes(runId, parentRunId, "llm"),
      startedAt,
    });

    this.runs.set(runId, {
      owningTraceId: attachment.owningTraceId,
      rootRunId: attachment.rootRunId,
      handle,
      kind: "llm",
      startedAt,
      startedMonoMs,
      parentRunId,
      ownsTrace: attachment.ownsTrace,
    });
  }

  handleChatModelStart(
    serialized: Serialized,
    messages: unknown[][],
    runId: RunId,
    parentRunId?: RunId,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _runName?: string,
  ) {
    this.evictIdleTraces();
    const startedAt = new Date();
    const startedMonoMs = monotonicNow();
    const flatMessages = messages.flat();

    const attachment = this.resolveAttachment(runId, parentRunId, () =>
      this.createOwnedTrace(
        runId,
        this.traceName(serialized, "langchain-chat-model"),
        flatMessages,
        "llm",
        metadata,
        tags,
      ),
    );

    if (attachment.ownsTrace) {
      this.noteRootInput(attachment.stored, flatMessages);
    }
    this.applyIdentity(attachment.stored, metadata, tags);
    this.noteBounds(attachment.stored, startedAt, undefined);

    const unpacked = flatMessages.map(unpackLangChainMessage);
    const canonicalInput = normalizeCanonicalMessages(unpacked, {
      failedToolCallIds: attachment.stored.failedToolCallIds,
      toolNamesByCallId: attachment.stored.toolNamesByCallId,
    });
    this.noteToolCallsFromCanonical(attachment.stored, canonicalInput);

    const { provider, model } = resolveGenerationIdentity(
      serialized,
      extraParams,
      metadata,
    );
    const tools = extractLangChainTools(serialized, extraParams);
    const invocationParameters = extractLangChainInvocationParameters(extraParams);
    const handle = attachment.stored.handle.startGeneration({
      name: serializedName(serialized, "langchain-chat-model"),
      parentId: attachment.parentId,
      metadata: this.options.metadata,
      model,
      provider,
      llmInputMessages: canonicalInput,
      ...(invocationParameters ? { invocationParameters } : {}),
      ...(tools ? { tools } : {}),
      attributes: langchainAttributes(runId, parentRunId, "llm"),
      startedAt,
    });

    this.runs.set(runId, {
      owningTraceId: attachment.owningTraceId,
      rootRunId: attachment.rootRunId,
      handle,
      kind: "llm",
      startedAt,
      startedMonoMs,
      parentRunId,
      ownsTrace: attachment.ownsTrace,
    });
  }

  handleLLMNewToken(
    token: string,
    _idx?: unknown,
    runId?: RunId,
    _parentRunId?: RunId,
    _tags?: string[],
    _fields?: unknown,
  ) {
    if (!runId || typeof token !== "string" || token.length === 0) return;
    const run = this.runs.get(runId);
    if (!run || run.kind !== "llm" || run.firstTokenMonoMs !== undefined) {
      return;
    }
    run.firstTokenMonoMs = monotonicNow();
  }

  handleLLMEnd(output: LLMResult, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run?.handle) return;
    const endedAt = new Date();
    const stored = this.storedTrace(run.owningTraceId);
    const structured = llmStructuredOutput(output);
    const outputMessages = llmOutputMessages(
      output,
      stored
        ? {
            failedToolCallIds: stored.failedToolCallIds,
            toolNamesByCallId: stored.toolNamesByCallId,
          }
        : undefined,
    );
    if (stored) {
      this.noteToolCallsFromCanonical(stored, outputMessages);
    }
    const finishReason = llmFinishReason(output);
    const model = pickGenerationModelIdentity(output);
    const spanDurationMs = durationMs(run.startedAt, endedAt);
    const timeToFirstTokenMs =
      run.firstTokenMonoMs !== undefined && run.startedMonoMs !== undefined
        ? Math.min(
            Math.max(0, run.firstTokenMonoMs - run.startedMonoMs),
            spanDurationMs,
          )
        : undefined;

    this.endStoredRun(run, {
      output: outputMessages ? undefined : structured,
      endedAt,
      durationMs: spanDurationMs,
      llmOutputMessages: outputMessages,
      ...(finishReason ? { finishReason } : {}),
      ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
      usage: llmTokenUsage(output),
      ...(model ? { model } : {}),
    });

    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) {
        this.noteRootOutput(stored, structured);
      } else {
        // Prefer chain-level root output; refresh from later generations.
        this.noteRootOutput(stored, structured);
      }
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleLLMError(error: unknown, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const message = describeError(error);

    this.endStoredRun(run, {
      status: "ERROR",
      error: message,
      endedAt,
      durationMs: durationMs(run.startedAt, endedAt),
    });

    const stored = this.storedTrace(run.owningTraceId);
    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) this.noteRootError(stored, message);
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleToolStart(
    serialized: Serialized,
    input: unknown,
    runId: RunId,
    parentRunId?: RunId,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _runName?: string,
    toolCallId?: string,
  ) {
    this.evictIdleTraces();
    const startedAt = new Date();
    const attachment = this.resolveAttachment(runId, parentRunId, () =>
      this.createOwnedTrace(
        runId,
        this.traceName(serialized, "langchain-tool"),
        input,
        "tool",
        metadata,
        tags,
      ),
    );

    if (attachment.ownsTrace) {
      this.noteRootInput(attachment.stored, input);
    }
    this.applyIdentity(attachment.stored, metadata, tags);
    this.noteBounds(attachment.stored, startedAt, undefined);

    const name = serializedName(serialized, "langchain-tool");
    const resolvedCallId = resolveToolCallId(toolCallId, [
      metadata,
      serialized?.kwargs,
      asRecord(input),
    ]);
    if (resolvedCallId && name) {
      attachment.stored.toolNamesByCallId.set(resolvedCallId, name);
    }
    const handle = attachment.stored.handle.startTool({
      name,
      parentId: attachment.parentId,
      toolName: name,
      toolCallId: resolvedCallId,
      input,
      metadata: this.options.metadata,
      attributes: langchainAttributes(runId, parentRunId, "tool"),
      startedAt,
    });

    this.runs.set(runId, {
      owningTraceId: attachment.owningTraceId,
      rootRunId: attachment.rootRunId,
      handle,
      kind: "tool",
      startedAt,
      parentRunId,
      toolCallId: resolvedCallId,
      toolName: name,
      ownsTrace: attachment.ownsTrace,
    });
  }

  handleToolEnd(output: unknown, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const outputRecord = asRecord(output);
    const outputKwargs = asRecord(outputRecord?.kwargs);
    const resolvedCallId =
      run.toolCallId ??
      resolveToolCallId(undefined, [outputRecord, outputKwargs]);
    const toolContent =
      outputRecord && "content" in outputRecord
        ? outputRecord.content
        : outputKwargs && "content" in outputKwargs
          ? outputKwargs.content
          : undefined;
    const softError =
      toolMessageStatusError(output) ??
      toolResultError(output) ??
      (toolContent !== undefined ? toolResultError(toolContent) : null);
    const stored = this.storedTrace(run.owningTraceId);
    if (stored && resolvedCallId) {
      if (run.toolName) {
        stored.toolNamesByCallId.set(resolvedCallId, run.toolName);
      }
      if (softError) {
        stored.failedToolCallIds.add(resolvedCallId);
      }
    }

    if (softError) {
      this.endStoredRun(run, {
        status: "ERROR",
        error: softError,
        toolCallId: resolvedCallId,
        endedAt,
        durationMs: durationMs(run.startedAt, endedAt),
      });
    } else {
      this.endStoredRun(run, {
        output,
        toolCallId: resolvedCallId,
        endedAt,
        durationMs: durationMs(run.startedAt, endedAt),
      });
    }

    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) {
        if (softError) this.noteRootError(stored, softError);
        else this.noteRootOutput(stored, output);
      }
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleToolError(error: unknown, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const message = describeError(error);
    const stored = this.storedTrace(run.owningTraceId);
    if (stored && run.toolCallId) {
      stored.failedToolCallIds.add(run.toolCallId);
    }

    this.endStoredRun(run, {
      status: "ERROR",
      error: message,
      toolCallId: run.toolCallId,
      endedAt,
      durationMs: durationMs(run.startedAt, endedAt),
    });

    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) this.noteRootError(stored, message);
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleRetrieverStart(
    serialized: Serialized,
    query: string,
    runId: RunId,
    parentRunId?: RunId,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _name?: string,
  ) {
    this.evictIdleTraces();
    const startedAt = new Date();
    const attachment = this.resolveAttachment(runId, parentRunId, () =>
      this.createOwnedTrace(
        runId,
        this.traceName(serialized, "langchain-retriever"),
        query,
        "retriever",
        metadata,
        tags,
      ),
    );

    if (attachment.ownsTrace) {
      this.noteRootInput(attachment.stored, query);
    }
    this.applyIdentity(attachment.stored, metadata, tags);
    this.noteBounds(attachment.stored, startedAt, undefined);

    const handle = attachment.stored.handle.startRetrieval({
      name: serializedName(serialized, "langchain-retriever"),
      parentId: attachment.parentId,
      input: query,
      metadata: this.options.metadata,
      attributes: langchainAttributes(runId, parentRunId, "retriever"),
      startedAt,
    });

    this.runs.set(runId, {
      owningTraceId: attachment.owningTraceId,
      rootRunId: attachment.rootRunId,
      handle,
      kind: "retriever",
      startedAt,
      parentRunId,
      ownsTrace: attachment.ownsTrace,
    });
  }

  handleRetrieverEnd(documents: unknown[], runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const retrievalDocuments = normalizeDocuments(documents);

    this.endStoredRun(run, {
      retrievalDocuments,
      ...(retrievalDocuments ? {} : { output: documents }),
      endedAt,
      durationMs: durationMs(run.startedAt, endedAt),
    });

    const stored = this.storedTrace(run.owningTraceId);
    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) this.noteRootOutput(stored, documents);
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  handleRetrieverError(error: unknown, runId: RunId, _parentRunId?: RunId) {
    const run = this.runs.get(runId);
    if (!run) return;
    const endedAt = new Date();
    const message = describeError(error);

    this.endStoredRun(run, {
      status: "ERROR",
      error: message,
      endedAt,
      durationMs: durationMs(run.startedAt, endedAt),
    });

    const stored = this.storedTrace(run.owningTraceId);
    if (stored) {
      this.noteBounds(stored, run.startedAt, endedAt);
      if (run.ownsTrace) this.noteRootError(stored, message);
    }

    this.runs.delete(runId);
    this.maybeFinalizeOwner(run);
  }

  /**
   * Await delivery of every trace whose root run already ended. One handler
   * serves every concurrent run, so a trace whose root is still running stays
   * open; `shutdown()` sends those.
   */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
    reportPendingDroppedTraces({ force: false });
  }

  /** Finalize and send every trace, open ones included, and reset state. */
  async shutdown(): Promise<void> {
    await Promise.all([
      ...Array.from(this.traces.entries(), ([id, stored]) =>
        this.finalizeTrace(id, stored),
      ),
      ...Array.from(this.pending),
    ]);
    this.runs.clear();
    this.traces.clear();
    reportPendingDroppedTraces({ force: true });
  }
}

export const LangChainCallbackHandler = LemmaLangChainCallbackHandler;

export function langChain(options: LangChainIntegrationOptions = {}) {
  return new LemmaLangChainCallbackHandler(options);
}

/**
 * LangGraph adapter: LangGraph emits LangChain callback events, so this is the
 * same handler with a LangGraph default trace name. Nesting, identity, and
 * finalization semantics match `langChain()`.
 */
export function langGraph(options: LangChainIntegrationOptions = {}) {
  return langChain({ agentName: "langgraph-agent", ...options });
}

export type LemmaLangChainIntegrationOptions = LangChainIntegrationOptions;
export type LemmaLangGraphIntegrationOptions = LangChainIntegrationOptions;
