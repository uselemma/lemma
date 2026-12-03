import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValidV1TraceBehavior,
  assertValidV1TracePayload,
} from "../../../test-support/trace-contract-validator.js";

import {
  readSessionStartNotice,
} from "../../../packages/ts/tracing/src/coding-agent-backlog.js";
import { codingAgentTurnTrace } from "../../../packages/ts/tracing/src/index.js";

import { writeCredentials } from "./credentials.js";
import { flushPendingTurns, mapHermesTurn } from "./flush.js";
import type { PendingHermesTurn } from "./types.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

function pendingTurn(): PendingHermesTurn {
  return {
    version: 1,
    apiUrl: "https://dev.api.uselemma.ai",
    projectId: "10000000-0000-0000-0000-000000000001",
    turn: {
      version: 1,
      sessionId: "session-1",
      turnId: "turn-1",
      prompt: "Fix the test",
      response: "The test now passes.",
      startedAt: "2026-08-21T01:00:00.000Z",
      endedAt: "2026-08-21T01:00:03.000Z",
      generationStartedAt: "2026-08-21T01:00:00.100Z",
      generationEndedAt: "2026-08-21T01:00:02.900Z",
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      tools: [
        {
          toolUseId: "tool-1",
          toolName: "terminal",
          input: { command: "pnpm test" },
          output: { exitCode: 0 },
          startedAt: "2026-08-21T01:00:01.000Z",
          endedAt: "2026-08-21T01:00:02.000Z",
        },
      ],
    },
  };
}

async function temporaryDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-flush-"));
  directories.push(dataDir);
  await writeCredentials(
    {
      version: 1,
      apiUrl: "https://dev.api.uselemma.ai",
      projectId: "10000000-0000-0000-0000-000000000001",
      credentialId: "credential-1",
      accessToken: "lemma_ci_scoped-secret",
    },
    { dataDir },
  );
  await mkdir(join(dataDir, "pending"), { recursive: true });
  await writeFile(
    join(dataDir, "pending", "turn.json"),
    `${JSON.stringify(pendingTurn())}\n`,
  );
  return dataDir;
}

describe("Hermes turn mapping", () => {
  it("maps a completed native turn through the shared coding-agent mapper", () => {
    const turn = mapHermesTurn(pendingTurn().turn);

    expect(turn).toMatchObject({
      harness: "hermes",
      sessionId: "session-1",
      turnId: "turn-1",
      status: "completed",
      response: "The test now passes.",
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      tools: [{ toolUseId: "tool-1", toolName: "terminal" }],
    });

    const trace = codingAgentTurnTrace(turn);
    const payload = trace.context.toPayload(
      "10000000-0000-0000-0000-000000000001",
      new Date(trace.startedAt),
      new Date(trace.endedAt),
    );
    assertValidV1TracePayload(payload, "lemma-hermes");
    assertValidV1TraceBehavior(payload, "lemma-hermes");
    expect(payload).toMatchObject({
      project_id: "10000000-0000-0000-0000-000000000001",
      trace: {
        input: "Fix the test",
        output: "The test now passes.",
        thread_id: "session-1",
        spans: [
          expect.objectContaining({
            type: "generation",
            model: "claude-sonnet-4-6",
          }),
          expect.objectContaining({
            type: "tool",
            tool_name: "terminal",
            tool_call_id: "tool-1",
          }),
        ],
      },
    });
  });

  it("maps a failed native turn with status ERROR and omitted output", () => {
    const failed = pendingTurn().turn;
    failed.response = "";
    failed.error = "Upstream API 500";
    failed.metadata = { "hermes.failed": true };

    const turn = mapHermesTurn(failed);
    const trace = codingAgentTurnTrace(turn);
    const payload = trace.context.toPayload(
      "10000000-0000-0000-0000-000000000001",
      new Date(trace.startedAt),
      new Date(trace.endedAt),
    );
    assertValidV1TracePayload(payload, "lemma-hermes failed");
    assertValidV1TraceBehavior(payload, "lemma-hermes failed");
    expect(payload.trace).toMatchObject({
      status: "ERROR",
      error: "Upstream API 500",
    });
    expect(payload.trace).not.toHaveProperty("output");
    expect(payload.trace.spans[0]).toMatchObject({
      type: "generation",
      status: "ERROR",
      error: "Upstream API 500",
    });
    expect(payload.trace.spans[0]).not.toHaveProperty("llm_output_messages");
  });

  it("serializes concurrent pending delivery flushes", async () => {
    const dataDir = await temporaryDataDir();
    let releaseRequest: (() => void) | undefined;
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          releaseRequest = () => resolve(new Response("{}", { status: 201 }));
        }),
    );

    const firstFlush = flushPendingTurns({ dataDir, fetch: fetchMock });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(await flushPendingTurns({ dataDir, fetch: fetchMock })).toBe(0);
    releaseRequest?.();

    expect(await firstFlush).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await readdir(join(dataDir, "pending"))).toEqual([]);
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("user-agent"),
    ).toMatch(/^@uselemma\/hermes\/\d+\.\d+\.\d+$/);
  });

  it("retains failed traces without logging credentials or response bodies", async () => {
    const dataDir = await temporaryDataDir();
    const warnings: string[] = [];
    const responseBody = "server echoed lemma_ci_scoped-secret and private-body";

    expect(
      await flushPendingTurns({
        dataDir,
        fetch: async () => new Response(responseBody, { status: 401 }),
        warn: (message) => warnings.push(message),
      }),
    ).toBe(0);

    expect(warnings).toEqual([
      "Lemma Hermes retained a trace for retry (turn.json): Lemma answered HTTP 401.",
    ]);
    expect(warnings.join("\n")).not.toContain("lemma_ci_scoped-secret");
    expect(warnings.join("\n")).not.toContain("private-body");
    expect(await readFile(join(dataDir, "pending", "turn.json"), "utf8"))
      .toContain("turn-1");
  });

  it("stops sending at a rejected key until setup stores another", async () => {
    const dataDir = await temporaryDataDir();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 403 }),
    );

    await flushPendingTurns({ dataDir, fetch: fetchMock });
    await flushPendingTurns({ dataDir, fetch: fetchMock });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(
      JSON.parse(await readFile(join(dataDir, "last-error.json"), "utf8")),
    ).toMatchObject({ credentialId: "credential-1", status: 403 });
    const notice = await readSessionStartNotice(dataDir, "credential-1", {
      harness: "Hermes",
      setupCommand: "pnpm dlx @uselemma/hermes setup",
    });
    expect(
      JSON.parse(await readFile(join(dataDir, "notice.json"), "utf8")),
    ).toEqual({ version: 1, credentialId: "credential-1", ...notice });
    expect(notice?.message).toMatch(
      /^Lemma stopped sending Hermes traces: .*\(HTTP 403\).*`pnpm dlx @uselemma\/hermes setup`/,
    );

    await writeCredentials(
      {
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "10000000-0000-0000-0000-000000000001",
        credentialId: "credential-2",
        accessToken: "lemma_ci_new",
      },
      { dataDir },
    );
    fetchMock.mockResolvedValue(new Response("{}", { status: 201 }));
    expect(await flushPendingTurns({ dataDir, fetch: fetchMock })).toBe(1);
    await expect(readFile(join(dataDir, "notice.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
