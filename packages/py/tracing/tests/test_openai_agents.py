from __future__ import annotations

import asyncio
import contextvars
import json
import threading
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from uselemma_tracing import disable_debug_mode, enable_debug_mode, off_loop, openai_agents
from uselemma_tracing.client import Lemma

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


class LiveFunctionSpanData:
    """Mirrors SDK objects where export() stringifies structured tool output."""

    type = "function"
    name = "pdf_server_pdf"

    def __init__(self, output: Any) -> None:
        self.output = output
        self.input = '{"query":"YAT"}'

    def export(self) -> dict[str, Any]:
        return {
            "type": self.type,
            "name": self.name,
            "input": self.input,
            "output": json.dumps(self.output),
        }


class LiveResponseSpanData:
    """Mirrors SDK objects where export() omits the live response object."""

    type = "response"
    model = "gpt-4o"

    def __init__(self) -> None:
        self.input = [{"role": "user", "content": "status?"}]
        self.response = {
            "output_text": "Shipped yesterday.",
            "output": [{"type": "message", "content": [{"text": "Shipped yesterday."}]}],
        }

    def export(self) -> dict[str, Any]:
        return {
            "type": self.type,
            "model": self.model,
            "input": self.input,
            # intentionally omit response — live attr must win
        }


def test_openai_agents_records_generations_and_function_children():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(
        FakeTrace(
            trace_id="trace_openai_1",
            name="support-agent",
            group_id="thread-1",
            metadata={"user_id": "user-1"},
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_openai_1",
            span_id="span_generation_1",
            started_at="2026-06-29T10:00:00Z",
            span_data={
                "type": "generation",
                "input": [{"role": "user", "content": "where is my order?"}],
                "model": "gpt-4o",
                "model_config": {"temperature": 0.2},
            },
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_openai_1",
            span_id="span_tool_1",
            parent_id="span_generation_1",
            started_at="2026-06-29T10:00:00.050Z",
            span_data={
                "type": "function",
                "name": "search_docs",
                "input": json.dumps({"query": "order"}),
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_openai_1",
            span_id="span_tool_1",
            parent_id="span_generation_1",
            started_at="2026-06-29T10:00:00.050Z",
            ended_at="2026-06-29T10:00:00.090Z",
            span_data={
                "type": "function",
                "name": "search_docs",
                "input": json.dumps({"query": "order"}),
                "output": json.dumps([{"title": "Shipping"}]),
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_openai_1",
            span_id="span_generation_1",
            started_at="2026-06-29T10:00:00Z",
            ended_at="2026-06-29T10:00:00.125Z",
            span_data={
                "type": "generation",
                "input": [{"role": "user", "content": "where is my order?"}],
                "output": [{"role": "assistant", "content": "It arrives Friday."}],
                "model": "gpt-4o",
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_openai_1", name="support-agent"))

    assert len(calls) == 1
    trace = calls[0]["trace"]
    assert trace["name"] == "support-agent"
    assert trace["thread_id"] == "thread-1"
    assert trace["user_id"] == "user-1"
    assert trace["input"] == "where is my order?"
    assert trace["output"] == "It arrives Friday."
    assert trace["duration_ms"] == 125
    assert datetime.fromisoformat(trace["started_at"].replace("Z", "+00:00")) == datetime.fromisoformat(
        "2026-06-29T10:00:00+00:00"
    )
    assert datetime.fromisoformat(trace["ended_at"].replace("Z", "+00:00")) == datetime.fromisoformat(
        "2026-06-29T10:00:00.125+00:00"
    )
    assert trace["metadata"]["openai_agents_trace_id"] == "trace_openai_1"
    assert trace["spans"][0]["id"] == "span_generation_1"
    assert trace["spans"][0]["type"] == "generation"
    assert trace["spans"][0]["output"] == "It arrives Friday."
    assert trace["spans"][0]["model"] == "gpt-4o"
    assert trace["spans"][0]["duration_ms"] == 125
    assert trace["spans"][0]["ended_at"] == "2026-06-29T10:00:00.125Z"
    assert trace["spans"][0]["attributes"]["llm.provider"] == "openai"
    assert (
        trace["spans"][0]["attributes"]["llm.input_messages.0.message.content"]
        == "where is my order?"
    )
    assert trace["spans"][1]["id"] == "span_tool_1"
    assert trace["spans"][1]["parent_id"] == "span_generation_1"
    assert trace["spans"][1]["type"] == "tool"
    assert trace["spans"][1]["input"] == {"query": "order"}
    assert trace["spans"][1]["output"] == [{"title": "Shipping"}]
    assert trace["spans"][1]["duration_ms"] == 40
    assert trace["spans"][1]["ended_at"] == "2026-06-29T10:00:00.090Z"


def test_openai_agents_sends_once_and_does_not_resend_on_shutdown():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_once", name="agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_once",
            span_id="span_gen",
            span_data={"type": "generation", "model": "gpt-4o"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_once",
            span_id="span_gen",
            span_data={
                "type": "generation",
                "model": "gpt-4o",
                "output": [{"role": "assistant", "content": "hi"}],
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_once", name="agent"))

    assert len(calls) == 1

    # A shutdown/force_flush after the trace already ended must not re-send it,
    # which would duplicate every span in the append-only ingest store.
    processor.force_flush()
    processor.shutdown()

    assert len(calls) == 1


def test_openai_agents_force_flush_sends_open_trace_once():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_open", name="agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_open",
            span_id="span_gen",
            span_data={"type": "generation", "model": "gpt-4o"},
        )
    )

    # A trace that never receives on_trace_end is finalized once on shutdown...
    processor.force_flush()
    assert len(calls) == 1

    # ...and a late on_trace_end (or a second flush) does not resend it.
    processor.on_trace_end(FakeTrace(trace_id="trace_open", name="agent"))
    processor.force_flush()
    assert len(calls) == 1


def test_openai_agents_closes_a_model_call_still_open_at_trace_end_as_failed():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_open", name="agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_open",
            span_id="span_gen",
            span_data={
                "type": "generation",
                "model": "gpt-4o",
                "input": [{"role": "user", "content": "status?"}],
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_open", name="agent"))

    generation = calls[0]["trace"]["spans"][0]
    assert generation["status"] == "ERROR"
    assert generation["error"] == "Model call did not finish"
    assert generation["ended_at"]
    assert generation["model"] == "gpt-4o"
    assert generation["input"] == [{"role": "user", "content": "status?"}]


def test_openai_agents_records_is_error_function_output_as_error():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_err", name="support-agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_err",
            span_id="span_tool",
            span_data={
                "type": "function",
                "name": "pdf_server_pdf",
                "input": '{"query":"YAT"}',
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_err",
            span_id="span_tool",
            span_data={
                "type": "function",
                "name": "pdf_server_pdf",
                "input": '{"query":"YAT"}',
                "output": json.dumps(
                    {
                        "content": [
                            {"type": "text", "text": "Internal error: Validation error"}
                        ],
                        "isError": True,
                    }
                ),
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_err", name="support-agent"))

    span = calls[0]["trace"]["spans"][0]
    assert span["name"] == "pdf_server_pdf"
    assert span["status"] == "ERROR"
    assert span["error"] == "Internal error: Validation error"
    assert "output" not in span
    # Soft tool error alone must not fail the root trace.
    assert calls[0]["trace"].get("status") != "ERROR"
    assert calls[0]["trace"].get("error") in (None, )


def test_openai_agents_records_payload_encoded_function_output_as_error():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    payload = {
        "isError": False,
        "content": [
            {
                "type": "text",
                "text": json.dumps({"error": "Error: Payment method not found"}),
            }
        ],
        "structuredContent": {"error": "Error: Payment method not found"},
    }
    processor.on_trace_start(FakeTrace(trace_id="trace_payload_err", name="support-agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_payload_err",
            span_id="span_tool",
            span_data={
                "type": "function",
                "name": "return_delivered_order_items",
                "input": '{"order_id":"#W-001"}',
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_payload_err",
            span_id="span_tool",
            span_data={
                "type": "function",
                "name": "return_delivered_order_items",
                "input": '{"order_id":"#W-001"}',
                "output": json.dumps(payload),
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_payload_err", name="support-agent"))

    span = calls[0]["trace"]["spans"][0]
    assert span["name"] == "return_delivered_order_items"
    assert span["status"] == "ERROR"
    assert span["error"] == "Error: Payment method not found"
    assert "output" not in span
    assert calls[0]["trace"].get("status") != "ERROR"


def test_openai_agents_live_function_output_prefers_structured_is_error():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    live_output = {
        "isError": True,
        "content": [{"type": "text", "text": "live structured error"}],
    }
    processor.on_trace_start(FakeTrace(trace_id="trace_live_fn", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_live_fn",
            span_id="span_tool",
            span_data=LiveFunctionSpanData(live_output),
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_live_fn", name="agent"))

    span = calls[0]["trace"]["spans"][0]
    assert span["status"] == "ERROR"
    assert span["error"] == "live structured error"
    assert "output" not in span


def test_openai_agents_mastra_style_error_true_tool_output():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_mastra", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_mastra",
            span_id="span_tool",
            span_data={
                "type": "function",
                "name": "ship",
                "output": {
                    "error": True,
                    "message": "Tool input validation failed for ship",
                },
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_mastra", name="agent"))

    span = calls[0]["trace"]["spans"][0]
    assert span["status"] == "ERROR"
    assert span["error"] == "Tool input validation failed for ship"
    assert "output" not in span


def test_openai_agents_response_span_reads_live_response_attributes():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_resp", name="agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_resp",
            span_id="span_resp",
            started_at="2026-06-29T11:00:00Z",
            span_data=LiveResponseSpanData(),
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_resp",
            span_id="span_resp",
            started_at="2026-06-29T11:00:00Z",
            ended_at="2026-06-29T11:00:00.050Z",
            span_data=LiveResponseSpanData(),
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_resp", name="agent"))

    trace = calls[0]["trace"]
    assert trace["input"] == "status?"
    assert trace["output"] == "Shipped yesterday."
    span = trace["spans"][0]
    assert span["type"] == "generation"
    assert span["output"] == "Shipped yesterday."


def test_openai_agents_records_inputs_and_outputs():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_privacy", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_privacy",
            span_id="span_gen",
            started_at="2026-06-29T12:00:00Z",
            ended_at="2026-06-29T12:00:00.010Z",
            span_data={
                "type": "generation",
                "input": [{"role": "user", "content": "secret prompt"}],
                "output": [{"role": "assistant", "content": "secret answer"}],
                "model": "gpt-4o",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_privacy",
            span_id="span_agent",
            started_at="2026-06-29T12:00:00Z",
            ended_at="2026-06-29T12:00:00.020Z",
            error={"message": "agent failed hard"},
            span_data={"type": "agent", "name": "support"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_privacy", name="agent"))

    trace = calls[0]["trace"]
    assert trace["input"] == "secret prompt"
    assert trace["status"] == "ERROR"
    assert trace["error"] == "agent failed hard"
    gen = next(span for span in trace["spans"] if span["id"] == "span_gen")
    assert gen["input"] == [{"role": "user", "content": "secret prompt"}]
    assert gen["output"] == "secret answer"


def test_openai_agents_records_input_set_after_span_start():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    # The Agents SDK hands the processor one live span and fills input/output
    # on its span_data after on_span_start has already run.
    generation = FakeSpan(
        trace_id="trace_late_input",
        span_id="span_generation_late",
        started_at="2026-06-29T10:00:00Z",
        span_data={"type": "generation"},
    )
    tool = FakeSpan(
        trace_id="trace_late_input",
        span_id="span_tool_late",
        parent_id="span_generation_late",
        started_at="2026-06-29T10:00:00.050Z",
        span_data={"type": "function", "name": "repo_push", "input": "", "output": ""},
    )

    processor.on_trace_start(FakeTrace(trace_id="trace_late_input", name="scan-agent"))
    processor.on_span_start(generation)
    generation.span_data["input"] = [{"role": "user", "content": "push the repo"}]
    processor.on_span_start(tool)
    tool.span_data["input"] = json.dumps({"repo": "acme/app"})
    tool.span_data["output"] = json.dumps({"status": "committed"})
    tool.ended_at = "2026-06-29T10:00:00.090Z"
    processor.on_span_end(tool)
    generation.span_data["output"] = [{"role": "assistant", "content": "Pushed."}]
    generation.ended_at = "2026-06-29T10:00:00.125Z"
    processor.on_span_end(generation)
    processor.on_trace_end(FakeTrace(trace_id="trace_late_input", name="scan-agent"))

    trace = calls[0]["trace"]
    gen = next(span for span in trace["spans"] if span["id"] == "span_generation_late")
    assert gen["input"] == [{"role": "user", "content": "push the repo"}]
    assert gen["attributes"]["llm.input_messages.0.message.role"] == "user"
    assert gen["attributes"]["llm.input_messages.0.message.content"] == "push the repo"
    assert json.loads(gen["attributes"]["openai.agents.span_data"])["input"] == [
        {"role": "user", "content": "push the repo"}
    ]
    tool_span = next(span for span in trace["spans"] if span["id"] == "span_tool_late")
    assert tool_span["input"] == {"repo": "acme/app"}
    assert tool_span["output"] == {"status": "committed"}
    span_data = json.loads(tool_span["attributes"]["openai.agents.span_data"])
    assert span_data["input"] == json.dumps({"repo": "acme/app"})
    assert trace["input"] == "push the repo"


def test_openai_agents_keeps_start_input_when_end_has_none():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_kept", name="agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_kept",
            span_id="span_custom_kept",
            span_data={"type": "custom", "name": "step", "input": "start input"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_kept",
            span_id="span_custom_kept",
            span_data={"type": "custom", "name": "step"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_kept", name="agent"))

    assert calls[0]["trace"]["spans"][0]["input"] == "start input"


def test_openai_agents_root_hard_error_not_soft_tool_alone():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_hard", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_hard",
            span_id="span_tool",
            span_data={
                "type": "function",
                "name": "lookup",
                "output": {"isError": True, "content": [{"type": "text", "text": "soft"}]},
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_hard",
            span_id="span_gen",
            span_data={
                "type": "generation",
                "input": [{"role": "user", "content": "retry"}],
                "output": [{"role": "assistant", "content": "recovered"}],
                "model": "gpt-4o",
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_hard", name="agent"))

    trace = calls[0]["trace"]
    assert trace.get("status") != "ERROR"
    assert trace.get("error") in (None,)
    assert trace["output"] == "recovered"

    calls.clear()
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_hard2", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_hard2",
            span_id="span_agent",
            error={"message": "guardrail blocked"},
            span_data={"type": "guardrail", "name": "safety"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_hard2", name="agent"))

    trace = calls[0]["trace"]
    assert trace["status"] == "ERROR"
    assert trace["error"] == "guardrail blocked"

    calls.clear()
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_hard3", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_hard3",
            span_id="span_agent",
            error={"data": {"code": 500}},
            span_data={"type": "agent", "name": "agent"},
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_hard3", name="agent"))

    trace = calls[0]["trace"]
    assert trace["status"] == "ERROR"
    assert trace["error"] == '{"data":{"code":500}}'


def test_openai_agents_configurable_identity_keys():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(
        lemma,
        thread_id_key="conversation_id",
        user_id_key="customer_id",
    )

    processor.on_trace_start(
        FakeTrace(
            trace_id="trace_ids",
            name="agent",
            metadata={
                "conversation_id": "conv-9",
                "customer_id": "cust-3",
                "user_id": "ignored",
            },
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_ids",
            span_id="span_gen",
            span_data={
                "type": "generation",
                "output": [{"role": "assistant", "content": "ok"}],
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_ids", name="agent"))

    trace = calls[0]["trace"]
    assert trace["thread_id"] == "conv-9"
    assert trace["user_id"] == "cust-3"


def test_openai_agents_ignores_orphan_spans_without_trace():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_span_start(
        FakeSpan(
            trace_id="missing",
            span_id="orphan",
            span_data={"type": "generation", "model": "gpt-4o"},
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="missing",
            span_id="orphan",
            span_data={
                "type": "generation",
                "output": [{"role": "assistant", "content": "nope"}],
            },
        )
    )
    assert calls == []


def test_openai_agents_extends_parent_when_child_tool_ends_later():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_timing", name="support-agent"))
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_timing",
            span_id="span_generation",
            span_data={"type": "generation", "model": "gpt-4o"},
            started_at="2026-06-29T10:00:00.000Z",
        )
    )
    processor.on_span_start(
        FakeSpan(
            trace_id="trace_timing",
            span_id="span_tool",
            parent_id="span_generation",
            span_data={"type": "function", "name": "search_docs"},
            started_at="2026-06-29T10:00:00.050Z",
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_timing",
            span_id="span_generation",
            span_data={
                "type": "generation",
                "model": "gpt-4o",
                "output": [{"role": "assistant", "content": "done"}],
            },
            started_at="2026-06-29T10:00:00.000Z",
            ended_at="2026-06-29T10:00:00.100Z",
        )
    )
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_timing",
            span_id="span_tool",
            parent_id="span_generation",
            span_data={
                "type": "function",
                "name": "search_docs",
                "output": '{"ok":true}',
            },
            started_at="2026-06-29T10:00:00.050Z",
            ended_at="2026-06-29T10:00:00.180Z",
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_timing", name="support-agent"))

    spans = {span["id"]: span for span in calls[0]["trace"]["spans"]}

    def parse_ts(value: str) -> datetime:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))

    assert parse_ts(spans["span_generation"]["ended_at"]) >= parse_ts(
        spans["span_tool"]["ended_at"]
    )
    assert calls[0]["trace"]["duration_ms"] == 180


def test_openai_agents_debug_logs_live_child_parent(capsys):
    def transport(_url, _headers, _body):
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    enable_debug_mode()
    try:
        processor.on_trace_start(FakeTrace(trace_id="trace_openai_2", name="debug-agent"))
        processor.on_span_start(
            FakeSpan(
                trace_id="trace_openai_2",
                span_id="span_generation_2",
                span_data={"type": "generation", "model": "gpt-4o"},
            )
        )
        processor.on_span_start(
            FakeSpan(
                trace_id="trace_openai_2",
                span_id="span_tool_2",
                parent_id="span_generation_2",
                span_data={"type": "function", "name": "lookup", "input": "{}"},
            )
        )
        output = capsys.readouterr().out
        assert "[LEMMA:client] span started" in output
        assert "'id': 'span_generation_2'" in output
        assert "'id': 'span_tool_2'" in output
        assert "'parent_id': 'span_generation_2'" in output
        assert "'type': 'tool'" in output

        processor.on_span_end(
            FakeSpan(
                trace_id="trace_openai_2",
                span_id="span_tool_2",
                parent_id="span_generation_2",
                span_data={
                    "type": "function",
                    "name": "lookup",
                    "input": "{}",
                    "output": "{}",
                },
            )
        )
        output = capsys.readouterr().out
        assert "[LEMMA:client] span ended" in output
        assert "'parent_id': 'span_generation_2'" in output
        assert "'has_output': True" in output
    finally:
        disable_debug_mode()


def test_openai_agents_forwards_release_to_the_client():
    processor = openai_agents(
        api_key="key",
        project_id=PROJECT_ID,
        release="1.8.3",
    )
    assert processor.lemma.release == "1.8.3"


def test_openai_agents_stamps_lemma_release_on_ingest():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="1.8.3",
        transport=transport,
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_release", name="support-agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_release", name="support-agent"))
    assert calls[0]["trace"]["release"] == "1.8.3"


def test_openai_agents_copies_model_from_response_when_span_data_omits_it():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)

    processor.on_trace_start(FakeTrace(trace_id="trace_model", name="agent"))
    processor.on_span_end(
        FakeSpan(
            trace_id="trace_model",
            span_id="span_gen",
            started_at="2026-06-29T12:00:00Z",
            ended_at="2026-06-29T12:00:00.010Z",
            span_data={
                "type": "generation",
                "input": [{"role": "user", "content": "hi"}],
                "output": [{"role": "assistant", "content": "hello"}],
                "response": {"model": "o3-mini"},
            },
        )
    )
    processor.on_trace_end(FakeTrace(trace_id="trace_model", name="agent"))

    span = calls[0]["trace"]["spans"][0]
    assert span["type"] == "generation"
    assert span["model"] == "o3-mini"
    assert span["attributes"]["llm.model_name"] == "o3-mini"
    assert span["attributes"]["gen_ai.request.model"] == "o3-mini"
    assert span["attributes"]["ai.model.id"] == "o3-mini"


def test_openai_agents_streamed_response_records_model_prompt_tools_and_settings():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)
    tools = [
        {"type": "function", "name": "lookup_order", "parameters": {"type": "object"}}
    ]
    output = [
        {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "It arrives Friday."}],
        }
    ]
    span = FakeSpan(
        trace_id="trace_streamed",
        span_id="span_streamed",
        started_at="2026-06-29T10:00:00Z",
        span_data={
            "type": "response",
            "_input": [{"role": "user", "content": "where is my order?"}],
        },
    )

    processor.on_trace_start(FakeTrace(trace_id="trace_streamed", name="support-agent"))
    processor.on_span_start(span)
    span.span_data["_response"] = {
        "model": "gpt-4.1",
        "instructions": "Answer briefly.",
        "tools": tools,
        "temperature": 0.2,
        "top_p": 1,
        "max_output_tokens": 256,
        "tool_choice": "auto",
        "output": output,
    }
    span.ended_at = "2026-06-29T10:00:00.080Z"
    processor.on_span_end(span)
    processor.on_trace_end(FakeTrace(trace_id="trace_streamed", name="support-agent"))

    recorded = calls[0]["trace"]["spans"][0]
    attributes = recorded["attributes"]
    assert recorded["model"] == "gpt-4.1"
    assert attributes["llm.model_name"] == "gpt-4.1"
    assert attributes["gen_ai.request.model"] == "gpt-4.1"
    assert attributes["ai.model.id"] == "gpt-4.1"
    assert attributes["llm.input_messages.0.message.role"] == "system"
    assert attributes["llm.input_messages.0.message.content"] == "Answer briefly."
    assert attributes["llm.input_messages.1.message.role"] == "user"
    assert attributes["llm.input_messages.1.message.content"] == "where is my order?"
    assert attributes["llm.output_messages.0.message.role"] == "assistant"
    assert attributes["llm.output_messages.0.message.type"] == "message"
    assert json.loads(attributes["llm.tools"]) == tools
    assert json.loads(attributes["llm.invocation_parameters"]) == {
        "temperature": 0.2,
        "top_p": 1,
        "max_output_tokens": 256,
        "tool_choice": "auto",
    }
    assert "response" not in json.loads(attributes["openai.agents.span_data"])


def test_openai_agents_force_flush_does_not_raise_on_ingest_503():
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (503, "nope"),
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_503", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_503", name="agent"))
    processor.force_flush()


def test_openai_agents_trace_end_outside_an_event_loop_delivers_inline():
    calling_thread = threading.get_ident()
    send_threads = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: send_threads.append(threading.get_ident())
        or (201, "{}"),
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_sync", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_sync", name="agent"))

    assert send_threads == [calling_thread]


async def test_openai_agents_trace_end_on_the_event_loop_delivers_off_it():
    loop_thread = threading.get_ident()
    send_threads = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: send_threads.append(threading.get_ident())
        or (201, "{}"),
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_async", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_async", name="agent"))
    processor.force_flush()

    assert len(send_threads) == 1
    assert send_threads[0] != loop_thread


def _lock_checking_processor():
    held = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: held.append(processor._lock._is_owned()) or (201, "{}"),
    )
    processor = openai_agents(lemma)
    return processor, held


def test_openai_agents_trace_end_delivers_after_releasing_the_lock():
    processor, held = _lock_checking_processor()
    processor.on_trace_start(FakeTrace(trace_id="trace_lock", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_lock", name="agent"))

    assert held == [False]


def test_openai_agents_force_flush_delivers_after_releasing_the_lock():
    processor, held = _lock_checking_processor()
    processor.on_trace_start(FakeTrace(trace_id="trace_open_1", name="agent"))
    processor.on_trace_start(FakeTrace(trace_id="trace_open_2", name="agent"))
    processor.force_flush()

    assert held == [False, False]


async def test_openai_agents_force_flush_waits_for_handed_off_deliveries():
    release = threading.Event()
    sent = []

    def transport(*_args):
        release.wait(timeout=5)
        sent.append(True)
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_flush", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_flush", name="agent"))
    threading.Timer(0.05, release.set).start()
    processor.force_flush()

    assert sent == [True]


async def test_openai_agents_aforce_flush_waits_without_blocking_the_loop():
    release = threading.Event()
    sent = []

    def transport(*_args):
        release.wait(timeout=5)
        sent.append(True)
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_aflush", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_aflush", name="agent"))

    flush = asyncio.create_task(processor.aforce_flush())
    # The loop keeps running while the delivery is held in the transport.
    await asyncio.sleep(0.05)
    assert not flush.done()
    assert sent == []
    release.set()
    await asyncio.wait_for(flush, 5)

    assert sent == [True]


async def test_openai_agents_aforce_flush_sends_open_traces_once_off_the_loop():
    loop_thread = threading.get_ident()
    send_threads = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: send_threads.append(threading.get_ident())
        or (201, "{}"),
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_open", name="agent"))
    await processor.aforce_flush()
    processor.on_trace_end(FakeTrace(trace_id="trace_open", name="agent"))
    await processor.aforce_flush()

    assert len(send_threads) == 1
    assert send_threads[0] != loop_thread


async def test_openai_agents_drops_a_trace_past_the_delivery_backlog(
    monkeypatch, caplog
):
    monkeypatch.setattr(off_loop, "OFF_LOOP_MAX_BACKLOG", 0)
    sent = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: sent.append(True) or (201, "{}"),
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_full", name="agent"))
    lemma_trace_id = processor._traces["trace_full"].context.id
    processor.on_trace_end(FakeTrace(trace_id="trace_full", name="agent"))
    processor.force_flush()

    assert sent == []
    warnings = [
        record.getMessage()
        for record in caplog.records
        if record.name.startswith("uselemma_tracing")
    ]
    assert len(warnings) == 1
    assert warnings[0].startswith(
        f"uselemma-tracing: dropped trace {lemma_trace_id} before sending: "
        "delivery backlog full."
    )


_request_id = contextvars.ContextVar("request_id")


async def test_openai_agents_handed_off_delivery_sees_the_callers_context_vars():
    _request_id.set("req-1")
    seen = []

    def before_send(payload):
        seen.append(_request_id.get(None))
        return payload

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: (201, "{}"),
        before_send=before_send,
    )
    processor = openai_agents(lemma)
    processor.on_trace_start(FakeTrace(trace_id="trace_ctx", name="agent"))
    processor.on_trace_end(FakeTrace(trace_id="trace_ctx", name="agent"))
    processor.force_flush()

    assert seen == ["req-1"]


def test_openai_agents_reads_lemma_base_url_when_no_base_url_is_given(monkeypatch):
    monkeypatch.setenv("LEMMA_BASE_URL", "https://dev.api.example.test")
    processor = openai_agents(api_key="key", project_id=PROJECT_ID)
    assert processor.lemma.base_url == "https://dev.api.example.test"
