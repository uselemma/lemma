import type { EventEmitter } from "node:events";
import { createServer, get } from "node:http";
import net, { AddressInfo } from "node:net";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  takeBlockedRequests,
  TEST_LEMMA_BASE_URL,
} from "../../../../test-support/network-guard";
import { LEMMA_PROJECT_ID } from "../test-helpers";
import { Lemma, TraceContext } from "./client";

describe("test network guard", () => {
  afterEach(() => {
    // Each test here makes a blocked request on purpose.
    takeBlockedRequests();
  });

  it("rejects a request to the Lemma API and names the test", async () => {
    await expect(
      fetch("https://api.uselemma.ai/traces/ingest", { method: "POST" }),
    ).rejects.toThrow(
      'Blocked a network request to https://api.uselemma.ai/traces/ingest in test "test network guard > rejects a request to the Lemma API and names the test"',
    );
    expect(takeBlockedRequests()).toHaveLength(1);
  });

  // 203.0.113.0/24 is reserved for documentation and never routed.
  it.each<[string, () => EventEmitter]>([
    ["http.get(url)", () => get("http://203.0.113.1:81/")],
    ["net.connect(port, host)", () => net.connect(81, "203.0.113.1")],
    [
      "net.connect({ host, port })",
      () => net.connect({ host: "203.0.113.1", port: 81 }),
    ],
    [
      "new Socket().connect(port, host)",
      () => new net.Socket().connect(81, "203.0.113.1"),
    ],
    [
      "tls.connect({ host, port })",
      () => tls.connect({ host: "203.0.113.1", port: 81 }),
    ],
  ])(
    "blocks a socket to a non-local host opened by %s",
    async (_shape, open) => {
      const error = await new Promise<Error>((resolve) => {
        open().on("error", resolve);
      });

      expect(error.message).toMatch(
        /^Blocked a connection to 203\.0\.113\.1:81 in test "test network guard > blocks a socket to a non-local host opened by /,
      );
      expect(takeBlockedRequests()).toHaveLength(1);
    },
  );

  it("blocks a socket to the test base URL opened outside fetch", async () => {
    const error = await new Promise<Error>((resolve) => {
      get(`${TEST_LEMMA_BASE_URL}/traces/ingest`).on("error", resolve);
    });

    expect(error.message).toMatch(
      `Blocked a connection to the test base URL ${TEST_LEMMA_BASE_URL} in test`,
    );
    expect(takeBlockedRequests()).toHaveLength(1);
  });

  it("gives a client built without a baseUrl the test base URL, and blocks it", async () => {
    const lemma = new Lemma({ apiKey: "key", projectId: LEMMA_PROJECT_ID });
    const context = new TraceContext({ name: "agent-run" });

    await expect(
      lemma.ingest(context, { startedAt: new Date() }),
    ).rejects.toThrow(
      `Blocked a request to the test base URL ${TEST_LEMMA_BASE_URL}/traces/ingest`,
    );
    expect(takeBlockedRequests()).toHaveLength(1);
  });

  it("lets a request to localhost through", async () => {
    const server = createServer((_request, response) => {
      response.end("ok");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(await response.text()).toBe("ok");
      expect(takeBlockedRequests()).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
