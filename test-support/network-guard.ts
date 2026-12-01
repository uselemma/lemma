import net from "node:net";
import { afterAll, afterEach, expect } from "vitest";

/**
 * Base URL every Lemma client gets in tests through `LEMMA_BASE_URL`. Port 9
 * is on fetch's blocked-port list, so a request to it fails before a socket
 * opens.
 */
export const TEST_LEMMA_BASE_URL = "http://127.0.0.1:9";

const ADVICE =
  "Tests may only reach localhost: stub fetch, or give the client a local baseUrl.";
const testBase = new URL(TEST_LEMMA_BASE_URL);
const blocked: string[] = [];

/**
 * Rejects every request to a host other than localhost or to
 * {@link TEST_LEMMA_BASE_URL}, through `fetch` or any socket (`node:http`,
 * TLS, WebSocket). A rejected request also fails the test that
 * made it, since SDK delivery swallows send errors.
 */
export function installNetworkGuard(): void {
  process.env.LEMMA_BASE_URL = TEST_LEMMA_BASE_URL;

  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const message = fetchBlockedMessage(requestUrl(input));
    if (!message) return realFetch(input, init);
    return Promise.reject(new Error(record(message)));
  };

  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const message = connectBlockedMessage(connectTarget(args));
    if (!message) {
      return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    }
    const error = new Error(record(message));
    // Fails like a refused connection: callers listen for "error" after
    // connect() returns.
    process.nextTick(() => this.destroy(error));
    return this;
  } as typeof realConnect;

  afterEach(failOnBlockedRequests);
  afterAll(failOnBlockedRequests);
}

/** Returns and clears the requests blocked since the last call. */
export function takeBlockedRequests(): string[] {
  return blocked.splice(0);
}

function record(message: string): string {
  blocked.push(message);
  return message;
}

function failOnBlockedRequests(): void {
  const messages = takeBlockedRequests();
  if (messages.length > 0) throw new Error(messages.join("\n"));
}

function currentTest(): string {
  return expect.getState().currentTestName ?? "(outside a test)";
}

function fetchBlockedMessage(url: URL | undefined): string | undefined {
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return undefined;
  }
  if (isTestBase(url.hostname, url.port)) {
    return `Blocked a request to the test base URL ${url.href} in test "${currentTest()}": a Lemma client sent it with neither a stubbed fetch nor a baseUrl of its own.`;
  }
  if (isLocalHost(url.hostname)) return undefined;
  return `Blocked a network request to ${url.href} in test "${currentTest()}". ${ADVICE}`;
}

type ConnectTarget = { host: string; port: unknown };

function isTestBase(host: string, port: unknown): boolean {
  return host === testBase.hostname && String(port) === testBase.port;
}

function connectBlockedMessage(
  target: ConnectTarget | undefined,
): string | undefined {
  if (!target) return undefined;
  const address = `${target.host}:${String(target.port)}`;
  if (isTestBase(target.host, target.port)) {
    return `Blocked a connection to the test base URL ${TEST_LEMMA_BASE_URL} in test "${currentTest()}": a client sent it with neither a stubbed transport nor a baseUrl of its own.`;
  }
  if (isLocalHost(target.host)) return undefined;
  return `Blocked a connection to ${address} in test "${currentTest()}". ${ADVICE}`;
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | undefined {
  try {
    // fetch reads any other input as a string, so the guard does too.
    return new URL(input instanceof Request ? input.url : String(input));
  } catch {
    return undefined;
  }
}

/** The host and port of a TCP connect; undefined for a Unix socket path. */
function connectTarget(args: unknown[]): ConnectTarget | undefined {
  // net.connect() passes its normalized arguments as one array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === "object") {
    const options = first as { host?: unknown; path?: unknown; port?: unknown };
    // Node treats any truthy path as a Unix socket; http passes `path: null`.
    if (options.path) return undefined;
    return { host: hostOrDefault(options.host), port: options.port };
  }
  // Node's own rule: a string that isn't a non-negative number is a path.
  if (typeof first === "string" && !(Number(first) >= 0)) return undefined;
  return { host: hostOrDefault(args[1]), port: first };
}

function hostOrDefault(host: unknown): string {
  return typeof host === "string" && host !== "" ? host : "localhost";
}

function isLocalHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    bare === "localhost" ||
    bare === "::1" ||
    /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  );
}
