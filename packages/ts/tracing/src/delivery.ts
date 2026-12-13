import { pickResponseHeaders } from "./debug-delivery";
import { lemmaDebug } from "./debug-mode";
import { describeError } from "./error-message";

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
 * Per-request timeout, the OTLP exporter default, for a delivery no request
 * waits on, and for `ingest()`. Ingest answers once the payload is stored and
 * enqueued, so a healthy send finishes well inside it; without one, a
 * stalled connection blocks the caller indefinitely.
 */
export const INGEST_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Per-request timeout for a delivery the caller's request waits on. Two full
 * attempts and their backoff fit inside the total below, which shortens the
 * third.
 */
export const AWAITED_INGEST_REQUEST_TIMEOUT_MS = 4_000;
/**
 * Ceiling for a delivery the caller's request waits on, every attempt and
 * backoff included, so a hung ingest endpoint adds at most this much to the
 * request.
 */
export const AWAITED_INGEST_TOTAL_TIMEOUT_MS = 10_000;
/**
 * How long `Lemma.shutdown()` waits for deliveries. Fits inside the shortest
 * common stop grace period (10 seconds for `docker stop` and Cloud Run) with
 * room for the application's own drain, and covers a healthy send plus a
 * retry after a fast failure.
 */
export const SHUTDOWN_TIMEOUT_MS = 5_000;
/**
 * Delay before the first retry; each later retry doubles it. Jitter keeps
 * clients that failed together from retrying in lockstep.
 */
export const INGEST_RETRY_BASE_DELAY_MS = 500;
/**
 * Cap for ordinary backoff. A 429's `Retry-After` can use the delivery budget.
 */
export const INGEST_RETRY_MAX_DELAY_MS = 2_000;
/** Preserve the previous worst case when a background 429 needs a longer wait. */
export const BACKGROUND_INGEST_TOTAL_TIMEOUT_MS =
  INGEST_MAX_ATTEMPTS * INGEST_REQUEST_TIMEOUT_MS +
  (INGEST_MAX_ATTEMPTS - 1) * INGEST_RETRY_MAX_DELAY_MS;

/**
 * What `ingest()` throws when Lemma rejects a trace with a non-2xx status.
 * Any other failure, such as a network error or a timeout, is thrown
 * unchanged.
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
      `@uselemma/tracing: failed to ingest trace: ${ingestFailureReason(status, body)}`,
    );
    this.name = "IngestError";
    this.status = status;
    this.retryable = isRetryableIngestStatus(status);
    this.body = body;
  }
}

/** The `detail` ingest returns for a project this API key can't use. */
const PROJECT_NOT_FOUND_DETAIL = "Project not found";
/** How much of ingest's answer a warning repeats, `detail` or body. */
export const INGEST_BODY_SNIPPET_CHARS = 200;

/**
 * Names the likely fix. Ingest answers every rejection with a JSON `detail`,
 * so the body tells a wrong project ID ("Project not found") from a `baseUrl`
 * that reached some other server or path. A `403` has several narrow causes,
 * so it gets no hint and its `detail` speaks for it.
 */
export function ingestFailureHint(
  status: number,
  body: string,
): string | undefined {
  switch (status) {
    case 400:
      // A 400 is never retried, so the warning carries the `detail` ingest
      // returns naming what it rejected.
      return responseDetail(body) ?? "ingest rejected the payload as invalid";
    case 401:
      return "check LEMMA_API_KEY";
    case 402:
      return "the organization has no active subscription";
    case 404:
      return responseDetail(body) === PROJECT_NOT_FOUND_DETAIL
        ? "check LEMMA_PROJECT_ID, and that the API key can access that project"
        : "baseUrl likely wrong: the response isn't from Lemma's ingest API";
    case 429:
      return "ingest rate limit exceeded; lower the trace rate if it persists";
    default:
      return undefined;
  }
}

/**
 * What ingest said: its `detail`, or the start of a body that isn't ingest's
 * JSON, such as another server's error page.
 */
export function ingestResponseSummary(body: string): string | undefined {
  return responseDetail(body) ?? clip(body);
}

/**
 * One line, cut at `INGEST_BODY_SNIPPET_CHARS` code points: a server that
 * isn't ingest controls this text, so it never floods a warning.
 */
function clip(text: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  const chars = Array.from(line);
  return chars.length > INGEST_BODY_SNIPPET_CHARS
    ? `${chars.slice(0, INGEST_BODY_SNIPPET_CHARS).join("")}…`
    : line;
}

/**
 * Completes "dropped trace <id> after N attempts: …" for a rejection: the
 * status, the hint, and what ingest said, unless the hint already says it.
 */
export function ingestFailureReason(status: number, body: string): string {
  const hint = ingestFailureHint(status, body);
  const summary = ingestResponseSummary(body);
  return (
    `ingest returned ${status}` +
    (hint ? ` (${hint})` : "") +
    (summary && !repeats(hint, summary) ? `: ${summary}` : "")
  );
}

/**
 * The smoke test's hints for a rejection: the hint, then what ingest said,
 * unless the hint already says it.
 */
export function ingestFailureHints(status: number, body: string): string[] {
  const hint = ingestFailureHint(status, body);
  const summary = ingestResponseSummary(body);
  return [
    ...(hint ? [hint] : []),
    ...(summary && !repeats(hint, summary) ? [`ingest said: ${summary}`] : []),
  ];
}

/** Whether `hint` already says `summary`, as a 400's or a 429's does. */
function repeats(hint: string | undefined, summary: string): boolean {
  return !!hint && hint.toLowerCase().includes(summary.toLowerCase());
}

/**
 * A network failure with its cause. Node's `fetch` throws `TypeError: fetch
 * failed` and keeps the reason, such as `ECONNREFUSED` or a TLS error, on
 * `error.cause`.
 */
export function describeSendError(error: unknown): string {
  const message = describeError(error);
  const cause = error instanceof Error ? error.cause : undefined;
  if (typeof cause === "string" && cause.trim()) {
    return `${message} (${cause.trim()})`;
  }
  if (cause == null || typeof cause !== "object") return message;
  const code =
    "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  const causeMessage =
    "message" in cause && typeof cause.message === "string"
      ? cause.message.trim()
      : "";
  if (!causeMessage) return code ? `${message} (${code})` : message;
  return code && !causeMessage.includes(code)
    ? `${message} (${code}: ${causeMessage})`
    : `${message} (${causeMessage})`;
}

function responseDetail(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const detail =
      typeof parsed === "object" && parsed !== null && "detail" in parsed
        ? parsed.detail
        : undefined;
    return typeof detail === "string" ? clip(detail) : undefined;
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
  return Math.max(Math.min(INGEST_RETRY_MAX_DELAY_MS, jittered), retryAfterMs ?? 0);
}

/** How many sends one delivery makes, and how long they may take. */
export type DeliveryBudget = {
  maxAttempts: number;
  requestTimeoutMs: number;
  /** Ceiling for all attempts and backoff together. */
  totalTimeoutMs: number;
  /** Leave a full send after waiting on a 429, as Python must for urllib. */
  reserveRateLimitedRequestTimeout?: boolean;
};

/** A trace the caller created, which a request may be waiting on. */
export const AWAITED_DELIVERY: DeliveryBudget = {
  maxAttempts: INGEST_MAX_ATTEMPTS,
  requestTimeoutMs: AWAITED_INGEST_REQUEST_TIMEOUT_MS,
  totalTimeoutMs: AWAITED_INGEST_TOTAL_TIMEOUT_MS,
};

/** A trace the SDK sends after the run, which no request waits on. */
export const BACKGROUND_DELIVERY: DeliveryBudget = {
  maxAttempts: INGEST_MAX_ATTEMPTS,
  requestTimeoutMs: INGEST_REQUEST_TIMEOUT_MS,
  totalTimeoutMs: BACKGROUND_INGEST_TOTAL_TIMEOUT_MS,
  reserveRateLimitedRequestTimeout: true,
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

type StopReason = "rejected" | "attempts" | "ceiling";

/**
 * Names the total ceiling when it ended delivery, so a shortened last
 * attempt doesn't read as Lemma failing fast.
 */
function failedAfter(
  attempts: number,
  attempt: SendFailed,
  stop: StopReason,
  totalTimeoutMs: number,
): DeliveryFailure {
  const ceiling =
    stop === "ceiling" ? ` (${totalTimeoutMs}ms delivery ceiling reached)` : "";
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
  timing: { deadline: number; delayMs: number; latestRetry: number },
): StopReason | undefined {
  if (!attempt.retryable) return "rejected";
  const now = performance.now();
  if (now >= timing.deadline) return "ceiling";
  if (attempts >= maxAttempts) return "attempts";
  const retryAt = now + timing.delayMs;
  if (retryAt >= timing.deadline || retryAt > timing.latestRetry) return "ceiling";
  return undefined;
}

type SendFailed = {
  ok: false;
  error: unknown;
  reason: string;
  retryable: boolean;
  rateLimited: boolean;
  retryAfterMs: number | null;
};

type SendAttempt = { ok: true; response: Response } | SendFailed;

function failedResponse(
  response: Response,
  body: string,
  log: DeliveryLogFields,
  retryAfterMs: number | null,
): SendFailed {
  const hint = ingestFailureHint(response.status, body);
  lemmaDebug("client", "trace ingest failed", {
    ...log,
    status: response.status,
    body,
    ...pickResponseHeaders(response.headers),
    ...(hint ? { hint } : {}),
  });
  const error = new IngestError(response.status, body);
  return {
    ok: false,
    error,
    reason: ingestFailureReason(response.status, body),
    retryable: error.retryable,
    rateLimited: response.status === 429 && retryAfterMs !== null,
    retryAfterMs:
      response.status === 429 || retryAfterMs === null
        ? retryAfterMs
        : Math.min(INGEST_RETRY_MAX_DELAY_MS, retryAfterMs),
  };
}

/** Send once under the request timeout and classify the outcome. */
async function sendOnce(
  post: PostIngest,
  log: DeliveryLogFields,
  timeoutMs: number,
  canRetry: boolean,
): Promise<SendAttempt> {
  let rateLimit: { response: Response; retryAfterMs: number } | undefined;
  try {
    return await withIngestTimeout<SendAttempt>(async (signal) => {
      const response = await post(signal);
      if (response.ok) return { ok: true, response };

      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      // Retry timing still depends on the headers if reading the body hangs.
      if (canRetry && response.status === 429 && retryAfterMs !== null) {
        rateLimit = { response, retryAfterMs };
      }
      const body = await response.text().catch(() => "");
      return failedResponse(response, body, log, retryAfterMs);
    }, timeoutMs);
  } catch (error) {
    if (rateLimit) {
      return failedResponse(rateLimit.response, "", log, rateLimit.retryAfterMs);
    }
    lemmaDebug("client", "trace ingest failed", {
      ...log,
      error: describeSendError(error),
    });
    return {
      ok: false,
      error,
      reason: describeSendError(error),
      retryable: true,
      rateLimited: false,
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
  const deadline = performance.now() + totalTimeoutMs;
  let extendedBackoff = false;
  for (let attempts = 1; ; attempts += 1) {
    const timeoutMs = Math.min(requestTimeoutMs, deadline - performance.now());
    const attempt = await sendOnce(post, log, timeoutMs, attempts < maxAttempts);
    if (attempt.ok) return { ok: true, response: attempt.response };
    const delayMs = ingestRetryDelayMs(attempts, attempt.retryAfterMs);
    const reserveTimeout =
      budget.reserveRateLimitedRequestTimeout &&
      (attempt.rateLimited || extendedBackoff);
    const latestRetry = reserveTimeout ? deadline - requestTimeoutMs : deadline;
    const stop = stopReason(attempt, attempts, maxAttempts, {
      deadline,
      delayMs,
      latestRetry,
    });
    if (stop) return failedAfter(attempts, attempt, stop, totalTimeoutMs);
    lemmaDebug("client", "retrying trace ingest", {
      ...log,
      attempt: attempts,
      maxAttempts,
      delayMs,
    });
    await sleep(delayMs);
    const now = performance.now();
    if (now >= deadline || now > latestRetry) {
      return failedAfter(attempts, attempt, "ceiling", totalTimeoutMs);
    }
    extendedBackoff ||= delayMs > INGEST_RETRY_MAX_DELAY_MS;
  }
}
