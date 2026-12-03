import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  completeCodingAgentTurn,
  startCodingAgentTurn,
  type CompletedCodingAgentTurn,
} from "../../../packages/ts/tracing/src/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValidV1TraceBehavior,
  assertValidV1TracePayload,
} from "../../../test-support/trace-contract-validator.js";

import {
  MAX_PENDING_TRACES,
} from "../../../packages/ts/tracing/src/coding-agent-backlog.js";
import {
  TraceDeliveryError,
} from "../../../packages/ts/tracing/src/coding-agent-delivery.js";
import {
  flushPendingTurns,
  handleClaudeHook,
  hookResponse,
} from "./hook-handler.js";
import {
  TURN_STATE_RETENTION_MS,
  listPendingTurns,
  queueCompletedTurn,
  removeTurnsWrittenBefore,
  writeCredentials,
} from "./storage.js";

const temporaryDirectories: string[] = [];

async function temporaryDataDir(withCredentials = true): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "lemma-claude-hook-test-"));
  temporaryDirectories.push(path);
  if (withCredentials) {
    await writeCredentials(path, {
      version: 1,
      apiUrl: "https://api.example.test",
      projectId: "10000000-0000-0000-0000-000000000001",
      credentialId: "credential-1",
      accessToken: "lemma_ci_secret",
    });
  }
  return path;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("Claude Code hook turn assembly", () => {
  it("delivers traces with the plugin User-Agent", async () => {
    const dataDir = await temporaryDataDir();
    const turn = completeCodingAgentTurn(
      startCodingAgentTurn({
        harness: "claude-code",
        sessionId: "session-ua",
        turnId: "turn-ua",
        prompt: "Inspect the repository",
        startedAt: "2026-11-18T10:00:00.000Z",
      }),
      { response: "Done.", endedAt: "2026-11-18T10:00:01.000Z" },
    );
    await queueCompletedTurn(dataDir, turn, {
      apiUrl: "https://api.example.test",
      projectId: "10000000-0000-0000-0000-000000000001",
    });
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await flushPendingTurns({ dataDir })).toBe(1);
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("user-agent"),
    ).toMatch(/^@uselemma\/claude-code-plugin\/\d+\.\d+\.\d+$/);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    assertValidV1TracePayload(body, "lemma-claude-code");
    assertValidV1TraceBehavior(body, "lemma-claude-code");
  });

  it("binds a staged prompt to prompt_id and sends one complete trace", async () => {
    const dataDir = await temporaryDataDir();
    const sent: CompletedCodingAgentTurn[] = [];
    const sendTrace = vi.fn(async ({ turn }) => {
      sent.push(turn);
    });

    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt: "Inspect the repository",
        cwd: "/workspace",
        transcript_path: "/state/transcript.jsonl",
        timestamp: "2026-08-20T10:00:00.000Z",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        session_id: "session-1",
        prompt_id: "prompt-1",
        tool_use_id: "tool-1",
        tool_name: "Bash",
        tool_input: { command: "rg --files" },
        timestamp: "2026-08-20T10:00:01.000Z",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "session-1",
        prompt_id: "prompt-1",
        tool_use_id: "tool-1",
        tool_name: "Bash",
        tool_input: { command: "rg --files" },
        tool_response: { stdout: "package.json", exit_code: 0 },
        timestamp: "2026-08-20T10:00:02.000Z",
      },
      { dataDir },
    );
    const result = await handleClaudeHook(
      {
        hook_event_name: "Stop",
        session_id: "session-1",
        prompt_id: "prompt-1",
        last_assistant_message: "I found the package manifest.",
        model: "claude-opus-4-1",
        timestamp: "2026-08-20T10:00:03.000Z",
      },
      { dataDir },
    );

    expect(result.status).toBe("queued");
    expect(await flushPendingTurns({ dataDir, sendTrace })).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      harness: "claude-code",
      sessionId: "session-1",
      turnId: "prompt-1",
      prompt: "Inspect the repository",
      response: "I found the package manifest.",
      provider: "anthropic",
      model: "claude-opus-4-1",
      metadata: {
        "lemma.harness.cwd": "/workspace",
        "lemma.harness.transcript_path": "/state/transcript.jsonl",
      },
      tools: [
        {
          toolUseId: "tool-1",
          toolName: "Bash",
          input: { command: "rg --files" },
          output: { stdout: "package.json", exit_code: 0 },
          startedAt: "2026-08-20T10:00:01.000Z",
          endedAt: "2026-08-20T10:00:02.000Z",
        },
      ],
    });
    expect(await listPendingTurns(dataDir)).toEqual([]);
  });

  it("retains failed delivery for a later retry", async () => {
    const dataDir = await temporaryDataDir();
    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt_id: "prompt-1",
        prompt: "Hello",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "Stop",
        session_id: "session-1",
        prompt_id: "prompt-1",
        last_assistant_message: "Hi",
      },
      { dataDir },
    );

    const warnings: string[] = [];
    expect(
      await flushPendingTurns({
        dataDir,
        sendTrace: async () => {
          throw new Error("host unavailable");
        },
        warn: (message) => warnings.push(message),
      }),
    ).toBe(0);
    expect(await listPendingTurns(dataDir)).toHaveLength(1);
    expect(warnings.join("\n")).toContain("retained a trace for retry");

    expect(
      await flushPendingTurns({ dataDir, sendTrace: async () => undefined }),
    ).toBe(1);
    expect(await listPendingTurns(dataDir)).toEqual([]);
  });

  it("records failed tool executions before completing the turn", async () => {
    const dataDir = await temporaryDataDir();
    const sent: CompletedCodingAgentTurn[] = [];

    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt_id: "prompt-1",
        prompt: "Run the test suite",
        timestamp: "2026-08-20T10:00:00.000Z",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "PreToolUse",
        session_id: "session-1",
        prompt_id: "prompt-1",
        tool_use_id: "tool-1",
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
        timestamp: "2026-08-20T10:00:01.000Z",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "PostToolUseFailure",
        session_id: "session-1",
        prompt_id: "prompt-1",
        tool_use_id: "tool-1",
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
        error: "Process exited with code 1",
        timestamp: "2026-08-20T10:00:02.000Z",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "Stop",
        session_id: "session-1",
        prompt_id: "prompt-1",
        last_assistant_message: "The test suite failed.",
        timestamp: "2026-08-20T10:00:03.000Z",
      },
      { dataDir },
    );

    await flushPendingTurns({
      dataDir,
      sendTrace: async ({ turn }) => {
        sent.push(turn);
      },
    });

    expect(sent[0]?.tools).toEqual([
      {
        toolUseId: "tool-1",
        toolName: "Bash",
        input: { command: "pnpm test" },
        error: "Process exited with code 1",
        startedAt: "2026-08-20T10:00:01.000Z",
        endedAt: "2026-08-20T10:00:02.000Z",
      },
    ]);
  });

  it("keeps repeated Stop events on one pending delivery", async () => {
    const dataDir = await temporaryDataDir();
    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt_id: "prompt-1",
        prompt: "Hello",
      },
      { dataDir },
    );
    const stop = {
      hook_event_name: "Stop",
      session_id: "session-1",
      prompt_id: "prompt-1",
      last_assistant_message: "Hi",
    };

    await handleClaudeHook(stop, { dataDir });
    const [first] = await listPendingTurns(dataDir);
    await handleClaudeHook(stop, { dataDir });
    const [second] = await listPendingTurns(dataDir);

    expect(second.deliveryId).toBe(first.deliveryId);
    const sendTrace = vi.fn(async () => undefined);
    expect(await flushPendingTurns({ dataDir, sendTrace })).toBe(1);
    expect(sendTrace).toHaveBeenCalledTimes(1);
  });

  it("serializes concurrent pending delivery flushes", async () => {
    const dataDir = await temporaryDataDir();
    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt_id: "prompt-1",
        prompt: "Hello",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "Stop",
        session_id: "session-1",
        prompt_id: "prompt-1",
        last_assistant_message: "Hi",
      },
      { dataDir },
    );

    const sendTrace = vi.fn(async () => undefined);
    await Promise.all([
      flushPendingTurns({ dataDir, sendTrace }),
      flushPendingTurns({ dataDir, sendTrace }),
    ]);

    expect(sendTrace).toHaveBeenCalledTimes(1);
    expect(await listPendingTurns(dataDir)).toEqual([]);
  });

  it("stops sending at a rejected key and warns when a session starts", async () => {
    const dataDir = await temporaryDataDir();
    for (const promptId of ["prompt-1", "prompt-2"]) {
      await handleClaudeHook(
        {
          hook_event_name: "UserPromptSubmit",
          session_id: "session-1",
          prompt_id: promptId,
          prompt: "Hello",
        },
        { dataDir },
      );
      await handleClaudeHook(
        {
          hook_event_name: "Stop",
          session_id: "session-1",
          prompt_id: promptId,
          last_assistant_message: "Hi",
        },
        { dataDir },
      );
    }
    const rejected = vi.fn(async () => {
      throw new TraceDeliveryError(401, new Error("unauthorized"));
    });

    const sessionStart = { hook_event_name: "SessionStart", session_id: "session-2" };
    expect(await hookResponse(sessionStart, { dataDir })).toEqual({});
    expect(await flushPendingTurns({ dataDir, sendTrace: rejected })).toBe(0);
    expect(await flushPendingTurns({ dataDir, sendTrace: rejected })).toBe(0);
    expect(rejected).toHaveBeenCalledOnce();
    expect((await hookResponse(sessionStart, { dataDir })).systemMessage).toMatch(
      /^Lemma stopped sending Claude Code traces: it rejected this plugin's key \(HTTP 401\).*scripts\/setup\.mjs/,
    );

    await writeCredentials(dataDir, {
      version: 1,
      apiUrl: "https://api.example.test",
      projectId: "10000000-0000-0000-0000-000000000001",
      credentialId: "credential-2",
      accessToken: "lemma_ci_new",
    });
    const accepted = vi.fn(async () => undefined);
    expect(await flushPendingTurns({ dataDir, sendTrace: accepted })).toBe(2);
    expect(await hookResponse(sessionStart, { dataDir })).toEqual({});
  });

  it("drops the oldest trace when the backlog is capped", async () => {
    const dataDir = await temporaryDataDir();
    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt_id: "prompt-oldest",
        prompt: "Oldest",
      },
      { dataDir },
    );
    await handleClaudeHook(
      {
        hook_event_name: "Stop",
        session_id: "session-1",
        prompt_id: "prompt-oldest",
        last_assistant_message: "Done",
      },
      { dataDir },
    );
    const [oldest] = await listPendingTurns(dataDir);
    const past = new Date(Date.now() - 60_000);
    await utimes(oldest.path, past, past);
    for (let index = 0; index < MAX_PENDING_TRACES; index += 1) {
      await queueCompletedTurn(
        dataDir,
        completeCodingAgentTurn(
          startCodingAgentTurn({
            harness: "claude-code",
            sessionId: "session-2",
            turnId: `prompt-${index}`,
            prompt: "Later",
            startedAt: "2026-11-18T10:00:00.000Z",
          }),
          { response: "Done", endedAt: "2026-11-18T10:00:01.000Z" },
        ),
        {
          apiUrl: "https://api.example.test",
          projectId: "10000000-0000-0000-0000-000000000001",
        },
      );
    }
    const prompts: string[] = [];
    const sendTrace = vi.fn(async ({ turn }: { turn: CompletedCodingAgentTurn }) => {
      prompts.push(turn.prompt);
    });

    expect(await flushPendingTurns({ dataDir, sendTrace })).toBe(
      MAX_PENDING_TRACES,
    );
    expect(prompts).not.toContain("Oldest");
  });

  describe("after another Stop hook makes Claude continue", () => {
    const prompt = {
      hook_event_name: "UserPromptSubmit",
      session_id: "session-1",
      prompt_id: "prompt-1",
      prompt: "Fix the failing test",
      timestamp: "2026-08-20T10:00:00.000Z",
    };
    const tool = (id: string, second: number) => [
      {
        hook_event_name: "PreToolUse",
        session_id: "session-1",
        prompt_id: "prompt-1",
        tool_use_id: id,
        tool_name: "Bash",
        tool_input: { command: `step ${id}` },
        timestamp: `2026-08-20T10:00:0${second}.000Z`,
      },
      {
        hook_event_name: "PostToolUse",
        session_id: "session-1",
        prompt_id: "prompt-1",
        tool_use_id: id,
        tool_name: "Bash",
        tool_input: { command: `step ${id}` },
        tool_response: { exit_code: 0 },
        timestamp: `2026-08-20T10:00:0${second + 1}.000Z`,
      },
    ];
    const stop = (message: string, second: number, continued: boolean) => ({
      hook_event_name: "Stop",
      session_id: "session-1",
      prompt_id: "prompt-1",
      last_assistant_message: message,
      stop_hook_active: continued,
      timestamp: `2026-08-20T10:00:0${second}.000Z`,
    });

    async function run(dataDir: string, events: Record<string, unknown>[]) {
      for (const event of events) await handleClaudeHook(event, { dataDir });
    }

    function collect(sent: CompletedCodingAgentTurn[]) {
      return async ({ turn }: { turn: CompletedCodingAgentTurn }) => {
        sent.push(turn);
      };
    }

    it("redelivers the extended turn after the first Stop was sent", async () => {
      const dataDir = await temporaryDataDir();
      const sent: CompletedCodingAgentTurn[] = [];
      const flush = () =>
        flushPendingTurns({
          dataDir,
          sendTrace: collect(sent),
          now: () => new Date("2026-08-20T10:00:10.000Z"),
        });
      await run(dataDir, [
        prompt,
        ...tool("tool-1", 1),
        stop("Tests still fail.", 3, false),
      ]);
      expect(await flush()).toBe(1);

      await run(dataDir, [
        ...tool("tool-2", 4),
        stop("Tests pass now.", 6, true),
      ]);
      expect(await flush()).toBe(1);

      expect(sent[1]?.traceId).toBe(sent[0]?.traceId);
      expect(sent[1]).toMatchObject({
        prompt: "Fix the failing test",
        response: "Tests pass now.",
        startedAt: "2026-08-20T10:00:00.000Z",
        endedAt: "2026-08-20T10:00:06.000Z",
        earlierResponses: [
          {
            generationId: sent[0]?.generationId,
            response: "Tests still fail.",
          },
        ],
      });
      // Ingest keeps the first response span it stored; the final response
      // arrives as a span of its own.
      expect(sent[1]?.generationId).not.toBe(sent[0]?.generationId);
      expect(sent[1]?.tools.map((entry) => entry.toolUseId)).toEqual([
        "tool-1",
        "tool-2",
      ]);
      expect(sent[1]?.tools[1]).toMatchObject({
        startedAt: "2026-08-20T10:00:04.000Z",
        endedAt: "2026-08-20T10:00:05.000Z",
        output: { exit_code: 0 },
      });
    });

    it("ignores a repeated continuation Stop with the same response", async () => {
      const dataDir = await temporaryDataDir();
      await run(dataDir, [
        prompt,
        stop("Draft answer.", 1, false),
        stop("Final answer.", 2, true),
      ]);
      const [first] = await listPendingTurns(dataDir);
      await run(dataDir, [stop("Final answer.", 3, true)]);
      const [second] = await listPendingTurns(dataDir);
      expect(second.deliveryId).toBe(first.deliveryId);
      expect(second.turn.earlierResponses).toHaveLength(1);
    });

    it("replaces a queued turn that was not sent yet", async () => {
      const dataDir = await temporaryDataDir();
      await run(dataDir, [
        prompt,
        ...tool("tool-1", 1),
        stop("Tests still fail.", 3, false),
      ]);
      const [first] = await listPendingTurns(dataDir);
      await run(dataDir, [
        ...tool("tool-2", 4),
        stop("Tests pass now.", 6, true),
      ]);
      const [second] = await listPendingTurns(dataDir);
      expect(second.deliveryId).not.toBe(first.deliveryId);

      const sent: CompletedCodingAgentTurn[] = [];
      expect(
        await flushPendingTurns({ dataDir, sendTrace: collect(sent) }),
      ).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ response: "Tests pass now." });
      expect(sent[0]?.tools).toHaveLength(2);
    });

    it("takes the final response from a continuation without tools", async () => {
      const dataDir = await temporaryDataDir();
      await run(dataDir, [
        prompt,
        stop("Draft answer.", 1, false),
        stop("Final answer.", 2, true),
      ]);
      const sent: CompletedCodingAgentTurn[] = [];
      await flushPendingTurns({ dataDir, sendTrace: collect(sent) });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        response: "Final answer.",
        endedAt: "2026-08-20T10:00:02.000Z",
      });
    });

    it("sends a continuation that replaced the entry during a send", async () => {
      const dataDir = await temporaryDataDir();
      await run(dataDir, [
        prompt,
        ...tool("tool-1", 1),
        stop("Draft.", 3, false),
      ]);
      const sent: CompletedCodingAgentTurn[] = [];
      await flushPendingTurns({
        dataDir,
        sendTrace: async ({ turn }) => {
          if (sent.length === 0) {
            await run(dataDir, [
              ...tool("tool-2", 4),
              stop("Final.", 6, true),
            ]);
          }
          sent.push(turn);
        },
      });
      expect(sent.map((turn) => turn.response)).toEqual(["Draft.", "Final."]);
      expect(await listPendingTurns(dataDir)).toEqual([]);
    });

    it("removes turn state a day after its last write", async () => {
      const dataDir = await temporaryDataDir();
      await run(dataDir, [prompt, stop("Done.", 1, false)]);
      await handleClaudeHook(
        {
          hook_event_name: "UserPromptSubmit",
          session_id: "session-1",
          prompt_id: "prompt-interrupted",
          prompt: "Never finished",
        },
        { dataDir },
      );
      const sent: CompletedCodingAgentTurn[] = [];
      await flushPendingTurns({ dataDir, sendTrace: collect(sent) });
      await writeFile(join(dataDir, "turns", "corrupt.json"), "{");
      await removeTurnsWrittenBefore(
        dataDir,
        Date.now() - TURN_STATE_RETENTION_MS,
      );
      expect(await readdir(join(dataDir, "turns"))).toHaveLength(3);
      await removeTurnsWrittenBefore(dataDir, Date.now() + 1_000);
      expect(await readdir(join(dataDir, "turns"))).toEqual([]);

      await run(dataDir, [
        ...tool("tool-2", 4),
        stop("Late.", 6, true),
      ]);
      await flushPendingTurns({ dataDir, sendTrace: collect(sent) });
      expect(sent.map((turn) => turn.response)).toEqual(["Done."]);
    });
  });

  it("fails open when setup has not stored credentials", async () => {
    const dataDir = await temporaryDataDir(false);
    const warnings: string[] = [];
    await handleClaudeHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-1",
        prompt_id: "prompt-1",
        prompt: "Hello",
      },
      { dataDir },
    );
    const result = await handleClaudeHook(
      {
        hook_event_name: "Stop",
        session_id: "session-1",
        prompt_id: "prompt-1",
        last_assistant_message: "Hi",
      },
      { dataDir, warn: (message) => warnings.push(message) },
    );
    expect(result.status).toBe("ignored");
    expect(warnings.join("\n")).toContain("setup is incomplete");
  });
});
