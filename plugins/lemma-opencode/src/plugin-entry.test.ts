import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  adapterDispose: vi.fn(async () => undefined),
  flushPendingTurns: vi.fn(async () => 0),
  rejectedCredentialNotice: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock("./adapter.js", () => ({
  createOpenCodeAdapter: () => ({
    afterTool: () => undefined,
    beforeTool: () => undefined,
    chatMessage: async () => undefined,
    dispose: mocks.adapterDispose,
    event: async () => undefined,
  }),
}));

vi.mock("./flush.js", () => ({
  DEFAULT_FLUSH_TIMEOUT_MS: 100,
  flushPendingTurns: mocks.flushPendingTurns,
  rejectedCredentialNotice: mocks.rejectedCredentialNotice,
}));

import { LemmaPlugin } from "./plugin-entry.js";

beforeEach(() => {
  vi.restoreAllMocks();
  mocks.adapterDispose.mockReset().mockResolvedValue(undefined);
  mocks.flushPendingTurns.mockReset().mockResolvedValue(0);
  mocks.rejectedCredentialNotice.mockReset().mockResolvedValue(null);
});

describe("OpenCode plugin shutdown", () => {
  it("shares one shutdown deadline with the final flush", async () => {
    let releaseStartupFlush: (() => void) | undefined;
    mocks.flushPendingTurns.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          releaseStartupFlush = () => resolve(0);
        }),
    );
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const hooks = await LemmaPlugin({
      client: {},
      directory: "/repo",
    } as never);
    expect(mocks.flushPendingTurns).toHaveBeenCalledWith({
      warn: expect.any(Function),
      deadline: undefined,
    });

    const disposal = hooks.dispose?.();
    releaseStartupFlush?.();
    await disposal;

    expect(mocks.adapterDispose).toHaveBeenCalledOnce();
    expect(mocks.flushPendingTurns).toHaveBeenNthCalledWith(2, {
      warn: expect.any(Function),
      deadline: 1_100,
    });
  });
});

describe("OpenCode plugin startup", () => {
  it("falls back to the console when the toast is not shown", async () => {
    mocks.rejectedCredentialNotice.mockResolvedValue("Lemma stopped sending");
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await LemmaPlugin({
      client: { tui: { showToast: async () => ({ error: { status: 500 } }) } },
      directory: "/repo",
    } as never);
    await vi.waitFor(() =>
      expect(consoleWarn).toHaveBeenCalledWith("Lemma stopped sending"),
    );
  });

  it("shows a rejected key as a TUI warning toast", async () => {
    mocks.rejectedCredentialNotice.mockResolvedValue("Lemma stopped sending");
    const showToast = vi.fn(async () => ({ data: true }));
    await LemmaPlugin({
      client: { tui: { showToast } },
      directory: "/repo",
    } as never);
    await vi.waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        body: { message: "Lemma stopped sending", variant: "warning" },
      }),
    );
  });
});
