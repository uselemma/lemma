/**
 * Drive Lemma's LangChain handler through real LangChain / LangGraph.
 * No network: FakeListChatModel + mocked ingest.
 */
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import {
  RunnableLambda,
  RunnableMap,
  type RunnableConfig,
} from "@langchain/core/runnables";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { createAgent } from "langchain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createV1ContractTracker } from "../../../../test-support/trace-contract-validator";
import {
  captureWarnings,
  gate,
  ingestFetchMock as baseIngestFetchMock,
  jsonBody,
  LEMMA_PROJECT_ID,
  settlesWithin,
} from "../test-helpers";
import { langChain, langGraph } from "./langchain";

const v1Contract = createV1ContractTracker();
const ingestFetchMock = () =>
  v1Contract.track(baseIngestFetchMock(), "langchain.framework");

afterEach(() => {
  v1Contract.assertAll();
});

/** Replies with each scripted message in turn; tool binding is a no-op. */
class ScriptedChatModel extends BaseChatModel {
  private turn = 0;

  constructor(private readonly replies: AIMessage[]) {
    super({});
  }

  _llmType() {
    return "scripted";
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const message = this.replies[this.turn++];
    return { generations: [{ text: String(message.content), message }] };
  }

  bindTools() {
    return this;
  }
}

function handler(
  fetchMock: ReturnType<typeof ingestFetchMock>,
  options: Record<string, unknown> = {},
) {
  return langChain({
    apiKey: "key",
    projectId: LEMMA_PROJECT_ID,
    fetch: fetchMock as typeof fetch,
    ...options,
  });
}

describe("langChain through real LangChain", () => {
  it("accepts the handler on model.invoke and sends one trace", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock, { agentName: "support-agent" });
    const model = new FakeListChatModel({ responses: ["hello from model"] });

    const result = await model.invoke([new HumanMessage("hi")], {
      callbacks: [h],
      metadata: { threadId: "thread-1", userId: "user-1" },
    });
    await h.flush();

    expect(result.content).toBe("hello from model");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      name: "support-agent",
      thread_id: "thread-1",
      user_id: "user-1",
    });
  });

  it("createAgent.invoke is one root", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock, { agentName: "support-agent" });
    const agent = createAgent({
      model: new FakeListChatModel({ responses: ["pong from docs"] }),
      tools: [],
      systemPrompt: "Be brief.",
    });

    const result = await agent.invoke(
      { messages: [new HumanMessage("ping")] },
      {
        callbacks: [h],
        metadata: { threadId: "thread-1", userId: "user-1" },
      },
    );
    await h.flush();

    const last = result.messages.at(-1);
    const content = last && "content" in last ? last.content : "";
    expect(content).toBe("pong from docs");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0]).trace).toMatchObject({
      name: "support-agent",
      thread_id: "thread-1",
      user_id: "user-1",
    });
  });

  it("records a createAgent tool loop as one trace with tools under the agent's tool node", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock, { agentName: "support-agent" });
    const ping = tool(async () => "pong", {
      name: "ping",
      description: "Return pong",
      schema: z.object({}),
    });
    const agent = createAgent({
      model: new ScriptedChatModel([
        new AIMessage({
          content: "",
          tool_calls: [{ id: "call-1", name: "ping", args: {} }],
        }),
        new AIMessage("pong received"),
      ]),
      tools: [ping],
    });

    await agent.invoke(
      { messages: [new HumanMessage("ping")] },
      { callbacks: [h] },
    );
    await h.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const spans: {
      id: string;
      name: string;
      type: string;
      parent_id?: string;
    }[] = jsonBody(fetchMock.mock.calls[0]).trace.spans;
    const byId = new Map(spans.map((span) => [span.id, span]));
    const shape = spans
      .filter((span) => span.type !== "span")
      .map((span) => [
        span.type,
        span.name,
        span.parent_id ? byId.get(span.parent_id)?.name : undefined,
      ]);
    expect(shape).toEqual([
      ["generation", "ScriptedChatModel", "model_request"],
      ["tool", "DynamicStructuredTool", "tools"],
      ["generation", "ScriptedChatModel", "model_request"],
    ]);
  });

  it("nests a real tool.invoke under one parent chain root", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock, { agentName: "support-agent" });
    const ping = tool(async () => "pong", {
      name: "ping",
      description: "Return pong",
      schema: z.object({}),
    });
    const chain = RunnableLambda.from(async (_input, config) =>
      ping.invoke({}, config),
    );

    const result = await chain.invoke(
      {},
      {
        callbacks: [h],
        metadata: { threadId: "thread-1" },
      },
    );
    await h.flush();

    expect(result).toBe("pong");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(trace).toMatchObject({
      name: "support-agent",
      thread_id: "thread-1",
    });
    expect(
      trace.spans.some((span: { type: string }) => span.type === "tool"),
    ).toBe(true);
  });
});

describe("langChain delivery and LangChain's callback queue", () => {
  it("lets recordResult stamp usage after a chain root's invoke returns", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock);
    const model = new FakeListChatModel({ responses: ["hello"] });
    const chain = RunnableLambda.from(async (input: string, config) =>
      model.invoke([new HumanMessage(input)], config),
    );

    await chain.invoke("hi", { callbacks: [h] });
    expect(
      h.recordResult({ usage_metadata: { input_tokens: 9, output_tokens: 3 } }),
    ).toBe(1);
    await h.flush();

    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(
      trace.spans.find((span: { type: string }) => span.type === "generation"),
    ).toMatchObject({ usage: { input_tokens: 9, output_tokens: 3 } });
  });

  it("keeps the shared callback queue free while ingest is slow, and flush awaits every root", async () => {
    const ingest = gate();
    const fetchMock = v1Contract.track(
      vi.fn(async () => {
        await ingest.opened;
        return new Response("{}", { status: 201 });
      }),
      "langchain.framework",
    );
    const h = handler(fetchMock);
    const otherChainEnds: string[] = [];
    class OtherHandler extends BaseCallbackHandler {
      name = "other";
      handleChainEnd(_outputs: unknown, runId: string) {
        otherChainEnds.push(runId);
      }
    }
    const chain = RunnableLambda.from(async (x: number) => `out-${x}`);

    try {
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          chain.invoke(i, { callbacks: [h, new OtherHandler()] }),
        ),
      );
      const flushing = h.flush();
      expect(await settlesWithin(flushing, 50)).toBe(false);
      expect(await settlesWithin(awaitAllCallbacks(), 200)).toBe(true);
      expect(otherChainEnds).toHaveLength(5);

      ingest.open();
      await flushing;
      expect(fetchMock).toHaveBeenCalledTimes(5);
    } finally {
      ingest.open();
    }
  });

  it("flush right after invoke sends every root while another handler holds the queue", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock);
    class SlowHandler extends BaseCallbackHandler {
      name = "slow";
      async handleChainEnd() {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const chain = RunnableLambda.from(async (x: number) => `out-${x}`);

    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        chain.invoke(i, { callbacks: [new SlowHandler(), h] }),
      ),
    );
    await h.flush();

    expect(fetchMock).toHaveBeenCalledTimes(5);
    await awaitAllCallbacks();
  });
});

describe("langChain flush on a shared handler", () => {
  it("each request's flush sends only its own trace when runs overlap", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock, { agentName: "support-agent" });
    const slowRetrieve = gate();
    const step = (name: string, hold?: Promise<void>) =>
      RunnableLambda.from(async (x: string) => {
        await hold;
        return `${x}>${name}`;
      }).withConfig({ runName: name });
    async function callAgent(userMessage: string, hold?: Promise<void>) {
      const agent = RunnableLambda.from(
        async (x: string, config?: RunnableConfig) => {
          const retrieved = await step("retrieve", hold).invoke(x, config);
          return step("answer").invoke(retrieved, config);
        },
      ).withConfig({ runName: "agent" });
      const out = await agent.invoke(userMessage, { callbacks: [h] });
      await h.flush();
      return out;
    }

    const slow = callAgent("slow", slowRetrieve.opened);
    // The slow run is still inside its retrieve step when the fast one flushes.
    await callAgent("fast");
    slowRetrieve.open();
    await slow;

    const traces: {
      input: string;
      output: string;
      spans: { name: string; ended_at?: string }[];
    }[] = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(
      traces.map((t) => ({
        input: t.input,
        output: t.output,
        spans: t.spans.map((span) => `${span.name}:${Boolean(span.ended_at)}`),
      })),
    ).toEqual([
      {
        input: "fast",
        output: "fast>retrieve>answer",
        spans: ["retrieve:true", "answer:true"],
      },
      {
        input: "slow",
        output: "slow>retrieve>answer",
        spans: ["retrieve:true", "answer:true"],
      },
    ]);
  });
});

describe("langChain open-trace TTL through real LangChain", () => {
  it("sends an abandoned stream's partial trace once it idles past openTraceTtlMs", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock, { openTraceTtlMs: 20, evictionIntervalMs: 0 });
    const warn = captureWarnings();
    const tokens = RunnableLambda.from(async function* () {
      for (let i = 0; i < 100; i++) yield `tok${i} `;
    }).withConfig({ runName: "stream" });

    const stream = await tokens.stream("q", { callbacks: [h] });
    let chunks = 0;
    for await (const _chunk of stream) if (++chunks === 3) break;
    await h.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 40));
    await RunnableLambda.from(async (x: string) => x).invoke("next", {
      callbacks: [h],
    });
    await h.flush();

    const traces = fetchMock.mock.calls.map((call) => jsonBody(call).trace);
    expect(traces.map((t: { name: string }) => t.name)).toEqual([
      "stream",
      "RunnableLambda",
    ]);
    expect(traces[0].error ?? null).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("langGraph through real LangGraph", () => {
  it("graph.invoke is one root with a nested generation", async () => {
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

    const result = await graph.invoke(
      { messages: [new HumanMessage("hi")] },
      {
        callbacks: [h],
        metadata: { threadId: "thread-9" },
      },
    );
    await h.flush();

    const last = result.messages.at(-1);
    const content = last && "content" in last ? last.content : "";
    expect(content).toBe("graph hello");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(trace).toMatchObject({
      name: "support-graph",
      thread_id: "thread-9",
    });
    expect(
      trace.spans.some((span: { type: string }) => span.type === "generation"),
    ).toBe(true);
  });

  it("a run that fails with a model call in flight closes that call as failed", async () => {
    const fetchMock = ingestFetchMock();
    const h = handler(fetchMock);
    const modelStarted = gate();
    /** A model call that never returns. */
    class StalledChatModel extends ScriptedChatModel {
      async _generate(): Promise<ChatResult> {
        modelStarted.open();
        return new Promise<ChatResult>(() => {});
      }
    }
    // One branch fails while the other branch's model call is still running.
    const chain = RunnableMap.from({
      answer: new StalledChatModel([]),
      lookup: RunnableLambda.from(async () => {
        await modelStarted.opened;
        throw new Error("lookup failed");
      }),
    });

    await expect(chain.invoke("hi", { callbacks: [h] })).rejects.toThrow(
      "lookup failed",
    );
    await h.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const trace = jsonBody(fetchMock.mock.calls[0]).trace;
    expect(trace).toMatchObject({ status: "ERROR", error: "lookup failed" });
    const generation = trace.spans.find(
      (span: { type: string }) => span.type === "generation",
    );
    expect(generation).toMatchObject({
      status: "ERROR",
      error: "lookup failed",
      llm_input_messages: [{ role: "user", content: "hi" }],
    });
    expect(generation.ended_at).toEqual(expect.any(String));
    expect(generation).not.toHaveProperty("output");
  });
});
