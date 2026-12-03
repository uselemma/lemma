import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { describe, expect, it, vi } from "vitest";
import {
  assertValidV1TraceBehavior,
  assertValidV1TracePayload,
} from "../../../test-support/trace-contract-validator.js";

import { LEMMA_PI_CREDENTIALS_HELP } from "./credentials.js";
import { createLemmaPiTelemetryContext } from "./telemetry.js";

const credentials = {
  version: 1 as const,
  apiUrl: "https://dev.api.uselemma.ai",
  projectId: "10000000-0000-0000-0000-000000000001",
  credentialId: "credential-1",
  accessToken: "lemma_ci_scoped-secret",
};

describe("Pi telemetry exporter", () => {
  it("maps Pi run, generation, and tool spans to one SDK ingest payload", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 201 }));
    let time = Date.parse("2026-08-21T01:00:00.000Z");
    let id = 0;
    const context = createLemmaPiTelemetryContext({
      credentials,
      fetch: fetchMock,
      now: () => new Date((time += 100)),
      createId: () =>
        `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
    });

    await context.startSpan(
      {
        name: "pi.harness.run",
        attributes: {
          "pi.session.id": "session-1",
          "pi.operation.id": "operation-1",
          "pi.lane.name": "main",
          "pi.api_key": "must-not-leak",
        },
      },
      async (run: TelemetrySpan) => {
        await run.startSpan(
          {
            name: "pi.ai.request",
            attributes: {
              "pi.ai.operation": "stream",
              "pi.ai.provider": "anthropic",
              "pi.ai.model": "claude-sonnet-4",
              "pi.ai.api": "messages",
              "pi.ai.streaming": true,
            },
          },
          (generation) => {
            generation.setAttributes({
              "pi.ai.response.model": "claude-sonnet-4-20250514",
              "pi.ai.usage.input_tokens": 12,
              "pi.ai.usage.output_tokens": 7,
            });
          },
        );
        await run.startSpan(
          {
            name: "pi.harness.tool",
            attributes: {
              "pi.tool.name": "read",
              "pi.tool.call_id": "tool-1",
            },
          },
          () => undefined,
        );
      },
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://dev.api.uselemma.ai/traces/ingest",
    );
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("/otel/v1/traces");
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).get("user-agent"),
    ).toMatch(/^@uselemma\/pi\/\d+\.\d+\.\d+$/);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      project_id: string;
      trace: {
        name: string;
        thread_id?: string;
        metadata?: Record<string, unknown>;
        spans: Array<Record<string, unknown>>;
      };
    };
    assertValidV1TracePayload(body, "lemma-pi telemetry");
    assertValidV1TraceBehavior(body, "lemma-pi telemetry");
    expect(body.project_id).toBe(credentials.projectId);
    expect(body.trace).toMatchObject({
      name: "pi coding agent",
      thread_id: "session-1",
      metadata: {
        "lemma.harness.id": "pi",
        "lemma.harness.session_event_source": "telemetry-interface",
      },
    });
    expect(body.trace.spans).toEqual([
      expect.objectContaining({
        name: "pi model request",
        type: "generation",
        model: "claude-sonnet-4-20250514",
        provider: "anthropic",
        usage: { input_tokens: 12, output_tokens: 7 },
      }),
      expect.objectContaining({
        name: "read",
        type: "tool",
        tool_name: "read",
        tool_call_id: "tool-1",
      }),
    ]);
    expect(JSON.stringify(body)).not.toContain("must-not-leak");
    expect(JSON.stringify(body)).not.toContain(credentials.accessToken);
  });

  it("fails closed with rotation instructions when credentials are absent", () => {
    expect(() =>
      createLemmaPiTelemetryContext({
        dataDir: "/definitely/missing/lemma-pi",
      }),
    ).toThrow(LEMMA_PI_CREDENTIALS_HELP);
  });

  it("does not fail the Pi operation when delivery fails", async () => {
    const warnings: string[] = [];
    const context = createLemmaPiTelemetryContext({
      credentials,
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response("denied lemma_ci_scoped-secret", { status: 401 }),
        ),
      onDeliveryError: (message) => warnings.push(message),
    });
    await expect(
      context.startSpan({ name: "pi.harness.run" }, () => "completed"),
    ).resolves.toBe("completed");
    expect(warnings).toEqual([
      "Lemma rejected the Pi credential (HTTP 401). Run `pnpm dlx @uselemma/pi setup` to reconnect or rotate it.",
    ]);
  });

  it("does not send the user to setup for a transient failure", async () => {
    const warnings: string[] = [];
    const context = createLemmaPiTelemetryContext({
      credentials,
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("busy", { status: 503 })),
      onDeliveryError: (message) => warnings.push(message),
    });
    await context.startSpan({ name: "pi.harness.run" }, () => "completed");
    expect(warnings).toEqual([
      "Lemma Pi trace delivery failed: Lemma answered HTTP 503.",
    ]);
  });

  it("maps explicit pi.* messages/finish_reason/ttft and omits output on error in v1 format", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 201 }));
    let time = Date.parse("2026-08-21T02:00:00.000Z");
    let id = 0;
    const context = createLemmaPiTelemetryContext({
      credentials,
      fetch: fetchMock,
      now: () => new Date((time += 100)),
      createId: () =>
        `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
    });

    await expect(
      context.startSpan(
        {
          name: "pi.harness.run",
          attributes: {
            "pi.session.id": "session-err",
            "pi.input": "Fix bug",
            "pi.output": "partial-should-be-dropped",
          },
        },
        async (run: TelemetrySpan) => {
          await run.startSpan(
            {
              name: "pi.ai.request",
              attributes: {
                "pi.ai.provider": "anthropic",
                "pi.ai.model": "claude-sonnet-4",
                "pi.ai.input_messages": JSON.stringify([
                  { role: "user", content: "Fix bug" },
                ]),
                "pi.ai.output_messages": JSON.stringify([
                  { role: "assistant", content: "Checking file." },
                ]),
                "pi.ai.finish_reason": "tool_calls",
                "pi.ai.time_to_first_token_ms": 18,
              },
            },
            () => undefined,
          );
          await expect(
            run.startSpan(
              {
                name: "pi.harness.tool",
                attributes: {
                  "pi.tool.name": "edit",
                  "pi.tool.call_id": "call-edit-1",
                  "pi.tool.input": JSON.stringify({ path: "app.ts" }),
                  "pi.tool.output": "should-be-dropped",
                },
              },
              () => {
                throw new Error("permission denied");
              },
            ),
          ).rejects.toThrow("permission denied");
          throw new Error("run aborted");
        },
      ),
    ).rejects.toThrow("run aborted");

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    assertValidV1TracePayload(body, "lemma-pi telemetry error");
    assertValidV1TraceBehavior(body, "lemma-pi telemetry error");
    expect(body.trace.status).toBe("ERROR");
    expect(body.trace).not.toHaveProperty("output");
    expect(body.trace.spans[0]).toMatchObject({
      type: "generation",
      provider: "anthropic",
      model: "claude-sonnet-4",
      finish_reason: "tool_calls",
      time_to_first_token_ms: 18,
      llm_input_messages: [{ role: "user", content: "Fix bug" }],
      llm_output_messages: [{ role: "assistant", content: "Checking file." }],
    });
    expect(body.trace.spans[0]).not.toHaveProperty("input");
    expect(body.trace.spans[0]).not.toHaveProperty("output");
    expect(body.trace.spans[1]).toMatchObject({
      type: "tool",
      tool_call_id: "call-edit-1",
      status: "ERROR",
      error: "permission denied",
    });
    expect(body.trace.spans[1]).not.toHaveProperty("output");
  });
});
