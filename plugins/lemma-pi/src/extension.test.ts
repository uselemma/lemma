import { mkdtempSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertValidV1TraceBehavior,
  assertValidV1TracePayload,
} from "../../../test-support/trace-contract-validator.js";

import {
  completeCodingAgentTurn,
  startCodingAgentTurn,
  type CompletedCodingAgentTurn,
} from "@uselemma/tracing";
import type { LemmaPiCredentials } from "./credentials.js";
import { createLemmaPiExtension } from "./extension.js";
import {
  TraceDeliveryError,
} from "../../../packages/ts/tracing/src/coding-agent-delivery.js";
import { writePendingTurn } from "./pending.js";

type Handler = (event: never, context: ExtensionContext) => unknown;

const credentials: LemmaPiCredentials = {
  version: 1,
  apiUrl: "https://api.example.test",
  projectId: "10000000-0000-0000-0000-000000000001",
  credentialId: "credential-1",
  accessToken: "lemma_ci_scoped-secret",
};

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lemma-pi-extension-"));
  vi.stubEnv("LEMMA_PI_DATA_DIR", dataDir);
});

function extensionFixture() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as ExtensionAPI;
  const warnings: string[] = [];
  const context = {
    model: { id: "claude-sonnet-4", provider: "anthropic" },
    sessionManager: { getSessionId: () => "session-1" },
    ui: { notify: (message: string) => warnings.push(message) },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: Record<string, unknown> = {}) => {
    await handlers.get(name)?.({ type: name, ...event } as never, context);
  };
  const runTurn = async (prompt: string) => {
    await emit("before_agent_start", { prompt });
    await emit("agent_end", {
      messages: [{ role: "assistant", content: `Answered ${prompt}` }],
    });
    await emit("agent_settled");
  };
  return { handlers, pi, context, warnings, emit, runTurn };
}

async function pendingFiles(): Promise<string[]> {
  return readdir(join(dataDir, "pending")).catch(() => []);
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

describe("Pi extension compatibility adapter", () => {
  it("delivers traces with the plugin User-Agent", async () => {
    const fixture = extensionFixture();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    createLemmaPiExtension({
      createId: () => "turn-ua",
      readCredentials: () => ({
        version: 1,
        apiUrl: "https://api.example.test",
        projectId: "10000000-0000-0000-0000-000000000001",
        credentialId: "credential-1",
        accessToken: "lemma_ci_scoped-secret",
      }),
    })(fixture.pi);

    await fixture.handlers.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "Inspect the repo" } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_settled")?.(
      { type: "agent_settled" } as never,
      fixture.context,
    );

    expect(fixture.warnings).toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("user-agent"),
    ).toMatch(/^@uselemma\/pi\/\d+\.\d+\.\d+$/);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    assertValidV1TracePayload(body, "lemma-pi extension");
    assertValidV1TraceBehavior(body, "lemma-pi extension");
  });

  it("extracts sanitized error detail from event.result when tool_execution_end has isError", async () => {
    const fixture = extensionFixture();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let counter = 0;
    createLemmaPiExtension({
      now: () => new Date(Date.UTC(2026, 7, 21, 1, 0, counter++)),
      createId: () => "turn-tool-err",
      readCredentials: () => credentials,
    })(fixture.pi);

    await fixture.emit("before_agent_start", { prompt: "Run failing command" });
    await fixture.emit("tool_execution_start", {
      toolCallId: "tool-err-1",
      toolName: "bash",
      args: { command: "false" },
    });
    await fixture.emit("tool_execution_end", {
      toolCallId: "tool-err-1",
      toolName: "bash",
      isError: true,
      result: {
        content: [
          { type: "text", text: "ENOENT: missing config with Bearer super-secret" },
        ],
        apiKey: "must-not-leak",
      },
    });
    await fixture.emit("tool_execution_start", {
      toolCallId: "tool-err-2",
      toolName: "bash",
      args: { command: "empty-err" },
    });
    await fixture.emit("tool_execution_end", {
      toolCallId: "tool-err-2",
      toolName: "bash",
      isError: true,
      result: undefined,
    });
    await fixture.emit("agent_end", {
      messages: [{ role: "assistant", content: "Both commands failed." }],
    });
    await fixture.emit("agent_settled");

    expect(fetchMock).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    assertValidV1TracePayload(payload, "lemma-pi tool error detail");
    assertValidV1TraceBehavior(payload, "lemma-pi tool error detail");
    const tools = payload.trace.spans.filter(
      (s: { type: string }) => s.type === "tool",
    );
    expect(tools[0]).toMatchObject({
      tool_call_id: "tool-err-1",
      status: "ERROR",
      error: "ENOENT: missing config with Bearer [REDACTED]",
    });
    expect(tools[0]).not.toHaveProperty("output");
    expect(JSON.stringify(payload)).not.toContain("super-secret");
    expect(JSON.stringify(payload)).not.toContain("must-not-leak");
    expect(tools[1]).toMatchObject({
      tool_call_id: "tool-err-2",
      status: "ERROR",
      error: "Pi tool execution failed",
    });
  });

  it("maps native Pi lifecycle events with sensitive tool data redacted", async () => {
    const fixture = extensionFixture();
    const sendTrace = vi.fn(
      async (
        _turn: CompletedCodingAgentTurn,
        _credentials: LemmaPiCredentials,
      ) => undefined,
    );
    let counter = 0;
    createLemmaPiExtension({
      now: () => new Date(Date.UTC(2026, 7, 21, 1, 0, counter++)),
      createId: () => "turn-1",
      readCredentials: () => ({
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "10000000-0000-0000-0000-000000000001",
        credentialId: "credential-1",
        accessToken: "lemma_ci_scoped-secret",
      }),
      sendTrace,
    })(fixture.pi);

    await fixture.handlers.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "Inspect the repo" } as never,
      fixture.context,
    );
    await fixture.handlers.get("tool_execution_start")?.(
      {
        type: "tool_execution_start",
        toolCallId: "tool-1",
        toolName: "read",
        args: { path: "README.md", apiKey: "must-not-leak" },
      } as never,
      fixture.context,
    );
    await fixture.handlers.get("tool_execution_end")?.(
      {
        type: "tool_execution_end",
        toolCallId: "tool-1",
        toolName: "read",
        result: { text: "contents", access_token: "must-not-leak" },
        isError: false,
      } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_end")?.(
      {
        type: "agent_end",
        messages: [
          { role: "user", content: "Inspect the repo" },
          { role: "assistant", content: [{ type: "text", text: "Done" }] },
        ],
      } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_settled")?.(
      { type: "agent_settled" } as never,
      fixture.context,
    );

    expect(sendTrace).toHaveBeenCalledOnce();
    expect(sendTrace.mock.calls[0][0]).toMatchObject({
      harness: "pi",
      sessionId: "session-1",
      turnId: "turn-1",
      prompt: "Inspect the repo",
      response: "Done",
      metadata: {
        "lemma.harness.session_event_source": "native-lifecycle",
        "pi.compatibility_source": "extension-events",
      },
    });
    expect(JSON.stringify(sendTrace.mock.calls[0][0])).not.toContain(
      "must-not-leak",
    );
  });

  it("sends one trace with the latest response after retries settle", async () => {
    const fixture = extensionFixture();
    const sendTrace = vi.fn(
      async (
        _turn: CompletedCodingAgentTurn,
        _credentials: LemmaPiCredentials,
      ) => undefined,
    );
    createLemmaPiExtension({
      createId: () => "turn-1",
      readCredentials: () => ({
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "10000000-0000-0000-0000-000000000001",
        credentialId: "credential-1",
        accessToken: "lemma_ci_scoped-secret",
      }),
      sendTrace,
    })(fixture.pi);

    await fixture.handlers.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "Retry this" } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_end")?.(
      {
        type: "agent_end",
        messages: [{ role: "assistant", content: "Temporary failure" }],
      } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_end")?.(
      {
        type: "agent_end",
        messages: [{ role: "assistant", content: "Recovered" }],
      } as never,
      fixture.context,
    );

    expect(sendTrace).not.toHaveBeenCalled();

    await fixture.handlers.get("agent_settled")?.(
      { type: "agent_settled" } as never,
      fixture.context,
    );

    expect(sendTrace).toHaveBeenCalledOnce();
    expect(sendTrace.mock.calls[0][0]).toMatchObject({
      turnId: "turn-1",
      prompt: "Retry this",
      response: "Recovered",
    });
  });

  describe("when delivery fails", () => {
    it("keeps the turn and sends it after the next turn", async () => {
      const fixture = extensionFixture();
      const statuses = [503, 201, 201];
      const fetchMock = vi.fn<typeof fetch>(
        async () => new Response("{}", { status: statuses.shift() }),
      );
      vi.stubGlobal("fetch", fetchMock);
      let turn = 0;
      createLemmaPiExtension({
        createId: () => `turn-${++turn}`,
        readCredentials: () => credentials,
      })(fixture.pi);

      await fixture.runTurn("first");
      expect(fixture.warnings).toEqual([
        "Lemma Pi will retry 1 trace after the next turn: Lemma answered HTTP 503.",
      ]);
      expect(await pendingFiles()).toHaveLength(1);

      await fixture.runTurn("second");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const prompts = fetchMock.mock.calls
        .slice(1)
        .map(([, init]) => JSON.parse(String(init?.body)).trace.input)
        .sort();
      expect(prompts).toEqual(["first", "second"]);
      expect(await pendingFiles()).toEqual([]);
      expect(fixture.warnings).toHaveLength(1);
    });

    it("sends turns kept by an earlier session when a session starts", async () => {
      const fixture = extensionFixture();
      await writePendingTurn(
        completeCodingAgentTurn(
          startCodingAgentTurn({
            harness: "pi",
            sessionId: "session-0",
            turnId: "turn-0",
            prompt: "earlier",
            startedAt: "2026-08-21T01:00:00.000Z",
          }),
          { response: "Done", endedAt: "2026-08-21T01:00:01.000Z" },
        ),
        credentials,
        { dataDir },
      );
      const sendTrace = vi.fn(
        async (_turn: CompletedCodingAgentTurn) => undefined,
      );
      createLemmaPiExtension({
        readCredentials: () => credentials,
        sendTrace,
      })(fixture.pi);

      await fixture.emit("session_start", { reason: "startup" });

      await vi.waitFor(async () => {
        expect(await pendingFiles()).toEqual([]);
      });
      expect(sendTrace).toHaveBeenCalledOnce();
      expect(sendTrace.mock.calls[0][0]).toMatchObject({ prompt: "earlier" });
    });

    it("survives a session replaced while the startup flush runs", async () => {
      const fixture = extensionFixture();
      await writePendingTurn(
        completeCodingAgentTurn(
          startCodingAgentTurn({
            harness: "pi",
            sessionId: "session-0",
            turnId: "turn-0",
            prompt: "earlier",
            startedAt: "2026-08-21T01:00:00.000Z",
          }),
          { response: "Done", endedAt: "2026-08-21T01:00:01.000Z" },
        ),
        credentials,
        { dataDir },
      );
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      const sendTrace = vi.fn(async () => {
        throw new TraceDeliveryError(503, new Error("unavailable"));
      });
      createLemmaPiExtension({ readCredentials: () => credentials, sendTrace })(
        fixture.pi,
      );
      const stale = {
        ...fixture.context,
        get ui(): never {
          throw new Error("stale extension context");
        },
      } as unknown as ExtensionContext;

      await fixture.handlers.get("session_start")?.(
        { type: "session_start", reason: "startup" } as never,
        stale,
      );
      await vi.waitFor(() => expect(sendTrace).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.off("unhandledRejection", unhandled);

      expect(unhandled).not.toHaveBeenCalled();
    });

    it("stays silent about a turn queued for another project", async () => {
      const fixture = extensionFixture();
      await writePendingTurn(
        completeCodingAgentTurn(
          startCodingAgentTurn({
            harness: "pi",
            sessionId: "session-0",
            turnId: "turn-0",
            prompt: "elsewhere",
            startedAt: "2026-08-21T01:00:00.000Z",
          }),
          { response: "Done", endedAt: "2026-08-21T01:00:01.000Z" },
        ),
        { ...credentials, projectId: "20000000-0000-0000-0000-000000000002" },
        { dataDir },
      );
      const sendTrace = vi.fn(async () => undefined);
      createLemmaPiExtension({ readCredentials: () => credentials, sendTrace })(
        fixture.pi,
      );

      await fixture.runTurn("first");

      expect(sendTrace).toHaveBeenCalledOnce();
      expect(fixture.warnings).toEqual([]);
      expect(await pendingFiles()).toHaveLength(1);
    });

    it("names the cause of a send that failed for another reason", async () => {
      const fixture = extensionFixture();
      createLemmaPiExtension({
        readCredentials: () => credentials,
        sendTrace: async () => {
          throw new Error("disk full");
        },
      })(fixture.pi);

      await fixture.runTurn("first");

      expect(fixture.warnings).toEqual([
        "Lemma Pi will retry 1 trace after the next turn: disk full.",
      ]);
    });

    it("names setup only when Lemma rejects the credential", async () => {
      const fixture = extensionFixture();
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(
          async () => new Response("echo lemma_ci_scoped-secret", { status: 401 }),
        ),
      );
      createLemmaPiExtension({ readCredentials: () => credentials })(
        fixture.pi,
      );

      await fixture.runTurn("first");

      expect(fixture.warnings).toHaveLength(1);
      expect(fixture.warnings[0]).toMatch(
        /^Lemma stopped sending Pi traces: it rejected this plugin's key \(HTTP 401\).*`pnpm dlx @uselemma\/pi setup`/,
      );
    });
  });

  it("stops sending after Lemma rejects the key and says so at session start", async () => {
    const fixture = extensionFixture();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 401 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let turn = 0;
    createLemmaPiExtension({
      createId: () => `turn-${++turn}`,
      readCredentials: () => credentials,
    })(fixture.pi);

    await fixture.runTurn("first");
    await fixture.runTurn("second");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await pendingFiles()).toHaveLength(2);

    await fixture.emit("session_start", { reason: "startup" });
    await vi.waitFor(() => expect(fixture.warnings).toHaveLength(2));
    expect(fixture.warnings[0]).toMatch(
      /^Lemma stopped sending Pi traces: it rejected this plugin's key \(HTTP 401\)/,
    );
    expect(fixture.warnings[0]).toContain("pnpm dlx @uselemma/pi setup");
    expect(fixture.warnings[1]).toBe(fixture.warnings[0]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails closed when setup has not stored credentials", async () => {
    const fixture = extensionFixture();
    const sendTrace = vi.fn(
      async (
        _turn: CompletedCodingAgentTurn,
        _credentials: LemmaPiCredentials,
      ) => undefined,
    );
    createLemmaPiExtension({
      readCredentials: () => null,
      sendTrace,
    })(fixture.pi);
    await fixture.handlers.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "hello" } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_end")?.(
      { type: "agent_end", messages: [] } as never,
      fixture.context,
    );
    await fixture.handlers.get("agent_settled")?.(
      { type: "agent_settled" } as never,
      fixture.context,
    );
    expect(sendTrace).not.toHaveBeenCalled();
    expect(fixture.warnings.join("\n")).toContain(
      "rotate the scoped credential",
    );
  });
});
