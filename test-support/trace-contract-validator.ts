import { readFileSync } from "node:fs";

// @ts-expect-error — plain ESM helper module at repo root
import { checkCrossFieldInvariants, createTraceContractValidator, SCHEMA_PATH } from "../scripts/trace-contract.mjs";

type ValidationResult = {
  valid: boolean;
  errors: string[];
};

let cachedValidator: { validate(payload: unknown): ValidationResult } | undefined;

function getValidator(): { validate(payload: unknown): ValidationResult } {
  if (!cachedValidator) {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    cachedValidator = createTraceContractValidator(schema);
  }
  return cachedValidator!;
}

/**
 * Validate a captured `POST /traces/ingest` JSON payload against the canonical
 * v1 JSON Schema (`contract/trace-contract.v1.schema.json`, Ajv 2020-12 +
 * sentinel sub-schemas) and cross-field invariants.
 */
export function validateV1TracePayload(payload: unknown): ValidationResult {
  const schemaResult = getValidator().validate(payload);
  const invariantErrors = schemaResult.valid
    ? (checkCrossFieldInvariants(payload) as string[])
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
