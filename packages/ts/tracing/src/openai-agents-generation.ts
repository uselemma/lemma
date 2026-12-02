import {
  type CanonicalMessage,
  type FinishReason,
  normalizeFinishReason,
  normalizeMessages,
  type NormalizeMessagesOptions,
  normalizeToolDefinitions,
  type ToolDefinition,
} from "./messages";
import { normalizeTokenUsage, type TokenUsage } from "./usage";

type SpanData = {
  type: string;
  [key: string]: unknown;
};

const RESPONSE_SETTING_KEYS = [
  "temperature",
  "top_p",
  "max_output_tokens",
  "max_tool_calls",
  "tool_choice",
  "parallel_tool_calls",
  "truncation",
  "reasoning",
  "text",
  "service_tier",
] as const;

/**
 * A response object as a plain record. Live SDK objects that serialize
 * themselves (`toJSON`) are read through it; anything else is copied as is.
 */
export function asResponseRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") {
    try {
      const dumped: unknown = toJSON.call(value);
      if (dumped && typeof dumped === "object" && !Array.isArray(dumped)) {
        return { ...(dumped as Record<string, unknown>) };
      }
    } catch {
      // Fall through to the object's own fields.
    }
  }
  return { ...(value as Record<string, unknown>) };
}

/** The Responses object on span data, whether the SDK used `response` or `_response`. */
export function responseRecord(
  data: SpanData,
): Record<string, unknown> | undefined {
  return asResponseRecord(data["response"] ?? data["_response"]);
}

/** Message bodies a response span already stores as the span input and output. */
const RESPONSE_BODY_KEYS = [
  "output",
  "output_text",
  "instructions",
  "input",
] as const;

/** Span data for the `openai.agents.span_data` attribute, without prompt bodies. */
export function spanDataForAttribute<T extends SpanData>(data: T): T {
  const copy: SpanData = { ...data };
  delete copy._input;
  if (copy.type === "response") {
    for (const key of RESPONSE_BODY_KEYS) delete copy[key];
  }
  for (const key of ["response", "_response"] as const) {
    if (!(key in copy)) continue;
    const response = asResponseRecord(copy[key]);
    if (!response) continue;
    for (const bodyKey of RESPONSE_BODY_KEYS) delete response[bodyKey];
    copy[key] = response;
  }
  return copy as T;
}

function instructionsText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function isSameSystemMessage(message: unknown, instructions: string): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const record = message as Record<string, unknown>;
  return record.role === "system" && record.content === instructions;
}

function rawInputMessages(
  input: unknown,
  response: Record<string, unknown> | undefined,
): unknown[] | undefined {
  const instructions = instructionsText(response?.instructions);
  const messages = Array.isArray(input) ? input : undefined;
  if (!instructions) {
    if (messages) return messages;
    if (typeof input === "string" && input) {
      return [{ role: "user", content: input }];
    }
    return undefined;
  }
  if (messages?.some((message) => isSameSystemMessage(message, instructions))) {
    return messages;
  }
  const system = { role: "system", content: instructions };
  if (!messages) {
    if (typeof input === "string" && input) {
      return [system, { role: "user", content: input }];
    }
    return [system];
  }
  return [system, ...messages];
}

function generationTools(
  data: SpanData,
  response: Record<string, unknown> | undefined,
): ToolDefinition[] | undefined {
  const raw =
    response && response.tools != null
      ? response.tools
      : data["tools"] != null
        ? data["tools"]
        : undefined;
  return normalizeToolDefinitions(raw);
}

function invocationParameters(
  data: SpanData,
  response: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (
    data["model_config"] &&
    typeof data["model_config"] === "object" &&
    !Array.isArray(data["model_config"])
  ) {
    return data["model_config"] as Record<string, unknown>;
  }
  if (!response) return undefined;
  const settings: Record<string, unknown> = {};
  for (const key of RESPONSE_SETTING_KEYS) {
    const value = response[key];
    if (value != null) settings[key] = value;
  }
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function rawOutputItems(
  data: SpanData,
  response: Record<string, unknown> | undefined,
): unknown[] | undefined {
  if (data.type !== "generation" && data.type !== "response") return undefined;
  if (data.type === "generation" && Array.isArray(data["output"])) {
    return data["output"] as unknown[];
  }
  if (response && Array.isArray(response.output)) {
    return response.output as unknown[];
  }
  if (Array.isArray(data["output"])) return data["output"] as unknown[];
  return undefined;
}

function hasToolCalls(messages: CanonicalMessage[] | undefined): boolean {
  if (!messages) return false;
  return messages.some(
    (msg) =>
      msg.role === "assistant" &&
      Array.isArray(msg.tool_calls) &&
      msg.tool_calls.length > 0,
  );
}

function resolveFinishReason(
  data: SpanData,
  response: Record<string, unknown> | undefined,
  rawItems: unknown[] | undefined,
  canonicalOutput: CanonicalMessage[] | undefined,
): FinishReason | undefined {
  const direct = normalizeFinishReason(
    data["finish_reason"] ?? data["finishReason"],
  );
  if (direct) return direct;

  if (Array.isArray(rawItems)) {
    for (const item of rawItems) {
      const record = asResponseRecord(item);
      if (!record || !Array.isArray(record.choices)) continue;
      for (const choice of record.choices) {
        const choiceRecord = asResponseRecord(choice);
        const reason = normalizeFinishReason(
          choiceRecord?.finish_reason ?? choiceRecord?.finishReason,
        );
        if (reason) return reason;
      }
    }
  }

  if (response) {
    const incompleteDetails = asResponseRecord(response.incomplete_details);
    if (incompleteDetails?.reason) {
      return normalizeFinishReason(incompleteDetails.reason);
    }
    const status =
      typeof response.status === "string"
        ? response.status.toLowerCase()
        : undefined;
    if (status === "failed") return "error";
    if (status === "incomplete") return "length";
    if (status === "completed") {
      return hasToolCalls(canonicalOutput) ? "tool_calls" : "stop";
    }
  }

  return undefined;
}

function usageFor(
  data: SpanData,
  response: Record<string, unknown> | undefined,
): TokenUsage | undefined {
  const direct = normalizeTokenUsage(data["usage"]);
  if (direct) return direct;
  if (!response) return undefined;
  return normalizeTokenUsage(response.usage);
}

export type GenerationFields = {
  llmInputMessages?: CanonicalMessage[];
  invocationParameters?: Record<string, unknown>;
  tools?: ToolDefinition[];
  finishReason?: FinishReason;
};

export type GenerationSnapshot = {
  response: Record<string, unknown> | undefined;
  fields: GenerationFields;
  rawOutputItems?: unknown[];
  outputMessages?: CanonicalMessage[];
  usage?: TokenUsage;
};

/** One read of the response object for messages, tools, settings, and usage. */
export function generationSnapshot(
  data: SpanData,
  input: unknown,
  normalizerOptions?: NormalizeMessagesOptions,
): GenerationSnapshot {
  const response = responseRecord(data);
  const rawInput = rawInputMessages(input, response);
  const inputMessages = rawInput
    ? normalizeMessages(rawInput, normalizerOptions)
    : undefined;
  const parameters = invocationParameters(data, response);
  const tools = generationTools(data, response);
  const rawOutput = rawOutputItems(data, response);
  const outputNormalizerOptions: NormalizeMessagesOptions = {
    ...normalizerOptions,
    defaultRole: "assistant",
  };
  const canonicalOutput = rawOutput
    ? normalizeMessages(rawOutput, outputNormalizerOptions)
    : typeof response?.output_text === "string" && response.output_text
      ? normalizeMessages(
          [{ role: "assistant", content: response.output_text }],
          outputNormalizerOptions,
        )
      : undefined;
  const finishReason = resolveFinishReason(
    data,
    response,
    rawOutput,
    canonicalOutput,
  );
  return {
    response,
    fields: {
      ...(inputMessages && inputMessages.length > 0
        ? { llmInputMessages: inputMessages }
        : {}),
      ...(parameters !== undefined ? { invocationParameters: parameters } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
    },
    rawOutputItems: rawOutput,
    outputMessages:
      canonicalOutput && canonicalOutput.length > 0
        ? canonicalOutput
        : undefined,
    usage: usageFor(data, response),
  };
}

/**
 * Reply text from the normalized response. A value that is not a mapping
 * stays the span output, which is how non-object SDK payloads were recorded.
 */
export function replyFromResponse(
  data: SpanData,
  response: Record<string, unknown> | undefined,
  textFromList: (output: unknown) => unknown,
): unknown {
  if (!response) {
    const raw = data["response"] ?? data["_response"];
    if (raw == null) return textFromList(data["output"]);
    return raw;
  }
  if (typeof response.output_text === "string") return response.output_text;
  if (Array.isArray(response.output)) return textFromList(response.output);
  return response;
}
