"""Shared Draft 2020-12 v1 trace contract validator for Python tests.

Canonical contract ownership & required sync:
- Wire JSON Schema: ``contract/trace-contract.v1.schema.json`` (loaded directly).
- Cross-field invariants: ``scripts/trace-contract.mjs`` (canonical reference)
  and ``test-support/trace-contract-validator.ts`` (TS test validator).
- Behavioral invariants: ``test-support/trace-contract-validator.ts`` (TS
  reference).

Keep ``check_cross_field_invariants`` and ``assert_behavioral_invariants`` in
sync with those files whenever contract invariants change.
"""

from __future__ import annotations

from datetime import datetime
import json
from pathlib import Path
from typing import Any, Iterable

import pytest
from jsonschema import Draft202012Validator, FormatChecker

REPO_ROOT = Path(__file__).resolve().parents[4]
SCHEMA_PATH = REPO_ROOT / "contract" / "trace-contract.v1.schema.json"
FIXTURES_DIR = REPO_ROOT / "contract" / "fixtures"

FORBIDDEN_ATTR_PREFIXES = (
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

        span_is_error = span.get("status") == "ERROR" or (
            isinstance(span.get("error"), str) and len(span["error"]) > 0
        )
        if span_is_error and "output" in span:
            errors.append(
                f"$.trace.spans[{idx}].output: must be omitted when span.status is ERROR or span.error is set"
            )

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


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def assert_behavioral_invariants(payload: dict[str, Any]) -> None:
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


def assert_no_preflattened_native_attributes(payload: dict[str, Any]) -> None:
    spans = payload.get("trace", {}).get("spans", [])
    for span in spans:
        attrs = span.get("attributes")
        if not isinstance(attrs, dict):
            continue
        forbidden = [
            key
            for key in attrs
            if any(key.startswith(prefix) for prefix in FORBIDDEN_ATTR_PREFIXES)
        ]
        assert not forbidden, (
            f"Span {span.get('name')!r} leaked pre-flattened native attributes: {forbidden}"
        )


def assert_no_raw_data_uris(value: Any, path: str = "$") -> None:
    if isinstance(value, str):
        assert not value.lstrip().lower().startswith("data:"), (
            f"Raw data: URI leaked at {path}: {value[:64]!r}"
        )
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            assert_no_raw_data_uris(item, f"{path}[{idx}]")
    elif isinstance(value, dict):
        for key, item in value.items():
            assert_no_raw_data_uris(item, f"{path}.{key}")


def assert_v1_contract_valid(
    payload: dict[str, Any], *, check_behavior: bool = True
) -> None:
    errors = validate_contract(payload)
    if errors:
        formatted = "\n".join(f"  - {err}" for err in errors)
        pytest.fail(f"Payload failed trace-contract.v1 validation:\n{formatted}")
    if check_behavior:
        assert_behavioral_invariants(payload)


def assert_calls_conform(
    calls: Iterable[Any], *, check_behavior: bool = True
) -> int:
    """Validate every captured ingest call (dict payload, ``make_transport`` entry,
    or raw JSON bytes) against the canonical v1 trace contract."""
    validated = 0
    for entry in calls:
        if isinstance(entry, (bytes, bytearray)):
            payload = json.loads(entry.decode("utf-8"))
        elif isinstance(entry, dict) and "body" in entry and isinstance(entry["body"], dict):
            payload = entry["body"]
        elif isinstance(entry, dict) and "payload" in entry and isinstance(entry["payload"], dict):
            payload = entry["payload"]
        elif isinstance(entry, dict):
            payload = entry
        else:
            continue
        assert_v1_contract_valid(payload, check_behavior=check_behavior)
        assert_no_preflattened_native_attributes(payload)
        validated += 1
    return validated
