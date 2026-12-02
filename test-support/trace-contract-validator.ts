import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

type ValidationResult = {
  valid: boolean;
  errors: string[];
};

type AjvError = {
  instancePath?: string;
  message?: string;
  keyword?: string;
  params?: {
    additionalProperty?: string;
    unevaluatedProperty?: string;
  };
};

type ValidateFn = {
  (data: unknown): boolean;
  errors?: AjvError[] | null;
};

type AjvInstance = {
  compile(schema: Record<string, unknown>): ValidateFn;
};

type AjvCtor = new (opts: {
  allErrors: boolean;
  strict: boolean;
  validateSchema: boolean;
}) => AjvInstance;

function findRepoRoot(startDir = process.cwd()): string {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, "contract", "trace-contract.v1.schema.json"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(
        `Could not locate contract/trace-contract.v1.schema.json walking up from ${startDir}`,
      );
    }
    current = parent;
  }
}

function formatErrors(errors: AjvError[] | null | undefined): string[] {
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

function checkCrossFieldInvariants(payload: unknown): string[] {
  const errors: string[] = [];
  const root = payload as { trace?: Record<string, unknown> } | null | undefined;
  const trace = root?.trace;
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
  const seenIds = new Set<string>();

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i] as Record<string, unknown> | null | undefined;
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
    const span = spans[i] as Record<string, unknown> | null | undefined;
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

let cachedValidator: { validate(payload: unknown): ValidationResult } | undefined;

function getValidator(): { validate(payload: unknown): ValidationResult } {
  if (cachedValidator) return cachedValidator;

  const repoRoot = findRepoRoot();
  const schemaPath = join(repoRoot, "contract", "trace-contract.v1.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<
    string,
    unknown
  >;

  const rootRequire = createRequire(join(repoRoot, "package.json"));
  const ajvModule = rootRequire("ajv/dist/2020") as
    | AjvCtor
    | { default: AjvCtor };
  const Ajv2020 =
    typeof ajvModule === "function" ? ajvModule : ajvModule.default;
  const formatsModule = rootRequire("ajv-formats") as
    | ((ajv: AjvInstance) => void)
    | { default: (ajv: AjvInstance) => void };
  const addFormats =
    typeof formatsModule === "function" ? formatsModule : formatsModule.default;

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

  function validateSentinels(
    node: unknown,
    path: string,
    errors: string[],
  ): void {
    if (Array.isArray(node)) {
      node.forEach((item, index) =>
        validateSentinels(item, `${path}/${index}`, errors),
      );
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;

    if ("__lemma_truncated__" in record) {
      if (!validateTruncationSentinel(record)) {
        for (const msg of formatErrors(validateTruncationSentinel.errors)) {
          errors.push(`${path}${msg === "/" ? "" : ` (${msg})`}`);
        }
      }
      return;
    }
    if ("__lemma_deduplicated__" in record) {
      if (!validateDeduplicationSentinel(record)) {
        for (const msg of formatErrors(validateDeduplicationSentinel.errors)) {
          errors.push(`${path}${msg === "/" ? "" : ` (${msg})`}`);
        }
      }
      return;
    }

    for (const [key, value] of Object.entries(record)) {
      validateSentinels(value, `${path}/${key}`, errors);
    }
  }

  cachedValidator = {
    validate(payload: unknown): ValidationResult {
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
  return cachedValidator;
}

/**
 * Validate a captured `POST /traces/ingest` JSON payload against the canonical
 * v1 JSON Schema (`contract/trace-contract.v1.schema.json`, Ajv 2020-12 +
 * sentinel sub-schemas) and cross-field invariants.
 */
export function validateV1TracePayload(payload: unknown): ValidationResult {
  const schemaResult = getValidator().validate(payload);
  const invariantErrors = schemaResult.valid
    ? checkCrossFieldInvariants(payload)
    : [];
  const errors = [...schemaResult.errors, ...invariantErrors];
  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Throw a detailed error if `payload` violates the canonical v1 trace contract.
 */
export function assertValidV1TracePayload(
  payload: unknown,
  label = "trace payload",
): void {
  const { valid, errors } = validateV1TracePayload(payload);
  if (!valid) {
    throw new Error(
      `${label} failed canonical v1 trace contract validation:\n${errors
        .map((err) => `  - ${err}`)
        .join("\n")}\n\nPayload:\n${JSON.stringify(payload, null, 2)}`,
    );
  }
}
