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

const FORMAT_LABELS = {
  uuid: "UUID",
  uri: "URI",
  "date-time": "RFC 3339",
};

const SPAN_KIND_USE_FOR = {
  generation: "Single LLM call",
  tool: "Single tool invocation",
  retrieval: "Vector, BM25, or document lookup",
  embedding: "Embedding model call",
  reranker: "Document reranking step",
  guardrail: "Input or output safety or policy check",
  span: "Generic workflow, chain, or sub-agent step",
};

function defNameFromRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) return null;
  return ref.slice("#/$defs/".length);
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
  const { $ref: _ignored, ...rest } = node;
  return { ...target, ...rest };
}

export function formatType(schema, rawProp) {
  if (!rawProp || typeof rawProp !== "object") {
    throw new Error(`Cannot format non-object schema node: ${JSON.stringify(rawProp)}`);
  }

  const refName = defNameFromRef(rawProp.$ref);
  const prop = resolveRef(schema, rawProp);

  if ("const" in prop) return `\`${JSON.stringify(prop.const)}\``;
  if (Array.isArray(prop.enum)) {
    return prop.enum.map((value) => `\`${JSON.stringify(value)}\``).join(" \\| ");
  }
  if (Array.isArray(prop.oneOf)) {
    return prop.oneOf.map((branch) => formatType(schema, branch)).join(" \\| ");
  }

  if (refName) {
    if (prop.type === "object" && prop.properties) {
      return `\`${prop.title ?? refName}\``;
    }
    if (prop.type === "object" && prop.additionalProperties) {
      return `\`Record<string, ${formatType(schema, prop.additionalProperties).replace(/^`|`$/g, "")}>\``;
    }
    if (!prop.type && !prop.properties) {
      return `\`${prop.title ?? refName}\``;
    }
  }

  if (prop.type === "array" && prop.items) {
    const itemType = formatType(schema, prop.items);
    const bare = /^`([^`]+)`$/.exec(itemType);
    return bare ? `\`${bare[1]}[]\`` : `(${itemType})[]`;
  }

  if (prop.type === "string" && prop.format && FORMAT_LABELS[prop.format]) {
    return `\`string\` (${FORMAT_LABELS[prop.format]})`;
  }

  if (prop.type === "object" && prop.additionalProperties && !prop.properties) {
    const valueType = formatType(schema, prop.additionalProperties).replace(/^`|`$/g, "");
    return `\`Record<string, ${valueType}>\``;
  }

  if (Array.isArray(prop.type)) {
    return prop.type.map((t) => `\`${t}\``).join(" \\| ");
  }
  if (prop.type) return `\`${prop.type}\``;

  throw new Error(
    `Cannot format schema type for node ${refName ?? JSON.stringify(rawProp)}`,
  );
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

/**
 * Extracts and validates `if`/`then` discriminator branches from a `$defs` entry.
 * Throws if any arm lacks a discriminator condition or resolved `then` schema,
 * or if the union of branches drifts from the expected enum values.
 */
function extractAllOfBranches(schema, defName, discriminatorKey, expectedValues) {
  const def = schema.$defs?.[defName];
  if (!def || !Array.isArray(def.allOf)) {
    throw new Error(`Expected $defs.${defName}.allOf array in schema`);
  }

  const branches = [];
  const covered = new Set();

  for (let i = 0; i < def.allOf.length; i += 1) {
    const arm = def.allOf[i];
    const cond = arm?.if?.properties?.[discriminatorKey];
    const values =
      cond && "const" in cond
        ? [cond.const]
        : Array.isArray(cond?.enum)
          ? cond.enum
          : null;
    if (!values || values.length === 0) {
      throw new Error(
        `$defs.${defName}.allOf[${i}] is missing an if.properties.${discriminatorKey} const/enum discriminator`,
      );
    }
    if (!arm?.then) {
      throw new Error(
        `$defs.${defName}.allOf[${i}] (${values.join(", ")}) is missing a then branch`,
      );
    }
    const thenSchema = resolveRef(schema, arm.then);
    const thenDefName = defNameFromRef(arm.then.$ref);
    for (const value of values) {
      if (covered.has(value)) {
        throw new Error(
          `Duplicate discriminator value "${value}" in $defs.${defName}.allOf`,
        );
      }
      covered.add(value);
    }
    branches.push({ values, thenSchema, thenDefName });
  }

  if (expectedValues) {
    const expectedSet = new Set(expectedValues);
    const missing = expectedValues.filter((v) => !covered.has(v));
    const extra = [...covered].filter((v) => !expectedSet.has(v));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `$defs.${defName}.allOf drifted from ${discriminatorKey} enum (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
      );
    }
  }

  return branches;
}

function requireBranchFor(branches, defName, value) {
  const found = branches.find((branch) => branch.values.includes(value));
  if (!found) {
    throw new Error(
      `Missing allOf branch for "${value}" in $defs.${defName}`,
    );
  }
  return found;
}

function deriveSpanKinds(schema) {
  const enumKinds = schema.$defs?.SpanType?.enum;
  if (!Array.isArray(enumKinds) || enumKinds.length === 0) {
    throw new Error("Expected non-empty $defs.SpanType.enum in schema");
  }

  const typedKinds = enumKinds.filter((kind) => kind !== "span");
  const branches = extractAllOfBranches(schema, "Span", "type", typedKinds);
  const fieldsByKind = new Map();
  for (const branch of branches) {
    for (const kind of branch.values) {
      fieldsByKind.set(kind, branch.thenSchema);
    }
  }

  const blurbKeys = Object.keys(SPAN_KIND_USE_FOR);
  const missingBlurbs = enumKinds.filter((k) => !(k in SPAN_KIND_USE_FOR));
  const extraBlurbs = blurbKeys.filter((k) => !enumKinds.includes(k));
  if (missingBlurbs.length > 0 || extraBlurbs.length > 0) {
    throw new Error(
      `SPAN_KIND_USE_FOR drifted from $defs.SpanType.enum (missing: ${missingBlurbs.join(", ") || "none"}; extra: ${extraBlurbs.join(", ") || "none"})`,
    );
  }

  return enumKinds.map((kind) => ({
    kind,
    useFor: SPAN_KIND_USE_FOR[kind],
    fieldsSchema: fieldsByKind.get(kind) ?? null,
  }));
}

function renderSpanKindsTable(spanKinds) {
  const lines = [
    "| `type` | Use for | Type-specific wire fields |",
    "| --- | --- | --- |",
  ];
  for (const { kind, useFor, fieldsSchema } of spanKinds) {
    const keys = fieldsSchema
      ? Object.keys(fieldsSchema.properties ?? {})
          .map((key) => `\`${key}\``)
          .join(", ")
      : "Common span fields only";
    lines.push(`| \`"${kind}"\` | ${useFor} | ${keys} |`);
  }
  return lines.join("\n");
}

function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function renderKindFieldSections(schema, spanKinds) {
  const sections = spanKinds
    .filter((entry) => entry.fieldsSchema !== null)
    .map((entry) => [
      `${capitalize(entry.kind)} fields (\`type: "${entry.kind}"\`)`,
      entry.fieldsSchema,
    ]);
  sections.push(["Document object (`Document`)", schema.$defs.Document]);

  return sections
    .map(([heading, def]) => {
      const hasRequired = Array.isArray(def.required) && def.required.length > 0;
      return `#### ${heading}\n\n${renderPropertiesTable(schema, def, {
        requiredLabel: hasRequired,
      })}`;
    })
    .join("\n\n");
}

const CONTENT_BLOCK_NOTES = {
  TextContentBlockFields: "UTF-8 text or model reasoning content.",
  ImageContentBlockFields:
    "Metadata only: inline `data:` URIs and raw base64 payloads are disallowed",
  MediaContentBlockFields: "Metadata only: omit inline binary bytes",
};

function renderMessageSections(schema) {
  const roles = schema.$defs.CanonicalMessage.properties.role.enum;
  const msgBranches = extractAllOfBranches(
    schema,
    "CanonicalMessage",
    "role",
    roles,
  );
  const toolBranch = requireBranchFor(msgBranches, "CanonicalMessage", "tool");

  const roleRows = msgBranches.map((branch) => {
    const roleLabel = branch.values.map((r) => `\`"${r}"\``).join(", ");
    const propKeys = Object.keys(branch.thenSchema.properties ?? {});
    const reqKeys = branch.thenSchema.required ?? [];
    const reqSet = new Set(reqKeys);
    const requiredLabel =
      reqKeys.length === 0 && branch.thenSchema.minProperties >= 2 && propKeys.length > 0
        ? `\`role\`, plus ${propKeys.map((k) => `\`${k}\``).join(" or ")}`
        : ["role", ...reqKeys].map((k) => `\`${k}\``).join(", ");
    const optionalKeys = propKeys.filter((k) => !reqSet.has(k));
    const optionalLabel =
      optionalKeys.length > 0
        ? optionalKeys.map((k) => `\`${k}\``).join(", ")
        : "None";
    return `| ${roleLabel} | ${requiredLabel} | ${optionalLabel} |`;
  });

  const roleTable = [
    "| Role | Required fields | Optional fields |",
    "| --- | --- | --- |",
    ...roleRows,
  ].join("\n");

  const toolMsgTable = renderPropertiesTable(schema, {
    required: ["role", ...(toolBranch.thenSchema.required ?? [])],
    properties: {
      role: {
        const: "tool",
        description: "Must be `\"tool\"` (strictly 1 message per tool result).",
      },
      ...toolBranch.thenSchema.properties,
    },
  });

  const toolCallTable = renderPropertiesTable(schema, schema.$defs.ToolCall);
  const toolDefTable = renderPropertiesTable(schema, schema.$defs.ToolDefinition);

  const blockTypes = schema.$defs.ContentBlock.properties.type.enum;
  const blockBranches = extractAllOfBranches(
    schema,
    "ContentBlock",
    "type",
    blockTypes,
  );

  const blockRows = blockBranches.map((branch) => {
    const typeLabel = branch.values.map((t) => `\`"${t}"\``).join(", ");
    const reqSet = new Set(branch.thenSchema.required ?? []);
    const fieldsLabel = Object.entries(branch.thenSchema.properties ?? {})
      .map(
        ([k, v]) =>
          `\`${k}\` (${formatType(schema, v)}${reqSet.has(k) ? ", required" : ""})`,
      )
      .join(", ");
    const note =
      (branch.thenDefName && CONTENT_BLOCK_NOTES[branch.thenDefName]) ??
      escapeCell(branch.thenSchema.description ?? "");
    return `| ${typeLabel} | ${fieldsLabel} | ${note} |`;
  });

  const contentBlockTable = [
    "| Block `type` | Fields | Notes |",
    "| --- | --- | --- |",
    ...blockRows,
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

function requireFixtureSpan(fixture, fixtureName, predicate, label) {
  const span = (fixture?.trace?.spans ?? []).find(predicate);
  if (!span) {
    throw new Error(
      `Missing required example span (${label}) in contract/fixtures/${fixtureName}`,
    );
  }
  return span;
}

function renderEnvelopeExample(fixturesByName) {
  const allKinds = fixturesByName.get("all-span-kinds.json");
  if (!allKinds) {
    throw new Error("Expected all-span-kinds.json fixture");
  }

  const generation = requireFixtureSpan(
    allKinds,
    "all-span-kinds.json",
    (s) => s.id === "gen-answer",
    'id === "gen-answer"',
  );
  const tool = requireFixtureSpan(
    allKinds,
    "all-span-kinds.json",
    (s) => s.id === "tool-notify",
    'id === "tool-notify"',
  );

  const envelope = {
    schema_version: allKinds.schema_version,
    project_id: allKinds.project_id,
    trace: {
      ...allKinds.trace,
      spans: [generation, tool],
    },
  };

  return [
    "This canonical `v1` envelope, extracted from `contract/fixtures/all-span-kinds.json`, shows `schema_version: 1`, `environment`, `tags`, top-level `generation` and `tool` wire fields, and provenance-only `attributes`.",
    "",
    "```json",
    JSON.stringify(envelope, null, 2),
    "```",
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

  const gen2 = requireFixtureSpan(
    multiTurn,
    "multi-turn-tool-calls.json",
    (s) => s.id === "gen-2",
    'id === "gen-2"',
  );
  const failedTool = requireFixtureSpan(
    multiTurn,
    "multi-turn-tool-calls.json",
    (s) => s.id === "tool-order-1",
    'id === "tool-order-1"',
  );
  const retrieval = requireFixtureSpan(
    allKinds,
    "all-span-kinds.json",
    (s) => s.type === "retrieval",
    'type === "retrieval"',
  );
  const guardrail = requireFixtureSpan(
    allKinds,
    "all-span-kinds.json",
    (s) => s.type === "guardrail",
    'type === "guardrail"',
  );

  const blocks = [
    "### Canonical generation span with replayed tool results",
    "",
    "This example from `contract/fixtures/multi-turn-tool-calls.json` shows a `generation` span with `provider`, 1-to-1 `role: \"tool\"` messages carrying `is_error`, structured `reasoning` and `text` output blocks, explicit zero and omitted `usage`, `finish_reason`, and `time_to_first_token_ms`.",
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
  const spanKinds = deriveSpanKinds(schema);

  return {
    "v1-envelope-example": renderEnvelopeExample(fixturesByName),
    "v1-envelope-fields": renderPropertiesTable(schema, schema),
    "v1-trace-fields": renderPropertiesTable(schema, schema.$defs.Trace),
    "v1-span-kinds": renderSpanKindsTable(spanKinds),
    "v1-span-common-fields": renderPropertiesTable(schema, schema.$defs.Span),
    "v1-span-kind-fields": renderKindFieldSections(schema, spanKinds),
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
