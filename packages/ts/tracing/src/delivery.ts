import { pickResponseHeaders } from "./debug-delivery";
import { lemmaDebug } from "./debug-mode";
import { describeError, failureMessage } from "./error-message";

/**
 * Sends per `ingest()` call. Queue and plugin producers keep their own retry
 * backlog, so `ingest()` sends once and throws.
 */
export const INGEST_STRICT_ATTEMPTS = 1;
/**
 * Sends per automatic delivery: one plus two retries. That rides out a dropped
 * connection or an ingest worker restart without holding the caller's request
 * for long while Lemma is down.
 */
export const INGEST_MAX_ATTEMPTS = 3;
/**
 * Per-request timeout, the OTLP exporter default, for `TraceHandle.end()` and
 * `ingest()`. Ingest answers once the payload is stored and enqueued, so a
 * healthy send finishes well inside it; without one, a stalled connection
 * blocks the caller indefinitely.
 */
export const INGEST_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Per-request timeout for a delivery the caller's request waits on, a
 * callback `lemma.trace()` that doesn't return a stream. Two full attempts and their backoff fit
 * inside the total below, which shortens the third.
 */
export const AWAITED_INGEST_REQUEST_TIMEOUT_MS = 4_000;
/**
 * Ceiling for a delivery the caller's request waits on, every attempt and
 * backoff included, so a hung ingest endpoint adds at most this much to the
 * request.
 */
export const AWAITED_INGEST_TOTAL_TIMEOUT_MS = 10_000;
/**
 * Delay before the first retry; each later retry doubles it. Jitter keeps
 * clients that failed together from retrying in lockstep.
 */
export const INGEST_RETRY_BASE_DELAY_MS = 500;
/**
 * Ceiling for one retry delay, a server `Retry-After` included, so a
 * rate-limited send cannot hold the caller's request for long.
 */
export const INGEST_RETRY_MAX_DELAY_MS = 2_000;

export function ingestFailureHint(status: number): string | undefined {
  switch (status) {
    case 401:
      return "check LEMMA_API_KEY";
    case 403:
      return "API key doesn't own this project_id";
    case 429:
      return "ingest rate limit exceeded; lower the trace rate if it persists";
    case 404:
      return "baseUrl likely wrong (not Lemma API)";
    default:
      return undefined;
  }
}

/**
 * Statuses where resending the same payload can succeed. A resend after a
 * success the client never saw is harmless: ingest skips stored span IDs.
 */
export function isRetryableIngestStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Only the delta-seconds form; an HTTP-date falls back to backoff. */
export function parseRetryAfterMs(value: string | null): number | null {
  if (!value?.trim()) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : null;
}

/** Delay before retry number `retry` (1-based). */
export function ingestRetryDelayMs(
  retry: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  const backoff = INGEST_RETRY_BASE_DELAY_MS * 2 ** (retry - 1);
  const jittered = backoff / 2 + random() * (backoff / 2);
  return Math.min(
    INGEST_RETRY_MAX_DELAY_MS,
    Math.max(jittered, retryAfterMs ?? 0),
  );
}

/** How many sends one delivery makes, and how long they may take. */
export type DeliveryBudget = {
  maxAttempts: number;
  requestTimeoutMs: number;
  /** Ceiling for all attempts and backoff together. */
  totalTimeoutMs: number;
};

/** A delivery the caller's request waits on. */
export const AWAITED_DELIVERY: DeliveryBudget = {
  maxAttempts: INGEST_MAX_ATTEMPTS,
  requestTimeoutMs: AWAITED_INGEST_REQUEST_TIMEOUT_MS,
  totalTimeoutMs: AWAITED_INGEST_TOTAL_TIMEOUT_MS,
};

/**
 * `TraceHandle.end()`, and a callback trace sent when its returned stream
 * ends. Integrations that schedule `end()` after the run don't hold the
 * request; any caller or callback that awaits `end()` waits out this whole
 * budget.
 */
export const BACKGROUND_DELIVERY: DeliveryBudget = {
  maxAttempts: INGEST_MAX_ATTEMPTS,
  requestTimeoutMs: INGEST_REQUEST_TIMEOUT_MS,
  totalTimeoutMs: Number.POSITIVE_INFINITY,
};

/** `ingest()`: one send that throws, so the producer can retry. */
export const STRICT_DELIVERY: DeliveryBudget = {
  maxAttempts: INGEST_STRICT_ATTEMPTS,
  requestTimeoutMs: INGEST_REQUEST_TIMEOUT_MS,
  totalTimeoutMs: Number.POSITIVE_INFINITY,
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bound one ingest request, body read included. The race also covers a custom
 * `fetch` that ignores the abort signal.
 */
export async function withIngestTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs = INGEST_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`ingest request timed out after ${timeoutMs}ms`);
      error.name = "TimeoutError";
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** One POST of a serialized payload; the client owns the URL and credentials. */
export type PostIngest = (signal: AbortSignal) => Promise<Response>;

/** Identifiers on every delivery debug line. */
export type DeliveryLogFields = { traceId: string; projectId: string };

export type DeliveryFailure = {
  ok: false;
  error: unknown;
  /** Completes "dropped trace <id> …". */
  cause: string;
};

export type DeliveryResult = { ok: true; response: Response } | DeliveryFailure;

/** A payload that could not be built; nothing was sent. */
export function failedBeforeSending(error: unknown): DeliveryFailure {
  return { ok: false, error, cause: `before sending: ${describeError(error)}` };
}

/**
 * `ceilingMs` names the total ceiling when it ended delivery, so a shortened
 * last attempt doesn't read as Lemma failing fast.
 */
function failedAfter(
  attempts: number,
  attempt: SendFailed,
  ceilingMs?: number,
): DeliveryFailure {
  const ceiling =
    ceilingMs === undefined ? "" : ` (${ceilingMs}ms delivery ceiling reached)`;
  return {
    ok: false,
    error: attempt.error,
    cause: `after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${attempt.reason}${ceiling}`,
  };
}

/** Why delivery stops after a failed attempt, or undefined to retry. */
function stopReason(
  attempt: SendFailed,
  attempts: number,
  maxAttempts: number,
  timing: { deadline: number; delayMs: number },
): "rejected" | "attempts" | "ceiling" | undefined {
  if (!attempt.retryable) return "rejected";
  const now = Date.now();
  if (now >= timing.deadline) return "ceiling";
  if (attempts >= maxAttempts) return "attempts";
  if (now + timing.delayMs >= timing.deadline) return "ceiling";
  return undefined;
}

type SendFailed = {
  ok: false;
  error: unknown;
  reason: string;
  retryable: boolean;
  retryAfterMs: number | null;
};

type SendAttempt = { ok: true; response: Response } | SendFailed;

/** Send once under the request timeout and classify the outcome. */
async function sendOnce(
  post: PostIngest,
  log: DeliveryLogFields,
  timeoutMs: number,
): Promise<SendAttempt> {
  try {
    return await withIngestTimeout<SendAttempt>(async (signal) => {
      const response = await post(signal);
      if (response.ok) return { ok: true, response };

      const body = await response.text().catch(() => "");
      const hint = ingestFailureHint(response.status);
      lemmaDebug("client", "trace ingest failed", {
        ...log,
        status: response.status,
        body,
        ...pickResponseHeaders(response.headers),
        ...(hint ? { hint } : {}),
      });
      return {
        ok: false,
        error: new Error(
          `@uselemma/tracing: failed to ingest trace (${response.status})${body ? `: ${body}` : ""}`,
        ),
        reason: `ingest returned ${response.status}${hint ? ` (${hint})` : ""}`,
        retryable: isRetryableIngestStatus(response.status),
        retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
      };
    }, timeoutMs);
  } catch (error) {
    lemmaDebug("client", "trace ingest failed", {
      ...log,
      error: failureMessage(error) ?? String(error),
    });
    return {
      ok: false,
      error,
      reason: describeError(error),
      retryable: true,
      retryAfterMs: null,
    };
  }
}

/**
 * Send within `budget`, backing off between retryable failures. No attempt
 * outlives the total ceiling, and none starts once its backoff would reach it.
 */
export async function deliver(
  post: PostIngest,
  log: DeliveryLogFields,
  budget: DeliveryBudget,
): Promise<DeliveryResult> {
  const { maxAttempts, requestTimeoutMs, totalTimeoutMs } = budget;
  const deadline = Date.now() + totalTimeoutMs;
  for (let attempts = 1; ; attempts += 1) {
    const timeoutMs = Math.min(requestTimeoutMs, deadline - Date.now());
    const attempt = await sendOnce(post, log, timeoutMs);
    if (attempt.ok) return { ok: true, response: attempt.response };
    const delayMs = ingestRetryDelayMs(attempts, attempt.retryAfterMs);
    const stop = stopReason(attempt, attempts, maxAttempts, {
      deadline,
      delayMs,
    });
    if (stop) {
      return failedAfter(
        attempts,
        attempt,
        stop === "ceiling" ? totalTimeoutMs : undefined,
      );
    }
    lemmaDebug("client", "retrying trace ingest", {
      ...log,
      attempt: attempts,
      maxAttempts,
      delayMs,
    });
    await sleep(delayMs);
  }
}
