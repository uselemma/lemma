from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from uselemma_tracing import openai_agents
from uselemma_tracing.client import Lemma

PROJECT_ID = "10000000-0000-0000-0000-000000000001"


@dataclass
class FakeTrace:
    trace_id: str
    name: str


@dataclass
class FakeSpan:
    trace_id: str
    span_id: str
    span_data: Any


def test_openai_agents_history_items_get_roles():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)
    history = [
        {"role": "user", "content": "look up the order"},
        {
            "type": "function_call",
            "call_id": "call_1",
            "name": "lookup_order",
            "arguments": "{}",
        },
        {"type": "function_call_output", "call_id": "call_1", "output": "Friday"},
        {"type": "reasoning", "id": "rs_1", "summary": []},
        {"type": "function_call_result", "call_id": "call_2", "output": "kept"},
        {"type": "function_call", "role": "user", "name": "custom"},
    ]

    processor.on_trace_start(FakeTrace(trace_id="trace_roles", name="support-agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_roles",
            span_id="span_roles",
            span_data={
                "type": "response",
                "_input": history,
                "_response": {
                    "model": "gpt-4.1",
                    "output": [
                        {"type": "message", "role": "assistant", "content": "Friday"}
                    ],
                },
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_roles", name="support-agent"))

    messages = calls[0]["trace"]["spans"][0]["llm_input_messages"]
    assert [msg["role"] for msg in messages] == [
        "user",
        "assistant",
        "tool",
        "assistant",
        "tool",
        "user",
    ]
    assert messages[1]["tool_calls"] == [
        {"id": "call_1", "name": "lookup_order", "arguments": "{}"}
    ]
    assert messages[2]["tool_call_id"] == "call_1"
    assert messages[2]["name"] == "lookup_order"
    assert messages[2]["is_error"] is False
    assert messages[3]["content"] == [{"type": "reasoning", "text": ""}]
    assert messages[4]["tool_call_id"] == "call_2"
    assert messages[4]["is_error"] is False


def test_openai_agents_non_mapping_response_stays_the_output():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_raw", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_raw",
            span_id="span_raw",
            span_data={"type": "response", "response": "raw-response-text"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_raw", name="agent"))
    assert calls[0]["trace"]["spans"][0]["output"] == "raw-response-text"
