import { describe, expect, it, vi } from "vitest";

import { Lemma } from "./client";
import {
  codingAgentTurnTrace,
  completeCodingAgentTurn,
  recordCodingAgentToolResult,
  recordCodingAgentToolStart,
  reopenCodingAgentTurn,
  startCodingAgentTurn,
} from "./coding-agent";

function jsonBody(call: unknown[]) {
  return JSON.parse(String((call[1] as RequestInit).body)) as {
    trace: {
      id: string;
      thread_id: string;
      input: unknown;
      output: unknown;
      metadata: Record<string, unknown>;
      spans: Array<Record<string, unknown>>;
    };
  };
}

describe("coding-agent turn assembly", () => {
  it("builds two complete traces linked by one harness session", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "scoped-key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    const first = completeCodingAgentTurn(
      recordCodingAgentToolResult(
        recordCodingAgentToolStart(
          startCodingAgentTurn({
            harness: "codex",
            sessionId: "session-1",
            turnId: "turn-1",
            traceId: "trace-1",
            generationId: "generation-1",
            prompt: "Inspect the repository",
            startedAt: "2026-08-19T10:00:00.000Z",
            model: "gpt-5",
          }),
          {
            toolUseId: "tool-1",
            toolName: "exec_command",
            input: { cmd: "rg --files" },
            startedAt: "2026-08-19T10:00:01.000Z",
          },
        ),
        {
          toolUseId: "tool-1",
          toolName: "exec_command",
          input: { cmd: "rg --files" },
          output: { output: "package.json" },
          endedAt: "2026-08-19T10:00:02.000Z",
        },
      ),
      {
        response: "I found the package manifest.",
        endedAt: "2026-08-19T10:00:03.000Z",
        generationStartedAt: "2026-08-19T10:00:02.000Z",
        generationEndedAt: "2026-08-19T10:00:03.000Z",
      },
    );
    const second = completeCodingAgentTurn(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-2",
        traceId: "trace-2",
        generationId: "generation-2",
        prompt: "Now explain it",
        startedAt: "2026-08-19T10:01:00.000Z",
      }),
      {
        response: "It is a TypeScript package.",
        endedAt: "2026-08-19T10:01:01.000Z",
      },
    );

    for (const turn of [first, second]) {
      const assembled = codingAgentTurnTrace(turn);
      await lemma.ingest(assembled.context, {
        startedAt: new Date(assembled.startedAt),
        endedAt: new Date(assembled.endedAt),
      });
    }

    const bodies = fetchMock.mock.calls.map(jsonBody);
    expect(bodies.map((body) => body.trace.id)).toEqual(["trace-1", "trace-2"]);
    expect(bodies.map((body) => body.trace.thread_id)).toEqual([
      "session-1",
      "session-1",
    ]);
    expect(bodies[0].trace).toMatchObject({
      input: "Inspect the repository",
      output: "I found the package manifest.",
      metadata: {
        "lemma.harness.id": "codex",
        "lemma.harness.session_id": "session-1",
        "lemma.harness.turn_id": "turn-1",
      },
    });
    expect(bodies[0].trace.spans).toEqual([
      expect.objectContaining({
        id: "tool-1",
        name: "exec_command",
        type: "tool",
        input: { cmd: "rg --files" },
        output: { output: "package.json" },
        tool_name: "exec_command",
        tool_call_id: "tool-1",
        started_at: "2026-08-19T10:00:01.000Z",
        ended_at: "2026-08-19T10:00:02.000Z",
      }),
      expect.objectContaining({
        id: "generation-1",
        name: "codex response",
        type: "generation",
        model: "gpt-5",
        llm_input_messages: [{ role: "user", content: "Inspect the repository" }],
        llm_output_messages: [
          { role: "assistant", content: "I found the package manifest." },
        ],
        started_at: "2026-08-19T10:00:02.000Z",
        ended_at: "2026-08-19T10:00:03.000Z",
      }),
    ]);
  });

  it("derives stable trace and generation ids from the turn identity", () => {
    const options = {
      harness: "codex" as const,
      sessionId: "session-1",
      turnId: "turn-1",
      prompt: "hello",
      startedAt: "2026-08-19T10:00:00.000Z",
    };

    const first = startCodingAgentTurn(options);
    const replay = startCodingAgentTurn(options);
    const nextTurn = startCodingAgentTurn({ ...options, turnId: "turn-2" });

    expect(replay.traceId).toBe(first.traceId);
    expect(replay.generationId).toBe(first.generationId);
    expect(nextTurn.traceId).not.toBe(first.traceId);
    expect(first.traceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("finalizes on the assistant response without a session-end event", () => {
    const completed = completeCodingAgentTurn(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "still-open",
        turnId: "turn-1",
        prompt: "Keep this chat open",
        startedAt: "2026-08-19T10:00:00.000Z",
      }),
      {
        response: "The turn is still complete.",
        endedAt: "2026-08-19T10:00:01.000Z",
      },
    );

    expect(completed.status).toBe("completed");
    expect(codingAgentTurnTrace(completed).endedAt).toBe(
      "2026-08-19T10:00:01.000Z",
    );
  });

  it("makes duplicate completion idempotent and rejects late tools", () => {
    const completed = completeCodingAgentTurn(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "hello",
        startedAt: "2026-08-19T10:00:00.000Z",
      }),
      {
        response: "first",
        endedAt: "2026-08-19T10:00:01.000Z",
      },
    );

    expect(
      completeCodingAgentTurn(completed, {
        response: "ignored duplicate",
        endedAt: "2026-08-19T10:00:02.000Z",
      }),
    ).toBe(completed);
    expect(() =>
      recordCodingAgentToolStart(completed, {
        toolUseId: "late",
        toolName: "exec_command",
        input: {},
        startedAt: "2026-08-19T10:00:02.000Z",
      }),
    ).toThrow("already completed");
  });

  it("records a post-tool event even when the pre-tool event was missed", () => {
    const open = recordCodingAgentToolResult(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "hello",
        startedAt: "2026-08-19T10:00:00.000Z",
      }),
      {
        toolUseId: "tool-1",
        toolName: "read_file",
        input: { path: "README.md" },
        error: "permission denied",
        endedAt: "2026-08-19T10:00:01.000Z",
      },
    );

    expect(open.tools).toEqual([
      expect.objectContaining({
        toolUseId: "tool-1",
        toolName: "read_file",
        input: { path: "README.md" },
        error: "permission denied",
        endedAt: "2026-08-19T10:00:01.000Z",
        startTimeMissing: true,
      }),
    ]);
  });

  it("merges a delayed start into a result-only tool", () => {
    const resultOnly = recordCodingAgentToolResult(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "hello",
        startedAt: "2026-08-19T10:00:00.000Z",
      }),
      {
        toolUseId: "tool-1",
        toolName: "read_file",
        output: "contents",
        endedAt: "2026-08-19T10:00:02.000Z",
      },
    );

    const merged = recordCodingAgentToolStart(resultOnly, {
      toolUseId: "tool-1",
      toolName: "read_file",
      input: { path: "README.md" },
      startedAt: "2026-08-19T10:00:01.000Z",
    });

    expect(merged.tools).toEqual([
      expect.objectContaining({
        toolUseId: "tool-1",
        input: { path: "README.md" },
        output: "contents",
        startedAt: "2026-08-19T10:00:01.000Z",
        endedAt: "2026-08-19T10:00:02.000Z",
        startTimeMissing: undefined,
      }),
    ]);
  });

  it("marks missing tool telemetry without inventing an execution failure", async () => {
    const completed = completeCodingAgentTurn(
      recordCodingAgentToolStart(
        startCodingAgentTurn({
          harness: "codex",
          sessionId: "session-1",
          turnId: "turn-1",
          prompt: "run a tool",
          startedAt: "2026-08-19T10:00:00.000Z",
        }),
        {
          toolUseId: "tool-1",
          toolName: "exec_command",
          startedAt: "2026-08-19T10:00:01.000Z",
        },
      ),
      {
        response: "The tool result was lost.",
        endedAt: "2026-08-19T10:00:02.000Z",
      },
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "scoped-key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    const assembled = codingAgentTurnTrace(completed);
    await lemma.ingest(assembled.context, {
      startedAt: new Date(assembled.startedAt),
      endedAt: new Date(assembled.endedAt),
    });

    expect(completed.tools[0]).toMatchObject({
      resultMissing: true,
    });
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).toMatchObject({
      metadata: {
        tool_use_id: "tool-1",
        result_missing: true,
      },
    });
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).not.toHaveProperty(
      "ended_at",
    );
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).not.toHaveProperty(
      "status",
    );
    expect(
      jsonBody(fetchMock.mock.calls[0]).trace.spans[0].error,
    ).toBeUndefined();
  });

  it("emits the assistant generation without inventing unavailable timing", async () => {
    const completed = completeCodingAgentTurn(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "hello",
        startedAt: "2026-08-19T10:00:00.000Z",
        model: "gpt-5",
      }),
      {
        response: "done",
        endedAt: "2026-08-19T10:00:02.000Z",
      },
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "scoped-key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    const assembled = codingAgentTurnTrace(completed);
    await lemma.ingest(assembled.context, {
      startedAt: new Date(assembled.startedAt),
      endedAt: new Date(assembled.endedAt),
    });

    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans).toEqual([
      expect.objectContaining({
        id: completed.generationId,
        type: "generation",
        model: "gpt-5",
        llm_input_messages: [{ role: "user", content: "hello" }],
        llm_output_messages: [{ role: "assistant", content: "done" }],
        metadata: { timing_missing: true },
      }),
    ]);
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).not.toHaveProperty(
      "started_at",
    );
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).not.toHaveProperty(
      "ended_at",
    );
  });

  it("treats a null tool error as success and marks missing starts", async () => {
    const completed = completeCodingAgentTurn(
      recordCodingAgentToolResult(
        startCodingAgentTurn({
          harness: "codex",
          sessionId: "session-1",
          turnId: "turn-1",
          prompt: "read a file",
          startedAt: "2026-08-19T10:00:00.000Z",
        }),
        {
          toolUseId: "tool-1",
          toolName: "read_file",
          error: null,
          endedAt: "2026-08-19T10:00:01.000Z",
        },
      ),
      {
        response: "Done.",
        endedAt: "2026-08-19T10:00:02.000Z",
      },
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    const lemma = new Lemma({
      apiKey: "scoped-key",
      projectId: "10000000-0000-0000-0000-000000000001",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as typeof fetch,
    });

    const assembled = codingAgentTurnTrace(completed);
    await lemma.ingest(assembled.context, {
      startedAt: new Date(assembled.startedAt),
      endedAt: new Date(assembled.endedAt),
    });

    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).toMatchObject({
      status: "OK",
      ended_at: "2026-08-19T10:00:01.000Z",
      metadata: {
        tool_use_id: "tool-1",
        start_time_missing: true,
      },
    });
    expect(jsonBody(fetchMock.mock.calls[0]).trace.spans[0]).not.toHaveProperty(
      "started_at",
    );
  });

  it("preserves an explicit null tool input", () => {
    const open = recordCodingAgentToolResult(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "run a no-argument tool",
        startedAt: "2026-08-19T10:00:00.000Z",
      }),
      {
        toolUseId: "tool-1",
        toolName: "refresh",
        input: null,
        output: "done",
        endedAt: "2026-08-19T10:00:01.000Z",
      },
    );

    expect(open.tools[0].input).toBeNull();
  });

  it("normalizes Error objects before turns are persisted", () => {
    const open = recordCodingAgentToolResult(
      startCodingAgentTurn({
        harness: "codex",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "read a file",
        startedAt: "2026-08-19T10:00:00.000Z",
      }),
      {
        toolUseId: "tool-1",
        toolName: "read_file",
        error: new TypeError("permission denied"),
        endedAt: "2026-08-19T10:00:01.000Z",
      },
    );

    expect(open.tools[0].error).toBe("TypeError: permission denied");
    expect(JSON.parse(JSON.stringify(open))).toMatchObject({
      tools: [{ error: "TypeError: permission denied" }],
    });
  });
  it("reopens a completed turn so later tools extend the same trace", () => {
    const completed = completeCodingAgentTurn(
      recordCodingAgentToolStart(
        startCodingAgentTurn({
          harness: "claude-code",
          sessionId: "session-1",
          turnId: "prompt-1",
          prompt: "Fix the test",
          startedAt: "2026-08-20T10:00:00.000Z",
          model: "claude-opus-4-1",
        }),
        { toolUseId: "tool-1", toolName: "Bash", startedAt: "2026-08-20T10:00:01.000Z" },
      ),
      { response: "Draft", endedAt: "2026-08-20T10:00:02.000Z" },
    );
    const reopened = reopenCodingAgentTurn(completed);

    expect(reopened).toEqual({
      version: 1,
      status: "open",
      harness: "claude-code",
      sessionId: "session-1",
      turnId: "prompt-1",
      traceId: completed.traceId,
      generationId: expect.any(String),
      prompt: "Fix the test",
      model: "claude-opus-4-1",
      provider: undefined,
      metadata: undefined,
      startedAt: "2026-08-20T10:00:00.000Z",
      tools: [
        {
          toolUseId: "tool-1",
          toolName: "Bash",
          input: undefined,
          error: undefined,
          startedAt: "2026-08-20T10:00:01.000Z",
        },
      ],
      earlierResponses: [
        {
          generationId: completed.generationId,
          response: "Draft",
          model: "claude-opus-4-1",
          provider: undefined,
          generationStartedAt: undefined,
          generationEndedAt: undefined,
        },
      ],
    });
    expect(reopened.generationId).not.toBe(completed.generationId);
    expect(reopenCodingAgentTurn(completed).generationId).toBe(
      reopened.generationId,
    );
    const final = completeCodingAgentTurn(
      recordCodingAgentToolResult(reopened, {
        toolUseId: "tool-1",
        toolName: "Bash",
        endedAt: "2026-08-20T10:00:03.000Z",
      }),
      { response: "Final", endedAt: "2026-08-20T10:00:04.000Z" },
    );
    expect(final).toMatchObject({
      traceId: completed.traceId,
      response: "Final",
      tools: [{ toolUseId: "tool-1", endedAt: "2026-08-20T10:00:03.000Z" }],
    });

    const trace = codingAgentTurnTrace(final);
    const payload = trace.context.toPayload(
      "10000000-0000-0000-0000-000000000001",
      new Date(trace.startedAt),
      new Date(trace.endedAt),
    );
    expect(payload.trace.output).toBe("Final");
    expect(
      payload.trace.spans
        .filter((span) => span.type === "generation")
        .map((span) => [span.id, span.llm_output_messages?.[0]?.content]),
    ).toEqual([
      [completed.generationId, "Draft"],
      [reopened.generationId, "Final"],
    ]);

    const again = reopenCodingAgentTurn(final);
    expect(again.earlierResponses?.map((entry) => entry.generationId)).toEqual([
      completed.generationId,
      reopened.generationId,
    ]);
    expect(
      new Set([completed.generationId, reopened.generationId, again.generationId])
        .size,
    ).toBe(3);
  });
});
