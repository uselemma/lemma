import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  completeCodingAgentTurn,
  startCodingAgentTurn,
} from "@uselemma/tracing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValidV1TraceBehavior,
  assertValidV1TracePayload,
} from "../../../test-support/trace-contract-validator.js";

import { flushPendingTurns, startupNotice } from "./flush.js";
import { writePendingTurn } from "./pending.js";
import { writeCredentials } from "./storage.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("OpenCode pending delivery", () => {
  it("retains a failed delivery and removes it after a later success", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lemma-opencode-flush-"));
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
    await writePendingTurn(
      completeCodingAgentTurn(
        startCodingAgentTurn({
          harness: "opencode",
          sessionId: "session-1",
          turnId: "turn-1",
          prompt: "Fix the test",
          startedAt: "2026-08-21T01:00:00.000Z",
          model: "claude-sonnet",
          provider: "anthropic",
        }),
        {
          response: "The test now passes.",
          endedAt: "2026-08-21T01:00:03.000Z",
        },
      ),
      {
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "10000000-0000-0000-0000-000000000001",
        credentialId: "credential-1",
      },
      { dataDir },
    );
    const warnings: string[] = [];
    const failedFetch = vi.fn(async () =>
      Response.json({ detail: "private-body" }, { status: 500 }),
    );

    expect(
      await flushPendingTurns({
        dataDir,
        fetch: failedFetch,
        warn: (message) => warnings.push(message),
      }),
    ).toBe(0);
    expect(await readdir(join(dataDir, "pending"))).toHaveLength(1);
    expect(warnings.join("\n")).not.toContain("private-body");

    const successfulFetch = vi.fn<typeof fetch>(async () =>
      Response.json({}, { status: 201 }),
    );
    expect(await flushPendingTurns({ dataDir, fetch: successfulFetch })).toBe(
      1,
    );
    expect(await readdir(join(dataDir, "pending"))).toEqual([]);
    const [url, init] = successfulFetch.mock.calls[0]!;
    expect(url).toBe("https://dev.api.uselemma.ai/traces/ingest");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer lemma_ci_scoped-secret");
    expect(headers.get("user-agent")).toMatch(
      /^@uselemma\/opencode\/\d+\.\d+\.\d+$/,
    );
    const body = JSON.parse(String(init?.body));
    assertValidV1TracePayload(body, "lemma-opencode");
    assertValidV1TraceBehavior(body, "lemma-opencode");
  });

  it("retains a trace after credentials rotate to another scope", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lemma-opencode-rotation-"));
    directories.push(dataDir);
    await writeCredentials(
      {
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-b",
        credentialId: "credential-b",
        accessToken: "lemma_ci_scoped-secret-b",
      },
      { dataDir },
    );
    await writePendingTurn(
      completeCodingAgentTurn(
        startCodingAgentTurn({
          harness: "opencode",
          sessionId: "session-1",
          turnId: "turn-1",
          prompt: "Keep the original project scope",
          startedAt: "2026-08-21T01:00:00.000Z",
        }),
        {
          response: "Done",
          endedAt: "2026-08-21T01:00:03.000Z",
        },
      ),
      {
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-a",
        credentialId: "credential-a",
      },
      { dataDir },
    );
    const fetchMock = vi.fn<typeof fetch>();
    const warnings: string[] = [];

    expect(
      await flushPendingTurns({
        dataDir,
        fetch: fetchMock,
        warn: (message) => warnings.push(message),
      }),
    ).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readdir(join(dataDir, "pending"))).toHaveLength(1);
    expect(warnings.join("\n")).toContain("retained a trace for retry");
  });

  it("delivers a trace after credentials rotate within the same scope", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lemma-opencode-same-scope-"));
    directories.push(dataDir);
    await writeCredentials(
      {
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-a",
        credentialId: "credential-new",
        accessToken: "lemma_ci_scoped-secret-new",
      },
      { dataDir },
    );
    await writePendingTurn(
      completeCodingAgentTurn(
        startCodingAgentTurn({
          harness: "opencode",
          sessionId: "session-1",
          turnId: "turn-1",
          prompt: "Deliver after credential rotation",
          startedAt: "2026-08-21T01:00:00.000Z",
        }),
        { response: "Done", endedAt: "2026-08-21T01:00:03.000Z" },
      ),
      {
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-a",
        credentialId: "credential-old",
      },
      { dataDir },
    );
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({}, { status: 201 }),
    );

    expect(await flushPendingTurns({ dataDir, fetch: fetchMock })).toBe(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://dev.api.uselemma.ai/traces/ingest");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer lemma_ci_scoped-secret-new",
    );
    expect(await readdir(join(dataDir, "pending"))).toEqual([]);
  });

  it("stops at the total flush deadline and leaves later traces queued", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lemma-opencode-deadline-"));
    directories.push(dataDir);
    await writeCredentials(
      {
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-a",
        credentialId: "credential-a",
        accessToken: "lemma_ci_scoped-secret",
      },
      { dataDir },
    );
    for (const turnId of ["turn-1", "turn-2"]) {
      await writePendingTurn(
        completeCodingAgentTurn(
          startCodingAgentTurn({
            harness: "opencode",
            sessionId: "session-1",
            turnId,
            prompt: turnId,
            startedAt: "2026-08-21T01:00:00.000Z",
          }),
          { response: "Done", endedAt: "2026-08-21T01:00:03.000Z" },
        ),
        {
          apiUrl: "https://dev.api.uselemma.ai",
          projectId: "project-a",
          credentialId: "credential-a",
        },
        { dataDir },
      );
    }
    let clock = 0;
    const fetchMock = vi.fn(async () => {
      clock = 10;
      return Response.json({}, { status: 201 });
    });

    expect(
      await flushPendingTurns({
        dataDir,
        fetch: fetchMock,
        now: () => clock,
        timeoutMilliseconds: 10,
      }),
    ).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await readdir(join(dataDir, "pending"))).toHaveLength(1);
  });
  it("names the delivery failure and stops at a rejected key", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lemma-opencode-rejected-"));
    directories.push(dataDir);
    await writeCredentials(
      {
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-a",
        credentialId: "credential-a",
        accessToken: "lemma_ci_scoped-secret",
      },
      { dataDir },
    );
    for (const turnId of ["turn-1", "turn-2"]) {
      await writePendingTurn(
        completeCodingAgentTurn(
          startCodingAgentTurn({
            harness: "opencode",
            sessionId: "session-1",
            turnId,
            prompt: turnId,
            startedAt: "2026-08-21T01:00:00.000Z",
          }),
          { response: "Done", endedAt: "2026-08-21T01:00:03.000Z" },
        ),
        {
          apiUrl: "https://dev.api.uselemma.ai",
          projectId: "project-a",
          credentialId: "credential-a",
        },
        { dataDir },
      );
    }
    const warnings: string[] = [];
    const statuses = [503, 401];
    const fetchMock = vi.fn(async () =>
      Response.json({ detail: "lemma_ci_scoped-secret" }, { status: statuses.shift() }),
    );

    expect(
      await flushPendingTurns({
        dataDir,
        fetch: fetchMock,
        warn: (message) => warnings.push(message),
      }),
    ).toBe(0);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/: Lemma answered HTTP 503\.$/);
    expect(warnings[1]).toMatch(/: Lemma answered HTTP 401\.$/);
    expect(warnings.join("\n")).not.toContain("lemma_ci_scoped-secret");

    await flushPendingTurns({ dataDir, fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await startupNotice({ dataDir })).toMatch(
      /^Lemma stopped sending OpenCode traces: .*\(HTTP 401\).*pnpm dlx @uselemma\/opencode setup/,
    );
  });
});
