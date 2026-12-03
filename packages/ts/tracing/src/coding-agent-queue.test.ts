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
  MAX_PENDING_TRACES,
  prepareFlush,
  claimSessionStartNotice,
  hookSessionStartNotice,
  readSessionStartNotice,
  stopOnRejectedCredential,
} from "./coding-agent-backlog";
import {
  TraceDeliveryError,
  createDeliveryFetch,
  deliverTrace,
  rejectedCredentialStatus,
} from "./coding-agent-delivery";
import {
  acquireFlushLock,
  flushPendingTurns,
  retainedReason,
  type RetainedTurn,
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
      expect(failure).toMatchObject({ status, message });
      expect(rejectedCredentialStatus(failure)).toBe(
        credentialRejected ? status : undefined,
      );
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
    });
    expect(rejectedCredentialStatus(unreachable)).toBeUndefined();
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
      const retained: RetainedTurn[] = [];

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
        retained: (_name, reason) => retained.push(reason),
      });

      expect(count).toBe(2);
      expect(sent).toEqual(["first", "third"]);
      expect(retained).toEqual([{ kind: "failed", error: new Error("503") }]);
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
        retained: (_name, reason) => reasons.push(reason.kind),
      });

      expect(send).not.toHaveBeenCalled();
      expect(reasons.sort()).toEqual(["invalid", "otherProject"]);
      expect(await readdir(join(directory, "pending"))).toHaveLength(2);
    });

    const notice = (directory: string, credentialId: string) =>
      readSessionStartNotice(directory, credentialId, {
        harness: "Pi",
        setupCommand: "pnpm dlx @uselemma/pi setup",
      });

    it("stops at a rejected credential until setup stores another", async () => {
      const directory = await dataDir();
      for (const second of [1, 2, 3]) {
        await writePendingTurn(directory, turn(`turn-${second}`, second), scope);
      }
      const send = vi.fn<() => Promise<void>>(async () => {
        throw new TraceDeliveryError(401, new Error("unauthorized"));
      });
      const flush = (credentialId: string) =>
        flushPendingTurns({
          dataDir: directory,
          harness: "pi",
          deadline: Number.POSITIVE_INFINITY,
          credentials: async () => ({ ...scope, credentialId }),
          send,
          retained: () => undefined,
        });

      expect(await notice(directory, "credential-a")).toBeNull();
      expect(await flush("credential-a")).toBe(0);
      expect(send).toHaveBeenCalledOnce();
      expect((await notice(directory, "credential-a"))?.message).toBe(
        "Lemma stopped sending Pi traces: it rejected this plugin's key (HTTP 401), which happens when the key is revoked or the person who approved it leaves the organization. Run `pnpm dlx @uselemma/pi setup` to create a new key; traces queued until then are sent with it.",
      );

      expect(await flush("credential-a")).toBe(0);
      expect(send).toHaveBeenCalledOnce();

      send.mockResolvedValue(undefined);
      expect(await notice(directory, "credential-b")).toBeNull();
      expect(await flush("credential-b")).toBe(3);
      expect(await notice(directory, "credential-a")).toBeNull();
    });

    it("drops the oldest turns past the cap and counts them while rejected", async () => {
      const directory = await dataDir();
      const pendingDir = join(directory, "pending");
      for (let index = 0; index < MAX_PENDING_TRACES + 2; index += 1) {
        await writePendingTurn(directory, turn(`turn-${index}`, 1), scope);
      }
      const names = (await readdir(pendingDir)).sort();
      const oldest = new Date(Date.now() - 60_000);
      await utimes(join(pendingDir, names[5]), oldest, oldest);
      await utimes(join(pendingDir, names[9]), oldest, oldest);
      await stopOnRejectedCredential(
        directory,
        "credential-a",
        new TraceDeliveryError(403, new Error("forbidden")),
      );
      const dropped: unknown[] = [];

      expect(
        await prepareFlush(directory, "credential-a", {
          onDrop: async (pending) => {
            dropped.push(pending);
          },
        }),
      ).toBe("rejected");

      const remaining = await readdir(pendingDir);
      expect(remaining).toHaveLength(MAX_PENDING_TRACES);
      expect(remaining).not.toContain(names[5]);
      expect(remaining).not.toContain(names[9]);
      expect(dropped).toHaveLength(2);
      expect(dropped[0]).toMatchObject({ turn: { harness: "pi" } });
      expect((await notice(directory, "credential-a"))?.message).toMatch(
        new RegExp(
          `\\(HTTP 403\\).* 2 older traces were dropped past the ${MAX_PENDING_TRACES}-trace backlog limit\\.$`,
        ),
      );
    });

    it("keeps a file whose drop handler fails and still counts the rest", async () => {
      const directory = await dataDir();
      for (let index = 0; index < MAX_PENDING_TRACES + 2; index += 1) {
        await writePendingTurn(directory, turn(`turn-${index}`, 1), scope);
      }
      await stopOnRejectedCredential(
        directory,
        "credential-a",
        new TraceDeliveryError(401, new Error("unauthorized")),
      );
      let calls = 0;
      await prepareFlush(directory, "credential-a", {
        onDrop: async () => {
          calls += 1;
          if (calls === 1) throw new Error("lock timed out");
        },
      });
      expect(await readdir(join(directory, "pending"))).toHaveLength(
        MAX_PENDING_TRACES + 1,
      );
      expect((await notice(directory, "credential-a"))?.message).toContain(
        "1 older trace was dropped",
      );
    });

    it("drops a corrupt file past the cap like any other", async () => {
      const directory = await dataDir();
      const pendingDir = join(directory, "pending");
      const oldest = new Date(Date.now() - 60_000);
      for (let index = 0; index < MAX_PENDING_TRACES; index += 1) {
        await writePendingTurn(directory, turn(`turn-${index}`, 1), scope);
      }
      const dropped: unknown[] = [];

      for (const onDrop of [
        undefined,
        async (pending: unknown) => {
          dropped.push(pending);
        },
      ]) {
        await writeFile(join(pendingDir, "0-corrupt.json"), '{"prompt":"secret');
        await utimes(join(pendingDir, "0-corrupt.json"), oldest, oldest);
        expect(await prepareFlush(directory, "credential-a", { onDrop })).toBe(
          "ready",
        );
        expect(await readdir(pendingDir)).not.toContain("0-corrupt.json");
      }
      expect(dropped).toEqual([]);
    });

    it("does not quote a queued file that fails to parse", () => {
      let parseError: unknown;
      try {
        JSON.parse('{"prompt":"secret prompt text"');
      } catch (error) {
        parseError = error;
      }
      expect(retainedReason(parseError)).toBe(
        "the queued trace is not valid JSON",
      );
      expect(
        retainedReason(new TraceDeliveryError(503, new Error("unavailable"))),
      ).toBe("Lemma answered HTTP 503");
    });

    it("reports traces dropped during an outage once, at the next session start", async () => {
      const directory = await dataDir();
      for (let index = 0; index < MAX_PENDING_TRACES + 3; index += 1) {
        await writePendingTurn(directory, turn(`turn-${index}`, 1), scope);
      }
      expect(await prepareFlush(directory, "credential-a")).toBe("ready");

      const first = await notice(directory, "credential-a");
      expect(first?.message).toBe(
        `Lemma could not send Pi traces for a while: 3 older traces were dropped past the ${MAX_PENDING_TRACES}-trace backlog limit.`,
      );
      expect(await notice(directory, "credential-a")).toEqual(first);

      // Drops recorded after the notice was read stay for the next one.
      for (let index = 0; index < 2; index += 1) {
        await writePendingTurn(directory, turn(`later-${index}`, 1), scope);
      }
      await prepareFlush(directory, "credential-a");
      expect(await claimSessionStartNotice(directory, first!)).toBe(true);
      // Another session that read the same notice has nothing left to claim.
      expect(await claimSessionStartNotice(directory, first!)).toBe(false);
      expect((await notice(directory, "credential-a"))?.message).toContain(
        "2 older traces were dropped",
      );
    });

    it("keeps one notice id for a rejection as drops accumulate", async () => {
      const directory = await dataDir();
      await stopOnRejectedCredential(
        directory,
        "credential-a",
        new TraceDeliveryError(401, new Error("unauthorized")),
      );
      const ids: string[] = [];
      for (let round = 0; round < 2; round += 1) {
        for (let index = 0; index <= MAX_PENDING_TRACES; index += 1) {
          await writePendingTurn(directory, turn(`turn-${round}-${index}`, 1), scope);
        }
        await prepareFlush(directory, "credential-a");
        ids.push((await notice(directory, "credential-a"))!.id);
      }
      expect(ids[1]).toBe(ids[0]);
      const rejected = (await notice(directory, "credential-a"))!;
      expect(await claimSessionStartNotice(directory, rejected)).toBe(true);
      expect(await claimSessionStartNotice(directory, rejected)).toBe(true);
    });

    it("shows a notice only for a session-start hook event", async () => {
      const directory = await dataDir();
      await stopOnRejectedCredential(
        directory,
        "credential-a",
        new TraceDeliveryError(401, new Error("unauthorized")),
      );
      const options = { harness: "Codex", setupCommand: "setup" };
      const credentialId: () => Promise<string | undefined> = async () =>
        "credential-a";
      const show = (event: string, id = credentialId) =>
        hookSessionStartNotice(event, ["SessionStart"], directory, id, options);
      expect(await show("SessionStart")).toMatch(
        /^Lemma stopped sending Codex traces/,
      );
      expect(await show("sessionStart")).toBeNull();
      expect(await show("Stop")).toBeNull();
      expect(await show("SessionStart", async () => undefined)).toBeNull();
    });

    it("does not stop for a failure that is not a rejected credential", async () => {
      const directory = await dataDir();
      expect(
        await stopOnRejectedCredential(
          directory,
          "credential-a",
          new TraceDeliveryError(503, new Error("unavailable")),
        ),
      ).toBe(false);
      expect(await notice(directory, "credential-a")).toBeNull();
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
