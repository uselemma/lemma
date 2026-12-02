#!/usr/bin/env node
// Canonical SDK Trace Contract (v1) validator and documentation generator.
//
// Usage:
//   node scripts/trace-contract.mjs docs   # regenerate schema-backed sections in docs/reference/trace-contract.mdx
//   node scripts/trace-contract.mjs check  # validate schema, golden fixtures, and docs freshness

import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

export const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const SCHEMA_PATH = join(
  REPO_ROOT,
  "contract",
  "trace-contract.v1.schema.json",
);
export const FIXTURES_DIR = join(REPO_ROOT, "contract", "fixtures");
export const TRACE_CONTRACT_DOC_PATH = join(
  REPO_ROOT,
  "docs",
  "reference",
  "trace-contract.mdx",
);

const MARKER_PREFIX = "{/* BEGIN GENERATED: ";
const MARKER_SUFFIX = " */}";

export async function loadSchema(schemaPath = SCHEMA_PATH) {
  return JSON.parse(await readFile(schemaPath, "utf8"));
}

export function createTraceContractValidator(schema) {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    validateSchema: true,
  });
  addFormats(ajv);

  const validateEnvelope = ajv.compile(schema);
  const validateTruncationSentinel = ajv.compile({
    $schema: schema.$schema,
    $defs: schema.$defs,
    $ref: "#/$defs/TruncationSentinel",
  });
  const validateDeduplicationSentinel = ajv.compile({
    $schema: schema.$schema,
    $defs: schema.$defs,
    $ref: "#/$defs/DeduplicationSentinel",
  });

  function formatErrors(errors) {
    return (errors ?? []).map((err) => {
      const path = err.instancePath || "/";
      const params =
        err.keyword === "additionalProperties" && err.params?.additionalProperty
          ? ` (${err.params.additionalProperty})`
          : err.keyword === "unevaluatedProperties" &&
              err.params?.unevaluatedProperty
            ? ` (${err.params.unevaluatedProperty})`
            : "";
      return `${path}: ${err.message}${params}`;
    });
  }

  function validateSentinels(node, path, errors) {
    if (Array.isArray(node)) {
      node.forEach((item, index) =>
        validateSentinels(item, `${path}/${index}`, errors),
      );
      return;
    }
    if (!node || typeof node !== "object") return;

    if ("__lemma_truncated__" in node) {
      if (!validateTruncationSentinel(node)) {
        for (const msg of formatErrors(validateTruncationSentinel.errors)) {
          errors.push(`${path}${msg === "/" ? "" : ` (${msg})`}`);
        }
      }
      return;
    }
    if ("__lemma_deduplicated__" in node) {
      if (!validateDeduplicationSentinel(node)) {
        for (const msg of formatErrors(validateDeduplicationSentinel.errors)) {
          errors.push(`${path}${msg === "/" ? "" : ` (${msg})`}`);
        }
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      validateSentinels(value, `${path}/${key}`, errors);
    }
  }

  return {
    validate(payload) {
      const valid = validateEnvelope(payload);
      const errors = valid ? [] : formatErrors(validateEnvelope.errors);
      if (valid) {
        validateSentinels(payload, "", errors);
      }
      return {
        valid: errors.length === 0,
        errors,
      };
    },
  };
}

/**
 * Cross-field contract invariants that JSON Schema cannot check on a single
 * node in isolation (unique span IDs, parent references, error/output rules).
 */
export function checkCrossFieldInvariants(payload) {
  const errors = [];
  const trace = payload?.trace;
  if (!trace || typeof trace !== "object") return errors;

  if (
    (trace.status === "ERROR" || typeof trace.error === "string") &&
    trace.output !== undefined
  ) {
    errors.push(
      "/trace/output: output must be omitted when trace status is ERROR or error is set",
    );
  }

  const spans = Array.isArray(trace.spans) ? trace.spans : [];
  const seenIds = new Set();

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span || typeof span !== "object") continue;

    if (typeof span.id === "string") {
      if (seenIds.has(span.id)) {
        errors.push(`/trace/spans/${i}/id: duplicate span id "${span.id}"`);
      }
      seenIds.add(span.id);
    }

    if (
      (span.status === "ERROR" || typeof span.error === "string") &&
      span.output !== undefined
    ) {
      errors.push(
        `/trace/spans/${i}/output: output must be omitted when span status is ERROR or error is set`,
      );
    }

    if (span.type === "generation" && span.finish_reason === "error") {
      if (span.status !== "ERROR" || !span.error) {
        errors.push(
          `/trace/spans/${i}: finish_reason "error" requires status "ERROR" and a non-empty error message`,
        );
      }
    }
  }

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span || typeof span !== "object") continue;
    if (typeof span.parent_id === "string" && !seenIds.has(span.parent_id)) {
      errors.push(
        `/trace/spans/${i}/parent_id: parent_id "${span.parent_id}" does not match any span id in trace.spans`,
      );
    }
    if (typeof span.id === "string" && span.parent_id === span.id) {
      errors.push(
        `/trace/spans/${i}/parent_id: span "${span.id}" cannot be its own parent`,
      );
    }
  }

  return errors;
}

export async function loadFixtures(fixturesDir = FIXTURES_DIR) {
  const entries = (await readdir(fixturesDir))
    .filter((name) => name.endsWith(".json"))
    .sort();
  return Promise.all(
    entries.map(async (name) => {
      const filePath = join(fixturesDir, name);
      const data = JSON.parse(await readFile(filePath, "utf8"));
      return { name, filePath, data };
    }),
  );
}

function resolveRef(schema, node) {
  if (!node || typeof node !== "object" || !node.$ref) return node;
  const parts = node.$ref.replace(/^#\//, "").split("/");
  let target = schema;
  for (const part of parts) {
    target = target?.[part];
  }
  if (!target) {
    throw new Error(`Unresolved $ref: ${node.$ref}`);
  }
  return { ...target, ...node, $ref: undefined };
}

function formatType(schema, rawProp) {
  const prop = resolveRef(schema, rawProp);
  if ("const" in prop) return `\`${JSON.stringify(prop.const)}\``;
  if (Array.isArray(prop.enum)) {
    return prop.enum.map((value) => `\`${JSON.stringify(value)}\``).join(" \\| ");
  }
  if (Array.isArray(prop.oneOf)) {
    const parts = prop.oneOf.map((branch) => formatType(schema, branch));
    return parts.join(" \\| ");
  }
  if (rawProp?.$ref === "#/$defs/JsonValue") return "`JsonValue`";
  if (rawProp?.$ref === "#/$defs/JsonObject") return "`Record<string, JsonValue>`";
  if (rawProp?.$ref === "#/$defs/Rfc3339Timestamp") return "`string` (RFC 3339)";
  if (rawProp?.$ref === "#/$defs/TokenUsage") return "`TokenUsage`";
  if (rawProp?.$ref === "#/$defs/SpanAttributes") return "`SpanAttributes`";
  if (rawProp?.$ref === "#/$defs/Trace") return "`Trace`";
  if (rawProp?.$ref === "#/$defs/MessageContent") {
    return "`string` \\| `ContentBlock[]`";
  }
  if (prop.type === "array" && prop.items) {
    const itemRef = prop.items.$ref;
    if (itemRef) {
      const defName = itemRef.split("/").at(-1);
      if (defName === "SingleLineTrimmedString" || defName === "NonBlankString") {
        return "`string[]`";
      }
      return `\`${defName}[]\``;
    }
    return `\`${prop.items.type ?? "unknown"}[]\``;
  }
  if (prop.format === "uuid") return "`string` (UUID)";
  if (prop.format === "uri") return "`string` (URI)";
  if (prop.format === "date-time") return "`string` (RFC 3339)";
  if (Array.isArray(prop.type)) {
    return prop.type.map((t) => `\`${t}\``).join(" \\| ");
  }
  if (prop.type) return `\`${prop.type}\``;
  return "`unknown`";
}

function escapeCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ")
    .trim();
}

function renderPropertiesTable(schema, objectSchema, { requiredLabel = true } = {}) {
  const required = new Set(objectSchema.required ?? []);
  const header = requiredLabel
    ? "| Field | Type | Required | Description |\n| --- | --- | --- | --- |"
    : "| Field | Type | Description |\n| --- | --- | --- |";

  const rows = Object.entries(objectSchema.properties ?? {}).map(
    ([name, prop]) => {
      const type = formatType(schema, prop);
      const description = escapeCell(prop.description ?? "");
      if (requiredLabel) {
        const req = required.has(name) ? "Yes" : "No";
        return `| \`${name}\` | ${type} | ${req} | ${description} |`;
      }
      return `| \`${name}\` | ${type} | ${description} |`;
    },
  );
  return [header, ...rows].join("\n");
}

function renderSpanKindsTable(schema) {
  const kindDefs = [
    ["generation", "Single LLM call", "GenerationSpanFields"],
    ["tool", "Single tool invocation", "ToolSpanFields"],
    ["retrieval", "Vector, BM25, or document lookup", "RetrievalSpanFields"],
    ["embedding", "Embedding model call", "EmbeddingSpanFields"],
    ["reranker", "Document reranking step", "RerankerSpanFields"],
    ["guardrail", "Input or output safety or policy check", "GuardrailSpanFields"],
    ["span", "Generic workflow, chain, or sub-agent step", null],
  ];

  const schemaEnum = schema.$defs.SpanType.enum;
  const listed = kindDefs.map(([kind]) => kind);
  if (
    schemaEnum.length !== listed.length ||
    schemaEnum.some((kind, i) => kind !== listed[i])
  ) {
    throw new Error(
      `SpanType enum in schema (${schemaEnum.join(", ")}) drifted from doc generator`,
    );
  }

  const lines = [
    "| `type` | Use for | Type-specific wire fields |",
    "| --- | --- | --- |",
  ];
  for (const [kind, useFor, defName] of kindDefs) {
    const keys = defName
      ? Object.keys(schema.$defs[defName].properties)
          .map((key) => `\`${key}\``)
          .join(", ")
      : "Common span fields only";
    lines.push(`| \`"${kind}"\` | ${useFor} | ${keys} |`);
  }
  return lines.join("\n");
}

function renderKindFieldSections(schema) {
  const sections = [
    ["Generation fields (`type: \"generation\"`)", schema.$defs.GenerationSpanFields],
    ["Tool fields (`type: \"tool\"`)", schema.$defs.ToolSpanFields],
    ["Retrieval fields (`type: \"retrieval\"`)", schema.$defs.RetrievalSpanFields],
    ["Embedding fields (`type: \"embedding\"`)", schema.$defs.EmbeddingSpanFields],
    ["Reranker fields (`type: \"reranker\"`)", schema.$defs.RerankerSpanFields],
    ["Guardrail fields (`type: \"guardrail\"`)", schema.$defs.GuardrailSpanFields],
    ["Document object (`Document`)", schema.$defs.Document],
  ];

  return sections
    .map(([heading, def]) => {
      const hasRequired = Array.isArray(def.required) && def.required.length > 0;
      return `#### ${heading}\n\n${renderPropertiesTable(schema, def, {
        requiredLabel: hasRequired,
      })}`;
    })
    .join("\n\n");
}

function renderMessageSections(schema) {
  const msg = schema.$defs.CanonicalMessage;
  const assistantBranch = msg.allOf.find(
    (entry) => entry.if?.properties?.role?.const === "assistant",
  ).then;
  const toolBranch = msg.allOf.find(
    (entry) => entry.if?.properties?.role?.const === "tool",
  ).then;
  const inputBranch = msg.allOf.find((entry) =>
    Array.isArray(entry.if?.properties?.role?.enum),
  ).then;

  const roleTable = [
    "| Role | Required fields | Optional fields |",
    "| --- | --- | --- |",
    `| \`"system"\`, \`"developer"\`, \`"user"\` | ${["role", ...inputBranch.required].map((k) => `\`${k}\``).join(", ")} | None |`,
    `| \`"assistant"\` | \`role\`, plus \`content\` or \`tool_calls\` | ${Object.keys(assistantBranch.properties).map((k) => `\`${k}\``).join(", ")} |`,
    `| \`"tool"\` | ${["role", ...toolBranch.required].map((k) => `\`${k}\``).join(", ")} | None |`,
  ].join("\n");

  const toolMsgTable = renderPropertiesTable(schema, {
    required: ["role", ...toolBranch.required],
    properties: {
      role: {
        const: "tool",
        description: "Must be `\"tool\"` (strictly 1 message per tool result).",
      },
      ...toolBranch.properties,
    },
  });

  const toolCallTable = renderPropertiesTable(schema, schema.$defs.ToolCall);
  const toolDefTable = renderPropertiesTable(schema, schema.$defs.ToolDefinition);

  const blockBranches = schema.$defs.ContentBlock.allOf;
  const textBranch = blockBranches.find((entry) =>
    entry.if?.properties?.type?.enum?.includes("text"),
  ).then;
  const imageBranch = blockBranches.find(
    (entry) => entry.if?.properties?.type?.const === "image",
  ).then;
  const fileBranch = blockBranches.find((entry) =>
    entry.if?.properties?.type?.enum?.includes("file"),
  ).then;

  const contentBlockTable = [
    "| Block `type` | Fields | Notes |",
    "| --- | --- | --- |",
    `| \`"text"\`, \`"reasoning"\` | \`text\` (\`string\`, required) | ${escapeCell(textBranch.properties.text.description)} |`,
    `| \`"image"\` | ${Object.entries(imageBranch.properties)
      .map(([k, v]) => `\`${k}\` (${formatType(schema, v)})`)
      .join(", ")} | Metadata only: inline \`data:\` URIs and raw base64 payloads are disallowed |`,
    `| \`"file"\`, \`"audio"\` | ${Object.entries(fileBranch.properties)
      .map(([k, v]) => `\`${k}\` (${formatType(schema, v)})`)
      .join(", ")} | Metadata only: omit inline binary bytes |`,
  ].join("\n");

  return [
    "#### Message roles (`CanonicalMessage`)",
    "",
    roleTable,
    "",
    "#### Replayed tool result (`role: \"tool\"`)",
    "",
    toolMsgTable,
    "",
    "#### Assistant tool call (`ToolCall`)",
    "",
    toolCallTable,
    "",
    "#### Tool definition (`ToolDefinition`)",
    "",
    toolDefTable,
    "",
    "#### Structured content blocks (`ContentBlock`)",
    "",
    contentBlockTable,
  ].join("\n");
}

function renderSentinelSections(schema) {
  return [
    "#### Payload truncation sentinel (`TruncationSentinel`)",
    "",
    renderPropertiesTable(schema, schema.$defs.TruncationSentinel),
    "",
    "#### Input deduplication sentinel (`DeduplicationSentinel`)",
    "",
    renderPropertiesTable(schema, schema.$defs.DeduplicationSentinel),
  ].join("\n");
}

function renderFixtureExamples(fixturesByName) {
  const multiTurn = fixturesByName.get("multi-turn-tool-calls.json");
  const allKinds = fixturesByName.get("all-span-kinds.json");
  if (!multiTurn || !allKinds) {
    throw new Error(
      "Expected multi-turn-tool-calls.json and all-span-kinds.json fixtures",
    );
  }

  const gen2 = multiTurn.trace.spans.find((s) => s.id === "gen-2");
  const failedTool = multiTurn.trace.spans.find((s) => s.id === "tool-order-1");
  const retrieval = allKinds.trace.spans.find((s) => s.type === "retrieval");
  const guardrail = allKinds.trace.spans.find((s) => s.type === "guardrail");

  const blocks = [
    "### Canonical generation span with replayed tool results",
    "",
    "This example from `contract/fixtures/multi-turn-tool-calls.json` shows a `generation` span with `provider`, 1-to-1 `role: \"tool\"` messages carrying `is_error`, structured `reasoning` + `text` output blocks, explicit zero vs omitted `usage`, `finish_reason`, and `time_to_first_token_ms`.",
    "",
    "```json",
    JSON.stringify(gen2, null, 2),
    "```",
    "",
    "### Canonical executed tool span on failure",
    "",
    "This example from `contract/fixtures/multi-turn-tool-calls.json` shows a failed `tool` span linked by `tool_call_id` with `status: \"ERROR\"`, `error`, and `output` omitted.",
    "",
    "```json",
    JSON.stringify(failedTool, null, 2),
    "```",
    "",
    "### Canonical retrieval and guardrail spans",
    "",
    "These examples from `contract/fixtures/all-span-kinds.json` show first-class `retrieval` and `guardrail` span kinds.",
    "",
    "```json",
    JSON.stringify([guardrail, retrieval], null, 2),
    "```",
  ];
  return blocks.join("\n");
}

export function renderContractDocSections(schema, fixtures) {
  const fixturesByName = new Map(
    fixtures.map((fixture) => [fixture.name, fixture.data]),
  );

  return {
    "v1-envelope-fields": renderPropertiesTable(schema, schema),
    "v1-trace-fields": renderPropertiesTable(schema, schema.$defs.Trace),
    "v1-span-kinds": renderSpanKindsTable(schema),
    "v1-span-common-fields": renderPropertiesTable(schema, schema.$defs.Span),
    "v1-span-kind-fields": renderKindFieldSections(schema),
    "v1-message-fields": renderMessageSections(schema),
    "v1-usage-fields": renderPropertiesTable(schema, schema.$defs.TokenUsage, {
      requiredLabel: false,
    }),
    "v1-sentinel-fields": renderSentinelSections(schema),
    "v1-fixture-examples": renderFixtureExamples(fixturesByName),
  };
}

export function applyGeneratedSections(docText, sections) {
  let updated = docText;
  const missingMarkers = [];

  for (const [name, content] of Object.entries(sections)) {
    const startMarker = `${MARKER_PREFIX}${name}${MARKER_SUFFIX}`;
    const endMarker = `{/* END GENERATED: ${name} */}`;
    const startIdx = updated.indexOf(startMarker);
    const endIdx = updated.indexOf(endMarker);

    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      missingMarkers.push(name);
      continue;
    }

    const before = updated.slice(0, startIdx + startMarker.length);
    const after = updated.slice(endIdx);
    updated = `${before}\n\n${content}\n\n${after}`;
  }

  if (missingMarkers.length > 0) {
    throw new Error(
      `Missing or malformed generated section markers in docs/reference/trace-contract.mdx: ${missingMarkers.join(", ")}`,
    );
  }

  return updated;
}

export async function runDocs({
  schemaPath = SCHEMA_PATH,
  fixturesDir = FIXTURES_DIR,
  docPath = TRACE_CONTRACT_DOC_PATH,
  log = console.log,
} = {}) {
  const schema = await loadSchema(schemaPath);
  const fixtures = await loadFixtures(fixturesDir);
  const sections = renderContractDocSections(schema, fixtures);
  const current = await readFile(docPath, "utf8");
  const next = applyGeneratedSections(current, sections);

  if (next !== current) {
    await writeFile(docPath, next, "utf8");
    log(`Updated generated v1 contract reference sections in ${basename(docPath)}.`);
  } else {
    log(`${basename(docPath)} is already up to date.`);
  }
  return 0;
}

export async function runCheck({
  schemaPath = SCHEMA_PATH,
  fixturesDir = FIXTURES_DIR,
  docPath = TRACE_CONTRACT_DOC_PATH,
  log = console.log,
} = {}) {
  const schema = await loadSchema(schemaPath);
  const validator = createTraceContractValidator(schema);
  const fixtures = await loadFixtures(fixturesDir);

  if (fixtures.length === 0) {
    log("No golden fixtures found in contract/fixtures/.");
    return 1;
  }

  let failed = false;
  for (const fixture of fixtures) {
    const schemaResult = validator.validate(fixture.data);
    const invariantErrors = checkCrossFieldInvariants(fixture.data);
    const allErrors = [...schemaResult.errors, ...invariantErrors];
    if (allErrors.length > 0) {
      failed = true;
      log(`Fixture failed validation: contract/fixtures/${fixture.name}`);
      for (const error of allErrors) {
        log(`  - ${error}`);
      }
    }
  }

  const sections = renderContractDocSections(schema, fixtures);
  const current = await readFile(docPath, "utf8");
  const expected = applyGeneratedSections(current, sections);
  if (current !== expected) {
    failed = true;
    log(
      "docs/reference/trace-contract.mdx is out of date with contract/trace-contract.v1.schema.json. Run `pnpm contract:docs` to update it.",
    );
  }

  if (failed) return 1;
  log(
    `Validated ${fixtures.length} golden fixture(s) against contract/trace-contract.v1.schema.json and verified docs/reference/trace-contract.mdx is up to date.`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === "docs") {
    process.exitCode = await runDocs();
  } else if (mode === "check") {
    process.exitCode = await runCheck();
  } else {
    console.error("Usage: node scripts/trace-contract.mjs <docs|check>");
    process.exitCode = 2;
  }
}
