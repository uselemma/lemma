import { vi } from "vitest";

export const LEMMA_PROJECT_ID = "10000000-0000-0000-0000-000000000001";

export function jsonBody(call: unknown[]) {
  return JSON.parse(String((call[1] as RequestInit).body));
}

export function ingestFetchMock() {
  return vi.fn<typeof fetch>(async () => new Response("{}", { status: 201 }));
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
