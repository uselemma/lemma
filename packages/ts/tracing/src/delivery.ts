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
 * Per-request timeout, the OTLP exporter default. Ingest answers once the
 * payload is stored and enqueued, so a healthy send finishes well inside it;
 * without one, a stalled connection blocks the caller indefinitely.
 */
export const INGEST_REQUEST_TIMEOUT_MS = 10_000;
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

/**
 * What `ingest()` throws when Lemma rejects a trace with a non-2xx status.
 * A network error or timeout is thrown as it is, and is always worth
 * retrying.
 */
export class IngestError extends Error {
  /** The HTTP status ingest answered with. */
  readonly status: number;
  /** Whether resending the same payload can succeed (408, 429 and 5xx). */
  readonly retryable: boolean;
  /** The response body, often JSON with a `detail` naming the problem. */
  readonly body: string;

  constructor(status: number, body: string) {
    super(
      `@uselemma/tracing: failed to ingest trace (${status})${body ? `: ${body}` : ""}`,
    );
    this.name = "IngestError";
    this.status = status;
    this.retryable = isRetryableIngestStatus(status);
    this.body = body;
  }
}

export function ingestFailureHint(
  status: number,
  body = "",
): string | undefined {
  switch (status) {
    case 400:
      // A 400 is never retried, so the warning carries the `detail` ingest
      // returns naming what it rejected.
      return responseDetail(body) ?? "ingest rejected the payload as invalid";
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

function responseDetail(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const detail =
      parsed !== null && typeof parsed === "object"
        ? (parsed as { detail?: unknown }).detail
        : undefined;
    return typeof detail === "string" && detail ? detail : undefined;
  } catch {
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

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bound one ingest request, body read included. The race also covers a custom
 * `fetch` that ignores the abort signal.
 */
export async function withIngestTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `ingest request timed out after ${INGEST_REQUEST_TIMEOUT_MS}ms`,
      );
      error.name = "TimeoutError";
      controller.abort(error);
      reject(error);
    }, INGEST_REQUEST_TIMEOUT_MS);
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

function failedAfter(attempts: number, attempt: SendFailed): DeliveryFailure {
  return {
    ok: false,
    error: attempt.error,
    cause: `after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${attempt.reason}`,
  };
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
): Promise<SendAttempt> {
  try {
    return await withIngestTimeout<SendAttempt>(async (signal) => {
      const response = await post(signal);
      if (response.ok) return { ok: true, response };

      const body = await response.text().catch(() => "");
      const hint = ingestFailureHint(response.status, body);
      lemmaDebug("client", "trace ingest failed", {
        ...log,
        status: response.status,
        body,
        ...pickResponseHeaders(response.headers),
        ...(hint ? { hint } : {}),
      });
      return {
        ok: false,
        error: new IngestError(response.status, body),
        reason: `ingest returned ${response.status}${hint ? ` (${hint})` : ""}`,
        retryable: isRetryableIngestStatus(response.status),
        retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
      };
    });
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

/** Send up to `maxAttempts` times, backing off between retryable failures. */
export async function deliver(
  post: PostIngest,
  log: DeliveryLogFields,
  maxAttempts: number,
): Promise<DeliveryResult> {
  for (let attempts = 1; ; attempts += 1) {
    const attempt = await sendOnce(post, log);
    if (attempt.ok) return { ok: true, response: attempt.response };
    if (!attempt.retryable || attempts >= maxAttempts) {
      return failedAfter(attempts, attempt);
    }
    const delayMs = ingestRetryDelayMs(attempts, attempt.retryAfterMs);
    lemmaDebug("client", "retrying trace ingest", {
      ...log,
      attempt: attempts,
      maxAttempts,
      delayMs,
    });
    await sleep(delayMs);
  }
}
