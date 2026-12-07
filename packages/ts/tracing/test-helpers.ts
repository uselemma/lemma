import { afterEach, vi } from "vitest";
import { createV1ContractTracker } from "../../../test-support/trace-contract-validator";

export const LEMMA_PROJECT_ID = "10000000-0000-0000-0000-000000000001";

export function jsonBody(call: unknown[]) {
  return JSON.parse(String((call[1] as RequestInit).body));
}

export function ingestFetchMock() {
  return vi.fn<typeof fetch>(async () => new Response("{}", { status: 201 }));
}

/**
 * Install an `afterEach` hook validating every tracked ingest fetch payload
 * against the canonical v1 JSON Schema and behavioral invariants.
 */
export function useV1ContractTracking(label: string) {
  const tracker = createV1ContractTracker();
  afterEach(() => {
    tracker.assertAll();
  });
  return {
    ingestFetchMock: () => tracker.track(ingestFetchMock(), label),
    track: <T extends ReturnType<typeof vi.fn>>(fetchMock: T, customLabel = label): T =>
      tracker.track(fetchMock, customLabel),
  };
}

/**
 * Run `run` on fake timers until no timer is left, so retry backoff and
 * request timeouts complete without real waiting.
 */
export async function withFakeTimers<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = run();
    // Observed now so a rejection is not reported as unhandled while timers run.
    pending.catch(() => {});
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

/** The result of `run` on fake timers, and the fake milliseconds it took. */
export function timed<T>(run: () => Promise<T>) {
  return withFakeTimers(async () => {
    const startedAt = Date.now();
    const result = await run();
    return { result, elapsedMs: Date.now() - startedAt };
  });
}

/** A promise the test resolves by hand, to hold a mocked request open. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** True when `promise` settles within `ms` of real time. */
export async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Silence and capture the SDK's console warnings for one test. */
export function captureWarnings() {
  return vi.spyOn(console, "warn").mockImplementation(() => {});
}

/** Ingest's per-span size limit, `DEFAULT_MAX_SPAN_BYTES` in the platform. */
export const INGEST_SPAN_LIMIT_BYTES = 5 * 1024 * 1024;

type WireRecord = Record<string, unknown>;

/**
 * UTF-8 bytes of one wire span as ingest stores it, which is what its size
 * limit measures. Ingest writes `input`/`output` to `input.value` and
 * `output.value`, repeats them under `ai.agent.*` on the root and
 * `ai.toolCall.*` on a tool, and flattens a generation's messages into
 * `llm.{input,output}_messages.N.message.*` while also copying them whole
 * into `input.value`/`output.value` when the span has no `input`/`output`.
 */
export function ingestedSpanBytes(record: WireRecord, kind: string): number {
  const attrs: WireRecord = {
    ...(record.metadata as WireRecord | undefined),
    ...(record.attributes as WireRecord | undefined),
  };
  if (record.input !== undefined) attrs["input.value"] = record.input;
  if (record.output !== undefined) attrs["output.value"] = record.output;
  if (kind === "root") {
    if (record.input !== undefined) attrs["ai.agent.input"] = record.input;
    if (record.output !== undefined) attrs["ai.agent.output"] = record.output;
  }
  if (kind === "tool") {
    if (record.input !== undefined) attrs["ai.toolCall.args"] = record.input;
    if (record.output !== undefined) {
      attrs["ai.toolCall.result"] = record.output;
    }
  }
  if (kind === "generation") {
    for (const direction of ["input", "output"] as const) {
      const messages = record[`llm_${direction}_messages`];
      if (!Array.isArray(messages)) continue;
      messages.forEach((message: WireRecord, index) => {
        const prefix = `llm.${direction}_messages.${index}.message.`;
        attrs[`${prefix}role`] = message.role;
        attrs[`${prefix}content`] = Array.isArray(message.content)
          ? message.content
              .map((block: WireRecord) => block.text ?? "")
              .join("\n")
          : message.content;
      });
      if (attrs[`${direction}.value`] === undefined) {
        attrs[`${direction}.value`] = messages;
      }
    }
    if (Array.isArray(record.tools)) {
      attrs["llm.tools"] = JSON.stringify(record.tools);
      record.tools.forEach((tool, index) => {
        attrs[`llm.tools.${index}.tool.json_schema`] = JSON.stringify(tool);
      });
    }
  }
  return new TextEncoder().encode(
    JSON.stringify({ id: record.id, name: record.name, attributes: attrs }),
  ).length;
}

/**
 * Answers like ingest's per-span check: `413` with ingest's `detail` when any
 * span, as ingest stores it, is over {@link INGEST_SPAN_LIMIT_BYTES}, which
 * drops the whole trace; otherwise `201`.
 */
export function spanLimitIngestFetchMock() {
  return vi.fn<typeof fetch>(async (_url, init) => {
    const { trace } = JSON.parse(String(init?.body)) as { trace: WireRecord };
    const { spans, ...root } = trace;
    let largest = ingestedSpanBytes(root, "root");
    for (const span of (spans ?? []) as WireRecord[]) {
      largest = Math.max(
        largest,
        ingestedSpanBytes(span, String(span.type ?? "span")),
      );
    }
    return largest > INGEST_SPAN_LIMIT_BYTES
      ? new Response(
          JSON.stringify({ detail: "Span exceeds maximum allowed size" }),
          { status: 413 },
        )
      : new Response(null, { status: 201 });
  });
}

/**
 * Runs `run` with no `process` global, as on a runtime that has none.
 * Synchronous, so the global is back before the test runner runs again.
 */
export function withoutProcessGlobal<T>(run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
  delete (globalThis as { process?: unknown }).process;
  try {
    return run();
  } finally {
    Object.defineProperty(globalThis, "process", descriptor!);
  }
}

/** The `process` exit listeners added since `before` was read. */
export function exitListenersAddedSince(
  before: readonly unknown[],
): Array<() => void> {
  return process
    .listeners("exit")
    .filter((listener) => !before.includes(listener)) as Array<() => void>;
}
