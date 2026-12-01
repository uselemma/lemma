import { describe, expect, it } from "vitest";
import { RunRegistry } from "./langchain-runs";

type Run = { owningTraceId: string; ownsTrace: boolean };

const owner = (traceId: string): Run => ({
  owningTraceId: traceId,
  ownsTrace: true,
});
const child = (traceId: string): Run => ({
  owningTraceId: traceId,
  ownsTrace: false,
});

describe("RunRegistry", () => {
  it("counts a trace as running until its last non-stub run ends", () => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    runs.set("tool", child("root"));
    expect(runs.isRunning("root")).toBe(true);
    expect(runs.toolLoopOwner("root")).toBeDefined();

    runs.delete("tool");
    expect(runs.isRunning("root")).toBe(false);

    runs.delete("root");
    expect(runs.toolLoopOwner("root")).toBeUndefined();
  });

  it("does not count a nested stub awaiting tools as running", () => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    runs.set("nested-llm", child("root"));
    runs.markAwaitingTools("nested-llm");

    expect(runs.isRunning("root")).toBe(false);
  });

  it("counts a run id set twice once, and a set over a stub as running", () => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    expect(runs.isRunning("root")).toBe(false);

    // A reused root run id replaces the stub with a running run.
    runs.set("root", owner("root"));
    expect(runs.isRunning("root")).toBe(true);
    expect(runs.toolLoopOwner("root")).toBeUndefined();
  });

  it.each([
    ["forgetTrace", (runs: RunRegistry<Run>) => runs.forgetTrace("root")],
    ["clear", (runs: RunRegistry<Run>) => runs.clear()],
  ])("%s drops a trace's runs and its running count", (_name, reset) => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    runs.set("tool", child("root"));
    reset(runs);
    expect(runs.get("tool")).toBeUndefined();

    // A reused root run id starts from a clean count.
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    expect(runs.isRunning("root")).toBe(false);
  });
});
