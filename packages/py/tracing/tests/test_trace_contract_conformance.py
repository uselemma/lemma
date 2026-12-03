"""Per-integration conformance suite against ``contract/trace-contract.v1.schema.json``.

Validates emitted ``POST /traces/ingest`` JSON payloads for ``manual``,
``openai_agents``, and ``langchain`` directly against the canonical Draft
2020-12 JSON Schema (with format checking enabled) plus semantic invariants
defined in the v1 SDK trace contract.
"""

from __future__ import annotations

import base64
import copy
from datetime import datetime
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


def _load_validators() -> tuple[
    Draft202012Validator,
    Draft202012Validator,
    Draft202012Validator,
]:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    defs = schema.get("$defs", {})
    root = Draft202012Validator(schema, format_checker=FormatChecker())
    truncation = Draft202012Validator(
        {"$defs": defs, "$ref": "#/$defs/TruncationSentinel"},
        format_checker=FormatChecker(),
    )
    deduplication = Draft202012Validator(
        {"$defs": defs, "$ref": "#/$defs/DeduplicationSentinel"},
        format_checker=FormatChecker(),
    )
    return root, truncation, deduplication


VALIDATOR, TRUNCATION_SENTINEL_VALIDATOR, DEDUPLICATION_SENTINEL_VALIDATOR = (
    _load_validators()
)


def _walk_sentinels(value: Any, path: str, errors: list[str]) -> None:
    """Validate every TruncationSentinel / DeduplicationSentinel sub-object
    against its canonical ``$defs`` sub-schema, matching ``scripts/trace-contract.mjs``."""
    if isinstance(value, list):
        for idx, item in enumerate(value):
            _walk_sentinels(item, f"{path}[{idx}]", errors)
        return
    if not isinstance(value, dict):
        return

    if "__lemma_truncated__" in value:
        for err in sorted(
            TRUNCATION_SENTINEL_VALIDATOR.iter_errors(value),
            key=lambda item: list(item.path),
        ):
            sub_path = "/" + "/".join(str(p) for p in err.path) if err.path else ""
            errors.append(
                f"{path}{sub_path}: invalid TruncationSentinel: {err.message}"
            )
    if "__lemma_deduplicated__" in value:
        for err in sorted(
            DEDUPLICATION_SENTINEL_VALIDATOR.iter_errors(value),
            key=lambda item: list(item.path),
        ):
            sub_path = "/" + "/".join(str(p) for p in err.path) if err.path else ""
            errors.append(
                f"{path}{sub_path}: invalid DeduplicationSentinel: {err.message}"
            )

    for key, child in value.items():
        _walk_sentinels(child, f"{path}.{key}", errors)


def check_cross_field_invariants(payload: dict[str, Any]) -> list[str]:
    """Port of ``checkCrossFieldInvariants`` from ``scripts/trace-contract.mjs``."""
    errors: list[str] = []
    trace = payload.get("trace")
    if not isinstance(trace, dict):
        return errors

    # 1. Error precedence: output MUST be omitted on error traces.
    trace_is_error = trace.get("status") == "ERROR" or (
        isinstance(trace.get("error"), str) and len(trace["error"]) > 0
    )
    if trace_is_error and "output" in trace:
        errors.append(
            "$.trace.output: must be omitted when trace.status is ERROR or trace.error is set"
        )

    spans = trace.get("spans")
    if not isinstance(spans, list):
        return errors

    # 2. Span ID uniqueness and parent_id referential integrity.
    seen_ids: set[str] = set()
    for idx, span in enumerate(spans):
        if not isinstance(span, dict):
            continue
        span_id = span.get("id")
        if isinstance(span_id, str):
            if span_id in seen_ids:
                errors.append(
                    f"$.trace.spans[{idx}].id: duplicate span id {span_id!r}"
                )
            seen_ids.add(span_id)

    for idx, span in enumerate(spans):
        if not isinstance(span, dict):
            continue
        parent_id = span.get("parent_id")
        if isinstance(parent_id, str):
            if parent_id == span.get("id"):
                errors.append(
                    f"$.trace.spans[{idx}].parent_id: span cannot reference itself ({parent_id!r})"
                )
            elif parent_id not in seen_ids:
                errors.append(
                    f"$.trace.spans[{idx}].parent_id: references unknown span id {parent_id!r}"
                )

        # 3. Error precedence: output MUST be omitted on error spans.
        span_is_error = span.get("status") == "ERROR" or (
            isinstance(span.get("error"), str) and len(span["error"]) > 0
        )
        if span_is_error and "output" in span:
            errors.append(
                f"$.trace.spans[{idx}].output: must be omitted when span.status is ERROR or span.error is set"
            )

        # 4. finish_reason == "error" implies status == "ERROR" and non-empty error.
        if span.get("type") == "generation" and span.get("finish_reason") == "error":
            if span.get("status") != "ERROR":
                errors.append(
                    f"$.trace.spans[{idx}].status: must be ERROR when finish_reason is 'error'"
                )
            if not (isinstance(span.get("error"), str) and len(span["error"]) > 0):
                errors.append(
                    f"$.trace.spans[{idx}].error: must be non-empty when finish_reason is 'error'"
                )

    return errors


def validate_contract(payload: dict[str, Any]) -> list[str]:
    """Run Draft 2020-12 schema, sentinel sub-schemas, and cross-field invariants."""
    errors: list[str] = []
    for err in sorted(VALIDATOR.iter_errors(payload), key=lambda item: list(item.path)):
        path = "/".join(str(p) for p in err.path) or "<root>"
        errors.append(f"{path}: {err.message}")
    _walk_sentinels(payload, "$", errors)
    errors.extend(check_cross_field_invariants(payload))
    return errors


def _assert_schema_valid(payload: dict[str, Any], *, check_behavior: bool = True) -> None:
    errors = validate_contract(payload)
    if errors:
        formatted = "\n".join(f"  - {err}" for err in errors)
        pytest.fail(
            f"Payload failed trace-contract.v1 validation:\n{formatted}"
        )
    if check_behavior:
        _assert_behavioral_invariants(payload)


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _assert_behavioral_invariants(payload: dict[str, Any]) -> None:
    """Verify ordering, temporal containment, TTFT bounds, and causal tool-call IDs."""
    trace = payload.get("trace")
    assert isinstance(trace, dict)
    spans = trace.get("spans") or []
    assert isinstance(spans, list)

    trace_start = _parse_iso(trace.get("started_at"))
    trace_end = _parse_iso(trace.get("ended_at"))
    if trace_start is not None and trace_end is not None:
        assert trace_start <= trace_end, (
            f"Trace ended_at {trace_end} precedes started_at {trace_start}"
        )

    index_by_id: dict[str, int] = {}
    by_id: dict[str, dict[str, Any]] = {}
    for idx, span in enumerate(spans):
        span_id = span.get("id")
        if isinstance(span_id, str):
            index_by_id[span_id] = idx
            by_id[span_id] = span

    # 1. Parent-before-child ordering + 2. Temporal containment + 3. TTFT <= duration_ms
    for idx, span in enumerate(spans):
        span_start = _parse_iso(span.get("started_at"))
        span_end = _parse_iso(span.get("ended_at"))
        if span_start is not None and span_end is not None:
            assert span_start <= span_end, (
                f"Span {span.get('name')!r} ended_at {span_end} precedes started_at {span_start}"
            )
        if trace_start is not None and span_start is not None:
            assert trace_start <= span_start, (
                f"Span {span.get('name')!r} started_at {span_start} precedes trace started_at {trace_start}"
            )
        if trace_end is not None and span_end is not None:
            assert span_end <= trace_end, (
                f"Span {span.get('name')!r} ended_at {span_end} exceeds trace ended_at {trace_end}"
            )

        parent_id = span.get("parent_id")
        if isinstance(parent_id, str):
            assert parent_id in index_by_id, (
                f"Span {span.get('name')!r} references missing parent_id {parent_id!r}"
            )
            assert index_by_id[parent_id] < idx, (
                f"Child span {span.get('name')!r} (index {idx}) appears before parent {parent_id!r} (index {index_by_id[parent_id]})"
            )
            parent = by_id[parent_id]
            parent_start = _parse_iso(parent.get("started_at"))
            parent_end = _parse_iso(parent.get("ended_at"))
            if parent_start is not None and span_start is not None:
                assert parent_start <= span_start, (
                    f"Child span {span.get('name')!r} started_at {span_start} precedes parent started_at {parent_start}"
                )
            if parent_end is not None and span_end is not None:
                assert span_end <= parent_end, (
                    f"Child span {span.get('name')!r} ended_at {span_end} exceeds parent ended_at {parent_end}"
                )

        if span.get("type") == "generation":
            ttft = span.get("time_to_first_token_ms")
            if isinstance(ttft, (int, float)):
                assert ttft >= 0
                duration = span.get("duration_ms")
                if isinstance(duration, (int, float)):
                    assert ttft <= duration, (
                        f"Generation {span.get('name')!r} time_to_first_token_ms ({ttft}) > duration_ms ({duration})"
                    )
                elif span_start is not None and span_end is not None:
                    elapsed_ms = (span_end - span_start).total_seconds() * 1000.0
                    assert ttft <= elapsed_ms + 1.0, (
                        f"Generation {span.get('name')!r} time_to_first_token_ms ({ttft}) > elapsed ({elapsed_ms}ms)"
                    )

    # 4. Causal tool-call ID integrity:
    #    assistant tool_calls[].id <-> tool span tool_call_id <-> replayed role="tool" tool_call_id
    announced_in_output: dict[str, int] = {}
    all_assistant_tool_call_ids: dict[str, int] = {}

    for idx, span in enumerate(spans):
        if span.get("type") != "generation":
            continue
        prior_in_messages: set[str] = set()
        for msg in span.get("llm_input_messages") or []:
            if not isinstance(msg, dict):
                continue
            role = msg.get("role")
            if role == "assistant":
                for call in msg.get("tool_calls") or []:
                    if isinstance(call, dict) and isinstance(call.get("id"), str):
                        prior_in_messages.add(call["id"])
                        all_assistant_tool_call_ids.setdefault(call["id"], idx)
            elif role == "tool":
                tcid = msg.get("tool_call_id")
                assert isinstance(tcid, str) and tcid, (
                    f"Replayed tool message in {span.get('name')!r} missing tool_call_id"
                )
                assert tcid in prior_in_messages or tcid in announced_in_output, (
                    f"Replayed tool message tool_call_id={tcid!r} in {span.get('name')!r} "
                    f"does not match any prior assistant tool_calls[].id"
                )

        for msg in span.get("llm_output_messages") or []:
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            for call in msg.get("tool_calls") or []:
                if isinstance(call, dict) and isinstance(call.get("id"), str):
                    announced_in_output.setdefault(call["id"], idx)
                    all_assistant_tool_call_ids.setdefault(call["id"], idx)

    if all_assistant_tool_call_ids:
        for idx, span in enumerate(spans):
            if span.get("type") != "tool":
                continue
            tcid = span.get("tool_call_id")
            if isinstance(tcid, str) and tcid:
                assert tcid in all_assistant_tool_call_ids, (
                    f"Tool span {span.get('name')!r} tool_call_id={tcid!r} "
                    f"does not match any assistant tool_calls[].id"
                )
                if tcid in announced_in_output:
                    assert announced_in_output[tcid] < idx, (
                        f"Tool span {span.get('name')!r} (index {idx}) precedes "
                        f"generation announcing tool_call_id={tcid!r} (index {announced_in_output[tcid]})"
                    )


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
    _assert_schema_valid(payload, check_behavior=False)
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
            duration_ms=420,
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
    assert "…[truncated " in tool_msg["content"]
    assert not tool_msg["content"].startswith('{"__lemma_truncated__')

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
    handler.on_llm_new_token("Checking", run_id="llm-1")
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


# ---------------------------------------------------------------------------
# 5. Cross-field validator, sentinel sub-schemas, and audit regression tests
# ---------------------------------------------------------------------------


def test_validator_rejects_cross_field_and_sentinel_violations():
    base = json.loads(
        (FIXTURES_DIR / "multi-turn-tool-calls.json").read_text(encoding="utf-8")
    )
    assert validate_contract(base) == []

    # 1. Error trace with output present
    bad_trace_err = copy.deepcopy(base)
    bad_trace_err["trace"]["status"] = "ERROR"
    bad_trace_err["trace"]["error"] = "failed"
    bad_trace_err["trace"]["output"] = "should not exist"
    assert any("$.trace.output" in err for err in validate_contract(bad_trace_err))

    # 2. Duplicate span.id
    dup_id = copy.deepcopy(base)
    dup_id["trace"]["spans"][1]["id"] = dup_id["trace"]["spans"][0]["id"]
    assert any("duplicate span id" in err for err in validate_contract(dup_id))

    # 3. Dangling parent_id
    dangling_parent = copy.deepcopy(base)
    dangling_parent["trace"]["spans"][0]["parent_id"] = "span_does_not_exist"
    assert any("unknown span id" in err for err in validate_contract(dangling_parent))

    # 4. Self-referencing parent_id
    self_parent = copy.deepcopy(base)
    self_parent["trace"]["spans"][0]["parent_id"] = self_parent["trace"]["spans"][0]["id"]
    assert any("cannot reference itself" in err for err in validate_contract(self_parent))

    # 5. Span error with output present
    bad_span_err = copy.deepcopy(base)
    bad_span_err["trace"]["spans"][0]["status"] = "ERROR"
    bad_span_err["trace"]["spans"][0]["error"] = "boom"
    bad_span_err["trace"]["spans"][0]["output"] = "leaked"
    assert any("spans[0].output" in err for err in validate_contract(bad_span_err))

    # 6. Generation finish_reason == "error" without status=ERROR / error
    bad_finish = copy.deepcopy(base)
    gen_idx = next(
        i for i, s in enumerate(bad_finish["trace"]["spans"]) if s["type"] == "generation"
    )
    bad_finish["trace"]["spans"][gen_idx]["finish_reason"] = "error"
    bad_finish["trace"]["spans"][gen_idx]["status"] = "OK"
    bad_finish["trace"]["spans"][gen_idx].pop("error", None)
    finish_errors = validate_contract(bad_finish)
    assert any("must be ERROR when finish_reason is 'error'" in err for err in finish_errors)
    assert any("must be non-empty when finish_reason is 'error'" in err for err in finish_errors)

    # 7. Malformed TruncationSentinel sub-object
    bad_trunc = copy.deepcopy(base)
    bad_trunc["trace"]["input"] = {"__lemma_truncated__": True, "kind": "invalid_kind"}
    assert any("invalid TruncationSentinel" in err for err in validate_contract(bad_trunc))

    # 8. Malformed DeduplicationSentinel sub-object
    bad_dedup = copy.deepcopy(base)
    bad_dedup["trace"]["spans"][0]["input"] = {
        "__lemma_deduplicated__": True,
        "identical_to": "wrong_field",
    }
    assert any("invalid DeduplicationSentinel" in err for err in validate_contract(bad_dedup))


def test_openai_agents_parent_id_guard_and_provider_inference_conform():
    captured: list[dict[str, Any]] = []
    processor = openai_agents(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(captured),
    )

    tid = "trace_oa_guard_and_provider"
    trace_obj = SimpleNamespace(trace_id=tid, name="multi-provider-agent", group_id=None, metadata=None)
    processor.on_trace_start(trace_obj)

    # Missing/unrecorded parent_id must be dropped rather than emitted dangling
    orphan_span = _oa_span(
        "span_orphan",
        tid,
        {
            "type": "generation",
            "model": "anthropic/claude-sonnet-4-5",
            "input": [{"role": "user", "content": "Hello Claude"}],
            "output": [{"role": "assistant", "content": "Hi from Claude"}],
        },
        parent_id="span_never_recorded",
        started_at="2026-12-02T20:00:00.010Z",
        ended_at="2026-12-02T20:00:00.200Z",
    )
    processor.on_span_start(orphan_span)
    processor.on_span_end(orphan_span)

    # Self-referencing parent_id must be dropped; bare claude model inferred as anthropic
    self_ref_span = _oa_span(
        "span_self_ref",
        tid,
        {
            "type": "response",
            "input": [{"role": "user", "content": "Hi again"}],
            "response": {
                "model": "claude-3-5-sonnet-20241022",
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Still Claude"}],
                    }
                ],
            },
        },
        parent_id="span_self_ref",
        started_at="2026-12-02T20:00:00.210Z",
        ended_at="2026-12-02T20:00:00.400Z",
    )
    processor.on_span_start(self_ref_span)
    processor.on_span_end(self_ref_span)

    # Explicit provider metadata and Gemini model inference + OpenAI default
    explicit_provider_span = _oa_span(
        "span_bedrock",
        tid,
        {
            "type": "generation",
            "provider": "amazon_bedrock",
            "model": "custom-model",
            "input": [{"role": "user", "content": "Hi Bedrock"}],
            "output": [{"role": "assistant", "content": "Hi from Bedrock"}],
        },
        started_at="2026-12-02T20:00:00.410Z",
        ended_at="2026-12-02T20:00:00.500Z",
    )
    processor.on_span_start(explicit_provider_span)
    processor.on_span_end(explicit_provider_span)

    gemini_span = _oa_span(
        "span_gemini",
        tid,
        {
            "type": "generation",
            "model": "gemini-2.5-pro",
            "input": [{"role": "user", "content": "Hi Gemini"}],
            "output": [{"role": "assistant", "content": "Hi from Gemini"}],
        },
        started_at="2026-12-02T20:00:00.510Z",
        ended_at="2026-12-02T20:00:00.600Z",
    )
    processor.on_span_start(gemini_span)
    processor.on_span_end(gemini_span)

    default_span = _oa_span(
        "span_default",
        tid,
        {
            "type": "generation",
            "model": "custom-fine-tuned-model",
            "input": [{"role": "user", "content": "Hi default"}],
            "output": [{"role": "assistant", "content": "Hi from OpenAI"}],
        },
        started_at="2026-12-02T20:00:00.610Z",
        ended_at="2026-12-02T20:00:00.700Z",
    )
    processor.on_span_start(default_span)
    processor.on_span_end(default_span)

    processor.on_trace_end(trace_obj)

    assert len(captured) == 1
    payload = captured[0]["payload"]
    _assert_schema_valid(payload)
    _assert_no_preflattened_native_attributes(payload)

    spans = {span["id"]: span for span in payload["trace"]["spans"]}
    assert "parent_id" not in spans["span_orphan"]
    assert "parent_id" not in spans["span_self_ref"]
    assert spans["span_orphan"]["provider"] == "anthropic"
    assert spans["span_self_ref"]["provider"] == "anthropic"
    assert spans["span_bedrock"]["provider"] == "bedrock"
    assert spans["span_gemini"]["provider"] == "google"
    assert spans["span_default"]["provider"] == "openai"


def test_langchain_monotonic_ttft_empty_chunk_and_llm_json_error_key_conform(
    monkeypatch: pytest.MonkeyPatch,
):
    from datetime import timezone
    import importlib

    lc_mod = importlib.import_module("uselemma_tracing.langchain")
    lc_filter_mod = importlib.import_module("uselemma_tracing.langchain_span_filter")

    captured: list[dict[str, Any]] = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(captured),
    )

    # Simulate wall clock moving slowly (50ms total) while monotonic advances 80ms
    # to prove monotonic TTFT ignores "" chunks and clamps to <= duration_ms.
    wall_now = [datetime(2026, 12, 2, 20, 0, 0, 0, tzinfo=timezone.utc)]
    mono_now = [100.000]
    monkeypatch.setattr(lc_mod, "_now", lambda: wall_now[0])
    monkeypatch.setattr(lc_filter_mod.time, "monotonic", lambda: mono_now[0])

    # Case 1: Empty "" chunks ignored; real token sets TTFT clamped to duration_ms (50ms);
    # normal LLM JSON output containing {"error": "none", "success": false} stays non-error!
    handler.on_chat_model_start(
        {"name": "ChatOpenAI", "id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
        [[SimpleNamespace(type="human", content="Return JSON status")]],
        run_id="llm-json-1",
        invocation_params={"model": "gpt-4o"},
    )
    mono_now[0] = 100.010
    handler.on_llm_new_token("", run_id="llm-json-1")
    mono_now[0] = 100.080
    handler.on_llm_new_token("{", run_id="llm-json-1")
    wall_now[0] = datetime(2026, 12, 2, 20, 0, 0, 50_000, tzinfo=timezone.utc)
    json_reply = '{"error": "none", "success": false, "details": "validation preview"}'
    ai_msg = SimpleNamespace(
        type="ai",
        content=json_reply,
        response_metadata={"model_name": "gpt-4o", "finish_reason": "stop"},
    )
    handler.on_llm_end(
        SimpleNamespace(
            generations=[[SimpleNamespace(text=json_reply, message=ai_msg)]],
            llm_output={"model_name": "gpt-4o"},
        ),
        run_id="llm-json-1",
    )

    # Case 2: Only empty "" chunks -> time_to_first_token_ms is omitted
    wall_now[0] = datetime(2026, 12, 2, 20, 0, 0, 100_000, tzinfo=timezone.utc)
    mono_now[0] = 101.000
    handler.on_chat_model_start(
        {"name": "ChatOpenAI", "id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
        [[SimpleNamespace(type="human", content="Silent chunks only")]],
        run_id="llm-empty-chunks",
        invocation_params={"model": "gpt-4o"},
    )
    mono_now[0] = 101.020
    handler.on_llm_new_token("", run_id="llm-empty-chunks")
    wall_now[0] = datetime(2026, 12, 2, 20, 0, 0, 200_000, tzinfo=timezone.utc)
    ai_msg2 = SimpleNamespace(
        type="ai",
        content="done",
        response_metadata={"model_name": "gpt-4o", "finish_reason": "stop"},
    )
    handler.on_llm_end(
        SimpleNamespace(
            generations=[[SimpleNamespace(text="done", message=ai_msg2)]],
            llm_output={"model_name": "gpt-4o"},
        ),
        run_id="llm-empty-chunks",
    )
    # Case 3: Empty "" chunk at 10ms is ignored; first non-empty chunk at 25ms sets exact TTFT=25ms (< 100ms duration)
    wall_now[0] = datetime(2026, 12, 2, 20, 0, 0, 300_000, tzinfo=timezone.utc)
    mono_now[0] = 102.000
    handler.on_chat_model_start(
        {"name": "ChatOpenAI", "id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
        [[SimpleNamespace(type="human", content="Stream reply")]],
        run_id="llm-stream-exact",
        invocation_params={"model": "gpt-4o"},
    )
    mono_now[0] = 102.010
    handler.on_llm_new_token("", run_id="llm-stream-exact")
    mono_now[0] = 102.025
    handler.on_llm_new_token("Hello", run_id="llm-stream-exact")
    mono_now[0] = 102.060
    handler.on_llm_new_token(" world", run_id="llm-stream-exact")
    wall_now[0] = datetime(2026, 12, 2, 20, 0, 0, 400_000, tzinfo=timezone.utc)
    ai_msg3 = SimpleNamespace(
        type="ai",
        content="Hello world",
        response_metadata={"model_name": "gpt-4o", "finish_reason": "stop"},
    )
    handler.on_llm_end(
        SimpleNamespace(
            generations=[[SimpleNamespace(text="Hello world", message=ai_msg3)]],
            llm_output={"model_name": "gpt-4o"},
        ),
        run_id="llm-stream-exact",
    )
    handler.flush()

    assert len(captured) == 3
    payload1 = captured[0]["payload"]
    _assert_schema_valid(payload1)
    gen1 = payload1["trace"]["spans"][0]
    assert gen1.get("status") != "ERROR"
    assert "error" not in gen1
    assert gen1["llm_output_messages"] == [{"role": "assistant", "content": json_reply}]
    assert gen1["duration_ms"] == 50
    assert gen1["time_to_first_token_ms"] == 50

    payload2 = captured[1]["payload"]
    _assert_schema_valid(payload2)
    gen2 = payload2["trace"]["spans"][0]
    assert "time_to_first_token_ms" not in gen2

    payload3 = captured[2]["payload"]
    _assert_schema_valid(payload3)
    gen3 = payload3["trace"]["spans"][0]
    assert gen3["duration_ms"] == 100
    assert gen3["time_to_first_token_ms"] == 25


def test_core_sdk_ttft_clamp_and_shaping_pipeline_order_conform():
    # Part 1: TTFT > duration_ms is clamped to duration_ms in core SDK
    ttft_captured: list[dict[str, Any]] = []
    lemma_ttft = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_capture_transport(ttft_captured),
    )
    lemma_ttft.trace(
        "ttft-clamp",
        lambda t: t.record_generation(
            name="fast-gen",
            model="gpt-4o",
            provider="openai",
            llm_input_messages=[{"role": "user", "content": "hi"}],
            llm_output_messages=[{"role": "assistant", "content": "hello"}],
            duration_ms=42,
            time_to_first_token_ms=120,
        ),
        input="hi",
    )
    _assert_schema_valid(ttft_captured[0]["payload"])
    gen = ttft_captured[0]["payload"]["trace"]["spans"][0]
    assert gen["duration_ms"] == 42
    assert gen["time_to_first_token_ms"] == 42

    # Part 2: Shaping pipeline order is deduplicate_span_inputs -> before_send -> max_payload_bytes
    # A) before_send sees deduplicated child AND full un-truncated input so it can strip secrets
    #    before max_payload_bytes runs (avoiding unnecessary truncation).
    seen_in_before_send: dict[str, Any] = {}

    def strip_secret(payload: dict[str, Any]) -> dict[str, Any]:
        spans = {s["name"]: s for s in payload["trace"]["spans"]}
        seen_in_before_send["child_input"] = copy.deepcopy(spans["child"]["input"])
        seen_in_before_send["parent_output_len"] = len(spans["parent"]["output"])
        spans["parent"]["output"] = "[redacted]"
        return payload

    strip_captured: list[dict[str, Any]] = []
    lemma_strip = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        deduplicate_span_inputs=True,
        before_send=strip_secret,
        max_payload_bytes=2_000,
        transport=_capture_transport(strip_captured),
    )

    def run_strip(trace):
        p = trace.start_span(name="parent", input={"q": "same"})
        c = trace.start_span(name="child", parent_id=p.id, input={"q": "same"})
        c.end(output="ok")
        p.end(output="SECRET-" + "X" * 4_000)
        return "ok"

    lemma_strip.trace("strip-before-cap", run_strip, input="same")
    assert seen_in_before_send["child_input"]["__lemma_deduplicated__"] is True
    assert seen_in_before_send["parent_output_len"] > 4_000
    _assert_schema_valid(strip_captured[0]["payload"])
    strip_spans = {s["name"]: s for s in strip_captured[0]["payload"]["trace"]["spans"]}
    assert strip_spans["parent"]["output"] == "[redacted]"

    # B) If before_send adds large data, max_payload_bytes still enforces the final cap,
    #    truncating string schema fields with …[truncated N chars] and JSON fields with TruncationSentinel.
    def bloat_payload(payload: dict[str, Any]) -> dict[str, Any]:
        payload["trace"]["spans"][0]["llm_input_messages"][0]["content"] = "Z" * 5_000
        payload["trace"]["spans"][0]["metadata"] = {"blob": "M" * 5_000}
        return payload

    bloat_captured: list[dict[str, Any]] = []
    lemma_bloat = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        before_send=bloat_payload,
        max_payload_bytes=2_000,
        transport=_capture_transport(bloat_captured),
    )
    lemma_bloat.trace(
        "cap-after-before-send",
        lambda t: t.record_generation(
            name="gen",
            model="gpt-4o",
            provider="openai",
            llm_input_messages=[{"role": "user", "content": "small"}],
            llm_output_messages=[{"role": "assistant", "content": "ok"}],
        ),
        input="small",
    )
    payload = bloat_captured[0]["payload"]
    _assert_schema_valid(payload)
    capped_gen = payload["trace"]["spans"][0]
    assert len(bloat_captured[0]["raw_bytes"]) <= 2_000
    msg_content = capped_gen["llm_input_messages"][0]["content"]
    assert isinstance(msg_content, str) and "…[truncated " in msg_content
    assert not msg_content.startswith('{"__lemma_truncated__')
    assert capped_gen["metadata"]["blob"]["__lemma_truncated__"] is True
    assert capped_gen["metadata"]["blob"]["kind"] == "payload_cap"


