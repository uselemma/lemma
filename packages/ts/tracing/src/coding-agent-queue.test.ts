import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Lemma, TraceContext } from "./client";
import {
  completeCodingAgentTurn,
  startCodingAgentTurn,
  type CompletedCodingAgentTurn,
} from "./coding-agent";
import {
  TraceDeliveryError,
  acquireFlushLock,
  createDeliveryFetch,
  deliverTrace,
  flushPendingTurns,
  writePendingTurn,
} from "./coding-agent-queue";

const directories: string[] = [];

async function dataDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "lemma-coding-agent-queue-"));
  directories.push(path);
  return path;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("coding-agent pending queue", () => {
  it("allows only one process to reclaim a stale lock", async () => {
    const directory = await dataDir();
    const lockPath = join(directory, "flush.lock");
    await mkdir(lockPath);
    await writeFile(
      join(lockPath, "owner.json"),
      `${JSON.stringify({ pid: 2_147_483_647, id: "dead-owner" })}\n`,
    );
    const staleTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, staleTime, staleTime);

    const results = await Promise.all([
      acquireFlushLock(directory),
      acquireFlushLock(directory),
    ]);
    const owners = results.filter(
      (release): release is () => Promise<void> => release !== null,
    );
    expect(owners).toHaveLength(1);
    expect(await acquireFlushLock(directory)).toBeNull();
    await owners[0]();
  });

  it("bounds response body reads after headers arrive", async () => {
    vi.useFakeTimers();
    const deliveryFetch = createDeliveryFetch(
      async () =>
        new Response(
          new ReadableStream({
            start() {
              return undefined;
            },
          }),
          { status: 500 },
        ),
      10,
    );

    const request = expect(
      deliveryFetch("https://api.uselemma.ai/traces/ingest"),
    ).rejects.toThrow("delivery timed out");
    await vi.advanceTimersByTimeAsync(10);

    await request;
  });

  it.each([
    [401, "Lemma answered HTTP 401", true],
    [403, "Lemma answered HTTP 403", true],
    [503, "Lemma answered HTTP 503", false],
  ])(
    "classifies an HTTP %i delivery without its response body",
    async (status, message, credentialRejected) => {
      const failure = await deliverTrace(
        async () => new Response("echo lemma_ci_secret", { status }),
        (deliveryFetch) =>
          new Lemma({
            apiKey: "lemma_ci_secret",
            projectId: "10000000-0000-0000-0000-000000000001",
            fetch: deliveryFetch,
          }).ingest(new TraceContext({ name: "turn" }), {
            startedAt: new Date(0),
          }),
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(TraceDeliveryError);
      expect(failure).toMatchObject({ status, message, credentialRejected });
      expect(String(failure)).not.toContain("lemma_ci_secret");
    },
  );

  it("classifies a delivery that never got a response", async () => {
    const unreachable = await deliverTrace(fetch, async () => {
      throw new TypeError("fetch failed");
    }).catch((error: unknown) => error);
    const timedOut = await deliverTrace(fetch, async () => {
      const error = new Error("ingest request timed out after 10000ms");
      error.name = "TimeoutError";
      throw error;
    }).catch((error: unknown) => error);

    expect(unreachable).toMatchObject({
      status: undefined,
      message: "Lemma could not be reached",
      credentialRejected: false,
    });
    expect(timedOut).toMatchObject({
      message: "the request to Lemma timed out",
    });
  });

  describe("pending turns", () => {
    const scope = {
      apiUrl: "https://api.example.test",
      projectId: "project-a",
      credentialId: "credential-a",
    };

    function turn(prompt: string, second: number): CompletedCodingAgentTurn {
      return completeCodingAgentTurn(
        startCodingAgentTurn({
          harness: "pi",
          sessionId: "session-1",
          turnId: prompt,
          prompt,
          startedAt: "2026-08-21T01:00:00.000Z",
        }),
        {
          response: "Done",
          endedAt: `2026-08-21T01:00:0${second}.000Z`,
        },
      );
    }

    it("sends oldest first, keeps failures, and stops at the deadline", async () => {
      const directory = await dataDir();
      for (const [prompt, second] of [
        ["third", 3],
        ["first", 1],
        ["second", 2],
        ["fourth", 4],
      ] as const) {
        await writePendingTurn(directory, turn(prompt, second), scope);
      }
      let clock = 0;
      const sent: string[] = [];
      const retained: unknown[] = [];

      const count = await flushPendingTurns({
        dataDir: directory,
        harness: "pi",
        deadline: 3,
        now: () => clock,
        credentials: async () => scope,
        send: async ({ prompt }) => {
          clock += 1;
          if (prompt === "second") throw new Error("503");
          sent.push(prompt);
        },
        retained: (_name, error) => retained.push(error),
      });

      expect(count).toBe(2);
      expect(sent).toEqual(["first", "third"]);
      expect(retained).toEqual([new Error("503")]);
      expect(await readdir(join(directory, "pending"))).toHaveLength(2);
    });

    it("keeps turns of another project or harness without sending them", async () => {
      const directory = await dataDir();
      await writePendingTurn(directory, turn("other", 1), {
        ...scope,
        projectId: "project-b",
      });
      await writePendingTurn(
        directory,
        { ...turn("opencode", 2), harness: "opencode" },
        scope,
      );
      const send = vi.fn(async () => undefined);
      const reasons: string[] = [];

      await flushPendingTurns({
        dataDir: directory,
        harness: "pi",
        deadline: Number.POSITIVE_INFINITY,
        credentials: async () => scope,
        send,
        retained: (_name, error) => reasons.push(String(error)),
      });

      expect(send).not.toHaveBeenCalled();
      expect(reasons.sort()).toEqual([
        "Error: invalid pending turn",
        "Error: it belongs to another Lemma project",
      ]);
      expect(await readdir(join(directory, "pending"))).toHaveLength(2);
    });

    it("sends nothing without a stored credential", async () => {
      const directory = await dataDir();
      await writePendingTurn(directory, turn("first", 1), scope);
      const send = vi.fn(async () => undefined);

      expect(
        await flushPendingTurns({
          dataDir: directory,
          harness: "pi",
          deadline: Number.POSITIVE_INFINITY,
          credentials: async () => null,
          send,
          retained: () => undefined,
        }),
      ).toBe(0);
      expect(send).not.toHaveBeenCalled();
    });
  });
});
