"""Drive Lemma's LangChain handler through real LangChain / LangGraph.

These tests import the frameworks and call ainvoke. They catch handler-contract
bugs (missing run_inline) that the scripted callback tests cannot see.
No network: scripted chat model + in-memory transport.
"""

from __future__ import annotations

import asyncio
import contextvars
import os
import threading
from typing import Any

import pytest
from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.runnables import RunnableLambda
from langchain_core.tools import StructuredTool, ToolException, tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langsmith.run_helpers import tracing_context
from pydantic import PrivateAttr

from contract_validator import assert_calls_conform
from helpers import PROJECT_ID, make_transport as _base_make_transport
from uselemma_tracing import langchain, langgraph

_TRACKED_CALLS: list[list[Any]] = []


def make_transport(calls: list[Any]):
    _TRACKED_CALLS.append(calls)
    return _base_make_transport(calls)


@pytest.fixture(autouse=True)
def _validate_emitted_v1_traces():
    _TRACKED_CALLS.clear()
    yield
    tracked = list(_TRACKED_CALLS)
    _TRACKED_CALLS.clear()
    for calls in tracked:
        assert_calls_conform(calls)

# LangSmith tracing must not phone home during the ghost-parent regression.
os.environ.setdefault("LANGSMITH_ENDPOINT", "http://127.0.0.1:1")
os.environ.setdefault("LANGSMITH_API_KEY", "lsv2_fake")


class ScriptedChatModel(BaseChatModel):
    """Deterministic chat model. Returns queued AIMessages in order."""

    responses: list[AIMessage]
    _index: int = PrivateAttr(default=0)

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools: Any, **kwargs: Any) -> ScriptedChatModel:
        return self

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> ChatResult:
        if self._index >= len(self.responses):
            message = AIMessage(content="done")
        else:
            message = self.responses[self._index]
            self._index += 1
        return ChatResult(generations=[ChatGeneration(message=message)])


def _handler(calls, **options):
    return langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        **options,
    )


def test_callback_manager_accepts_handler():
    """LangChain 1.6 reads handler.run_inline on the manager, not via getattr."""
    from langchain_core.callbacks.manager import CallbackManager

    handler = _handler([])
    manager = CallbackManager.configure(inheritable_callbacks=[handler])
    assert manager.handlers
    assert manager.handlers[0].run_inline is True


def test_runnable_ainvoke_sends_one_trace():
    calls = []
    handler = _handler(calls, agent_name="support-agent")
    chain = RunnableLambda(lambda text: f"echo:{text}")

    result = asyncio.run(
        chain.ainvoke(
            "hello",
            config={
                "callbacks": [handler],
                "metadata": {"thread_id": "thread-1", "user_id": "user-1"},
            },
        )
    )
    handler.flush()

    assert result == "echo:hello"
    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["name"] == "support-agent"
    assert trace["thread_id"] == "thread-1"
    assert trace["user_id"] == "user-1"


def _gated_handler():
    calls = []
    send_threads = []
    release = threading.Event()
    record = make_transport(calls)

    def transport(url, headers, body):
        send_threads.append(threading.current_thread().name)
        release.wait(timeout=5)
        return record(url, headers, body)

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=transport,
        agent_name="support-agent",
    )
    return handler, calls, send_threads, release


def test_ainvoke_hands_delivery_to_the_sdk_pool_without_waiting():
    handler, calls, send_threads, release = _gated_handler()
    chain = RunnableLambda(lambda text: f"echo:{text}")

    result = asyncio.run(chain.ainvoke("hello", config={"callbacks": [handler]}))

    # ainvoke returned while the delivery is still held in the transport.
    assert result == "echo:hello"
    assert calls == []
    release.set()
    handler.flush()
    assert len(calls) == 1
    # The SDK's fire-and-forget pool, not the loop's default executor.
    [thread_name] = send_threads
    assert thread_name.startswith("uselemma-delivery_")
    assert not thread_name.startswith("asyncio_")


def test_flush_waits_for_an_ainvoke_delivery():
    handler, calls, _send_threads, release = _gated_handler()
    chain = RunnableLambda(lambda text: f"echo:{text}")

    asyncio.run(chain.ainvoke("hello", config={"callbacks": [handler]}))
    threading.Timer(0.1, release.set).start()
    handler.flush()

    assert len(calls) == 1


def test_aflush_waits_for_an_ainvoke_delivery_without_blocking_the_loop():
    handler, calls, _send_threads, release = _gated_handler()
    chain = RunnableLambda(lambda text: f"echo:{text}")

    async def run():
        await chain.ainvoke("hello", config={"callbacks": [handler]})
        flush = asyncio.create_task(handler.aflush())
        # The loop keeps running while the delivery is held in the transport.
        await asyncio.sleep(0.05)
        assert not flush.done()
        assert calls == []
        release.set()
        await asyncio.wait_for(flush, 5)

    asyncio.run(run())

    assert len(calls) == 1


def test_create_agent_ainvoke_is_one_root_with_tool_and_generation():
    calls = []
    handler = _handler(calls, agent_name="support-agent")

    @tool
    def ping() -> str:
        """Return pong."""
        return "pong"

    model = ScriptedChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[{"name": "ping", "args": {}, "id": "call_1"}],
            ),
            AIMessage(content="pong from docs"),
        ]
    )
    agent = create_agent(
        model=model,
        tools=[ping],
        system_prompt="Be brief.",
        name="support-agent",
    )

    result = asyncio.run(
        agent.ainvoke(
            {"messages": [{"role": "user", "content": "ping"}]},
            {
                "callbacks": [handler],
                "metadata": {"thread_id": "thread-1", "user_id": "user-1"},
            },
        )
    )
    handler.flush()

    last = result["messages"][-1]
    assert getattr(last, "content", "") == "pong from docs"
    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["name"] == "support-agent"
    assert trace["thread_id"] == "thread-1"
    types = {span["type"] for span in trace["spans"]}
    assert "generation" in types
    assert "tool" in types
    tool_names = {
        span.get("name") or span.get("tool_name")
        for span in trace["spans"]
        if span["type"] == "tool"
    }
    assert "ping" in tool_names


class _PassthroughMiddleware(AgentMiddleware):
    """Identity model-call wrapper so LangSmith can wrap a real hook."""

    async def awrap_model_call(self, request, handler):
        return await handler(request)


def _middleware_hooks(count: int) -> list[AgentMiddleware]:
    return [
        type(f"Hook{index}", (_PassthroughMiddleware,), {})()
        for index in range(count)
    ]


def _ainvoke_agent(agent, handler, *, langsmith_enabled: bool):
    async def _run():
        with tracing_context(enabled=langsmith_enabled):
            return await agent.ainvoke(
                {"messages": [{"role": "user", "content": "hi"}]},
                {
                    "callbacks": [handler],
                    "metadata": {"thread_id": "thread-1", "user_id": "user-1"},
                },
            )

    return asyncio.run(_run())


@pytest.mark.parametrize("hook_count", [1, 3, 5, 10])
def test_create_agent_ainvoke_is_one_root_with_langsmith_and_middleware(
    hook_count,
):
    """lemma#87: middleware traceable wrappers must not promote extra roots."""
    calls = []
    handler = _handler(calls, agent_name="support-agent")
    model = ScriptedChatModel(responses=[AIMessage(content="done")])
    agent = create_agent(
        model=model,
        tools=[],
        middleware=_middleware_hooks(hook_count),
        name="support-agent",
    )

    result = _ainvoke_agent(agent, handler, langsmith_enabled=True)
    handler.flush()

    assert result["messages"][-1].content == "done"
    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["name"] == "support-agent"
    assert any(span["type"] == "generation" for span in trace["spans"])


def test_create_agent_ainvoke_is_one_root_with_langsmith_off_and_middleware():
    calls = []
    handler = _handler(calls, agent_name="support-agent")
    model = ScriptedChatModel(responses=[AIMessage(content="done")])
    agent = create_agent(
        model=model,
        tools=[],
        middleware=_middleware_hooks(1),
        name="support-agent",
    )

    result = _ainvoke_agent(agent, handler, langsmith_enabled=False)
    handler.flush()

    assert result["messages"][-1].content == "done"
    assert len(calls) == 1
    assert any(
        span["type"] == "generation" for span in calls[0]["body"]["trace"]["spans"]
    )


def test_langgraph_ainvoke_is_one_root():
    calls = []
    handler = langgraph(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        agent_name="support-graph",
    )
    model = ScriptedChatModel(responses=[AIMessage(content="graph hello")])

    async def call_model(state: MessagesState) -> dict[str, Any]:
        return {"messages": [await model.ainvoke(state["messages"])]}

    graph = (
        StateGraph(MessagesState)
        .add_node("agent", call_model)
        .add_edge(START, "agent")
        .add_edge("agent", END)
        .compile()
    )

    result = asyncio.run(
        graph.ainvoke(
            {"messages": [{"role": "user", "content": "hi"}]},
            {
                "callbacks": [handler],
                "metadata": {"thread_id": "thread-9"},
            },
        )
    )
    handler.flush()

    assert result["messages"][-1].content == "graph hello"
    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["name"] == "support-graph"
    assert trace["thread_id"] == "thread-9"
    assert any(span["type"] == "generation" for span in trace["spans"])


def _tool_call(name: str) -> dict[str, Any]:
    return {"type": "tool_call", "name": name, "args": {"order_id": "1843"}, "id": "call_1"}


@tool
def _not_found(order_id: str) -> dict:
    """Look up an order."""
    return {"error": "order not found"}


@tool
def _mcp_error(order_id: str) -> dict:
    """Look up an order."""
    return {"isError": True, "content": [{"type": "text", "text": "order not found"}]}


@tool
def _blocks_error(order_id: str) -> list:
    """Look up an order."""
    return [{"type": "text", "text": '{"error": "order not found"}'}]


@tool(response_format="content_and_artifact")
def _artifact_error(order_id: str) -> tuple[str, dict]:
    """Look up an order."""
    return "lookup failed", {"error": "order not found"}


def _raise_tool_exception(order_id: str) -> str:
    """Look up an order."""
    raise ToolException("database timeout")


_handled_exception = StructuredTool.from_function(
    _raise_tool_exception,
    name="_handled_exception",
    handle_tool_error=lambda _error: "order not found",
)

_handled_exception_blocks = StructuredTool.from_function(
    _raise_tool_exception,
    name="_handled_exception_blocks",
    handle_tool_error=lambda _error: [{"type": "text", "text": "order not found"}],
)


@pytest.mark.parametrize(
    "failing_tool",
    [
        _not_found,
        _mcp_error,
        _blocks_error,
        _artifact_error,
        _handled_exception,
        _handled_exception_blocks,
    ],
    ids=lambda failing_tool: failing_tool.name,
)
def test_tool_called_with_a_tool_call_records_its_soft_error(failing_tool):
    calls = []

    message = failing_tool.invoke(
        _tool_call(failing_tool.name), {"callbacks": [_handler(calls)]}
    )

    assert isinstance(message, ToolMessage)
    trace = calls[0]["body"]["trace"]
    [span] = trace["spans"]
    assert span["status"] == "ERROR"
    assert span["error"] == "order not found"
    assert "output" not in span
    assert trace["error"] == "order not found"


def test_tool_called_with_a_tool_call_names_an_error_without_text():
    calls = []
    silent = StructuredTool.from_function(
        _raise_tool_exception, name="silent", handle_tool_error=lambda _error: ""
    )

    silent.invoke(_tool_call("silent"), {"callbacks": [_handler(calls)]})

    [span] = calls[0]["body"]["trace"]["spans"]
    assert span["status"] == "ERROR"
    assert span["error"] == "Tool returned an error result"


def test_tool_called_with_a_tool_call_keeps_a_successful_result():
    calls = []

    @tool
    def found(order_id: str) -> dict:
        """Look up an order."""
        return {"status": "shipped"}

    found.invoke(_tool_call("found"), {"callbacks": [_handler(calls)]})

    trace = calls[0]["body"]["trace"]
    [span] = trace["spans"]
    assert span.get("status") is None
    assert "error" not in span
    assert "output" in span
    assert "error" not in trace


def test_create_agent_records_a_soft_tool_error():
    calls = []
    handler = _handler(calls, agent_name="support-agent")
    model = ScriptedChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[
                    {"name": "_not_found", "args": {"order_id": "1843"}, "id": "call_1"}
                ],
            ),
            AIMessage(content="I couldn't find that order."),
        ]
    )
    agent = create_agent(model=model, tools=[_not_found], name="support-agent")

    asyncio.run(
        agent.ainvoke(
            {"messages": [{"role": "user", "content": "where is 1843?"}]},
            {"callbacks": [handler]},
        )
    )
    handler.flush()

    [tool_span] = [
        span for span in calls[0]["body"]["trace"]["spans"] if span["type"] == "tool"
    ]
    assert tool_span["status"] == "ERROR"
    assert tool_span["error"] == "order not found"


_request_id = contextvars.ContextVar("request_id")


def test_ainvoke_delivery_sees_the_callers_context_vars():
    seen = []

    def before_send(payload):
        seen.append(_request_id.get(None))
        return payload

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        before_send=before_send,
    )
    chain = RunnableLambda(lambda text: text)

    async def run():
        _request_id.set("req-1")
        return await chain.ainvoke("hello", config={"callbacks": [handler]})

    asyncio.run(run())
    handler.flush()

    assert len(calls) == 1
    assert seen == ["req-1"]


class StalledChatModel(BaseChatModel):
    """Chat model whose call never returns, so a caller's timeout cancels it."""

    model: str = "stalled-model"

    @property
    def _llm_type(self) -> str:
        return "stalled"

    def _generate(self, *args: Any, **kwargs: Any) -> ChatResult:
        raise NotImplementedError

    async def _agenerate(self, *args: Any, **kwargs: Any) -> ChatResult:
        await asyncio.sleep(30)
        raise AssertionError("the call is cancelled before it returns")


def test_cancelled_ainvoke_closes_the_open_model_call_as_failed():
    """LangChain reports a cancelled run on the chain but never on the model
    call in flight, so the handler has to close that call itself."""
    calls = []
    handler = _handler(calls, agent_name="support-agent")
    chain = RunnableLambda(lambda text: text) | StalledChatModel()

    async def run_turn() -> None:
        await asyncio.wait_for(
            chain.ainvoke("hello", config={"callbacks": [handler]}),
            timeout=0.05,
        )

    with pytest.raises(asyncio.TimeoutError):
        asyncio.run(run_turn())
    handler.flush()

    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["status"] == "ERROR"
    assert trace["error"] == "CancelledError"
    generation = next(span for span in trace["spans"] if span["type"] == "generation")
    assert generation["status"] == "ERROR"
    assert generation["error"] == "CancelledError"
    assert generation["ended_at"]
    assert generation.get("output") is None
    assert generation["model"] == "stalled-model"
    assert generation["llm_input_messages"] == [{"role": "user", "content": "hello"}]
    assert "input" not in generation

