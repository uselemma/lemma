from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from helpers import make_transport
from uselemma_tracing import openai_agents
from uselemma_tracing.client import Lemma
from uselemma_tracing.openai_agents_tool_calls import (
    canonical_tool_arguments,
    consume_matching_tool_call_id,
    direct_tool_call_id,
    extract_pending_tool_calls,
)

PROJECT_ID = "10000000-0000-0000-0000-000000000001"


@dataclass
class FakeTrace:
    trace_id: str
    name: str
    group_id: str | None = None
    metadata: dict[str, Any] | None = None


@dataclass
class FakeSpan:
    trace_id: str
    span_id: str
    span_data: Any
    parent_id: str | None = None
    started_at: str | None = None
    ended_at: str | None = None
    error: dict[str, Any] | None = None
    trace_metadata: dict[str, Any] | None = None


def test_openai_agents_tool_call_helpers():
    assert direct_tool_call_id({"call_id": "  call_1  "}) == "call_1"
    assert direct_tool_call_id({"callId": "call_2"}) == "call_2"
    assert direct_tool_call_id({"tool_call_id": "call_3"}) == "call_3"
    assert direct_tool_call_id({"toolCallId": "call_4"}) == "call_4"
    assert direct_tool_call_id({"call_id": "   ", "toolCallId": "call_5"}) == "call_5"
    assert direct_tool_call_id({"call_id": "   "}) is None

    assert canonical_tool_arguments('{"b":2,"a":1}') == canonical_tool_arguments(
        {"a": 1, "b": 2}
    )

    pending = extract_pending_tool_calls(
        [
            {
                "type": "function_call",
                "call_id": "call_a",
                "name": "lookup",
                "arguments": '{"city":"NYC"}',
            },
            {
                "type": "function_call",
                "call_id": "call_b",
                "name": "lookup",
                "arguments": '{"city":"SF"}',
            },
        ],
        generation_span_id="resp_1",
        parent_id="agent_1",
        generation_seq=1,
    )
    assert len(pending) == 2
    assert (
        consume_matching_tool_call_id(
            pending,
            tool_name="lookup",
            raw_input='{"city":"SF"}',
            parent_id="agent_1",
            ancestor_ids=(),
            direct_call_id=None,
        )
        == "call_b"
    )
    assert (
        consume_matching_tool_call_id(
            pending,
            tool_name="lookup",
            raw_input="",
            parent_id="agent_1",
            ancestor_ids=(),
            direct_call_id=None,
        )
        == "call_a"
    )
    assert (
        consume_matching_tool_call_id(
            pending,
            tool_name="lookup",
            raw_input='{"city":"NYC"}',
            parent_id="agent_1",
            ancestor_ids=(),
            direct_call_id=None,
        )
        is None
    )


def test_openai_agents_recovers_tool_call_id_for_out_of_order_parallel_calls():
    calls = []
    processor = openai_agents(
        Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    )

    trace_id = "trace_parallel_calls"
    processor.on_trace_start(FakeTrace(trace_id=trace_id, name="weather-agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="turn_1",
            span_data={"type": "turn", "name": "turn-1"},
        )
    )
    response_span = FakeSpan(
        trace_id=trace_id,
        span_id="resp_1",
        parent_id="turn_1",
        span_data={
            "type": "response",
            "input": [{"role": "user", "content": "Compare NYC and SF"}],
            "response": {
                "model": "gpt-4.1",
                "output": [
                    {
                        "type": "function_call",
                        "call_id": "call_nyc",
                        "name": "get_weather",
                        "arguments": '{"units": "c", "city": "NYC"}',
                    },
                    {
                        "type": "function_call",
                        "call_id": "call_sf",
                        "name": "get_weather",
                        "arguments": '{"city": "SF", "units": "c"}',
                    },
                ],
            },
        },
    )
    processor.on_span_start(response_span)
    processor.on_span_end(response_span)

    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_nyc",
            parent_id="turn_1",
            span_data={"type": "function", "name": "get_weather", "input": None},
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_sf",
            parent_id="turn_1",
            span_data={"type": "function", "name": "get_weather", "input": None},
        )
    )
    # SF finishes before NYC, and NYC has reordered JSON keys.
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_sf",
            parent_id="turn_1",
            span_data={
                "type": "function",
                "name": "get_weather",
                "input": '{"city":"SF","units":"c"}',
                "output": "18C",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_nyc",
            parent_id="turn_1",
            span_data={
                "type": "function",
                "name": "get_weather",
                "input": '{"city":"NYC","units":"c"}',
                "output": "22C",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="turn_1",
            span_data={"type": "turn", "name": "turn-1"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id=trace_id, name="weather-agent"))
    processor.force_flush()

    by_id = {span["id"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert by_id["fn_sf"]["tool_call_id"] == "call_sf"
    assert by_id["fn_nyc"]["tool_call_id"] == "call_nyc"


def test_openai_agents_recovers_chat_completions_identical_and_redacted_tool_calls():
    calls = []
    processor = openai_agents(
        Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    )

    trace_id = "trace_chat_calls"
    processor.on_trace_start(FakeTrace(trace_id=trace_id, name="ping-agent"))
    gen_span = FakeSpan(
        trace_id=trace_id,
        span_id="gen_1",
        span_data={
            "type": "generation",
            "model": "gpt-4o",
            "output": [
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_ping_1",
                            "type": "function",
                            "function": {"name": "ping", "arguments": "{}"},
                        },
                        {
                            "id": "call_ping_2",
                            "type": "function",
                            "function": {"name": "ping", "arguments": "{}"},
                        },
                    ],
                }
            ],
        },
    )
    processor.on_span_start(gen_span)
    processor.on_span_end(gen_span)

    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_1",
            span_data={"type": "function", "name": "ping", "input": None},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_1",
            span_data={"type": "function", "name": "ping", "input": None, "output": "pong"},
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_2",
            span_data={"type": "function", "name": "ping", "input": None},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_2",
            span_data={"type": "function", "name": "ping", "input": "{}", "output": "pong"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id=trace_id, name="ping-agent"))
    processor.force_flush()

    by_id = {span["id"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert by_id["fn_1"]["tool_call_id"] == "call_ping_1"
    assert by_id["fn_2"]["tool_call_id"] == "call_ping_2"


def test_openai_agents_blank_call_id_does_not_shift_later_sibling_and_unmatched_omits():
    calls = []
    processor = openai_agents(
        Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    )

    trace_id = "trace_blank_call_id"
    processor.on_trace_start(FakeTrace(trace_id=trace_id, name="agent"))
    resp_span = FakeSpan(
        trace_id=trace_id,
        span_id="resp_1",
        span_data={
            "type": "response",
            "response": {
                "model": "gpt-4.1",
                "output": [
                    {
                        "type": "function_call",
                        "call_id": "   ",
                        "name": "lookup",
                        "arguments": '{"id":1}',
                    },
                    {
                        "type": "function_call",
                        "call_id": "call_second",
                        "name": "lookup",
                        "arguments": '{"id":2}',
                    },
                ],
            },
        },
    )
    processor.on_span_start(resp_span)
    processor.on_span_end(resp_span)

    for span_id, name, raw_input in (
        ("fn_first", "lookup", '{"id":1}'),
        ("fn_second", "lookup", '{"id":2}'),
        ("fn_orphan", "orphan", "{}"),
    ):
        processor.on_span_start(
            FakeSpan(
                trace_id=trace_id,
                span_id=span_id,
                span_data={"type": "function", "name": name, "input": None},
            )
        )
        processor.on_span_end(
            FakeSpan(
                trace_id=trace_id,
                span_id=span_id,
                span_data={
                    "type": "function",
                    "name": name,
                    "input": raw_input,
                    "output": "ok",
                },
            )
        )

    processor.on_trace_end(FakeTrace(trace_id=trace_id, name="agent"))
    processor.force_flush()

    by_id = {span["id"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert "tool_call_id" not in by_id["fn_first"]
    assert by_id["fn_second"]["tool_call_id"] == "call_second"
    assert "tool_call_id" not in by_id["fn_orphan"]


def test_openai_agents_scopes_call_id_recovery_across_nested_sub_agents():
    calls = []
    processor = openai_agents(
        Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    )

    trace_id = "trace_nested_agents"
    processor.on_trace_start(FakeTrace(trace_id=trace_id, name="outer-agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_outer",
            span_data={"type": "agent", "name": "outer"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="resp_outer",
            parent_id="agent_outer",
            span_data={
                "type": "response",
                "response": {
                    "model": "gpt-4.1",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_outer",
                            "name": "lookup",
                            "arguments": '{"k":"v"}',
                        }
                    ],
                },
            },
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_outer",
            parent_id="agent_outer",
            span_data={"type": "function", "name": "lookup", "input": None},
        )
    )

    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_inner",
            parent_id="fn_outer",
            span_data={"type": "agent", "name": "inner"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="resp_inner",
            parent_id="agent_inner",
            span_data={
                "type": "response",
                "response": {
                    "model": "gpt-4.1",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_inner",
                            "name": "lookup",
                            "arguments": '{"k":"v"}',
                        }
                    ],
                },
            },
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_inner",
            parent_id="agent_inner",
            span_data={"type": "function", "name": "lookup", "input": None},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_inner",
            parent_id="agent_inner",
            span_data={
                "type": "function",
                "name": "lookup",
                "input": '{"k":"v"}',
                "output": "inner-res",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_inner",
            parent_id="fn_outer",
            span_data={"type": "agent", "name": "inner"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_outer",
            parent_id="agent_outer",
            span_data={
                "type": "function",
                "name": "lookup",
                "input": '{"k":"v"}',
                "output": "outer-res",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_outer",
            span_data={"type": "agent", "name": "outer"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id=trace_id, name="outer-agent"))
    processor.force_flush()

    by_id = {span["id"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert by_id["fn_inner"]["tool_call_id"] == "call_inner"
    assert by_id["fn_outer"]["tool_call_id"] == "call_outer"


def test_openai_agents_extracts_choices_nested_response_and_live_objects():
    calls = []
    processor = openai_agents(
        Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    )

    trace_id = "trace_chat_completion_shapes"
    processor.on_trace_start(FakeTrace(trace_id=trace_id, name="chat-agent"))

    # Live non-Pydantic object carrying both a response-like key (.reasoning) and .tool_calls
    live_msg = type(
        "LiveChatMessage",
        (),
        {
            "role": "assistant",
            "reasoning": "thinking...",
            "tool_calls": [
                type(
                    "LiveToolCall",
                    (),
                    {
                        "id": "call_live_obj",
                        "function": type(
                            "LiveFn",
                            (),
                            {"name": "lookup", "arguments": '{"city":"LA"}'},
                        )(),
                    },
                )()
            ],
        },
    )()

    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="gen_shapes",
            span_data={
                "type": "generation",
                "model": "gpt-4o",
                "output": [
                    {
                        "id": "chatcmpl_1",
                        "choices": [
                            {
                                "message": {
                                    "role": "assistant",
                                    "tool_calls": [
                                        {
                                            "id": "call_from_choice",
                                            "type": "function",
                                            "function": {
                                                "name": "lookup",
                                                "arguments": '{"city":"NYC"}',
                                            },
                                        }
                                    ],
                                }
                            }
                        ],
                    },
                    {
                        "id": "resp_streamed",
                        "output": [
                            {
                                "type": "function_call",
                                "call_id": "call_from_nested_output",
                                "name": "lookup",
                                "arguments": '{"city":"SF"}',
                            }
                        ],
                    },
                    live_msg,
                ],
            },
        )
    )

    for span_id, city in (
        ("fn_choice", "NYC"),
        ("fn_nested", "SF"),
        ("fn_live", "LA"),
    ):
        processor.on_span_end(
            FakeSpan(
                trace_id=trace_id,
                span_id=span_id,
                span_data={
                    "type": "function",
                    "name": "lookup",
                    "input": json.dumps({"city": city}),
                    "output": "ok",
                },
            )
        )

    processor.on_trace_end(FakeTrace(trace_id=trace_id, name="chat-agent"))
    processor.force_flush()

    by_id = {span["id"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert by_id["fn_choice"]["tool_call_id"] == "call_from_choice"
    assert by_id["fn_nested"]["tool_call_id"] == "call_from_nested_output"
    assert by_id["fn_live"]["tool_call_id"] == "call_live_obj"


def test_openai_agents_does_not_steal_sibling_agent_pending_call_id():
    calls = []
    processor = openai_agents(
        Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    )

    trace_id = "trace_sibling_isolation"
    processor.on_trace_start(FakeTrace(trace_id=trace_id, name="multi-agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_a",
            span_data={"type": "agent", "name": "agent-a"},
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_b",
            span_data={"type": "agent", "name": "agent-b"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="resp_a",
            parent_id="agent_a",
            span_data={
                "type": "response",
                "response": {
                    "model": "gpt-4.1",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_agent_a",
                            "name": "lookup",
                            "arguments": '{"city":"NYC"}',
                        }
                    ],
                },
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_b",
            parent_id="agent_b",
            span_data={
                "type": "function",
                "name": "lookup",
                "input": '{"city":"SF"}',
                "output": "18C",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="fn_a",
            parent_id="agent_a",
            span_data={
                "type": "function",
                "name": "lookup",
                "input": '{"city":"NYC"}',
                "output": "22C",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_a",
            span_data={"type": "agent", "name": "agent-a"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id=trace_id,
            span_id="agent_b",
            span_data={"type": "agent", "name": "agent-b"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id=trace_id, name="multi-agent"))
    processor.force_flush()

    by_id = {span["id"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert "tool_call_id" not in by_id["fn_b"]
    assert by_id["fn_a"]["tool_call_id"] == "call_agent_a"
