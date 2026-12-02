"""Drive Lemma's OpenAI Agents processor through the real Agents SDK.

No network: local Model subclass + in-memory transport.
Replaces the default OpenAI trace backend so CI never calls api.openai.com.
"""

from __future__ import annotations

import asyncio
import importlib
import logging
import re
import threading
import time
from collections.abc import AsyncIterator
from concurrent.futures import wait
from typing import Any

import pytest

pytest.importorskip("agents")

from agents import Agent, Runner, function_tool, set_trace_processors, trace
from agents import run as agents_run
from agents.run import AgentRunner
from agents.items import ModelResponse
from agents.models.interface import Model
from agents.tracing import generation_span, response_span
from agents.usage import Usage
from openai.types.responses import (
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)

from helpers import PROJECT_ID, make_transport
from uselemma_tracing import Lemma, instrument_openai_agents, off_loop


# The package re-exports a function under the module's name.
openai_agents_module = importlib.import_module("uselemma_tracing.openai_agents")


@pytest.fixture(autouse=True)
def _isolate_agents_trace_processors():
    yield
    set_trace_processors([])


class ScriptedModel(Model):
    """Deterministic Agents SDK model. Returns one assistant message."""

    def __init__(self, text: str) -> None:
        self._text = text

    async def get_response(self, *args: Any, **kwargs: Any) -> ModelResponse:
        # Custom models do not emit generation spans unless they open one.
        # Use the SDK helper so Lemma sees a real generation event.
        with generation_span(model="scripted"):
            return ModelResponse(
                output=[
                    ResponseOutputMessage(
                        id="msg_scripted",
                        type="message",
                        role="assistant",
                        status="completed",
                        content=[
                            ResponseOutputText(
                                type="output_text",
                                text=self._text,
                                annotations=[],
                            )
                        ],
                    )
                ],
                usage=Usage(
                    requests=1,
                    input_tokens=1,
                    output_tokens=1,
                    total_tokens=2,
                ),
                response_id="resp_scripted",
            )

    def stream_response(self, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        async def _empty() -> AsyncIterator[Any]:
            if False:
                yield None

        return _empty()


def test_instrumented_runner_sends_one_trace():
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )
    processor = instrument_openai_agents(lemma=lemma)
    # Drop the default OpenAI exporter; keep only Lemma.
    set_trace_processors([processor])
    agent = Agent(
        name="support-agent",
        instructions="Be brief.",
        model=ScriptedModel("hello from agents"),
    )

    async def run_turn() -> str:
        with trace(
            "support-agent",
            group_id="thread-1",
            metadata={"user_id": "user-1"},
        ):
            result = await Runner.run(agent, "hi")
        return str(result.final_output or "")

    output = asyncio.run(run_turn())
    processor.force_flush()

    assert output == "hello from agents"
    assert len(calls) == 1
    trace_payload = calls[0]["body"]["trace"]
    assert trace_payload["name"] == "support-agent"
    assert trace_payload["thread_id"] == "thread-1"
    assert trace_payload["user_id"] == "user-1"
    span_types = {span["type"] for span in trace_payload["spans"]}
    assert "generation" in span_types
    agent_types = {
        (span.get("attributes") or {}).get("openai.agents.span_type")
        for span in trace_payload["spans"]
    }
    assert "agent" in agent_types


class ParallelToolScriptedModel(Model):
    """Emits two parallel same-named function_call items, then a final reply."""

    def __init__(self) -> None:
        self._turn = 0

    async def get_response(self, *args: Any, **kwargs: Any) -> ModelResponse:
        self._turn += 1
        with response_span() as span:
            if self._turn == 1:
                output = [
                    ResponseFunctionToolCall(
                        id="fc_nyc",
                        call_id="call_nyc_real",
                        name="lookup",
                        arguments='{"city":"NYC"}',
                        type="function_call",
                    ),
                    ResponseFunctionToolCall(
                        id="fc_sf",
                        call_id="call_sf_real",
                        name="lookup",
                        arguments='{"city":"SF"}',
                        type="function_call",
                    ),
                ]
                span.span_data.response = type(
                    "FakeResponse",
                    (),
                    {
                        "id": "resp_tools",
                        "model": "gpt-4.1",
                        "output": output,
                        "model_dump": lambda self: {
                            "id": "resp_tools",
                            "model": "gpt-4.1",
                            "output": [item.model_dump() for item in output],
                        },
                    },
                )()
                return ModelResponse(
                    output=output,
                    usage=Usage(
                        requests=1, input_tokens=5, output_tokens=5, total_tokens=10
                    ),
                    response_id="resp_tools",
                )

            final_output = [
                ResponseOutputMessage(
                    id="msg_final",
                    type="message",
                    role="assistant",
                    status="completed",
                    content=[
                        ResponseOutputText(
                            type="output_text",
                            text="NYC 22C, SF 18C",
                            annotations=[],
                        )
                    ],
                )
            ]
            span.span_data.response = type(
                "FakeResponse",
                (),
                {
                    "id": "resp_final",
                    "model": "gpt-4.1",
                    "output": final_output,
                    "model_dump": lambda self: {
                        "id": "resp_final",
                        "model": "gpt-4.1",
                        "output": [item.model_dump() for item in final_output],
                    },
                },
            )()
            return ModelResponse(
                output=final_output,
                usage=Usage(
                    requests=1, input_tokens=5, output_tokens=5, total_tokens=10
                ),
                response_id="resp_final",
            )

    def stream_response(self, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        async def _empty() -> AsyncIterator[Any]:
            if False:
                yield None

        return _empty()


def test_instrumented_runner_recovers_tool_call_ids_on_parallel_same_named_tools():
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )
    processor = instrument_openai_agents(lemma=lemma)
    set_trace_processors([processor])

    @function_tool
    async def lookup(city: str) -> str:
        if city == "NYC":
            await asyncio.sleep(0.02)
        return f"{city}: ok"

    agent = Agent(
        name="weather-agent",
        instructions="Use lookup.",
        model=ParallelToolScriptedModel(),
        tools=[lookup],
    )

    async def run_turn() -> str:
        with trace("weather-agent"):
            result = await Runner.run(agent, "Weather for NYC and SF")
        return str(result.final_output or "")

    output = asyncio.run(run_turn())
    processor.force_flush()

    assert "NYC" in output
    tool_spans = [
        span
        for span in calls[0]["body"]["trace"]["spans"]
        if span["type"] == "tool"
    ]
    assert len(tool_spans) == 2
    by_city = {span["input"]["city"]: span.get("tool_call_id") for span in tool_spans}
    assert by_city == {
        "NYC": "call_nyc_real",
        "SF": "call_sf_real",
    }


def _gated_transport(calls, release):
    """A transport whose sends finish only once ``release`` is set."""

    def transport(_url, _headers, body):
        release.wait(timeout=5)
        calls.append(body)
        return 201, "{}"

    return transport


@pytest.mark.parametrize(
    "run_sync",
    [Runner.run_sync, AgentRunner().run_sync],
    ids=["Runner", "AgentRunner"],
)
def test_run_sync_returns_after_its_trace_is_delivered(run_sync):
    calls = []

    def slow_transport(_url, _headers, body):
        time.sleep(0.3)
        calls.append(body)
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=slow_transport)
    set_trace_processors([instrument_openai_agents(lemma=lemma)])
    agent = Agent(name="support-agent", model=ScriptedModel("hello"))

    result = run_sync(agent, "hi")

    assert result.final_output == "hello"
    assert len(calls) == 1


def test_a_reshaped_runner_class_falls_back_without_losing_traces(monkeypatch):
    class Reshaped:
        pass

    calls = []
    monkeypatch.setattr(agents_run, "AgentRunner", Reshaped)
    openai_agents_module._run_sync_codes.cache_clear()
    try:
        lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
        processor = instrument_openai_agents(lemma=lemma)
        set_trace_processors([processor])
        Runner.run_sync(Agent(name="support-agent", model=ScriptedModel("hello")), "hi")
        processor.force_flush()
    finally:
        monkeypatch.undo()
        openai_agents_module._run_sync_codes.cache_clear()

    assert len(calls) == 1


def test_run_sync_is_not_queued_behind_stalled_background_deliveries(monkeypatch):
    stalled = threading.Event()
    monkeypatch.setattr(openai_agents_module, "RUN_SYNC_DELIVERY_WAIT_SECONDS", 2)
    monkeypatch.setattr(off_loop, "_fire_and_forget", off_loop._Pool(1, "uselemma-delivery"))
    off_loop._fire_and_forget.submit(lambda: stalled.wait(timeout=5), "stalled")
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    set_trace_processors([instrument_openai_agents(lemma=lemma)])
    agent = Agent(name="support-agent", model=ScriptedModel("hello"))

    Runner.run_sync(agent, "hi")
    delivered_by_return = len(calls)
    stalled.set()

    assert delivered_by_return == 1


def test_run_sync_stops_waiting_for_delivery_at_the_bound(monkeypatch):
    calls, release = [], threading.Event()
    monkeypatch.setattr(openai_agents_module, "RUN_SYNC_DELIVERY_WAIT_SECONDS", 1)
    lemma = Lemma(
        api_key="key", project_id=PROJECT_ID, transport=_gated_transport(calls, release)
    )
    set_trace_processors([instrument_openai_agents(lemma=lemma)])
    agent = Agent(name="support-agent", model=ScriptedModel("hello"))

    started = time.monotonic()
    Runner.run_sync(agent, "hi")
    waited = time.monotonic() - started
    delivered_by_return = len(calls)
    release.set()
    wait(off_loop._awaited.snapshot(), timeout=5)

    assert 1 <= waited < 4
    assert delivered_by_return == 0
    assert len(calls) == 1


def test_run_sync_drops_a_delivery_that_has_not_started_by_the_bound(monkeypatch, caplog):
    stalled = threading.Event()
    monkeypatch.setattr(openai_agents_module, "RUN_SYNC_DELIVERY_WAIT_SECONDS", 0.2)
    monkeypatch.setattr(off_loop, "_awaited", off_loop._Pool(1, "uselemma-awaited-delivery"))
    off_loop._awaited.submit(lambda: stalled.wait(timeout=5), "stalled")
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    set_trace_processors([instrument_openai_agents(lemma=lemma)])
    agent = Agent(name="support-agent", model=ScriptedModel("hello"))

    with caplog.at_level(logging.WARNING, logger="uselemma_tracing"):
        Runner.run_sync(agent, "hi")
    stalled.set()

    assert calls == []
    [warning] = [r.getMessage() for r in caplog.records if r.name.startswith("uselemma_tracing")]
    # Reported under the Lemma trace ID (a UUID), not the Agents SDK's ``trace_…`` ID.
    assert re.search(r"dropped trace [0-9a-f-]{36} ", warning)
    assert "1 delivery still queued at wait deadline" in warning


async def test_async_run_does_not_wait_for_delivery():
    calls, release = [], threading.Event()
    lemma = Lemma(
        api_key="key", project_id=PROJECT_ID, transport=_gated_transport(calls, release)
    )
    processor = instrument_openai_agents(lemma=lemma)
    set_trace_processors([processor])
    agent = Agent(name="support-agent", model=ScriptedModel("hello"))

    await Runner.run(agent, "hi")
    delivered_by_return = len(calls)
    release.set()
    await processor.aforce_flush()

    assert delivered_by_return == 0
    assert len(calls) == 1


class StalledModel(Model):
    """Agents SDK model whose call never returns, so a timeout cancels it."""

    async def get_response(self, *args: Any, **kwargs: Any) -> ModelResponse:
        with generation_span(
            model="stalled-model",
            input=[{"role": "user", "content": "hi"}],
        ):
            await asyncio.sleep(30)
        raise AssertionError("the call is cancelled before it returns")

    def stream_response(self, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        raise NotImplementedError


def test_timed_out_runner_closes_the_open_model_call_as_failed():
    """The Agents SDK ends a cancelled model call with no result and no error."""
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )
    processor = instrument_openai_agents(lemma=lemma)
    set_trace_processors([processor])
    agent = Agent(name="support-agent", instructions="Be brief.", model=StalledModel())

    async def run_turn() -> None:
        with trace("support-agent"):
            await asyncio.wait_for(Runner.run(agent, "hi"), timeout=0.05)

    with pytest.raises(asyncio.TimeoutError):
        asyncio.run(run_turn())
    processor.force_flush()

    assert len(calls) == 1
    generation = next(
        span
        for span in calls[0]["body"]["trace"]["spans"]
        if span["type"] == "generation"
    )
    assert generation["status"] == "ERROR"
    assert generation["error"] == "CancelledError"
    assert generation["ended_at"]
    assert generation.get("output") is None
    assert generation["model"] == "stalled-model"
    assert generation["input"] == [{"role": "user", "content": "hi"}]
