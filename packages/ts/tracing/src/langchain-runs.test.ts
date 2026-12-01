import { describe, expect, it } from "vitest";
import { RunRegistry } from "./langchain-runs";

type Run = { owningTraceId: string; ownsTrace: boolean; awaitingTools?: boolean };

function owner(traceId: string): Run {
  return { owningTraceId: traceId, ownsTrace: true };
}

function child(traceId: string): Run {
  return { owningTraceId: traceId, ownsTrace: false };
}

describe("RunRegistry", () => {
  it("reports an owned tool loop as idle only once none of its runs is running", () => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    runs.set("tool", child("root"));
    expect(runs.idleToolLoopOwners()).toEqual([]);

    runs.delete("tool");
    expect(runs.idleToolLoopOwners()).toEqual(["root"]);

    runs.delete("root");
    expect(runs.idleToolLoopOwners()).toEqual([]);
  });

  it("does not count a nested stub awaiting tools as running", () => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    runs.set("nested-llm", child("root"));
    runs.markAwaitingTools("nested-llm");

    expect(runs.idleToolLoopOwners()).toEqual(["root"]);
  });

  it("keeps counts right when a run id is set twice and when a trace is forgotten", () => {
    const runs = new RunRegistry<Run>();
    runs.set("root", owner("root"));
    runs.set("root", owner("root"));
    runs.markAwaitingTools("root");
    expect(runs.idleToolLoopOwners()).toEqual(["root"]);

    runs.set("tool", child("root"));
    runs.forgetTrace("root");
    expect(runs.get("tool")).toBeUndefined();
    expect(runs.idleToolLoopOwners()).toEqual([]);
  });
});
