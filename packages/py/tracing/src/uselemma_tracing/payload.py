"""Shape an ingest payload before it is serialized.

Integrators redact or drop with ``before_send``. Optional SDK shaping can
deduplicate identical child inputs and cap oversized content. Structural
keys (ids, timings, names, roles, tool_call_id, is_error, schema_version)
are never replaced.
"""

from __future__ import annotations

from typing import Any, Callable, Iterable, Literal, Optional

from .serialize import dumps_json

# A runtime alias, so it cannot use PEP 604 ``X | None`` on Python 3.9.
BeforeSend = Callable[[dict[str, Any]], Optional[dict[str, Any]]]

# Identity, timing, and classification. Redactors must keep these so Lemma
# can still assemble the tree, attribute a model call, link tool calls, and
# show roles.
STRUCTURAL_PAYLOAD_KEYS: frozenset[str] = frozenset(
    {
        "schema_version",
        "project_id",
        "id",
        "parent_id",
        "name",
        "type",
        "status",
        "started_at",
        "ended_at",
        "duration_ms",
        "model",
        "provider",
        "tool_name",
        "tool_call_id",
        "is_error",
        "finish_reason",
        "time_to_first_token_ms",
        "guardrail_triggered",
        "thread_id",
        "user_id",
        "release",
        "environment",
        "tags",
        "role",
        "lemma.sdk.language",
        "lemma.sdk.integration",
    }
)

TRUNCATION_MARKER_KEY = "__lemma_truncated__"
DEDUP_MARKER_KEY = "__lemma_deduplicated__"
TRUNCATION_PREVIEW_CHARS = 256

_JSON_VALUE_CONTENT_KEYS = frozenset({"input", "output"})
_STRING_CONTENT_KEYS = frozenset(
    {"error", "user_facing_message", "tool_description", "prompt_template"}
)
_NESTED_CONTENT_MAPS = frozenset(
    {
        "metadata",
        "attributes",
        "invocation_parameters",
        "prompt_template_variables",
        "tool_parameters",
    }
)
_MESSAGE_LIST_KEYS = ("llm_input_messages", "llm_output_messages")
_DOCUMENT_LIST_KEYS = (
    "retrieval_documents",
    "reranker_input_documents",
    "reranker_output_documents",
)

_SlotKind = Literal["sentinel", "string"]


def id_string(value: Any) -> str | None:
    """``thread_id`` / ``user_id`` as ingest keeps them: only a non-blank
    single-line string is kept, and an ORM primary key int is stringified."""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    text = value if isinstance(value, str) else str(value)
    trimmed = text.strip()
    if not trimmed or "\r" in trimmed or "\n" in trimmed:
        return None
    return trimmed


def lookup_id(sources: list[dict[str, Any] | None], keys: list[str]) -> str | None:
    """The first non-empty string or integer id under ``keys`` in ``sources``,
    as a string."""
    for source in sources:
        if not source:
            continue
        for key in keys:
            value = source.get(key)
            if isinstance(value, str) and value.strip():
                return value
            if isinstance(value, int) and not isinstance(value, bool):
                return str(value)
    return None


def encode_payload(value: Any) -> bytes:
    """The ingest body encoding; ``encoded_size`` measures with it, so the
    payload cap counts exactly the bytes that are sent."""
    return dumps_json(value).encode()


def encoded_size(value: Any) -> int:
    return len(encode_payload(value))


def truncation_marker(value: Any, *, kind: str = "payload_cap") -> dict[str, Any]:
    marker: dict[str, Any] = {
        TRUNCATION_MARKER_KEY: True,
        "kind": kind,
        "original_bytes": encoded_size(value),
    }
    if isinstance(value, str):
        preview = value[:TRUNCATION_PREVIEW_CHARS]
        if len(value) > TRUNCATION_PREVIEW_CHARS:
            preview = f"{preview}…"
        marker["preview"] = preview
    elif isinstance(value, list):
        marker["item_count"] = len(value)
    elif isinstance(value, dict):
        marker["key_count"] = len(value)
    return marker


def _string_truncation_replacement(value: str, value_bytes: int) -> str | None:
    """Truncate string-only schema fields to ``<preview>…[truncated N chars]``,
    matching the TypeScript and Go SDKs."""
    if len(value) > TRUNCATION_PREVIEW_CHARS:
        omitted = len(value) - TRUNCATION_PREVIEW_CHARS
        candidate = f"{value[:TRUNCATION_PREVIEW_CHARS]}…[truncated {omitted} chars]"
        if encoded_size(candidate) < value_bytes:
            return candidate
    compact = f"…[truncated {len(value)} chars]"
    if encoded_size(compact) < value_bytes:
        return compact
    return None


def dedup_marker(parent_id: str) -> dict[str, Any]:
    return {
        DEDUP_MARKER_KEY: True,
        "identical_to": "parent.input",
        "parent_id": parent_id,
    }


def _canonical(value: Any) -> str:
    return dumps_json(value, separators=(",", ":"), sort_keys=True)


def apply_span_content_dedup(payload: dict[str, Any]) -> dict[str, Any]:
    """Replace a span input that is byte-identical to its parent's input."""
    trace = payload.get("trace")
    if not isinstance(trace, dict):
        return payload
    spans = trace.get("spans")
    if not isinstance(spans, list):
        return payload

    original_inputs: dict[str, Any] = {}
    for span in spans:
        if isinstance(span, dict) and isinstance(span.get("id"), str):
            if "input" in span and span.get("input") is not None:
                original_inputs[span["id"]] = span["input"]

    for span in spans:
        if not isinstance(span, dict):
            continue
        parent_id = span.get("parent_id")
        if not isinstance(parent_id, str) or parent_id not in original_inputs:
            continue
        child_input = span.get("input")
        parent_input = original_inputs[parent_id]
        if child_input is None or parent_input is None:
            continue
        if _canonical(child_input) != _canonical(parent_input):
            continue
        span["input"] = dedup_marker(parent_id)
    return payload


def _iter_message_content_fields(
    messages: list[Any],
) -> Iterable[tuple[dict[str, Any], str, Any, _SlotKind]]:
    """Yield truncatable string slots inside canonical messages without
    touching structural keys (role, tool_call_id, name, is_error, type)."""
    for message in messages:
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, str) and content:
            yield message, "content", content, "string"
        elif isinstance(content, list):
            for block in content:
                if (
                    isinstance(block, dict)
                    and block.get("type") in ("text", "reasoning")
                    and isinstance(block.get("text"), str)
                    and block["text"]
                ):
                    yield block, "text", block["text"], "string"
        tool_calls = message.get("tool_calls")
        if isinstance(tool_calls, list):
            for call in tool_calls:
                if (
                    isinstance(call, dict)
                    and isinstance(call.get("arguments"), str)
                    and call["arguments"]
                ):
                    yield call, "arguments", call["arguments"], "string"


def _iter_document_content_fields(
    documents: list[Any],
) -> Iterable[tuple[dict[str, Any], str, Any, _SlotKind]]:
    for doc in documents:
        if not isinstance(doc, dict):
            continue
        content = doc.get("content")
        if isinstance(content, str) and content:
            yield doc, "content", content, "string"
        metadata = doc.get("metadata")
        if isinstance(metadata, dict):
            for key, value in metadata.items():
                if key in STRUCTURAL_PAYLOAD_KEYS or value is None:
                    continue
                yield metadata, key, value, "sentinel"


def _iter_content_fields(
    payload: dict[str, Any],
) -> Iterable[tuple[dict[str, Any], str, Any, _SlotKind]]:
    """Yield ``(container, key, value, slot_kind)`` for fields that may be truncated."""
    trace = payload.get("trace")
    if not isinstance(trace, dict):
        return
    yield from _iter_record_content(trace)
    spans = trace.get("spans")
    if not isinstance(spans, list):
        return
    for span in spans:
        if isinstance(span, dict):
            yield from _iter_record_content(span)


def _is_lemma_sentinel(value: Any) -> bool:
    return isinstance(value, dict) and bool(
        value.get(TRUNCATION_MARKER_KEY) is True or value.get(DEDUP_MARKER_KEY) is True
    )


def _iter_tool_definition_fields(
    tools: list[Any],
) -> Iterable[tuple[dict[str, Any], str, Any, _SlotKind]]:
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        description = tool.get("description")
        if isinstance(description, str) and description:
            yield tool, "description", description, "string"
        parameters = tool.get("parameters")
        if isinstance(parameters, dict) and not _is_lemma_sentinel(parameters):
            yield tool, "parameters", parameters, "sentinel"


def _iter_record_content(
    record: dict[str, Any],
) -> Iterable[tuple[dict[str, Any], str, Any, _SlotKind]]:
    for key in _JSON_VALUE_CONTENT_KEYS:
        if (
            key in record
            and record[key] is not None
            and not _is_lemma_sentinel(record[key])
        ):
            yield record, key, record[key], "sentinel"
    for key in _STRING_CONTENT_KEYS:
        value = record.get(key)
        if isinstance(value, str) and value:
            yield record, key, value, "string"
    for map_key in _NESTED_CONTENT_MAPS:
        nested = record.get(map_key)
        if not isinstance(nested, dict):
            continue
        for nested_key, nested_value in nested.items():
            if nested_key in STRUCTURAL_PAYLOAD_KEYS:
                continue
            if nested_value is None or _is_lemma_sentinel(nested_value):
                continue
            yield nested, nested_key, nested_value, "sentinel"
    tools = record.get("tools")
    if isinstance(tools, list):
        yield from _iter_tool_definition_fields(tools)
    for msg_key in _MESSAGE_LIST_KEYS:
        messages = record.get(msg_key)
        if isinstance(messages, list):
            yield from _iter_message_content_fields(messages)
    for doc_key in _DOCUMENT_LIST_KEYS:
        documents = record.get(doc_key)
        if isinstance(documents, list):
            yield from _iter_document_content_fields(documents)


def apply_payload_cap(payload: dict[str, Any], max_bytes: int) -> dict[str, Any]:
    """Replace largest content fields with truncation markers until under cap.

    Structural keys are never replaced. String-typed schema fields (such as
    message content, tool arguments, document content, and error strings) are
    truncated to ``…[truncated N chars]`` (matching the TS and Go SDKs) while
    arbitrary-JSON fields (``input``, ``output``, ``metadata``, ``attributes``)
    receive a ``TruncationSentinel`` dict so the capped payload remains valid
    against ``trace-contract.v1.schema.json``. If the structural envelope alone
    exceeds ``max_bytes``, the payload is returned with content truncated and
    may still serialize above the cap.

    Size is tracked with a running byte ledger: each field and marker is
    serialized once, then the payload total is updated by the delta so a
    megabyte-scale trace is not re-encoded on every replacement.
    """
    if max_bytes <= 0:
        raise ValueError("uselemma-tracing: max_payload_bytes must be > 0")
    current = encoded_size(payload)
    if current <= max_bytes:
        return payload

    sized = [
        (container, key, value, slot_kind, encoded_size(value))
        for container, key, value, slot_kind in _iter_content_fields(payload)
    ]
    sized.sort(key=lambda item: item[4], reverse=True)
    for container, key, value, slot_kind, value_bytes in sized:
        if current <= max_bytes:
            break
        if slot_kind == "string" and isinstance(value, str):
            replacement = _string_truncation_replacement(value, value_bytes)
            if replacement is None:
                continue
            marker_bytes = encoded_size(replacement)
            container[key] = replacement
            current += marker_bytes - value_bytes
        else:
            marker = truncation_marker(value)
            marker_bytes = encoded_size(marker)
            if value_bytes <= marker_bytes:
                continue
            container[key] = marker
            current += marker_bytes - value_bytes
    return payload


def apply_before_send(
    payload: dict[str, Any],
    before_send: BeforeSend,
) -> dict[str, Any] | None:
    result = before_send(payload)
    if result is None:
        return None
    if not isinstance(result, dict):
        raise TypeError(
            "uselemma-tracing: before_send must return a payload dict or None"
        )
    return result
