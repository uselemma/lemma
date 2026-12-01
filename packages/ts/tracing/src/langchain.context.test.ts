/**
 * LangChain installs its AsyncLocalStorage only from some entries; plain
 * `@langchain/core` and LangGraph's `browser` entry (what Workers and edge
 * bundlers resolve) run without it. These tests start without the storage.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { HumanMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import {
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { langChain, langGraph } from "./langchain";
import { ensureLangChainAsyncContext } from "./langchain-context";

const STORAGE_KEY = Symbol.for("ls:tracing_async_local_storage");
const globals = globalThis as unknown as Record<symbol, unknown>;

type SentSpan = { id: string; name: string; type: string; parent_id?: string };

function credentials(fetchMock: ReturnType<typeof ingestFetchMock>) {
  return {
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
  };
}

describe("LangChain async context", () => {
  let previous: unknown;

  beforeEach(() => {
    previous = globals[STORAGE_KEY];
    delete globals[STORAGE_KEY];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    globals[STORAGE_KEY] = previous;
  });

  it("traces a model call inside a LangGraph browser-entry node that doesn't pass config", async () => {
    const fetchMock = ingestFetchMock();
    const h = langGraph(credentials(fetchMock));
    const model = new FakeListChatModel({ responses: ["graph hello"] });
    const graph = new StateGraph(MessagesAnnotation)
      .addNode("agent", async (state) => ({
        messages: [await model.invoke(state.messages)],
      }))
      .addEdge(START, "agent")
      .addEdge("agent", END)
      .compile();

    await graph.invoke(
      { messages: [new HumanMessage("hi")] },
      { callbacks: [h] },
    );
    await h.flush();

    const spans: SentSpan[] = jsonBody(fetchMock.mock.calls[0]).trace.spans;
    const agent = spans.find((span) => span.name === "agent");
    const generation = spans.find((span) => span.type === "generation");
    expect(agent).toBeDefined();
    expect(generation?.parent_id).toBe(agent?.id);
  });

  it("traces a model call inside a chain step that doesn't pass config", async () => {
    const fetchMock = ingestFetchMock();
    const h = langChain(credentials(fetchMock));
    const model = new FakeListChatModel({ responses: ["hello"] });
    const chain = RunnableLambda.from(async (input: string) => {
      const reply = await model.invoke([new HumanMessage(input)]);
      return reply.content;
    });

    await chain.invoke("hi", { callbacks: [h] });
    await h.flush();

    const spans: SentSpan[] = jsonBody(fetchMock.mock.calls[0]).trace.spans;
    expect(spans.map((span) => span.type)).toEqual(["generation"]);
  });

  it("uses an edge runtime's global AsyncLocalStorage", () => {
    vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
    const getBuiltinModule = vi.spyOn(process, "getBuiltinModule");

    ensureLangChainAsyncContext();

    expect(globals[STORAGE_KEY]).toBeInstanceOf(AsyncLocalStorage);
    expect(getBuiltinModule).not.toHaveBeenCalled();
  });

  it("installs nothing when the runtime has no AsyncLocalStorage", () => {
    vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);

    expect(() => ensureLangChainAsyncContext()).not.toThrow();

    expect(globals[STORAGE_KEY]).toBeUndefined();
  });

  it("keeps an AsyncLocalStorage that is already installed", () => {
    const existing = new AsyncLocalStorage();
    globals[STORAGE_KEY] = existing;

    ensureLangChainAsyncContext();

    expect(globals[STORAGE_KEY]).toBe(existing);
  });
});
