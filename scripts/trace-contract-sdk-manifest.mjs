// Single source of truth for SDK API mappings, native span prop mappings,
// and SDK structural payload keys rendered into the v1 trace contract docs.

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const TS_PAYLOAD_PATH = join(
  REPO_ROOT,
  "packages",
  "ts",
  "tracing",
  "src",
  "payload.ts",
);

export const SDK_MAPPING_MANIFEST = [
  {
    area: "Schema version",
    ts: "Emitted automatically (`TRACE_CONTRACT_SCHEMA_VERSION`)",
    py: "Emitted automatically (`SCHEMA_VERSION = 1`)",
    go: "Emitted automatically (`lemma.SchemaVersion`)",
    wire: "`schema_version: 1`",
  },
  {
    area: "Client defaults",
    ts: "`new Lemma({ release, environment, tags, userAgent })`",
    py: "`Lemma(release=…, environment=…, tags=…)`",
    go: "`lemma.Config{ Release, Environment, UserAgent }`",
    wire: "`trace.release`, `trace.environment`, `trace.tags`, `User-Agent`",
  },
  {
    area: "Compression",
    ts: "`new Lemma({ gzip: true })`",
    py: "`Lemma(gzip=True)`",
    go: "`lemma.Config{ Gzip: true }`",
    wire: "`Content-Encoding: gzip`",
  },
  {
    area: "Payload shaping",
    ts: "`new Lemma({ deduplicateSpanInputs, beforeSend, maxPayloadBytes })`",
    py: "`Lemma(deduplicate_span_inputs=…, before_send=…, max_payload_bytes=…)`",
    go: "`lemma.Config{ DeduplicateSpanInputs, BeforeSend, MaxPayloadBytes }`",
    wire: "`DeduplicationSentinel`, redacted payload, `TruncationSentinel`",
  },
  {
    area: "Trace identity and I/O",
    ts: "`lemma.trace({ id, name, input, output, threadId, userId, environment, tags, metadata })`",
    py: "`lemma.trace(\"name\", fn, id=…, input=…, thread_id=…, user_id=…, environment=…, tags=…, metadata=…)`",
    go: "`lemma.TraceOptions{ ID, Name, Input, Output, ThreadID, UserID, Release, Environment, Tags, Metadata }`",
    wire: "`trace.*`",
  },
  {
    area: "Trace duration",
    ts: "Measured automatically, `durationMs`, or `trace.end({ durationMs, startedAt, endedAt })`",
    py: "Measured automatically or `duration_ms` / `started_at` / `ended_at`",
    go: "Measured by `StartTrace` / `End(lemma.TraceEnd{ EndedAt })`",
    wire: "`trace.duration_ms`, `started_at`, `ended_at`",
  },
  {
    area: "Span kinds",
    ts: "`startSpan`/`recordSpan`, `startGeneration`/`recordGeneration`, `startTool`/`recordTool`, `startRetrieval`/`recordRetrieval`, `startEmbedding`/`recordEmbedding`, `startReranker`/`recordReranker`, `startGuardrail`/`recordGuardrail`",
    py: "`start_span`/`record_span`, `start_generation`/`record_generation`, `start_tool`/`record_tool`, `start_retrieval`/`record_retrieval`, `start_embedding`/`record_embedding`, `start_reranker`/`record_reranker`, `start_guardrail`/`record_guardrail`",
    go: "`StartSpan`/`RecordSpan`, `StartGeneration`/`RecordGeneration`, `StartTool`/`RecordTool`, `StartRetrieval`/`RecordRetrieval`, `StartEmbedding`/`RecordEmbedding`, `StartReranker`/`RecordReranker`, `StartGuardrail`/`RecordGuardrail`",
    wire: "`spans[].type`",
  },
  {
    area: "Generation core",
    ts: "`model`, `provider`, `invocationParameters`, `tools`, `llmInputMessages`, `llmOutputMessages`",
    py: "`model`, `provider`, `invocation_parameters`, `tools`, `llm_input_messages`, `llm_output_messages`",
    go: "`Model`, `Provider`, `InvocationParameters`, `Tools`, `LLMInputMessages`, `LLMOutputMessages`",
    wire: "Top-level generation fields",
  },
  {
    area: "Generation signals",
    ts: "`usage` (camelCase), `finishReason`, `timeToFirstTokenMs`, `promptTemplate*`",
    py: "`usage={…}` or `*_tokens` kwargs, `finish_reason`, `time_to_first_token_ms`, `prompt_template*`",
    go: "`Usage` (`*lemma.Usage` with `lemma.Tokens`), `FinishReason`, `TimeToFirstTokenMs` (`lemma.Float64`), `PromptTemplate*`",
    wire: "`usage`, `finish_reason`, `time_to_first_token_ms`, `prompt_template*`",
  },
  {
    area: "Tool fields",
    ts: "`toolName`, `toolCallId`, `toolDescription`, `toolParameters`, `userFacingMessage`, `input`, `output`",
    py: "`tool_name`, `tool_call_id`, `tool_description`, `tool_parameters`, `user_facing_message`, `input`, `output`",
    go: "`ToolName`, `ToolCallID`, `ToolDescription`, `ToolParameters`, `UserFacingMessage`, `Input`, `Output`",
    wire: "`tool_name`, `tool_call_id`, `tool_description`, `tool_parameters`, `user_facing_message`, `input`, `output`",
  },
  {
    area: "Deferred tool result",
    ts: "`trace.recordToolResult({ name, toolCallId, output })`",
    py: "`trace.record_tool_result(name=…, tool_call_id=…, output=…)`",
    go: "`trace.RecordToolResult(lemma.ToolResult{ Name, ToolCallID, Output })`",
    wire: "`type: \"tool\"`, `deferred_result: true`, `tool_call_id`, `output` or `error`",
  },
  {
    area: "Retrieval, reranker, guardrail",
    ts: "`retrievalDocuments`, `rerankerInputDocuments`, `rerankerOutputDocuments`, `guardrailTriggered`",
    py: "`retrieval_documents`, `reranker_input_documents`, `reranker_output_documents`, `guardrail_triggered`",
    go: "`RetrievalDocuments`, `RerankerInputDocuments`, `RerankerOutputDocuments`, `GuardrailTriggered` (`lemma.Bool`)",
    wire: "`retrieval_documents`, `reranker_input_documents`, `reranker_output_documents`, `guardrail_triggered`",
  },
  {
    area: "Nesting and errors",
    ts: "Span-handle child methods or `parentId`; thrown error, `trace.fail(error)`, or `error` / `status`",
    py: "`parent_id` on `start_*` / `record_*`; raised exception, `trace.fail(error)`, or `error` / `status`",
    go: "`*lemma.Span` child methods, `context.Context` helpers, or `ParentID`; `trace.Fail(err)` or `Error` / `Status`",
    wire: "`parent_id`, `error`, `status`",
  },
];

/**
 * Kind-specific wire fields that no SDK exposes as a span property: a
 * dedicated method sets them. SDK_MAPPING_MANIFEST documents the method, so
 * NATIVE_PROPS_MANIFEST has no row for them.
 */
export const METHOD_SET_WIRE_FIELDS = {
  ToolSpanFields: ["deferred_result"],
};

export const NATIVE_PROPS_MANIFEST = [
  {
    tab: "Common",
    schemaDef: "Span",
    rows: [
      { ts: "`inputMimeType`", py: "`input_mime_type`", go: "`InputMimeType`", wire: "input_mime_type" },
      { ts: "`outputMimeType`", py: "`output_mime_type`", go: "`OutputMimeType`", wire: "output_mime_type" },
    ],
  },
  {
    tab: "Generation",
    schemaDef: "GenerationSpanFields",
    rows: [
      { ts: "`model`", py: "`model`", go: "`Model`", wire: "model" },
      { ts: "`provider`", py: "`provider`", go: "`Provider`", wire: "provider" },
      { ts: "`invocationParameters`", py: "`invocation_parameters`", go: "`InvocationParameters`", wire: "invocation_parameters" },
      { ts: "`tools`", py: "`tools`", go: "`Tools`", wire: "tools" },
      { ts: "`llmInputMessages`", py: "`llm_input_messages`", go: "`LLMInputMessages`", wire: "llm_input_messages" },
      { ts: "`llmOutputMessages`", py: "`llm_output_messages`", go: "`LLMOutputMessages`", wire: "llm_output_messages" },
      { ts: "`usage`", py: "`usage` / `*_tokens`", go: "`Usage`", wire: "usage" },
      { ts: "`finishReason`", py: "`finish_reason`", go: "`FinishReason`", wire: "finish_reason" },
      { ts: "`timeToFirstTokenMs`", py: "`time_to_first_token_ms`", go: "`TimeToFirstTokenMs`", wire: "time_to_first_token_ms" },
      { ts: "`promptTemplate`", py: "`prompt_template`", go: "`PromptTemplate`", wire: "prompt_template" },
      { ts: "`promptTemplateVariables`", py: "`prompt_template_variables`", go: "`PromptTemplateVariables`", wire: "prompt_template_variables" },
      { ts: "`promptTemplateVersion`", py: "`prompt_template_version`", go: "`PromptTemplateVersion`", wire: "prompt_template_version" },
    ],
  },
  {
    tab: "Tool",
    schemaDef: "ToolSpanFields",
    rows: [
      { ts: "`toolName`", py: "`tool_name`", go: "`ToolName`", wire: "tool_name" },
      { ts: "`toolCallId`", py: "`tool_call_id`", go: "`ToolCallID`", wire: "tool_call_id" },
      { ts: "`toolDescription`", py: "`tool_description`", go: "`ToolDescription`", wire: "tool_description" },
      { ts: "`toolParameters`", py: "`tool_parameters`", go: "`ToolParameters`", wire: "tool_parameters" },
      { ts: "`userFacingMessage`", py: "`user_facing_message`", go: "`UserFacingMessage`", wire: "user_facing_message" },
    ],
  },
  {
    tab: "Retrieval",
    schemaDef: "RetrievalSpanFields",
    rows: [
      { ts: "`retrievalDocuments`", py: "`retrieval_documents`", go: "`RetrievalDocuments`", wire: "retrieval_documents" },
    ],
  },
  {
    tab: "Embedding",
    schemaDef: "EmbeddingSpanFields",
    rows: [
      { ts: "`model`", py: "`model`", go: "`Model`", wire: "model" },
      { ts: "`provider`", py: "`provider`", go: "`Provider`", wire: "provider" },
      { ts: "`invocationParameters`", py: "`invocation_parameters`", go: "`InvocationParameters`", wire: "invocation_parameters" },
      { ts: "`usage`", py: "`usage` / `input_tokens`", go: "`Usage`", wire: "usage" },
    ],
  },
  {
    tab: "Reranker",
    schemaDef: "RerankerSpanFields",
    rows: [
      { ts: "`model`", py: "`model`", go: "`Model`", wire: "model" },
      { ts: "`provider`", py: "`provider`", go: "`Provider`", wire: "provider" },
      { ts: "`rerankerInputDocuments`", py: "`reranker_input_documents`", go: "`RerankerInputDocuments`", wire: "reranker_input_documents" },
      { ts: "`rerankerOutputDocuments`", py: "`reranker_output_documents`", go: "`RerankerOutputDocuments`", wire: "reranker_output_documents" },
    ],
  },
  {
    tab: "Guardrail",
    schemaDef: "GuardrailSpanFields",
    rows: [
      { ts: "`guardrailTriggered`", py: "`guardrail_triggered`", go: "`GuardrailTriggered`", wire: "guardrail_triggered" },
    ],
  },
];

export async function loadStructuralPayloadKeys(tsPayloadPath = TS_PAYLOAD_PATH) {
  const source = await readFile(tsPayloadPath, "utf8");
  const match =
    /export const STRUCTURAL_PAYLOAD_KEYS[^=]*=\s*new Set\(\[([\s\S]*?)\]\);/.exec(
      source,
    );
  if (!match) {
    throw new Error(
      `Could not parse STRUCTURAL_PAYLOAD_KEYS from ${tsPayloadPath}`,
    );
  }
  const keys = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (keys.length === 0) {
    throw new Error(`Empty STRUCTURAL_PAYLOAD_KEYS in ${tsPayloadPath}`);
  }
  return keys;
}

export function renderStructuralKeysList(structuralKeys) {
  return [
    "Payload capping never replaces these structural keys (`STRUCTURAL_PAYLOAD_KEYS` in `packages/ts/tracing/src/payload.ts`, mirrored in Python and Go):",
    "",
    ...structuralKeys.map((key) => `- \`${key}\``),
  ].join("\n");
}

function indentBlock(text, spaces = 4) {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line ? `${pad}${line}` : line))
    .join("\n");
}

export function renderSdkMappingTabs() {
  const languages = [
    { title: "TypeScript", key: "ts", header: "TypeScript SDK API (`@uselemma/tracing`)" },
    { title: "Python", key: "py", header: "Python SDK API (`uselemma-tracing`)" },
    { title: "Go", key: "go", header: "Go SDK API (`uselemma-tracing-go`)" },
  ];

  const tabs = languages.map(({ title, key, header }) => {
    const table = [
      `| Contract field | ${header} | Wire field |`,
      "| --- | --- | --- |",
      ...SDK_MAPPING_MANIFEST.map(
        (row) => `| ${row.area} | ${row[key]} | ${row.wire} |`,
      ),
    ].join("\n");
    return `  <Tab title="${title}">\n${indentBlock(table, 4)}\n  </Tab>`;
  });

  return ["<Tabs>", ...tabs, "</Tabs>"].join("\n");
}

export function renderNativePropsTabs(schema) {
  const tabs = NATIVE_PROPS_MANIFEST.map(({ tab, schemaDef, rows }) => {
    const defProps = schema.$defs?.[schemaDef]?.properties;
    if (!defProps) {
      throw new Error(`NATIVE_PROPS_MANIFEST references unknown $defs.${schemaDef}`);
    }
    for (const row of rows) {
      if (!(row.wire in defProps)) {
        throw new Error(
          `NATIVE_PROPS_MANIFEST wire field "${row.wire}" not found in $defs.${schemaDef}.properties`,
        );
      }
    }
    const table = [
      "| TypeScript | Python | Go | Wire field |",
      "| --- | --- | --- | --- |",
      ...rows.map(
        (row) => `| ${row.ts} | ${row.py} | ${row.go} | \`${row.wire}\` |`,
      ),
    ].join("\n");
    return `  <Tab title="${tab}">\n${indentBlock(table, 4)}\n  </Tab>`;
  });

  return ["<Tabs>", ...tabs, "</Tabs>"].join("\n");
}
