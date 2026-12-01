import { afterAll, afterEach, expect } from "vitest";

/**
 * Base URL every Lemma client gets in tests through `LEMMA_BASE_URL`. Port 9
 * is on fetch's blocked-port list, so a request to it fails before a socket
 * opens.
 */
export const TEST_LEMMA_BASE_URL = "http://127.0.0.1:9";

const testOrigin = new URL(TEST_LEMMA_BASE_URL).origin;

// Kept on globalThis: a worker can reuse the patched fetch across test files
// while this module is evaluated again for each one.
const state: { blocked: string[] } = ((
  globalThis as { [key: symbol]: unknown }
)[Symbol.for("lemma.test.networkGuard")] ??= { blocked: [] }) as {
  blocked: string[];
};
const GUARDED = Symbol.for("lemma.test.guardedFetch");

/**
 * Replaces the global `fetch` with one that rejects a request to any host
 * other than localhost, or to {@link TEST_LEMMA_BASE_URL}. A rejected request
 * also fails the test that made it, since SDK delivery swallows send errors.
 */
export function installNetworkGuard(): void {
  process.env.LEMMA_BASE_URL = TEST_LEMMA_BASE_URL;
  if (!(GUARDED in globalThis.fetch)) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const message = blockedMessage(requestUrl(input));
        if (!message) return realFetch(input, init);
        state.blocked.push(message);
        return Promise.reject(new Error(message));
      },
      { [GUARDED]: true },
    );
  }
  afterEach(failOnBlockedRequests);
  afterAll(failOnBlockedRequests);
}

/** Returns and clears the requests blocked since the last call. */
export function takeBlockedRequests(): string[] {
  return state.blocked.splice(0);
}

function failOnBlockedRequests(): void {
  const messages = takeBlockedRequests();
  if (messages.length > 0) throw new Error(messages.join("\n"));
}

function blockedMessage(url: URL | undefined): string | undefined {
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return undefined;
  }
  const test = expect.getState().currentTestName ?? "(outside a test)";
  if (url.origin === testOrigin) {
    return `Blocked a request to the test base URL ${url.href} in test "${test}": a Lemma client sent it with neither a stubbed fetch nor a baseUrl of its own.`;
  }
  if (isLocalHost(url.hostname)) return undefined;
  return `Blocked a network request to ${url.href} in test "${test}". Tests may only reach localhost: stub fetch, or give the client a local baseUrl.`;
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | undefined {
  try {
    if (input instanceof URL) return input;
    return new URL(typeof input === "string" ? input : input.url);
  } catch {
    return undefined;
  }
}

function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}
