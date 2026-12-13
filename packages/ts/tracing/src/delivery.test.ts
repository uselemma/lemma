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
  describeSendError,
  INGEST_BODY_SNIPPET_CHARS,
  ingestFailureHint,
  ingestFailureReason,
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
    expect(ingestFailureHint(402, "")).toContain("no active subscription");
    expect(ingestFailureHint(429, "")).toContain("rate limit");
    expect(ingestFailureHint(503, "")).toBeUndefined();
  });

  it("tells a wrong project ID from a wrong baseUrl on a 404", () => {
    const projectNotFound = JSON.stringify({ detail: "Project not found" });
    expect(ingestFailureHint(404, projectNotFound)).toContain(
      "LEMMA_PROJECT_ID",
    );
    // Another server, or a Lemma route other than ingest.
    for (const body of [
      "",
      "<html>Not Found</html>",
      '{"detail":"Not found"}',
    ]) {
      expect(ingestFailureHint(404, body)).toContain("baseUrl");
    }
  });

  it("gives a 403 no hint, so ingest's detail names the cause", () => {
    const body = JSON.stringify({ detail: "Unknown tenant" });
    expect(ingestFailureHint(403, body)).toBeUndefined();
    expect(ingestFailureReason(403, body)).toBe(
      "ingest returned 403: Unknown tenant",
    );
  });

  it("puts what ingest said beside the hint in the drop reason", () => {
    expect(
      ingestFailureReason(404, JSON.stringify({ detail: "Project not found" })),
    ).toBe(
      "ingest returned 404 (check LEMMA_PROJECT_ID, and that the API key can access that project): Project not found",
    );
    expect(
      ingestFailureReason(
        402,
        JSON.stringify({ detail: "Active subscription required" }),
      ),
    ).toBe(
      "ingest returned 402 (the organization has no active subscription): Active subscription required",
    );
    // A 400's hint already is the detail, so it isn't repeated.
    expect(
      ingestFailureReason(
        400,
        JSON.stringify({ detail: "span.name is required" }),
      ),
    ).toBe("ingest returned 400 (span.name is required)");
    expect(ingestFailureReason(503, "")).toBe("ingest returned 503");
  });

  it("shortens a body that isn't ingest's JSON", () => {
    const page = `<html>\n  ${"x".repeat(500)}</html>`;
    const reason = ingestFailureReason(404, page);
    const said = reason.slice(reason.indexOf("): ") + 3);
    expect(said).toBe(`<html> ${"x".repeat(INGEST_BODY_SNIPPET_CHARS - 7)}…`);
  });

  it("collapses and cuts a long detail, and doesn't repeat the hint", () => {
    const long = JSON.stringify({ detail: `a\nb ${"y".repeat(500)}` });
    const reason = ingestFailureReason(503, long);
    expect(reason).toBe(
      `ingest returned 503: a b ${"y".repeat(INGEST_BODY_SNIPPET_CHARS - 4)}…`,
    );
    expect(
      ingestFailureReason(
        429,
        JSON.stringify({ detail: "Ingest rate limit exceeded" }),
      ),
    ).toBe(
      "ingest returned 429 (ingest rate limit exceeded; lower the trace rate if it persists)",
    );
  });

  it("cuts on code points, not UTF-16 units", () => {
    const body = `${"x".repeat(INGEST_BODY_SNIPPET_CHARS - 1)}😀😀`;
    expect(ingestFailureReason(502, body)).toBe(
      `ingest returned 502: ${"x".repeat(INGEST_BODY_SNIPPET_CHARS - 1)}😀…`,
    );
  });

  it("names a network error's cause", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(describeSendError(refused)).toBe(
      "TypeError: fetch failed (connect ECONNREFUSED 127.0.0.1:443)",
    );
    const tls = new TypeError("fetch failed", {
      cause: Object.assign(
        new Error("unable to verify the first certificate"),
        {
          code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        },
      ),
    });
    expect(describeSendError(tls)).toBe(
      "TypeError: fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate)",
    );
    const bare = new TypeError("fetch failed", {
      cause: Object.assign(new AggregateError([], ""), {
        code: "ECONNREFUSED",
      }),
    });
    expect(describeSendError(bare)).toBe(
      "TypeError: fetch failed (ECONNREFUSED)",
    );
    expect(
      describeSendError(
        new TypeError("fetch failed", { cause: "socket hang up" }),
      ),
    ).toBe("TypeError: fetch failed (socket hang up)");
    expect(describeSendError(new TypeError("fetch failed"))).toBe(
      "TypeError: fetch failed",
    );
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

  it("uses Retry-After as a minimum delay", () => {
    expect(ingestRetryDelayMs(1, 1_000, () => 0)).toBe(1_000);
    expect(ingestRetryDelayMs(1, 0, () => 1)).toBe(INGEST_RETRY_BASE_DELAY_MS);
    expect(ingestRetryDelayMs(1, 23_000, () => 0)).toBe(23_000);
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
      cause: `after ${INGEST_MAX_ATTEMPTS} attempts: ingest returned 503: busy`,
    });
    expect(result.ok ? null : String(result.error)).toBe(
      "IngestError: @uselemma/tracing: failed to ingest trace: ingest returned 503: busy",
    );
  });

  it("does not retry a rejected request, and names the fix", async () => {
    const post = respond(401, "bad key");
    const result = await deliver(post, LOG, BACKGROUND_DELIVERY);
    expect(post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      cause:
        "after 1 attempt: ingest returned 401 (check LEMMA_API_KEY): bad key",
    });
  });

  it("names a network error's cause in the drop reason", async () => {
    const post = vi.fn().mockRejectedValue(
      new TypeError("fetch failed", {
        cause: Object.assign(
          new Error("getaddrinfo ENOTFOUND api.lemma.invalid"),
          {
            code: "ENOTFOUND",
          },
        ),
      }),
    );
    const result = await deliver(post, LOG, STRICT_DELIVERY);
    expect(result).toMatchObject({
      ok: false,
      cause:
        "after 1 attempt: TypeError: fetch failed (getaddrinfo ENOTFOUND api.lemma.invalid)",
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

  it.each([
    { status: 429, seconds: "23", delayMs: 23_000 },
    { status: 503, seconds: "60", delayMs: INGEST_RETRY_MAX_DELAY_MS },
  ])("waits $delayMs ms before retrying a $status with Retry-After: $seconds", async ({
    status,
    seconds,
    delayMs,
  }) => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("slow down", {
          status,
          headers: { "retry-after": seconds },
        }),
      )
      .mockResolvedValue(new Response(null, { status: 201 }));

    vi.useFakeTimers();
    const pending = deliver(post, LOG, BACKGROUND_DELIVERY);
    await vi.advanceTimersByTimeAsync(delayMs - 1);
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

  it("keeps a 429 Retry-After when its response body stalls", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new ReadableStream(), {
          status: 429,
          headers: { "retry-after": "23" },
        }),
      )
      .mockResolvedValue(new Response(null, { status: 201 }));

    const { result } = await timed(() => deliver(post, LOG, AWAITED_DELIVERY));

    expect(post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, error: { status: 429 } });
  });

  it("keeps the background delivery deadline when the wall clock moves back", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { "retry-after": "23" },
        }),
      )
      .mockImplementation(() => new Promise<Response>(() => {}));

    vi.useFakeTimers();
    const started = performance.now();
    const pending = deliver(post, LOG, BACKGROUND_DELIVERY);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.setSystemTime(Date.now() - 60_000);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(post).toHaveBeenCalledTimes(2);
    expect(performance.now() - started).toBe(33_000);
  });

  it("reserves a full send when a slow background 429 asks for 23 seconds", async () => {
    const post = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 9_000));
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "23" },
      });
    });

    const { result, elapsedMs } = await timed(() =>
      deliver(post, LOG, BACKGROUND_DELIVERY),
    );

    expect(post).toHaveBeenCalledTimes(1);
    expect(elapsedMs).toBe(9_000);
    expect(result.ok ? "" : result.cause).toContain("delivery ceiling reached");
  });

  it("names what ingest rejected in a 400's drop cause", async () => {
    const post = respond(
      400,
      JSON.stringify({ detail: "span.name is required" }),
    );
    const result = await deliver(post, LOG, BACKGROUND_DELIVERY);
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
            headers: { "retry-after": "23" },
          }),
      );

      const { result, elapsedMs } = await timed(() =>
        deliver(post, LOG, AWAITED_DELIVERY),
      );

      expect(post).toHaveBeenCalledTimes(1);
      expect(elapsedMs).toBe(0);
      expect(result.ok ? "" : result.cause).toContain(
        `(${AWAITED_INGEST_TOTAL_TIMEOUT_MS}ms delivery ceiling reached)`,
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
        "after 3 attempts: ingest returned 503: busy",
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
