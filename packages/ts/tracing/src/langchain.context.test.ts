/**
 * LangGraph's `browser` entry (what Workers and edge bundlers resolve) never
 * installs LangChain's AsyncLocalStorage. Drive that entry in Node with the
 * storage removed, as it is in those bundles.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { HumanMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import {
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph/web";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestFetchMock, jsonBody, LEMMA_PROJECT_ID } from "../test-helpers";
import { langGraph } from "./langchain";
import { ensureLangChainAsyncContext } from "./langchain-context";

const STORAGE_KEY = Symbol.for("ls:tracing_async_local_storage");
const globals = globalThis as unknown as Record<symbol, unknown>;

describe("LangChain async context on browser-condition bundles", () => {
  let installedByLangChain: unknown;

  beforeEach(() => {
    installedByLangChain = globals[STORAGE_KEY];
    delete globals[STORAGE_KEY];
  });

  afterEach(() => {
    globals[STORAGE_KEY] = installedByLangChain;
  });

  it("traces a model call inside a graph node that doesn't pass config", async () => {
    const fetchMock = ingestFetchMock();
    const h = langGraph({
      apiKey: "key",
      projectId: LEMMA_PROJECT_ID,
      fetch: fetchMock as typeof fetch,
      agentName: "support-graph",
    });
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

    const spans: { id: string; name: string; type: string; parent_id?: string }[] =
      jsonBody(fetchMock.mock.calls[0]).trace.spans;
    const agent = spans.find((span) => span.name === "agent");
    const generation = spans.find((span) => span.type === "generation");
    expect(generation).toBeDefined();
    expect(generation?.parent_id).toBe(agent?.id);
  });

  it("keeps an AsyncLocalStorage that is already installed", () => {
    const existing = new AsyncLocalStorage();
    globals[STORAGE_KEY] = existing;

    ensureLangChainAsyncContext();

    expect(globals[STORAGE_KEY]).toBe(existing);
  });
});
