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

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Behavioral & semantic invariants that JSON Schema alone cannot enforce:
 *  1. Parent-before-child ordering in `trace.spans[]`.
 *  2. Temporal containment (`parent.started_at <= child.started_at` and
 *     `child.ended_at <= parent.ended_at` when both bounds exist, for both
 *     span-to-span and trace-to-span relationships, plus `started_at <= ended_at`).
 *  3. `time_to_first_token_ms <= duration_ms` (or `ended_at - started_at`).
 *  4. Causal tool-call referential integrity:
 *     - Every replayed `role: "tool"` message's `tool_call_id` matches a
 *       requested assistant `tool_calls[].id` or an executed `tool` span's
 *       `tool_call_id`.
 *     - If an executed `tool` span failed (`status === "ERROR"`), any replayed
 *       `role: "tool"` message with the same `tool_call_id` has `is_error === true`.
 *     - When generations in the trace emit assistant `tool_calls`, every
 *       executed `tool` span's `tool_call_id` matches a requested `tool_calls[].id`.
 */
export function checkBehavioralInvariants(payload: unknown): string[] {
  const errors: string[] = [];
  const root = payload as { trace?: Record<string, unknown> } | null | undefined;
  const trace = root?.trace;
  if (!trace || typeof trace !== "object") return errors;

  const traceStartMs = parseIsoMs(trace.started_at);
  const traceEndMs = parseIsoMs(trace.ended_at);
  if (
    traceStartMs !== undefined &&
    traceEndMs !== undefined &&
    traceStartMs > traceEndMs
  ) {
    errors.push(
      `/trace: started_at (${String(trace.started_at)}) is after ended_at (${String(trace.ended_at)})`,
    );
  }

  const spans = Array.isArray(trace.spans)
    ? (trace.spans as Array<Record<string, unknown>>)
    : [];
  const spanById = new Map<
    string,
    { index: number; span: Record<string, unknown> }
  >();
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span || typeof span !== "object") continue;
    if (typeof span.id === "string") {
      spanById.set(span.id, { index: i, span });
    }
  }

  const requestedOutputCallIds = new Set<string>();
  const allRequestedCallIds = new Set<string>();
  const executedToolsByCallId = new Map<
    string,
    { index: number; span: Record<string, unknown> }
  >();

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span || typeof span !== "object") continue;

    const startMs = parseIsoMs(span.started_at);
    const endMs = parseIsoMs(span.ended_at);

    if (startMs !== undefined && endMs !== undefined && startMs > endMs) {
      errors.push(
        `/trace/spans/${i}: started_at (${String(span.started_at)}) is after ended_at (${String(span.ended_at)})`,
      );
    }

    if (
      traceStartMs !== undefined &&
      startMs !== undefined &&
      startMs < traceStartMs
    ) {
      errors.push(
        `/trace/spans/${i}/started_at: span starts at ${String(span.started_at)} before trace.started_at (${String(trace.started_at)})`,
      );
    }
    if (
      traceEndMs !== undefined &&
      endMs !== undefined &&
      endMs > traceEndMs
    ) {
      errors.push(
        `/trace/spans/${i}/ended_at: span ends at ${String(span.ended_at)} after trace.ended_at (${String(trace.ended_at)})`,
      );
    }

    if (typeof span.parent_id === "string") {
      const parentEntry = spanById.get(span.parent_id);
      if (parentEntry) {
        if (parentEntry.index > i) {
          errors.push(
            `/trace/spans/${i}: child span "${String(span.id ?? i)}" appears at index ${i} before its parent "${span.parent_id}" at index ${parentEntry.index}`,
          );
        }
        const parentStartMs = parseIsoMs(parentEntry.span.started_at);
        const parentEndMs = parseIsoMs(parentEntry.span.ended_at);
        if (
          parentStartMs !== undefined &&
          startMs !== undefined &&
          startMs < parentStartMs
        ) {
          errors.push(
            `/trace/spans/${i}/started_at: child starts (${String(span.started_at)}) before parent "${span.parent_id}" started (${String(parentEntry.span.started_at)})`,
          );
        }
        if (
          parentEndMs !== undefined &&
          endMs !== undefined &&
          endMs > parentEndMs
        ) {
          errors.push(
            `/trace/spans/${i}/ended_at: child ends (${String(span.ended_at)}) after parent "${span.parent_id}" ended (${String(parentEntry.span.ended_at)})`,
          );
        }
      }
    }

    if (typeof span.time_to_first_token_ms === "number") {
      const durationBound =
        typeof span.duration_ms === "number"
          ? span.duration_ms
          : startMs !== undefined && endMs !== undefined
            ? Math.max(0, endMs - startMs)
            : undefined;
      if (
        durationBound !== undefined &&
        span.time_to_first_token_ms > durationBound
      ) {
        errors.push(
          `/trace/spans/${i}/time_to_first_token_ms: ${span.time_to_first_token_ms} exceeds span duration ${durationBound}`,
        );
      }
    }

    if (span.type === "tool" && typeof span.tool_call_id === "string") {
      executedToolsByCallId.set(span.tool_call_id, { index: i, span });
    }

    if (span.type === "generation") {
      const outMsgs = Array.isArray(span.llm_output_messages)
        ? (span.llm_output_messages as Array<Record<string, unknown>>)
        : [];
      for (const msg of outMsgs) {
        if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls)) {
          continue;
        }
        for (const call of msg.tool_calls as Array<Record<string, unknown>>) {
          if (typeof call?.id === "string" && call.id) {
            requestedOutputCallIds.add(call.id);
            allRequestedCallIds.add(call.id);
          }
        }
      }
      const inMsgs = Array.isArray(span.llm_input_messages)
        ? (span.llm_input_messages as Array<Record<string, unknown>>)
        : [];
      for (const msg of inMsgs) {
        if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls)) {
          continue;
        }
        for (const call of msg.tool_calls as Array<Record<string, unknown>>) {
          if (typeof call?.id === "string" && call.id) {
            allRequestedCallIds.add(call.id);
          }
        }
      }
    }
  }

  // Causal tool-call referential integrity checks.
  if (requestedOutputCallIds.size > 0) {
    for (const [callId, entry] of executedToolsByCallId.entries()) {
      if (!allRequestedCallIds.has(callId)) {
        errors.push(
          `/trace/spans/${entry.index}/tool_call_id: executed tool "${callId}" does not match any assistant tool_calls[].id`,
        );
      }
    }
  }

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span || typeof span !== "object" || span.type !== "generation") {
      continue;
    }
    const inMsgs = Array.isArray(span.llm_input_messages)
      ? (span.llm_input_messages as Array<Record<string, unknown>>)
      : [];
    for (let m = 0; m < inMsgs.length; m += 1) {
      const msg = inMsgs[m];
      if (!msg || typeof msg !== "object" || msg.role !== "tool") continue;
      const callId =
        typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
      if (!callId) {
        errors.push(
          `/trace/spans/${i}/llm_input_messages/${m}/tool_call_id: replayed tool message is missing tool_call_id`,
        );
        continue;
      }
      if (
        !allRequestedCallIds.has(callId) &&
        !executedToolsByCallId.has(callId)
      ) {
        errors.push(
          `/trace/spans/${i}/llm_input_messages/${m}/tool_call_id: replayed tool_call_id "${callId}" does not match any assistant tool_calls[].id or executed tool span`,
        );
      }
      const executed = executedToolsByCallId.get(callId);
      if (executed && executed.span.status === "ERROR" && msg.is_error !== true) {
        errors.push(
          `/trace/spans/${i}/llm_input_messages/${m}/is_error: replayed tool result for failed tool "${callId}" must set is_error: true`,
        );
      }
    }
  }

  return errors;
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

/**
 * Validate schema, cross-field invariants, AND behavioral/semantic invariants
 * (parent-before-child ordering, temporal containment, `ttft <= duration_ms`,
 * and causal tool-call referential integrity).
 */
export function validateV1TraceBehavior(payload: unknown): ValidationResult {
  const base = validateV1TracePayload(payload);
  const behavioralErrors = checkBehavioralInvariants(payload);
  const errors = [...base.errors, ...behavioralErrors];
  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Throw a detailed error if `payload` violates the canonical v1 schema,
 * cross-field invariants, or behavioral/semantic invariants.
 */
export function assertValidV1TraceBehavior(
  payload: unknown,
  label = "trace payload",
): void {
  const { valid, errors } = validateV1TraceBehavior(payload);
  if (!valid) {
    throw new Error(
      `${label} failed canonical v1 behavioral contract validation:\n${errors
        .map((err) => `  - ${err}`)
        .join("\n")}\n\nPayload:\n${JSON.stringify(payload, null, 2)}`,
    );
  }
}

export type MockFetchCallsSource = {
  mock: { calls: unknown[][] };
};

/**
 * Validate every JSON ingest call recorded on a mocked fetch function against
 * the canonical v1 schema, cross-field invariants, and (by default) behavioral
 * invariants.
 */
export function assertValidV1IngestCalls(
  calls: ReadonlyArray<unknown[]>,
  label = "ingest",
  options: { checkBehavior?: boolean } = {},
): number {
  let validated = 0;
  for (let i = 0; i < calls.length; i += 1) {
    const init = calls[i]?.[1] as { body?: unknown } | undefined;
    if (typeof init?.body !== "string") continue;
    const payload = JSON.parse(init.body) as unknown;
    const callLabel = `${label}[${i}]`;
    if (options.checkBehavior === false) {
      assertValidV1TracePayload(payload, callLabel);
    } else {
      assertValidV1TraceBehavior(payload, callLabel);
    }
    validated += 1;
  }
  return validated;
}

/**
 * Collect mocked ingest fetch functions created during a test and validate
 * every emitted wire payload in `afterEach`.
 */
export function createV1ContractTracker() {
  const tracked: Array<{ label: string; mock: MockFetchCallsSource }> = [];
  return {
    track<T extends MockFetchCallsSource>(mock: T, label = "ingest"): T {
      tracked.push({ label, mock });
      return mock;
    },
    assertAll(options: { checkBehavior?: boolean } = {}): number {
      const batch = tracked.splice(0);
      let total = 0;
      for (const entry of batch) {
        total += assertValidV1IngestCalls(
          entry.mock.mock.calls,
          entry.label,
          options,
        );
      }
      return total;
    },
  };
}
