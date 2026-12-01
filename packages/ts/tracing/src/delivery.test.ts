import { describe, expect, it, vi } from "vitest";
import { timed, withFakeTimers } from "../test-helpers";
import {
  AWAITED_DELIVERY,
  AWAITED_INGEST_REQUEST_TIMEOUT_MS,
  AWAITED_INGEST_TOTAL_TIMEOUT_MS,
  BACKGROUND_DELIVERY,
  deliver,
  INGEST_MAX_ATTEMPTS,
  INGEST_REQUEST_TIMEOUT_MS,
  INGEST_RETRY_BASE_DELAY_MS,
  INGEST_RETRY_MAX_DELAY_MS,
  ingestFailureHint,
  ingestRetryDelayMs,
  isRetryableIngestStatus,
  parseRetryAfterMs,
  STRICT_DELIVERY,
} from "./delivery";

const LOG = { traceId: "trace-1", projectId: "project-1" };

function respond(status: number, body = "", headers?: Record<string, string>) {
  return vi.fn(async () => new Response(body || null, { status, headers }));
}

describe("delivery", () => {
  it("maps ingest failure status codes to hints", () => {
    expect(ingestFailureHint(401, "")).toContain("LEMMA_API_KEY");
    expect(ingestFailureHint(403, "")).toContain("project_id");
    expect(ingestFailureHint(429, "")).toContain("rate limit");
    expect(ingestFailureHint(404, "")).toContain("baseUrl");
    expect(ingestFailureHint(503, "")).toBeUndefined();
  });

  it("retries timeouts, rate limits and server errors only", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(isRetryableIngestStatus(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 413, 422]) {
      expect(isRetryableIngestStatus(status)).toBe(false);
    }
  });

  it("parses only a delta-seconds Retry-After", () => {
    expect(parseRetryAfterMs("1")).toBe(1_000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT")).toBeNull();
    expect(parseRetryAfterMs(" ")).toBeNull();
    expect(parseRetryAfterMs("-1")).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
  });

  it("doubles the jittered retry delay", () => {
    const base = INGEST_RETRY_BASE_DELAY_MS;
    expect(ingestRetryDelayMs(1, null, () => 0)).toBe(base / 2);
    expect(ingestRetryDelayMs(1, null, () => 1)).toBe(base);
    expect(ingestRetryDelayMs(2, null, () => 0)).toBe(base);
    expect(ingestRetryDelayMs(2, null, () => 1)).toBe(base * 2);
  });

  it("honors a Retry-After up to the cap", () => {
    expect(ingestRetryDelayMs(1, 1_000, () => 0)).toBe(1_000);
    expect(ingestRetryDelayMs(1, 0, () => 1)).toBe(INGEST_RETRY_BASE_DELAY_MS);
    expect(ingestRetryDelayMs(1, 60_000, () => 0)).toBe(
      INGEST_RETRY_MAX_DELAY_MS,
    );
  });

  it("returns the response of a delivered trace", async () => {
    const post = respond(201, "{}");
    const result = await deliver(post, LOG, BACKGROUND_DELIVERY);
    expect(result.ok && result.response.status).toBe(201);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("retries a 5xx up to the last attempt and names the cause", async () => {
    const post = respond(503, "busy");
    const result = await withFakeTimers(() =>
      deliver(post, LOG, BACKGROUND_DELIVERY),
    );
    expect(post).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
    expect(result).toMatchObject({
      ok: false,
      cause: `after ${INGEST_MAX_ATTEMPTS} attempts: ingest returned 503`,
    });
    expect(result.ok ? null : String(result.error)).toBe(
      "IngestError: @uselemma/tracing: failed to ingest trace (503): busy",
    );
  });

  it("does not retry a rejected request, and names the fix", async () => {
    const post = respond(401, "bad key");
    const result = await deliver(post, LOG, BACKGROUND_DELIVERY);
    expect(post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      cause: "after 1 attempt: ingest returned 401 (check LEMMA_API_KEY)",
    });
  });

  it("retries a network error", async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValue(new Response(null, { status: 201 }));
    const result = await withFakeTimers(() =>
      deliver(post, LOG, BACKGROUND_DELIVERY),
    );
    expect(result.ok).toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("waits out a parsed Retry-After before the next attempt", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("slow down", {
          status: 429,
          headers: { "retry-after": "1" },
        }),
      )
      .mockResolvedValue(new Response(null, { status: 201 }));

    vi.useFakeTimers();
    const pending = deliver(post, LOG, BACKGROUND_DELIVERY);
    await vi.advanceTimersByTimeAsync(999);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(2);
    await expect(pending).resolves.toMatchObject({ ok: true });
  });

  it("times out a stalled request and aborts it", async () => {
    let signal: AbortSignal | undefined;
    const result = await withFakeTimers(() =>
      deliver(
        (received) => {
          signal = received;
          return new Promise<Response>(() => {});
        },
        LOG,
        STRICT_DELIVERY,
      ),
    );
    expect(result).toMatchObject({
      ok: false,
      cause: `after 1 attempt: TimeoutError: ingest request timed out after ${INGEST_REQUEST_TIMEOUT_MS}ms`,
    });
    expect(signal?.aborted).toBe(true);
  });

  it("names what ingest rejected in a 400's drop cause", async () => {
    const post = respond(
      400,
      JSON.stringify({ detail: "span.name is required" }),
    );
    const result = await deliver(post, LOG, INGEST_MAX_ATTEMPTS);
    expect(post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      cause: "after 1 attempt: ingest returned 400 (span.name is required)",
    });
  });

  it("falls back to a generic 400 hint when the body has no detail", () => {
    expect(ingestFailureHint(400, "<html>")).toBe(
      "ingest rejected the payload as invalid",
    );
    expect(ingestFailureHint(400, JSON.stringify({ detail: "" }))).toBe(
      "ingest rejected the payload as invalid",
    );
  });

  it("sends once when one attempt is allowed", async () => {
    const post = respond(503, "busy");
    await deliver(post, LOG, STRICT_DELIVERY);
    expect(post).toHaveBeenCalledTimes(1);
  });

  describe("a delivery the request awaits", () => {
    it("gives up on a hung endpoint within the total ceiling", async () => {
      const post = vi.fn(() => new Promise<Response>(() => {}));

      const { result, elapsedMs } = await timed(() =>
        deliver(post, LOG, AWAITED_DELIVERY),
      );

      expect(elapsedMs).toBeLessThanOrEqual(AWAITED_INGEST_TOTAL_TIMEOUT_MS);
      expect(post).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
      expect(result).toMatchObject({
        ok: false,
        cause: expect.stringMatching(
          new RegExp(
            `^after ${INGEST_MAX_ATTEMPTS} attempts: TimeoutError: .* \\(${AWAITED_INGEST_TOTAL_TIMEOUT_MS}ms delivery ceiling reached\\)$`,
          ),
        ),
      });
    });

    it("times each attempt out at the awaited request timeout", async () => {
      const post = vi
        .fn()
        .mockImplementationOnce(() => new Promise<Response>(() => {}))
        .mockResolvedValue(new Response(null, { status: 201 }));

      vi.useFakeTimers();
      try {
        const pending = deliver(post, LOG, AWAITED_DELIVERY);
        await vi.advanceTimersByTimeAsync(
          AWAITED_INGEST_REQUEST_TIMEOUT_MS - 1,
        );
        expect(post).toHaveBeenCalledTimes(1);
        await vi.runAllTimersAsync();
        await expect(pending).resolves.toMatchObject({ ok: true });
        expect(post).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not retry once the backoff would pass the ceiling", async () => {
      const post = vi.fn(
        async () =>
          new Response("slow down", {
            status: 429,
            headers: { "retry-after": "60" },
          }),
      );

      const { result, elapsedMs } = await timed(() =>
        deliver(post, LOG, { ...AWAITED_DELIVERY, totalTimeoutMs: 1_000 }),
      );

      expect(post).toHaveBeenCalledTimes(1);
      expect(elapsedMs).toBe(0);
      expect(result.ok ? "" : result.cause).toContain(
        "(1000ms delivery ceiling reached)",
      );
    });

    it("names the ceiling only when it ended delivery", async () => {
      const post = vi
        .fn()
        .mockResolvedValueOnce(new Response("busy", { status: 503 }))
        .mockImplementation(() => new Promise<Response>(() => {}));

      // A fast 503, then two full 4 s attempts: the attempt limit, not the
      // 10 s ceiling, ends delivery.
      const { result } = await timed(() =>
        deliver(post, LOG, AWAITED_DELIVERY),
      );

      expect(post).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
      expect(result.ok ? "" : result.cause).not.toContain("ceiling");
    });

    it("doesn't name the ceiling when a shortened last attempt fails fast", async () => {
      const post = vi
        .fn()
        .mockImplementationOnce(() => new Promise<Response>(() => {}))
        .mockImplementationOnce(() => new Promise<Response>(() => {}))
        .mockResolvedValue(new Response("busy", { status: 503 }));

      const { result, elapsedMs } = await timed(() =>
        deliver(post, LOG, AWAITED_DELIVERY),
      );

      expect(post).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
      expect(elapsedMs).toBeLessThan(AWAITED_INGEST_TOTAL_TIMEOUT_MS);
      expect(result.ok ? "" : result.cause).toBe(
        "after 3 attempts: ingest returned 503",
      );
    });

    it("retries after a shortened attempt while the backoff still fits", async () => {
      const post = vi
        .fn()
        .mockImplementationOnce(() => new Promise<Response>(() => {}))
        .mockResolvedValueOnce(new Response("busy", { status: 503 }))
        .mockResolvedValue(new Response(null, { status: 201 }));

      const { result } = await timed(() =>
        deliver(post, LOG, { ...AWAITED_DELIVERY, totalTimeoutMs: 6_000 }),
      );

      expect(result.ok).toBe(true);
      expect(post).toHaveBeenCalledTimes(3);
    });

    it("keeps the longer budget for a background delivery", async () => {
      const post = vi.fn(() => new Promise<Response>(() => {}));

      const { elapsedMs } = await timed(() =>
        deliver(post, LOG, BACKGROUND_DELIVERY),
      );

      expect(post).toHaveBeenCalledTimes(INGEST_MAX_ATTEMPTS);
      expect(elapsedMs).toBeGreaterThanOrEqual(
        INGEST_MAX_ATTEMPTS * INGEST_REQUEST_TIMEOUT_MS,
      );
    });
  });
});
