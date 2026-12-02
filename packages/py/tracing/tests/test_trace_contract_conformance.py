"""Per-integration conformance suite against ``contract/trace-contract.v1.schema.json``.

Validates emitted ``POST /traces/ingest`` JSON payloads for ``manual``,
``openai_agents``, and ``langchain`` directly against the canonical Draft
2020-12 JSON Schema (with format checking enabled) plus semantic invariants
defined in the v1 SDK trace contract.
"""

from __future__ import annotations

import base64
import gzip
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from jsonschema import Draft202012Validator, FormatChecker

from uselemma_tracing import (
    Lemma,
    SCHEMA_VERSION,
    attach_turn,
    langchain,
    openai_agents,
)

PROJECT_ID = "12345678-1234-4234-8234-123456789012"
REPO_ROOT = Path(__file__).resolve().parents[4]
SCHEMA_PATH = REPO_ROOT / "contract" / "trace-contract.v1.schema.json"
FIXTURES_DIR = REPO_ROOT / "contract" / "fixtures"

_FORBIDDEN_ATTR_PREFIXES = (
    "llm.",
    "gen_ai.",
    "ai.",
    "tool.",
    "lemma.tool.",
    "retrieval.",
    "embedding.",
    "reranker.",
)


def _load_validator() -> Draft202012Validator:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema, format_checker=FormatChecker())


VALIDATOR = _load_validator()


def _assert_schema_valid(payload: dict[str, Any]) -> None:
    errors = sorted(VALIDATOR.iter_errors(payload), key=lambda err: list(err.path))
    if errors:
        formatted = "\n".join(
            f"  - {'/'.join(str(p) for p in err.path) or '<root>'}: {err.message}"
            for err in errors
        )
        pytest.fail(f"Payload failed trace-contract.v1.schema.json validation:\n{formatted}")


def _assert_no_preflattened_native_attributes(payload: dict[str, Any]) -> None:
    spans = payload.get("trace", {}).get("spans", [])
    for span in spans:
        attrs = span.get("attributes")
        if not isinstance(attrs, dict):
            continue
        forbidden = [
            key
            for key in attrs
            if any(key.startswith(prefix) for prefix in _FORBIDDEN_ATTR_PREFIXES)
        ]
        assert not forbidden, (
            f"Span {span.get('name')!r} leaked pre-flattened native attributes: {forbidden}"
        )


def _assert_no_raw_data_uris(value: Any, path: str = "$") -> None:
    if isinstance(value, str):
        assert not value.lstrip().lower().startswith("data:"), (
            f"Raw data: URI leaked at {path}: {value[:64]!r}"
        )
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            _assert_no_raw_data_uris(item, f"{path}[{idx}]")
    elif isinstance(value, dict):
        for key, item in value.items():
            _assert_no_raw_data_uris(item, f"{path}.{key}")


def _capture_transport(captured: list[dict[str, Any]]):
    def transport(url: str, headers: dict[str, str], body: bytes) -> tuple[int, str]:
        raw = gzip.decompress(body) if headers.get("Content-Encoding") == "gzip" else body
        captured.append(
            {
                "url": url,
                "headers": headers,
                "raw_bytes": body,
                "payload": json.loads(raw.decode("utf-8")),
            }
        )
        return 201, "{}"

    return transport


# ---------------------------------------------------------------------------
# 1. Golden contract fixtures
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "fixture_path",
    sorted(FIXTURES_DIR.glob("*.json")),
    ids=lambda path: path.name,
)
def test_golden_contract_fixtures_validate_against_v1_schema(fixture_path: Path):
    payload = json.loads(fixture_path.read_text(encoding="utf-8"))
    _assert_schema_valid(payload)
    assert payload["schema_version"] == SCHEMA_VERSION


# ---------------------------------------------------------------------------
# 2. Manual integration conformance
# ---------------------------------------------------------------------------


def test_manual_all_seven_span_kinds_gzip_binary_and_multimodal_conform():
    captured: list[dict[str, Any]] = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="2026.12.2",
        environment="production",
        tags=["conformance", "rag", "conformance", "   "],
        gzip=True,
        transport=_capture_transport(captured),
    )

    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
    data_uri = "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")

    def run(trace):
        trace.record_guardrail(
            name="prompt-injection-check",
            input="How do I configure trace retention?",
            output={"allowed": True},
            guardrail_triggered=False,
        )
        parent = trace.start_span(
            name="retrieve-and-rank",
            input={"query": "trace retention", "raw_blob": bytearray(b"abcd")},
            input_mime_type="application/json",
            output_mime_type="application/json",
        )
        trace.record_embedding(
            name="embed-query",
            parent_id=parent.id,
            model="text-embedding-3-small",
            provider="openai",
            invocation_parameters={"dimensions": 1536},
            input="trace retention",
            usage={"input_tokens": 12},
        )
        trace.record_retrieval(
            name="vector-search",
            parent_id=parent.id,
            input={"query": "trace retention", "top_k": 2},
            retrieval_documents=[
                {
                    "id": "doc-1",
                    "content": "Configure retention in Settings > Retention.",
                    "score": 0.94,
                    "metadata": {"source": "/docs/retention"},
                }
            ],
        )
        trace.record_reranker(
            name="rerank-docs",
            parent_id=parent.id,
            model="rerank-v3.5",
            provider="cohere",
            input="trace retention",
            reranker_input_documents=[
                {"id": "doc-1", "content": "Configure retention.", "score": 0.94}
            ],
            reranker_output_documents=[
                {"id": "doc-1", "content": "Configure retention.", "score": 0.99}
            ],
        )
        parent.end(output={"selected": ["doc-1"]})

        trace.record_generation(
            name="chat gpt-4o",
            model="gpt-4o",
            provider="openai",
            invocation_parameters={"temperature": 0.1, "max_tokens": 512},
            tools=[
                {
                    "type": "function",
                    "function": {
                        "name": "send_reply",
                        "description": "Deliver answer to user",
                        "parameters": {
                            "type": "object",
                            "properties": {"text": {"type": "string"}},
                            "required": ["text"],
                        },
                    },
                }
            ],
            llm_input_messages=[
                {"role": "system", "content": "Answer concisely."},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "Summarize this screenshot and audio."},
                        {"type": "image_url", "image_url": {"url": data_uri}},
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://cdn.example.com/a.png"},
                        },
                        {
                            "type": "file",
                            "mime_type": "application/pdf",
                            "filename": "guide.pdf",
                            "data": base64.b64encode(b"%PDF-1.7").decode("ascii"),
                        },
                        {
                            "type": "input_audio",
                            "input_audio": {
                                "format": "wav",
                                "data": base64.b64encode(b"RIFFWAVE").decode("ascii"),
                            },
                        },
                    ],
                },
            ],
            llm_output_messages=[
                {
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "Checking docs."},
                        {"type": "text", "text": "Set retention in Settings."},
                    ],
                    "tool_calls": [
                        {
                            "id": "call_reply_1",
                            "name": "send_reply",
                            "arguments": {"text": "Set retention in Settings."},
                        }
                    ],
                }
            ],
            # input/output should be omitted when canonical messages are present
            input={"redundant": True},
            output={"redundant": True},
            usage={
                "input_tokens": 185,
                "output_tokens": 22,
                "cache_read_input_tokens": 0,
                "audio_input_tokens": 40,
            },
            finish_reason="tool_use",
            time_to_first_token_ms=145.5,
            prompt_template="Answer {{topic}}",
            prompt_template_variables={"topic": "retention"},
            prompt_template_version="v2",
        )
        trace.record_tool(
            name="send_reply",
            tool_name="send_reply",
            tool_call_id="call_reply_1",
            tool_description="Deliver answer to user",
            tool_parameters={"type": "object", "properties": {"text": {"type": "string"}}},
            input={"text": "Set retention in Settings.", "digest": memoryview(b"01234567")},
            output={"delivered": True, "raw": b"ok"},
            user_facing_message="Set retention in Settings.",
        )
        return "Set retention in Settings."

    result = lemma.trace(
        "docs-rag-agent",
        run,
        input="How do I configure trace retention?",
        thread_id="thread-1",
        user_id="user-42",
    )
    assert result == "Set retention in Settings."
    assert len(captured) == 1
    assert captured[0]["headers"]["Content-Encoding"] == "gzip"
    assert captured[0]["raw_bytes"][:2] == b"\x1f\x8b"

    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)
    _assert_no_raw_data_uris(payload)

    assert payload["schema_version"] == 1
    trace = payload["trace"]
    assert trace["environment"] == "production"
    assert trace["tags"] == ["conformance", "rag"]
    assert trace["release"] == "2026.12.2"

    by_type = {span["type"]: span for span in trace["spans"]}
    assert set(by_type) == {
        "guardrail",
        "span",
        "embedding",
        "retrieval",
        "reranker",
        "generation",
        "tool",
    }

    assert by_type["guardrail"]["guardrail_triggered"] is False
    assert by_type["span"]["input"]["raw_blob"] == "[binary 4 bytes]"
    assert by_type["embedding"]["model"] == "text-embedding-3-small"
    assert by_type["embedding"]["usage"] == {"input_tokens": 12}
    assert by_type["retrieval"]["retrieval_documents"][0]["id"] == "doc-1"
    assert by_type["reranker"]["reranker_output_documents"][0]["score"] == 0.99

    gen = by_type["generation"]
    assert "input" not in gen
    assert "output" not in gen
    assert gen["finish_reason"] == "tool_calls"
    assert gen["time_to_first_token_ms"] == 145.5
    assert gen["usage"] == {
        "input_tokens": 185,
        "output_tokens": 22,
        "cache_read_input_tokens": 0,
        "audio_input_tokens": 40,
    }
    assert gen["tools"] == [
        {
            "name": "send_reply",
            "description": "Deliver answer to user",
            "parameters": {
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
            },
        }
    ]
    user_blocks = gen["llm_input_messages"][1]["content"]
    assert user_blocks[1] == {"type": "image", "mime_type": "image/png", "byte_length": 32}
    assert user_blocks[2] == {"type": "image", "url": "https://cdn.example.com/a.png"}
    assert user_blocks[3] == {
        "type": "file",
        "mime_type": "application/pdf",
        "filename": "guide.pdf",
        "byte_length": 8,
    }
    assert user_blocks[4] == {"type": "audio", "mime_type": "audio/wav", "byte_length": 8}
    assert gen["llm_output_messages"][0]["content"][0] == {
        "type": "reasoning",
        "text": "Checking docs.",
    }
    assert gen["llm_output_messages"][0]["tool_calls"][0] == {
        "id": "call_reply_1",
        "name": "send_reply",
        "arguments": '{"text":"Set retention in Settings."}',
    }

    tool = by_type["tool"]
    assert tool["tool_call_id"] == "call_reply_1"
    assert tool["input"]["digest"] == "[binary 8 bytes]"
    assert tool["output"]["raw"] == "[binary 2 bytes]"
    assert tool["user_facing_message"] == "Set retention in Settings."


def test_manual_error_precedence_truncation_and_deduplication_conform():
    captured: list[dict[str, Any]] = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        max_payload_bytes=2_600,
        deduplicate_span_inputs=True,
        transport=_capture_transport(captured),
    )

    shared_input = {"query": "inspect logs", "shard": "us-east-1"}

    def run(trace):
        parent = trace.start_span(name="analyze", input=shared_input)
        child = trace.start_span(
            name="classify",
            parent_id=parent.id,
            input=dict(shared_input),
        )
        child.end(output={"huge_list": ["item"] * 500})
        parent.end(output="x" * 4_000)

        trace.record_generation(
            name="huge-gen",
            model="gpt-4o",
            provider="openai",
            llm_input_messages=[
                {"role": "user", "content": "A" * 3_500},
                {
                    "role": "assistant",
                    "content": [{"type": "reasoning", "text": "B" * 3_500}],
                    "tool_calls": [
                        {
                            "id": "call_big_1",
                            "name": "search",
                            "arguments": json.dumps({"blob": "C" * 3_500}),
                        }
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": "call_big_1",
                    "name": "search",
                    "content": "D" * 3_500,
                    "is_error": True,
                },
            ],
            llm_output_messages=[{"role": "assistant", "content": "should be omitted on error"}],
            status="ERROR",
            error="rate limit exceeded",
        )
        trace.record_tool(
            name="search",
            tool_name="search",
            tool_call_id="call_big_1",
            input={"query": "logs"},
            output={"should_be_omitted": True},
            status="ERROR",
            error="timeout",
        )
        return "done"

    lemma.trace("log-analyzer", run, input="inspect logs")

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)

    spans = {span["name"]: span for span in payload["trace"]["spans"]}
    # Deduplication sentinel on child input
    assert spans["classify"]["input"] == {
        "__lemma_deduplicated__": True,
        "identical_to": "parent.input",
        "parent_id": spans["analyze"]["id"],
    }
    # Truncation sentinels stay schema-valid while preserving structural keys
    assert spans["analyze"]["output"]["__lemma_truncated__"] is True
    assert spans["analyze"]["output"]["kind"] == "payload_cap"
    assert spans["huge-gen"]["status"] == "ERROR"
    assert spans["huge-gen"]["error"] == "rate limit exceeded"
    assert "output" not in spans["huge-gen"]
    assert "llm_output_messages" not in spans["huge-gen"]
    tool_msg = spans["huge-gen"]["llm_input_messages"][2]
    assert tool_msg["role"] == "tool"
    assert tool_msg["tool_call_id"] == "call_big_1"
    assert tool_msg["name"] == "search"
    assert tool_msg["is_error"] is True
    assert "__lemma_truncated__" in tool_msg["content"]

    assert spans["search"]["tool_call_id"] == "call_big_1"
    assert spans["search"]["status"] == "ERROR"
    assert spans["search"]["error"] == "timeout"
    assert "output" not in spans["search"]


def test_manual_turn_journal_conforms():
    captured: list[dict[str, Any]] = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        environment="staging",
        tags=["turn-journal"],
        transport=_capture_transport(captured),
    )

    turn = lemma.start_turn("remote-agent", input="Check status")
    sandbox = turn.start_span(name="sandbox")
    attached = attach_turn(turn.export(parent_span_id=sandbox.id))
    attached.record_retrieval(
        name="kb-search",
        input="status",
        retrieval_documents=[{"id": "d1", "content": "All green.", "score": 0.9}],
    )
    attached.record_guardrail(
        name="pii-check",
        input="All green.",
        guardrail_triggered=False,
    )
    tool = attached.start_tool(name="notify", tool_call_id="call_turn_1")
    tool.end(output={"sent": True}, user_facing_message="All systems operational.")
    turn.apply(attached.records())
    sandbox.end(output="ok")
    turn.end(output="All systems operational.")

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)
    by_name = {span["name"]: span for span in payload["trace"]["spans"]}
    assert by_name["kb-search"]["type"] == "retrieval"
    assert by_name["pii-check"]["type"] == "guardrail"
    assert by_name["pii-check"]["guardrail_triggered"] is False
    assert by_name["notify"]["tool_call_id"] == "call_turn_1"
    assert by_name["notify"]["user_facing_message"] == "All systems operational."


# ---------------------------------------------------------------------------
# 3. OpenAI Agents integration conformance
# ---------------------------------------------------------------------------


def _oa_span(
    span_id: str,
    trace_id: str,
    data: dict[str, Any],
    *,
    parent_id: str | None = None,
    started_at: str = "2026-12-02T20:00:00.100Z",
    ended_at: str = "2026-12-02T20:00:00.500Z",
    error: Any = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        span_id=span_id,
        trace_id=trace_id,
        parent_id=parent_id,
        started_at=started_at,
        ended_at=ended_at,
        error=error,
        span_data=SimpleNamespace(type=data["type"], export=lambda: dict(data)),
    )


def test_openai_agents_multi_turn_responses_guardrail_and_error_replay_conform():
    captured: list[dict[str, Any]] = []
    processor = openai_agents(
        api_key="key",
        project_id=PROJECT_ID,
        environment="production",
        tags=["openai-agents"],
        transport=_capture_transport(captured),
    )

    trace_id = "trace_oa_conformance_1"
    trace_obj = SimpleNamespace(
        trace_id=trace_id,
        name="support-agent",
        group_id="thread-oa-1",
        metadata={"user_id": "user-oa-1"},
    )
    processor.on_trace_start(trace_obj)

    agent_span = _oa_span(
        "span_agent",
        trace_id,
        {"type": "agent", "name": "support-agent"},
        started_at="2026-12-02T20:00:00.010Z",
        ended_at="2026-12-02T20:00:02.000Z",
    )
    processor.on_span_start(agent_span)

    guardrail_ok = _oa_span(
        "span_guard_1",
        trace_id,
        {"type": "guardrail", "name": "input-policy", "triggered": False},
        parent_id="span_agent",
        started_at="2026-12-02T20:00:00.020Z",
        ended_at="2026-12-02T20:00:00.050Z",
    )
    processor.on_span_start(guardrail_ok)
    processor.on_span_end(guardrail_ok)

    # Generation 1: parallel same-named tool calls + reasoning block
    resp1_data = {
        "type": "response",
        "input": [
            {"role": "system", "content": "You are a helpful support agent."},
            {"role": "user", "content": "Check orders 100 and 999."},
        ],
        "response": {
            "model": "gpt-4.1",
            "status": "completed",
            "temperature": 0.2,
            "max_output_tokens": 512,
            "tools": [
                {
                    "type": "function",
                    "name": "lookup_order",
                    "description": "Fetch an order by id.",
                    "parameters": {
                        "type": "object",
                        "properties": {"order_id": {"type": "string"}},
                        "required": ["order_id"],
                    },
                }
            ],
            "output": [
                {
                    "type": "reasoning",
                    "summary": [{"type": "summary_text", "text": "Look up both orders in parallel."}],
                },
                {
                    "type": "function_call",
                    "call_id": "call_order_100",
                    "name": "lookup_order",
                    "arguments": '{"order_id":"100"}',
                },
                {
                    "type": "function_call",
                    "call_id": "call_order_999",
                    "name": "lookup_order",
                    "arguments": '{"order_id":"999"}',
                },
            ],
            "usage": {
                "input_tokens": 220,
                "output_tokens": 45,
                "input_tokens_details": {"cached_tokens": 0},
                "output_tokens_details": {"reasoning_tokens": 12},
            },
        },
    }
    resp1 = _oa_span(
        "span_resp_1",
        trace_id,
        resp1_data,
        parent_id="span_agent",
        started_at="2026-12-02T20:00:00.060Z",
        ended_at="2026-12-02T20:00:00.600Z",
    )
    processor.on_span_start(resp1)
    processor.on_span_end(resp1)

    # Parallel same-named function spans completing out of order (999 fails, 100 succeeds)
    fn_100_data: dict[str, Any] = {"type": "function", "name": "lookup_order"}
    fn_999_data: dict[str, Any] = {"type": "function", "name": "lookup_order"}
    fn_100 = _oa_span(
        "span_fn_100",
        trace_id,
        fn_100_data,
        parent_id="span_agent",
        started_at="2026-12-02T20:00:00.610Z",
        ended_at="2026-12-02T20:00:00.850Z",
    )
    fn_999 = _oa_span(
        "span_fn_999",
        trace_id,
        fn_999_data,
        parent_id="span_agent",
        started_at="2026-12-02T20:00:00.610Z",
        ended_at="2026-12-02T20:00:00.700Z",
        error={"message": "order 999 not found"},
    )
    processor.on_span_start(fn_100)
    processor.on_span_start(fn_999)

    fn_999_data["input"] = '{"order_id":"999"}'
    fn_999.span_data.export = lambda: dict(fn_999_data)
    processor.on_span_end(fn_999)

    fn_100_data["input"] = '{"order_id":"100"}'
    fn_100_data["output"] = '{"status":"shipped"}'
    fn_100.span_data.export = lambda: dict(fn_100_data)
    processor.on_span_end(fn_100)

    # Generation 2: replays Responses function_call_output (no name or error flag!)
    resp2_data = {
        "type": "response",
        "input": [
            {"role": "system", "content": "You are a helpful support agent."},
            {"role": "user", "content": "Check orders 100 and 999."},
            {
                "type": "function_call",
                "call_id": "call_order_100",
                "name": "lookup_order",
                "arguments": '{"order_id":"100"}',
            },
            {
                "type": "function_call",
                "call_id": "call_order_999",
                "name": "lookup_order",
                "arguments": '{"order_id":"999"}',
            },
            {
                "type": "function_call_output",
                "call_id": "call_order_100",
                "output": '{"status":"shipped"}',
            },
            {
                "type": "function_call_output",
                "call_id": "call_order_999",
                "output": "order 999 not found",
            },
        ],
        "response": {
            "model": "gpt-4.1",
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [
                        {
                            "type": "output_text",
                            "text": "Order 100 has shipped, and order 999 was not found.",
                        }
                    ],
                }
            ],
            "usage": {"input_tokens": 310, "output_tokens": 18},
        },
    }
    resp2 = _oa_span(
        "span_resp_2",
        trace_id,
        resp2_data,
        parent_id="span_agent",
        started_at="2026-12-02T20:00:00.900Z",
        ended_at="2026-12-02T20:00:01.900Z",
    )
    processor.on_span_start(resp2)
    processor.on_span_end(resp2)
    processor.on_span_end(agent_span)
    processor.on_trace_end(trace_obj)

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)
    _assert_no_raw_data_uris(payload)

    spans = {span["id"]: span for span in payload["trace"]["spans"]}
    assert spans["span_guard_1"]["type"] == "guardrail"
    assert spans["span_guard_1"]["guardrail_triggered"] is False

    # Parallel same-named tool_call_id matching preserved
    assert spans["span_fn_100"]["tool_call_id"] == "call_order_100"
    assert spans["span_fn_100"].get("status") != "ERROR"
    assert spans["span_fn_999"]["tool_call_id"] == "call_order_999"
    assert spans["span_fn_999"]["status"] == "ERROR"
    assert "output" not in spans["span_fn_999"]

    gen1 = spans["span_resp_1"]
    assert gen1["type"] == "generation"
    assert gen1["finish_reason"] == "tool_calls"
    assert gen1["tools"][0]["name"] == "lookup_order"
    assert gen1["invocation_parameters"] == {"temperature": 0.2, "max_output_tokens": 512}
    assert gen1["llm_output_messages"] == [
        {
            "role": "assistant",
            "content": [{"type": "reasoning", "text": "Look up both orders in parallel."}],
            "tool_calls": [
                {
                    "id": "call_order_100",
                    "name": "lookup_order",
                    "arguments": '{"order_id":"100"}',
                },
                {
                    "id": "call_order_999",
                    "name": "lookup_order",
                    "arguments": '{"order_id":"999"}',
                },
            ],
        }
    ]

    gen2 = spans["span_resp_2"]
    assert gen2["finish_reason"] == "stop"
    tool_messages = [m for m in gen2["llm_input_messages"] if m["role"] == "tool"]
    assert tool_messages == [
        {
            "role": "tool",
            "tool_call_id": "call_order_100",
            "name": "lookup_order",
            "content": '{"status":"shipped"}',
            "is_error": False,
        },
        {
            "role": "tool",
            "tool_call_id": "call_order_999",
            "name": "lookup_order",
            "content": "order 999 not found",
            "is_error": True,
        },
    ]


# ---------------------------------------------------------------------------
# 4. LangChain integration conformance
# ---------------------------------------------------------------------------


def test_langchain_multi_turn_retriever_tool_calls_ttft_and_errors_conform():
    captured: list[dict[str, Any]] = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        environment="production",
        tags=["langchain"],
        transport=_capture_transport(captured),
    )

    handler.on_chain_start(
        {"name": "AgentExecutor"},
        {"input": "Weather in Paris and order #999?"},
        run_id="chain-1",
        metadata={"thread_id": "thread-lc-1", "user_id": "user-lc-1"},
    )

    # Retriever span -> type: "retrieval" with retrieval_documents
    handler.on_retriever_start(
        {"name": "VectorStoreRetriever"},
        "Paris weather policy",
        run_id="ret-1",
        parent_run_id="chain-1",
    )
    handler.on_retriever_end(
        [
            SimpleNamespace(
                id="doc-lc-1",
                page_content="Always report Celsius.",
                metadata={"source": "policy.md", "score": 0.91},
            )
        ],
        run_id="ret-1",
    )

    # Generation 1: tools + TTFT + tool_calls (arguments serialized to JSON string)
    handler.on_chat_model_start(
        {"name": "ChatOpenAI", "id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
        [
            [
                SimpleNamespace(type="system", content="Be concise."),
                SimpleNamespace(type="human", content="Weather in Paris and order #999?"),
            ]
        ],
        run_id="llm-1",
        parent_run_id="chain-1",
        invocation_params={
            "model": "gpt-4o",
            "temperature": 0.0,
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "get_weather",
                        "description": "Get city weather",
                        "parameters": {
                            "type": "object",
                            "properties": {"city": {"type": "string"}},
                        },
                    },
                },
                {
                    "type": "function",
                    "function": {
                        "name": "lookup_order",
                        "description": "Fetch order",
                        "parameters": {
                            "type": "object",
                            "properties": {"order_id": {"type": "string"}},
                        },
                    },
                },
            ],
        },
    )
    handler.on_llm_new_token("", run_id="llm-1")
    ai_turn_1 = SimpleNamespace(
        type="ai",
        content="",
        tool_calls=[
            {"id": "call_lc_weather", "name": "get_weather", "args": {"city": "Paris"}},
            {"id": "call_lc_order", "name": "lookup_order", "args": {"order_id": "999"}},
            {"id": "call_lc_soft", "name": "lookup_order", "args": {"order_id": "888"}},
        ],
        usage_metadata={"input_tokens": 120, "output_tokens": 30},
        response_metadata={"model_name": "gpt-4o", "finish_reason": "tool_calls"},
    )
    handler.on_llm_end(
        SimpleNamespace(
            generations=[[SimpleNamespace(text="", message=ai_turn_1, generation_info={"finish_reason": "tool_calls"})]],
            llm_output={"model_name": "gpt-4o"},
        ),
        run_id="llm-1",
    )

    # Tool 1: succeeds
    handler.on_tool_start(
        {"name": "get_weather"},
        '{"city":"Paris"}',
        run_id="tool-1",
        parent_run_id="chain-1",
        tool_call_id="call_lc_weather",
    )
    handler.on_tool_end({"temp_c": 18}, run_id="tool-1")

    # Tool 2: hard error via on_tool_error
    handler.on_tool_start(
        {"name": "lookup_order"},
        '{"order_id":"999"}',
        run_id="tool-2",
        parent_run_id="chain-1",
        tool_call_id="call_lc_order",
    )
    handler.on_tool_error(RuntimeError("order 999 missing"), run_id="tool-2")

    # Tool 3: soft error via ToolMessage(status="error")
    handler.on_tool_start(
        {"name": "lookup_order"},
        '{"order_id":"888"}',
        run_id="tool-3",
        parent_run_id="chain-1",
        tool_call_id="call_lc_soft",
    )
    handler.on_tool_end(
        SimpleNamespace(
            type="tool",
            status="error",
            tool_call_id="call_lc_soft",
            content="permission denied",
        ),
        run_id="tool-3",
    )

    # Generation 2: replays ToolMessages (omitting name on one, carrying status="error" on another)
    handler.on_chat_model_start(
        {"name": "ChatOpenAI", "id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
        [
            [
                SimpleNamespace(type="system", content="Be concise."),
                SimpleNamespace(type="human", content="Weather in Paris and order #999?"),
                ai_turn_1,
                SimpleNamespace(
                    type="tool",
                    tool_call_id="call_lc_weather",
                    name=None,
                    content='{"temp_c": 18}',
                    status="success",
                ),
                SimpleNamespace(
                    type="tool",
                    tool_call_id="call_lc_order",
                    name="lookup_order",
                    content="order 999 missing",
                ),
                SimpleNamespace(
                    type="tool",
                    tool_call_id="call_lc_soft",
                    name=None,
                    content="permission denied",
                    status="error",
                ),
            ]
        ],
        run_id="llm-2",
        parent_run_id="chain-1",
        invocation_params={"model": "gpt-4o"},
    )
    ai_turn_2 = SimpleNamespace(
        type="ai",
        content="It is 18°C in Paris; orders 999 and 888 failed.",
        usage_metadata={"input_tokens": 210, "output_tokens": 16},
        response_metadata={"model_name": "gpt-4o", "finish_reason": "stop"},
    )
    handler.on_llm_end(
        SimpleNamespace(
            generations=[[SimpleNamespace(text=ai_turn_2.content, message=ai_turn_2)]],
            llm_output={"model_name": "gpt-4o"},
        ),
        run_id="llm-2",
    )

    handler.on_chain_end(
        {"output": "It is 18°C in Paris; orders 999 and 888 failed."},
        run_id="chain-1",
    )
    handler.flush()

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)
    _assert_no_raw_data_uris(payload)

    spans = payload["trace"]["spans"]
    retrievals = [s for s in spans if s["type"] == "retrieval"]
    assert len(retrievals) == 1
    assert retrievals[0]["retrieval_documents"] == [
        {
            "id": "doc-lc-1",
            "content": "Always report Celsius.",
            "score": 0.91,
            "metadata": {"source": "policy.md", "score": 0.91},
        }
    ]

    gens = [s for s in spans if s["type"] == "generation"]
    assert len(gens) == 2
    assert gens[0]["finish_reason"] == "tool_calls"
    assert gens[0]["time_to_first_token_ms"] >= 0
    assert [t["name"] for t in gens[0]["tools"]] == ["get_weather", "lookup_order"]
    assert gens[0]["llm_output_messages"][0]["tool_calls"][0] == {
        "id": "call_lc_weather",
        "name": "get_weather",
        "arguments": '{"city":"Paris"}',
    }
    assert "input" not in gens[0]
    assert "output" not in gens[0]

    tool_msgs = [m for m in gens[1]["llm_input_messages"] if m["role"] == "tool"]
    assert tool_msgs == [
        {
            "role": "tool",
            "tool_call_id": "call_lc_weather",
            "name": "get_weather",
            "content": '{"temp_c": 18}',
            "is_error": False,
        },
        {
            "role": "tool",
            "tool_call_id": "call_lc_order",
            "name": "lookup_order",
            "content": "order 999 missing",
            "is_error": True,
        },
        {
            "role": "tool",
            "tool_call_id": "call_lc_soft",
            "name": "lookup_order",
            "content": "permission denied",
            "is_error": True,
        },
    ]

    tool_spans = {s["tool_call_id"]: s for s in spans if s["type"] == "tool"}
    assert set(tool_spans) == {"call_lc_weather", "call_lc_order", "call_lc_soft"}
    assert tool_spans["call_lc_order"]["status"] == "ERROR"
    assert "output" not in tool_spans["call_lc_order"]
    assert tool_spans["call_lc_soft"]["status"] == "ERROR"
    assert "output" not in tool_spans["call_lc_soft"]


def test_manual_env_fallback_usage_omit_vs_zero_and_bedrock_gemini_reasoning_conform(
    monkeypatch,
):
    monkeypatch.setenv("LEMMA_ENVIRONMENT", "staging")
    captured: list[dict[str, Any]] = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(captured),
    )

    def run(trace):
        trace.record_generation(
            name="bedrock-reasoning",
            model="anthropic.claude-3-7-sonnet",
            provider="bedrock",
            llm_input_messages=[{"role": "user", "content": "Explain why."}],
            llm_output_messages=[
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "reasoning_content",
                            "reasoning_content": {"reasoningText": {"text": "Step 1."}},
                        },
                        {"thought": True, "text": "Step 2."},
                        {"type": "text", "text": "Because."},
                    ],
                }
            ],
            # Explicit 0 preserved; unknown keys omitted; empty usage omitted on next span
            usage={"input_tokens": 0, "output_tokens": 5},
            finish_reason="end_turn",
        )
        trace.record_generation(
            name="no-usage",
            model="gpt-4o-mini",
            provider="openai",
            llm_input_messages=[{"role": "user", "content": "Hi"}],
            llm_output_messages=[{"role": "assistant", "content": "Hello"}],
            usage={},
        )
        return "Because."

    lemma.trace("reasoning-agent", run, input="Explain why.")

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)

    assert payload["trace"]["environment"] == "staging"
    gen_bedrock, gen_empty = payload["trace"]["spans"]
    assert gen_bedrock["finish_reason"] == "stop"
    assert gen_bedrock["usage"] == {"input_tokens": 0, "output_tokens": 5}
    assert gen_bedrock["llm_output_messages"][0]["content"] == [
        {"type": "reasoning", "text": "Step 1."},
        {"type": "reasoning", "text": "Step 2."},
        {"type": "text", "text": "Because."},
    ]
    assert "usage" not in gen_empty


def test_openai_agents_tripped_guardrail_and_soft_tool_error_conform():
    captured: list[dict[str, Any]] = []
    processor = openai_agents(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(captured),
    )

    trace_id = "trace_oa_soft_guardrail"
    trace_obj = SimpleNamespace(trace_id=trace_id, name="guardrail-agent", group_id=None, metadata=None)
    processor.on_trace_start(trace_obj)

    tripped = _oa_span(
        "span_guard_trip",
        trace_id,
        {"type": "guardrail", "name": "pii-guardrail", "triggered": True},
    )
    processor.on_span_start(tripped)
    processor.on_span_end(tripped)

    resp = _oa_span(
        "span_resp_soft",
        trace_id,
        {
            "type": "response",
            "input": [
                {"role": "user", "content": "Run billing tool"},
                {
                    "type": "function_call",
                    "call_id": "call_mcp_1",
                    "name": "charge_card",
                    "arguments": '{"amount":10}',
                },
                {
                    "type": "function_call_output",
                    "call_id": "call_mcp_1",
                    "output": '{"isError":true,"content":[{"type":"text","text":"card declined"}]}',
                },
            ],
            "response": {
                "model": "gpt-4.1",
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Card was declined."}],
                    }
                ],
            },
        },
    )
    processor.on_span_start(resp)
    processor.on_span_end(resp)
    processor.on_trace_end(trace_obj)

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)

    spans = {span["id"]: span for span in payload["trace"]["spans"]}
    assert spans["span_guard_trip"]["type"] == "guardrail"
    assert spans["span_guard_trip"]["guardrail_triggered"] is True
    tool_msgs = [m for m in spans["span_resp_soft"]["llm_input_messages"] if m["role"] == "tool"]
    assert tool_msgs == [
        {
            "role": "tool",
            "tool_call_id": "call_mcp_1",
            "name": "charge_card",
            "content": '{"isError":true,"content":[{"type":"text","text":"card declined"}]}',
            "is_error": True,
        }
    ]


def test_langchain_real_core_messages_and_documents_conform():
    langchain_core_messages = pytest.importorskip("langchain_core.messages")
    langchain_core_documents = pytest.importorskip("langchain_core.documents")
    langchain_core_outputs = pytest.importorskip("langchain_core.outputs")

    captured: list[dict[str, Any]] = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(captured),
    )

    handler.on_chain_start({"name": "Agent"}, {"input": "Find docs"}, run_id="c1")
    handler.on_retriever_start({"name": "KBRetriever"}, "Find docs", run_id="r1", parent_run_id="c1")
    handler.on_retriever_end(
        [
            langchain_core_documents.Document(
                id="kb-1",
                page_content="Trace contract v1.",
                metadata={"source": "contract.md", "relevance_score": 0.97},
            )
        ],
        run_id="r1",
    )

    ai_msg = langchain_core_messages.AIMessage(
        content="",
        tool_calls=[{"id": "call_real_1", "name": "fetch_page", "args": {"slug": "v1"}}],
        response_metadata={"model_name": "gpt-4o", "finish_reason": "tool_calls"},
        usage_metadata={"input_tokens": 50, "output_tokens": 12, "total_tokens": 62},
    )
    handler.on_chat_model_start(
        {"name": "ChatOpenAI"},
        [
            [
                langchain_core_messages.SystemMessage(content="Be helpful."),
                langchain_core_messages.HumanMessage(content="Find docs"),
            ]
        ],
        run_id="g1",
        parent_run_id="c1",
        invocation_params={"model": "gpt-4o"},
    )
    handler.on_llm_end(
        langchain_core_outputs.LLMResult(
            generations=[[langchain_core_outputs.ChatGeneration(message=ai_msg)]]
        ),
        run_id="g1",
    )

    tool_msg = langchain_core_messages.ToolMessage(
        content="404 not found",
        tool_call_id="call_real_1",
        name="fetch_page",
        status="error",
    )
    handler.on_tool_start(
        {"name": "fetch_page"},
        '{"slug":"v1"}',
        run_id="t1",
        parent_run_id="c1",
        tool_call_id="call_real_1",
    )
    handler.on_tool_end(tool_msg, run_id="t1")

    handler.on_chat_model_start(
        {"name": "ChatOpenAI"},
        [
            [
                langchain_core_messages.SystemMessage(content="Be helpful."),
                langchain_core_messages.HumanMessage(content="Find docs"),
                ai_msg,
                tool_msg,
            ]
        ],
        run_id="g2",
        parent_run_id="c1",
        invocation_params={"model": "gpt-4o"},
    )
    final_msg = langchain_core_messages.AIMessage(
        content="Page was not found.",
        response_metadata={"model_name": "gpt-4o", "finish_reason": "stop"},
    )
    handler.on_llm_end(
        langchain_core_outputs.LLMResult(
            generations=[[langchain_core_outputs.ChatGeneration(message=final_msg)]]
        ),
        run_id="g2",
    )
    handler.on_chain_end({"output": "Page was not found."}, run_id="c1")
    handler.flush()

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)

    spans = payload["trace"]["spans"]
    retrieval = next(s for s in spans if s["type"] == "retrieval")
    assert retrieval["retrieval_documents"][0]["score"] == 0.97
    tool_span = next(s for s in spans if s["type"] == "tool")
    assert tool_span["tool_call_id"] == "call_real_1"
    assert tool_span["status"] == "ERROR"
    assert "output" not in tool_span
    gen2 = [s for s in spans if s["type"] == "generation"][1]
    replayed_tool = next(m for m in gen2["llm_input_messages"] if m["role"] == "tool")
    assert replayed_tool == {
        "role": "tool",
        "tool_call_id": "call_real_1",
        "name": "fetch_page",
        "content": "404 not found",
        "is_error": True,
    }


def test_review_edge_cases_conform_to_v1_schema():
    """Regression suite for edge cases: naive datetimes, malformed image URIs,
    blank TraceContext.id, non-dict usage objects, oversized tools cap,
    Responses built-in/failed items, generation span_data URI stripping, and
    real LangChain Generation (non-chat LLM) outputs."""
    from datetime import datetime
    from uselemma_tracing import TraceContext

    captured: list[dict[str, Any]] = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        max_payload_bytes=3_000,
        transport=_capture_transport(captured),
    )

    # Naive datetime + blank TraceContext.id + non-dict usage + invalid image URI + giant tool schema
    ctx = TraceContext(name="edge-agent", id="   ", input="hi")
    ctx.record_generation(
        name="naive-time-gen",
        model="gpt-4o",
        provider="   ",
        llm_provider="openai",
        started_at=datetime(2026, 12, 2, 12, 0, 0),
        ended_at=datetime(2026, 12, 2, 12, 0, 1),
        usage=SimpleNamespace(
            input_tokens=10,
            output_tokens=4,
            input_tokens_details=SimpleNamespace(cached_tokens=2),
        ),
        llm_input_messages=[
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "check image"},
                    {"type": "image_url", "image_url": {"url": "https://example.com/a[1].png"}},
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": "data:image/png;charset=utf-8;base64,iVBORw0KGgo="
                        },
                    },
                ],
            }
        ],
        tools=[
            {
                "name": "giant_tool",
                "description": "D" * 4_000,
                "parameters": {"type": "object", "properties": {"x": {"description": "P" * 4_000}}},
            }
        ],
    )
    lemma.ingest(
        ctx,
        started_at=datetime(2026, 12, 2, 12, 0, 0),
        ended_at=datetime(2026, 12, 2, 12, 0, 2),
    )
    _assert_schema_valid(captured[0]["payload"])
    _assert_no_raw_data_uris(captured[0]["payload"])
    gen = captured[0]["payload"]["trace"]["spans"][0]
    assert gen["provider"] == "openai"
    assert gen["usage"] == {"input_tokens": 10, "output_tokens": 4, "cache_read_input_tokens": 2}
    # Invalid RFC 3986 URI dropped; parameterized data URI parsed to metadata-only
    blocks = gen["llm_input_messages"][0]["content"]
    assert "url" not in blocks[1]
    assert blocks[2]["mime_type"] == "image/png"
    assert blocks[2]["byte_length"] == 8

    # OpenAI Agents: built-in tool items, failed response, and data URI stripping on generation span
    oa_captured: list[dict[str, Any]] = []
    proc = openai_agents(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(oa_captured),
    )
    tid = "trace_oa_edges"
    tobj = SimpleNamespace(trace_id=tid, name="edge-oa", group_id=None, metadata=None)
    proc.on_trace_start(tobj)
    gen_span = _oa_span(
        "s_gen_uri",
        tid,
        {
            "type": "generation",
            "model": "gpt-4o",
            "input": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/png;base64,AAAA"},
                        }
                    ],
                }
            ],
            "output": [{"role": "assistant", "content": "seen"}],
        },
    )
    proc.on_span_start(gen_span)
    proc.on_span_end(gen_span)

    builtin_resp = _oa_span(
        "s_resp_builtin",
        tid,
        {
            "type": "response",
            "input": [{"role": "user", "content": "search news"}],
            "response": {
                "model": "gpt-4.1",
                "status": "completed",
                "output": [
                    {"type": "web_search_call", "id": "ws_1", "action": {"query": "news"}},
                    {"type": "item_reference", "id": "ref_1"},
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Here is the news."}],
                    },
                ],
            },
        },
    )
    proc.on_span_start(builtin_resp)
    proc.on_span_end(builtin_resp)

    failed_resp = _oa_span(
        "s_resp_failed",
        tid,
        {
            "type": "response",
            "input": [{"role": "user", "content": "fail me"}],
            "response": {
                "model": "gpt-4.1",
                "status": "failed",
                "error": {"code": "server_error", "message": "upstream overloaded"},
                "output": [{"type": "message", "role": "assistant", "content": "partial"}],
            },
        },
    )
    proc.on_span_start(failed_resp)
    proc.on_span_end(failed_resp)
    proc.on_trace_end(tobj)

    _assert_schema_valid(oa_captured[0]["payload"])
    _assert_no_raw_data_uris(oa_captured[0]["payload"])
    oa_spans = {s["id"]: s for s in oa_captured[0]["payload"]["trace"]["spans"]}
    assert oa_spans["s_resp_builtin"]["llm_output_messages"] == [
        {
            "role": "assistant",
            "content": "Here is the news.",
            "tool_calls": [
                {"id": "ws_1", "name": "web_search_call", "arguments": '{"query":"news"}'}
            ],
        }
    ]
    assert oa_spans["s_resp_failed"]["status"] == "ERROR"
    assert "upstream overloaded" in oa_spans["s_resp_failed"]["error"]
    assert "llm_output_messages" not in oa_spans["s_resp_failed"]
    assert "output" not in oa_spans["s_resp_failed"]

    # LangChain: real non-chat Generation(text="Hello world") must not become role="user"
    lc_outputs = pytest.importorskip("langchain_core.outputs")
    lc_captured: list[dict[str, Any]] = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(lc_captured),
    )
    handler.on_llm_start(
        {"name": "OpenAI", "kwargs": {"ls_provider": "google_genai"}},
        ["Say hi"],
        run_id="plain-llm-1",
    )
    handler.on_llm_end(
        lc_outputs.LLMResult(generations=[[lc_outputs.Generation(text="Hello world")]]),
        run_id="plain-llm-1",
    )
    handler.flush()

    _assert_schema_valid(lc_captured[0]["payload"])
    plain_span = lc_captured[0]["payload"]["trace"]["spans"][0]
    assert plain_span["provider"] == "google"
    assert plain_span["llm_output_messages"] == [
        {"role": "assistant", "content": "Hello world"}
    ]
    assert lc_captured[0]["payload"]["trace"]["output"] == "Hello world"

    # Turn journal: inline token kwargs folded into usage
    turn_captured: list[dict[str, Any]] = []
    turn_lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(turn_captured),
    )
    turn = turn_lemma.start_turn("inline-usage-turn", input="hi")
    attached = attach_turn(turn.export())
    attached.record_generation(
        name="remote-gen",
        model="gpt-4o",
        input_tokens=15,
        output_tokens=7,
    )
    turn.apply(attached.records())
    turn.end(output="ok")
    _assert_schema_valid(turn_captured[0]["payload"])
    assert turn_captured[0]["payload"]["trace"]["spans"][0]["usage"] == {
        "input_tokens": 15,
        "output_tokens": 7,
    }


