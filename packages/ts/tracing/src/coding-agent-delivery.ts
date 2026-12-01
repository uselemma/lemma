/**
 * Delivery helpers for the coding-agent plugins: a deadline-bounded fetch,
 * and a failed delivery described by HTTP status without the response body,
 * which can echo request content. Plugins import this module by path; it is
 * not part of the package's public API.
 */

/**
 * Bounds one delivery, including reading an error response's body, by the
 * time left before the flush deadline, which the SDK's per-attempt cap does
 * not know.
 */
export function createDeliveryFetch(
  fetchImplementation: typeof fetch,
  remainingMilliseconds: number,
): typeof fetch {
  return async (request, init) => {
    const controller = new AbortController();
    const signal = init?.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    let timeout: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        const error = new Error("Lemma trace delivery timed out");
        error.name = "TimeoutError";
        reject(error);
      }, remainingMilliseconds);
    });
    const requestAndBody = (async () => {
      const response = await fetchImplementation(request, { ...init, signal });
      if (response.ok || !response.body) return response;
      const body = await response.arrayBuffer();
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    })();
    try {
      return await Promise.race([requestAndBody, timedOut]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
}

/**
 * A failed delivery, described without the response body, which can echo
 * request content.
 */
export class TraceDeliveryError extends Error {
  readonly status: number | undefined;

  constructor(status: number | undefined, cause: unknown) {
    super(
      status !== undefined
        ? `Lemma answered HTTP ${status}`
        : cause instanceof Error && cause.name === "TimeoutError"
          ? "the request to Lemma timed out"
          : "Lemma could not be reached",
      { cause },
    );
    this.name = "TraceDeliveryError";
    this.status = status;
  }
}

/**
 * The status of a delivery Lemma refused because of the credential: it was
 * revoked, or the person who approved it left the organization.
 */
export function rejectedCredentialStatus(
  error: unknown,
): 401 | 403 | undefined {
  if (!(error instanceof TraceDeliveryError)) return undefined;
  const { status } = error;
  return status === 401 || status === 403 ? status : undefined;
}

/**
 * Run one delivery through `send`, handing it a fetch that records the
 * response status, and rethrow a failure as a TraceDeliveryError.
 */
export async function deliverTrace(
  fetchImplementation: typeof fetch,
  send: (deliveryFetch: typeof fetch) => Promise<void>,
): Promise<void> {
  let status: number | undefined;
  try {
    await send(async (request, init) => {
      const response = await fetchImplementation(request, init);
      status = response.status;
      return response;
    });
  } catch (error) {
    throw new TraceDeliveryError(status, error);
  }
}

/**
 * Why a queued trace was kept, for a retry warning. A file that fails to
 * parse is not quoted, since the parser's message can echo its content.
 */
export function retainedReason(error: unknown): string {
  if (error instanceof SyntaxError) return "the queued trace is not valid JSON";
  return error instanceof Error ? error.message : String(error);
}
