"""Canonical v1 trace contract types and normalizers.

Shapes messages, content blocks, tool calls, tool definitions, documents,
finish reasons, environments, and tags so emitted payloads conform directly
to ``contract/trace-contract.v1.schema.json``.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping
from typing import Any, Literal
from urllib.parse import urlsplit

from .serialize import dumps_json
from .tool_call_id import OPENAI_TOOL_CALL_ID_KEYS, normalize_tool_call_id
from .tool_result import content_text, tool_result_error

SCHEMA_VERSION = 1

SpanType = Literal[
    "generation",
    "tool",
    "retrieval",
    "embedding",
    "reranker",
    "guardrail",
    "span",
]

VALID_SPAN_TYPES: frozenset[str] = frozenset(
    {
        "generation",
        "tool",
        "retrieval",
        "embedding",
        "reranker",
        "guardrail",
        "span",
    }
)

SPAN_TYPES = VALID_SPAN_TYPES

FinishReason = Literal[
    "stop",
    "length",
    "tool_calls",
    "content_filter",
    "error",
    "other",
]

VALID_FINISH_REASONS: frozenset[str] = frozenset(
    {"stop", "length", "tool_calls", "content_filter", "error", "other"}
)

ENVIRONMENT_MAX_LENGTH = 64
TAG_MAX_LENGTH = 64
TAG_MAX_ITEMS = 32

_CONTROL_CHARS = ("\r", "\n", "\t")
_DATA_URI_RE = re.compile(
    r"^\s*data:([^;,]*)(?:;[^;,]*)*?(;base64)?,(.*)$", re.IGNORECASE | re.DOTALL
)
_URI_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*$")
_RFC3986_ALLOWED_RE = re.compile(
    r"^(?:[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=]|%[0-9A-Fa-f]{2})+$"
)
_RFC3986_PART_ALLOWED_RE = re.compile(
    r"^(?:[A-Za-z0-9\-._~:/@!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$"
)
_RFC3986_QUERY_FRAG_RE = re.compile(
    r"^(?:[A-Za-z0-9\-._~:/?@!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$"
)

_AUDIO_FORMAT_TO_MIME = {
    "mp3": "audio/mpeg",
    "mpeg": "audio/mpeg",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "flac": "audio/flac",
    "webm": "audio/webm",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "pcm16": "audio/pcm",
}

_FINISH_REASON_ALIASES: dict[str, FinishReason] = {
    "stop": "stop",
    "end_turn": "stop",
    "completed": "stop",
    "stop_sequence": "stop",
    "finish": "stop",
    "eos": "stop",
    "length": "length",
    "max_tokens": "length",
    "max_output_tokens": "length",
    "incomplete": "length",
    "tool_calls": "tool_calls",
    "tool_use": "tool_calls",
    "function_call": "tool_calls",
    "function_calls": "tool_calls",
    "content_filter": "content_filter",
    "safety": "content_filter",
    "recitation": "content_filter",
    "refusal": "content_filter",
    "blocklist": "content_filter",
    "prohibited_content": "content_filter",
    "error": "error",
    "failed": "error",
    "cancelled": "error",
    "canceled": "error",
    "other": "other",
}

_VALID_MESSAGE_ROLES = frozenset({"system", "developer", "user", "assistant", "tool"})


def normalize_single_line(
    value: Any, *, max_length: int | None = None
) -> str | None:
    """Trim and enforce ``SingleLineTrimmedString``."""
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or any(char in trimmed for char in _CONTROL_CHARS):
        return None
    if max_length is not None and len(trimmed) > max_length:
        return None
    return trimmed


normalize_single_line_string = normalize_single_line


def normalize_non_blank(value: Any) -> str | None:
    """Return ``value`` if it is a string containing non-whitespace, else None."""
    if not isinstance(value, str):
        return None
    return value if value.strip() else None


def normalize_environment(value: Any) -> str | None:
    """Normalize deployment environment (trimmed single-line, <= 64 chars)."""
    return normalize_single_line(value, max_length=ENVIRONMENT_MAX_LENGTH)


def normalize_tags(values: Any) -> list[str] | None:
    """Normalize flat filter tags (trimmed single-line <= 64 chars, max 32)."""
    if values is None or isinstance(values, (str, bytes, bytearray, memoryview, Mapping)):
        return None
    if not isinstance(values, Iterable):
        return None
    normalized: list[str] = []
    seen: set[str] = set()
    for item in values:
        tag = normalize_single_line(item, max_length=TAG_MAX_LENGTH)
        if tag is None or tag in seen:
            continue
        seen.add(tag)
        normalized.append(tag)
        if len(normalized) >= TAG_MAX_ITEMS:
            break
    return normalized or None


def normalize_span_type(value: Any) -> SpanType:
    if isinstance(value, str) and value in VALID_SPAN_TYPES:
        return value  # type: ignore[return-value]
    return "span"


def normalize_finish_reason(value: Any) -> FinishReason | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().lower()
    if not cleaned:
        return None
    return _FINISH_REASON_ALIASES.get(cleaned, "other")


def normalize_non_negative_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
        return value
    return None


def _as_non_negative_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, float) and math.isfinite(value) and value >= 0 and value.is_integer():
        return int(value)
    return None


def _as_mapping(value: Any) -> Mapping[str, Any] | None:
    if isinstance(value, Mapping):
        return value
    if value is None or isinstance(
        value, (str, bytes, bytearray, memoryview, int, float, bool, list, tuple)
    ):
        return None
    for method_name in ("model_dump", "dict"):
        dumper = getattr(value, method_name, None)
        if callable(dumper):
            try:
                dumped = dumper()
                if isinstance(dumped, Mapping):
                    return dumped
            except Exception:
                pass
    return None


def normalize_json_object(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict):
        return value
    mapping = _as_mapping(value)
    if mapping is None:
        return None
    return dict(mapping)


def _approx_base64_bytes(encoded: str) -> int:
    stripped = "".join(encoded.split())
    if not stripped:
        return 0
    padding = 2 if stripped.endswith("==") else 1 if stripped.endswith("=") else 0
    return max(0, (len(stripped) * 3) // 4 - padding)


def _first_single_line(*values: Any) -> str | None:
    for value in values:
        normalized = normalize_single_line(value)
        if normalized is not None:
            return normalized
    return None


def _valid_external_uri(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or trimmed.lower().startswith("data:"):
        return None
    if not _RFC3986_ALLOWED_RE.match(trimmed):
        return None
    try:
        parsed = urlsplit(trimmed)
        _ = parsed.port
    except ValueError:
        return None
    if not parsed.scheme or not _URI_SCHEME_RE.match(parsed.scheme):
        return None
    if not parsed.netloc:
        return None
    if not _RFC3986_PART_ALLOWED_RE.match(parsed.path):
        return None
    if not _RFC3986_QUERY_FRAG_RE.match(parsed.query):
        return None
    if not _RFC3986_QUERY_FRAG_RE.match(parsed.fragment):
        return None
    return trimmed


def _image_block_from_part(part: Mapping[str, Any]) -> dict[str, Any]:
    block: dict[str, Any] = {"type": "image"}
    mime_type = normalize_single_line(
        part.get("mime_type") or part.get("mimeType") or part.get("media_type")
    )
    byte_length = _as_non_negative_int(
        part.get("byte_length") if part.get("byte_length") is not None else part.get("byteLength")
    )
    raw_url: Any = part.get("url") or part.get("image_url")
    if isinstance(raw_url, Mapping):
        raw_url = raw_url.get("url")
    source = part.get("source")
    if isinstance(source, Mapping):
        mime_type = mime_type or normalize_single_line(
            source.get("media_type") or source.get("mime_type")
        )
        if raw_url is None:
            raw_url = source.get("url")
        if byte_length is None and isinstance(source.get("data"), str):
            byte_length = _approx_base64_bytes(source["data"])
    if isinstance(raw_url, str):
        data_match = _DATA_URI_RE.match(raw_url)
        if data_match:
            if mime_type is None:
                mime_type = normalize_single_line(data_match.group(1))
            if byte_length is None:
                payload = data_match.group(3)
                if data_match.group(2):
                    byte_length = _approx_base64_bytes(payload)
                else:
                    byte_length = len(payload.encode("utf-8"))
        else:
            valid_url = _valid_external_uri(raw_url)
            if valid_url is not None:
                block["url"] = valid_url
    if byte_length is None:
        raw_data = part.get("data") or part.get("base64")
        if isinstance(raw_data, (bytes, bytearray, memoryview)):
            byte_length = len(bytes(raw_data))
        elif isinstance(raw_data, str) and raw_data:
            byte_length = _approx_base64_bytes(raw_data)
    if mime_type is not None:
        block["mime_type"] = mime_type
    if byte_length is not None:
        block["byte_length"] = byte_length
    return block


def _media_block_from_part(
    kind: Literal["file", "audio"], part: Mapping[str, Any]
) -> dict[str, Any]:
    block: dict[str, Any] = {"type": kind}
    nested = part.get("file") if kind == "file" else part.get("input_audio")
    nested_map = nested if isinstance(nested, Mapping) else {}
    source = part.get("source")
    source_map = source if isinstance(source, Mapping) else {}

    mime_type = normalize_single_line(
        part.get("mime_type")
        or part.get("mimeType")
        or part.get("media_type")
        or nested_map.get("mime_type")
        or source_map.get("media_type")
        or source_map.get("mime_type")
    )
    if mime_type is None and kind == "audio":
        fmt = part.get("format") or nested_map.get("format")
        if isinstance(fmt, str):
            mime_type = _AUDIO_FORMAT_TO_MIME.get(fmt.strip().lower())

    filename = normalize_single_line(
        part.get("filename")
        or part.get("name")
        or part.get("title")
        or nested_map.get("filename")
        or nested_map.get("name")
    )
    byte_length = _as_non_negative_int(
        part.get("byte_length")
        if part.get("byte_length") is not None
        else part.get("byteLength")
        if part.get("byteLength") is not None
        else nested_map.get("byte_length")
    )
    if byte_length is None:
        raw_data = (
            part.get("file_data")
            or part.get("data")
            or nested_map.get("file_data")
            or nested_map.get("data")
            or source_map.get("data")
        )
        if isinstance(raw_data, (bytes, bytearray, memoryview)):
            byte_length = len(bytes(raw_data))
        elif isinstance(raw_data, str) and raw_data:
            data_match = _DATA_URI_RE.match(raw_data)
            if data_match:
                if mime_type is None:
                    mime_type = normalize_single_line(data_match.group(1))
                payload = data_match.group(3)
                byte_length = (
                    _approx_base64_bytes(payload)
                    if data_match.group(2)
                    else len(payload.encode("utf-8"))
                )
            else:
                byte_length = _approx_base64_bytes(raw_data)

    if mime_type is not None:
        block["mime_type"] = mime_type
    if filename is not None:
        block["filename"] = filename
    if byte_length is not None:
        block["byte_length"] = byte_length
    return block


def _extract_reasoning_text(item: Mapping[str, Any]) -> str:
    for key in ("text", "thinking", "reasoning", "thought"):
        value = item.get(key)
        if isinstance(value, str):
            return value
    for nested_key in ("reasoning_content", "reasoningContent", "reasoningText", "reasoning_text"):
        nested = item.get(nested_key)
        if isinstance(nested, str):
            return nested
        if isinstance(nested, Mapping):
            for key in ("text", "thinking", "reasoning"):
                value = nested.get(key)
                if isinstance(value, str):
                    return value
            inner = nested.get("reasoningText") or nested.get("reasoning_text")
            if isinstance(inner, Mapping) and isinstance(inner.get("text"), str):
                return inner["text"]
    parts: list[str] = []
    for list_key in ("summary", "content"):
        entries = item.get(list_key)
        if isinstance(entries, list):
            for entry in entries:
                entry_map = _as_mapping(entry)
                if entry_map is not None and isinstance(entry_map.get("text"), str):
                    parts.append(entry_map["text"])
                elif isinstance(entry, str):
                    parts.append(entry)
    return "\n".join(part for part in parts if part)


def _normalize_single_content_part(part: Any) -> dict[str, Any] | None:
    if isinstance(part, str):
        return {"type": "text", "text": part}
    record = _as_mapping(part)
    if record is None:
        return {"type": "text", "text": str(part)}
    part_type = record.get("type")
    if part_type in ("tool_use", "tool-call", "tool_call", "tool_result", "tool-result"):
        return None
    if (
        part_type
        in ("reasoning", "thinking", "reasoning_content", "thought", "redacted_thinking")
        or record.get("thought") is True
        or record.get("reasoning_content") is not None
        or record.get("reasoningContent") is not None
        or record.get("thinking") is not None
    ):
        return {"type": "reasoning", "text": _extract_reasoning_text(record)}
    if part_type in ("text", "output_text", "input_text"):
        text = record.get("text")
        return {"type": "text", "text": text if isinstance(text, str) else ""}
    if part_type == "refusal":
        refusal = record.get("refusal") or record.get("text")
        return {"type": "text", "text": refusal if isinstance(refusal, str) else ""}
    if part_type in ("image", "image_url", "input_image"):
        return _image_block_from_part(record)
    if part_type in ("file", "input_file", "document"):
        return _media_block_from_part("file", record)
    if part_type in ("audio", "input_audio"):
        return _media_block_from_part("audio", record)
    if isinstance(record.get("text"), str):
        return {"type": "text", "text": record["text"]}
    if isinstance(record.get("encrypted_content"), str):
        return {"type": "reasoning", "text": _extract_reasoning_text(record)}
    return {"type": "text", "text": dumps_json(dict(record), separators=(",", ":"))}


def normalize_content_blocks(
    content: Any, *, collapse_text_only: bool = False
) -> str | list[dict[str, Any]]:
    """Normalize message content into ``string`` or canonical ``ContentBlock[]``."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        blocks: list[dict[str, Any]] = []
        for part in content:
            normalized = _normalize_single_content_part(part)
            if normalized is not None:
                blocks.append(normalized)
        if not blocks:
            return ""
        if collapse_text_only and all(block["type"] == "text" for block in blocks):
            return "".join(block["text"] for block in blocks)
        return blocks
    return dumps_json(content, separators=(",", ":"))


def stringify_tool_content(value: Any) -> str:
    """Serialize a tool result to the string required by ``role: 'tool'``."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        text = content_text(value)
        if text is not None and all(
            isinstance(part, Mapping) and part.get("type") in ("text", "output_text")
            for part in value
        ):
            return text
    return dumps_json(value, separators=(",", ":"))


def stringify_tool_arguments(value: Any) -> str:
    """Serialize tool call arguments as a string (verbatim when already a string)."""
    if value is None:
        return "{}"
    if isinstance(value, str):
        return value
    return dumps_json(value, separators=(",", ":"))


def normalize_tool_call(
    raw: Any, *, fallback_index: int = 0
) -> dict[str, Any] | None:
    """Normalize a single assistant tool call to ``{id, name, arguments}``."""
    record = _as_mapping(raw)
    if record is None:
        if raw is None:
            return None
        extracted = {
            key: getattr(raw, key)
            for key in ("id", "call_id", "callId", "name", "arguments", "args", "function", "input")
            if hasattr(raw, key)
        }
        record = extracted if extracted else None
    if record is None:
        return None
    fn = _as_mapping(record.get("function"))
    name = _first_single_line(fn.get("name") if fn else None, record.get("name"))
    if name is None:
        return None
    call_id = (
        normalize_tool_call_id(record.get("id"))
        or normalize_tool_call_id(record.get("call_id"))
        or normalize_tool_call_id(record.get("callId"))
        or f"call_{fallback_index}"
    )
    raw_args: Any = None
    if fn is not None and fn.get("arguments") is not None:
        raw_args = fn.get("arguments")
    elif record.get("arguments") is not None:
        raw_args = record.get("arguments")
    elif record.get("args") is not None:
        raw_args = record.get("args")
    elif record.get("input") is not None:
        raw_args = record.get("input")
    return {
        "id": call_id,
        "name": name,
        "arguments": stringify_tool_arguments(raw_args),
    }


def normalize_tool_definitions(tools: Any) -> list[dict[str, Any]] | None:
    """Normalize provider/framework tool schemas to canonical ``ToolDefinition[]``."""
    if not isinstance(tools, (list, tuple)):
        return None
    normalized: list[dict[str, Any]] = []
    for raw in tools:
        record = _as_mapping(raw)
        if record is None and raw is not None:
            extracted: dict[str, Any] = {}
            for key in ("name", "description", "parameters", "args_schema", "function", "type"):
                if hasattr(raw, key):
                    extracted[key] = getattr(raw, key)
            record = extracted or None
        if record is None:
            continue
        fn = _as_mapping(record.get("function"))
        source = fn if fn is not None else record
        name = _first_single_line(
            source.get("name"), record.get("name"), record.get("type")
        )
        if name is None:
            continue
        entry: dict[str, Any] = {"name": name}
        description = source.get("description")
        if not isinstance(description, str):
            description = record.get("description")
        if isinstance(description, str) and description:
            entry["description"] = description
        raw_params = (
            source.get("parameters")
            if source.get("parameters") is not None
            else source.get("input_schema")
            if source.get("input_schema") is not None
            else record.get("parameters")
            if record.get("parameters") is not None
            else record.get("input_schema")
        )
        if raw_params is None:
            args_schema = record.get("args_schema")
            if isinstance(args_schema, Mapping):
                raw_params = args_schema
            elif args_schema is not None:
                schema_fn = getattr(args_schema, "model_json_schema", None) or getattr(
                    args_schema, "schema", None
                )
                if callable(schema_fn):
                    try:
                        raw_params = schema_fn()
                    except Exception:
                        raw_params = None
        params = normalize_json_object(raw_params)
        if params is not None:
            entry["parameters"] = params
        normalized.append(entry)
    return normalized or None


def normalize_documents(documents: Any) -> list[dict[str, Any]] | None:
    """Normalize retrieval/reranker documents to canonical ``Document[]``."""
    if not isinstance(documents, (list, tuple)):
        return None
    normalized: list[dict[str, Any]] = []
    for raw in documents:
        score_override: int | float | None = None
        item = raw
        if (
            isinstance(raw, tuple)
            and len(raw) == 2
            and not isinstance(raw[1], bool)
            and isinstance(raw[1], (int, float))
            and math.isfinite(raw[1])
        ):
            item, score_override = raw[0], raw[1]
        if isinstance(item, str):
            entry: dict[str, Any] = {"content": item}
            if score_override is not None:
                entry["score"] = score_override
            normalized.append(entry)
            continue
        record = _as_mapping(item)
        if record is None and item is not None:
            extracted: dict[str, Any] = {}
            for key in ("id", "content", "page_content", "text", "score", "metadata"):
                if hasattr(item, key):
                    extracted[key] = getattr(item, key)
            record = extracted or None
        if record is None:
            continue
        raw_content = record.get("content")
        if raw_content is None:
            raw_content = record.get("page_content")
        if raw_content is None:
            raw_content = record.get("text")
        if raw_content is None:
            content = ""
        elif isinstance(raw_content, str):
            content = raw_content
        else:
            content = dumps_json(raw_content, separators=(",", ":"))
        entry = {"content": content}
        doc_id = normalize_single_line(record.get("id"))
        if doc_id is not None:
            entry["id"] = doc_id
        metadata = normalize_json_object(record.get("metadata"))
        raw_score = (
            score_override if score_override is not None else record.get("score")
        )
        if raw_score is None and isinstance(metadata, dict):
            raw_score = metadata.get("score")
            if raw_score is None:
                raw_score = metadata.get("relevance_score")
        if (
            not isinstance(raw_score, bool)
            and isinstance(raw_score, (int, float))
            and math.isfinite(raw_score)
        ):
            entry["score"] = raw_score
        if metadata is not None:
            entry["metadata"] = metadata
        normalized.append(entry)
    return normalized


def _role_from_name(name: str) -> str | None:
    lower = name.lower()
    if "human" in lower or lower == "user":
        return "user"
    if "ai" in lower or "assistant" in lower:
        return "assistant"
    if "system" in lower:
        return "system"
    if "developer" in lower:
        return "developer"
    if "tool" in lower or "function" in lower:
        return "tool"
    return None


def _detect_message_role(message: Any, kwargs: Mapping[str, Any] | None = None) -> str:
    sources = (message, kwargs) if kwargs is not None else (message,)
    for source in sources:
        role = source.get("role") if isinstance(source, Mapping) else getattr(source, "role", None)
        if isinstance(role, str) and role.strip():
            lowered = role.strip().lower()
            if lowered in _VALID_MESSAGE_ROLES:
                return lowered
            mapped = _role_from_name(lowered)
            if mapped:
                return mapped

    for source in sources:
        type_val = (
            source.get("type") or source.get("_type")
            if isinstance(source, Mapping)
            else getattr(source, "type", None) or getattr(source, "_type", None)
        )
        get_type = None if isinstance(source, Mapping) else (
            getattr(source, "get_type", None) or getattr(source, "getType", None)
        )
        if callable(get_type):
            try:
                type_val = type_val or get_type()
            except Exception:
                pass
        if isinstance(type_val, str) and type_val.strip():
            lowered = type_val.strip().lower()
            direct = {
                "human": "user",
                "user": "user",
                "ai": "assistant",
                "assistant": "assistant",
                "system": "system",
                "developer": "developer",
                "tool": "tool",
                "function": "tool",
            }.get(lowered)
            if direct:
                return direct
            mapped = _role_from_name(lowered)
            if mapped:
                return mapped

    ids = message.get("id") if isinstance(message, Mapping) else getattr(message, "id", None)
    if isinstance(ids, list) and ids:
        mapped = _role_from_name(str(ids[-1]))
        if mapped:
            return mapped

    if not isinstance(message, Mapping):
        mapped = _role_from_name(type(message).__name__)
        if mapped:
            return mapped

    return "user"


def _raw_tool_calls_from_message(
    message: Any, kwargs: Mapping[str, Any] | None = None
) -> list[Any]:
    extracted: list[Any] = []
    sources: list[Any] = [message]
    if kwargs is not None:
        sources.append(kwargs)
    for source in list(sources):
        additional = (
            source.get("additional_kwargs")
            if isinstance(source, Mapping)
            else getattr(source, "additional_kwargs", None)
        )
        if isinstance(additional, Mapping):
            sources.append(additional)

    for source in sources:
        for key in ("tool_calls", "toolCalls"):
            val = source.get(key) if isinstance(source, Mapping) else getattr(source, key, None)
            if isinstance(val, list) and val:
                extracted.extend(val)
                return extracted
    return extracted


def _extract_embedded_tool_use_parts(content: Any) -> list[Any]:
    if not isinstance(content, list):
        return []
    calls: list[Any] = []
    for part in content:
        record = _as_mapping(part)
        if record is None:
            continue
        if record.get("type") in ("tool_use", "tool-call", "tool_call"):
            calls.append(record)
    return calls


def _extract_embedded_tool_result_parts(content: Any) -> list[Mapping[str, Any]]:
    if not isinstance(content, list):
        return []
    results: list[Mapping[str, Any]] = []
    for part in content:
        record = _as_mapping(part)
        if record is None:
            continue
        if record.get("type") in ("tool_result", "tool-result"):
            results.append(record)
    return results


def _build_tool_result_message(
    *,
    raw_call_id: Any,
    raw_name: Any,
    raw_content: Any,
    explicit_is_error: bool | None,
    raw_status: Any,
    raw_artifact: Any,
    known_names: dict[str, str],
    failed_ids: set[str],
    fallback_index: int,
) -> dict[str, Any]:
    call_id = normalize_tool_call_id(raw_call_id) or f"call_{fallback_index}"
    name = (
        normalize_single_line(raw_name)
        or normalize_single_line(known_names.get(call_id))
        or "unknown_tool"
    )
    content_str = stringify_tool_content(raw_content)
    if explicit_is_error is True or raw_status == "error" or call_id in failed_ids:
        is_error = True
    elif explicit_is_error is False:
        is_error = False
    else:
        is_error = bool(
            tool_result_error(raw_content) is not None
            or (raw_artifact is not None and tool_result_error(raw_artifact) is not None)
            or (content_str != "" and tool_result_error(content_str) is not None)
        )
    return {
        "role": "tool",
        "tool_call_id": call_id,
        "name": name,
        "content": content_str,
        "is_error": is_error,
    }


def _normalize_single_chat_message(
    message: Any,
    *,
    known_names: dict[str, str],
    failed_ids: set[str],
    collapse_text_only: bool,
    index: int,
) -> list[dict[str, Any]]:
    if isinstance(message, str):
        return [{"role": "user", "content": message}]

    kwargs_raw = (
        message.get("kwargs")
        if isinstance(message, Mapping)
        else getattr(message, "kwargs", None)
    )
    kwargs = kwargs_raw if isinstance(kwargs_raw, Mapping) else None

    role = _detect_message_role(message, kwargs)

    if isinstance(message, Mapping) and "content" in message:
        raw_content = message["content"]
    elif kwargs is not None and "content" in kwargs:
        raw_content = kwargs["content"]
    else:
        raw_content = getattr(message, "content", None)

    if role == "tool":
        raw_call_id = (
            (message.get("tool_call_id") if isinstance(message, Mapping) else getattr(message, "tool_call_id", None))
            or (message.get("toolCallId") if isinstance(message, Mapping) else getattr(message, "toolCallId", None))
            or (message.get("call_id") if isinstance(message, Mapping) else getattr(message, "call_id", None))
            or (kwargs.get("tool_call_id") if kwargs else None)
            or (kwargs.get("toolCallId") if kwargs else None)
        )
        raw_name = (
            (message.get("name") if isinstance(message, Mapping) else getattr(message, "name", None))
            or (kwargs.get("name") if kwargs else None)
        )
        raw_status = (
            (message.get("status") if isinstance(message, Mapping) else getattr(message, "status", None))
            or (kwargs.get("status") if kwargs else None)
        )
        raw_artifact = (
            (message.get("artifact") if isinstance(message, Mapping) else getattr(message, "artifact", None))
            or (kwargs.get("artifact") if kwargs else None)
        )
        explicit_err: bool | None = None
        for key in ("is_error", "isError"):
            val = (
                message.get(key)
                if isinstance(message, Mapping)
                else getattr(message, key, None)
            )
            if isinstance(val, bool):
                explicit_err = val
                break
        if explicit_err is None and kwargs is not None:
            for key in ("is_error", "isError"):
                val = kwargs.get(key)
                if isinstance(val, bool):
                    explicit_err = val
                    break
        return [
            _build_tool_result_message(
                raw_call_id=raw_call_id,
                raw_name=raw_name,
                raw_content=raw_content,
                explicit_is_error=explicit_err,
                raw_status=raw_status,
                raw_artifact=raw_artifact,
                known_names=known_names,
                failed_ids=failed_ids,
                fallback_index=index,
            )
        ]

    # Split embedded tool_result content blocks into 1-to-1 canonical tool messages.
    embedded_results = _extract_embedded_tool_result_parts(raw_content)
    if embedded_results:
        out: list[dict[str, Any]] = []
        remaining_content = normalize_content_blocks(
            raw_content, collapse_text_only=collapse_text_only
        )
        if remaining_content:
            out.append({"role": role, "content": remaining_content})
        for r_idx, part in enumerate(embedded_results):
            explicit_err = (
                part["is_error"]
                if isinstance(part.get("is_error"), bool)
                else part["isError"]
                if isinstance(part.get("isError"), bool)
                else None
            )
            part_content = (
                part.get("content")
                if "content" in part
                else part.get("output")
                if "output" in part
                else part.get("result")
            )
            out.append(
                _build_tool_result_message(
                    raw_call_id=part.get("tool_call_id")
                    or part.get("toolCallId")
                    or part.get("tool_use_id")
                    or part.get("call_id"),
                    raw_name=part.get("name") or part.get("toolName"),
                    raw_content=part_content,
                    explicit_is_error=explicit_err,
                    raw_status=part.get("status"),
                    raw_artifact=None,
                    known_names=known_names,
                    failed_ids=failed_ids,
                    fallback_index=index * 100 + r_idx,
                )
            )
        return out

    if role == "assistant":
        raw_calls = _raw_tool_calls_from_message(message, kwargs)
        if not raw_calls:
            raw_calls = _extract_embedded_tool_use_parts(raw_content)
        normalized_calls: list[dict[str, Any]] = []
        for c_idx, raw_call in enumerate(raw_calls):
            tc = normalize_tool_call(raw_call, fallback_index=c_idx)
            if tc is not None:
                normalized_calls.append(tc)
                known_names[tc["id"]] = tc["name"]
        content_value = normalize_content_blocks(
            raw_content, collapse_text_only=collapse_text_only
        )
        msg: dict[str, Any] = {"role": "assistant", "content": content_value}
        if normalized_calls:
            msg["tool_calls"] = normalized_calls
        return [msg]

    return [
        {
            "role": role,
            "content": normalize_content_blocks(
                raw_content, collapse_text_only=collapse_text_only
            ),
        }
    ]


def normalize_canonical_messages(
    messages: Any,
    *,
    tool_call_names: Mapping[str, str] | None = None,
    failed_tool_call_ids: Iterable[str] | None = None,
    collapse_text_only: bool = False,
) -> list[dict[str, Any]] | None:
    """Normalize a list of chat messages into canonical v1 ``CanonicalMessage[]``."""
    if not isinstance(messages, (list, tuple)):
        return None
    known_names = dict(tool_call_names or {})
    failed_ids = set(failed_tool_call_ids or ())
    result: list[dict[str, Any]] = []
    for idx, message in enumerate(messages):
        result.extend(
            _normalize_single_chat_message(
                message,
                known_names=known_names,
                failed_ids=failed_ids,
                collapse_text_only=collapse_text_only,
                index=idx,
            )
        )
    return result


def _merge_assistant_content(
    parts: list[dict[str, Any]],
) -> str | list[dict[str, Any]]:
    if not parts:
        return ""
    if all(part["type"] == "text" for part in parts):
        return "".join(part["text"] for part in parts)
    return list(parts)


def _append_content_as_blocks(
    target: list[dict[str, Any]], content: str | list[dict[str, Any]]
) -> None:
    if isinstance(content, str):
        if content:
            target.append({"type": "text", "text": content})
    elif isinstance(content, list):
        target.extend(content)


def _flatten_openai_items(items: list[Any], depth: int = 0) -> list[Any]:
    """Unwrap ChatCompletion / streamed response wrappers into flat items."""
    if depth > 3:
        return items
    flattened: list[Any] = []
    for item in items:
        record = _as_mapping(item)
        if record is None:
            flattened.append(item)
            continue
        if isinstance(record.get("choices"), list) and "role" not in record:
            for choice in record["choices"]:
                choice_map = _as_mapping(choice)
                if choice_map is None:
                    continue
                msg = choice_map.get("message")
                if msg is not None:
                    flattened.append(msg)
            continue
        if (
            isinstance(record.get("output"), list)
            and record.get("type") not in ("function_call_output", "function_call_result")
            and "role" not in record
        ):
            flattened.extend(_flatten_openai_items(record["output"], depth + 1))
            continue
        flattened.append(record)
    return flattened


def normalize_openai_responses_messages(
    items: Any,
    *,
    tool_call_names: Mapping[str, str] | None = None,
    failed_tool_call_ids: Iterable[str] | None = None,
) -> list[dict[str, Any]] | None:
    """Normalize OpenAI Responses / Agents SDK items to canonical ``CanonicalMessage[]``.

    Groups consecutive assistant items (``reasoning``, assistant ``message``,
    ``function_call``) into a single canonical assistant message, and emits
    1-to-1 ``role: "tool"`` messages for ``function_call_output`` /
    ``function_call_result`` with resolved ``name`` and ``is_error``.
    """
    if not isinstance(items, (list, tuple)):
        return None
    flat = _flatten_openai_items(list(items))
    known_names = dict(tool_call_names or {})
    failed_ids = set(failed_tool_call_ids or ())
    result: list[dict[str, Any]] = []

    pending_blocks: list[dict[str, Any]] = []
    pending_calls: list[dict[str, Any]] = []
    has_pending_assistant = False

    def flush_assistant() -> None:
        nonlocal has_pending_assistant
        if not has_pending_assistant:
            return
        msg: dict[str, Any] = {
            "role": "assistant",
            "content": _merge_assistant_content(pending_blocks),
        }
        if pending_calls:
            msg["tool_calls"] = list(pending_calls)
        result.append(msg)
        pending_blocks.clear()
        pending_calls.clear()
        has_pending_assistant = False

    for idx, item in enumerate(flat):
        if isinstance(item, str):
            flush_assistant()
            result.append({"role": "user", "content": item})
            continue

        record = _as_mapping(item)
        if record is None:
            flush_assistant()
            result.append({"role": "user", "content": str(item)})
            continue

        item_type = record.get("type")
        explicit_role = record.get("role")
        explicit_role_clean = (
            explicit_role.strip().lower()
            if isinstance(explicit_role, str) and explicit_role.strip()
            else None
        )

        # Explicit non-assistant input roles always emit directly.
        if explicit_role_clean in ("system", "developer", "user"):
            flush_assistant()
            result.append(
                {
                    "role": explicit_role_clean,
                    "content": normalize_content_blocks(
                        record.get("content"), collapse_text_only=True
                    ),
                }
            )
            continue

        # Tool results: Responses function_call_output/result or chat role=tool.
        if (
            item_type in ("function_call_output", "function_call_result")
            or explicit_role_clean == "tool"
        ):
            flush_assistant()
            raw_call_id = None
            for key in OPENAI_TOOL_CALL_ID_KEYS:
                val = normalize_tool_call_id(record.get(key))
                if val is not None:
                    raw_call_id = val
                    break
            raw_output = (
                record.get("output")
                if "output" in record
                else record.get("content")
            )
            explicit_err = (
                record["is_error"]
                if isinstance(record.get("is_error"), bool)
                else record["isError"]
                if isinstance(record.get("isError"), bool)
                else None
            )
            result.append(
                _build_tool_result_message(
                    raw_call_id=raw_call_id,
                    raw_name=record.get("name"),
                    raw_content=raw_output,
                    explicit_is_error=explicit_err,
                    raw_status=record.get("status"),
                    raw_artifact=None,
                    known_names=known_names,
                    failed_ids=failed_ids,
                    fallback_index=idx,
                )
            )
            continue

        # Responses reasoning item.
        if item_type == "reasoning":
            has_pending_assistant = True
            pending_blocks.append(
                {"type": "reasoning", "text": _extract_reasoning_text(record)}
            )
            continue

        # Responses function_call / custom_tool_call / built-in tool call items.
        if item_type == "function_call":
            call_id_candidate = (
                normalize_tool_call_id(record.get("call_id"))
                or normalize_tool_call_id(record.get("callId"))
                or normalize_tool_call_id(record.get("id"))
            )
            tc = normalize_tool_call(
                {
                    "id": call_id_candidate,
                    "name": record.get("name"),
                    "arguments": record.get("arguments"),
                },
                fallback_index=len(pending_calls),
            )
            if tc is not None:
                has_pending_assistant = True
                pending_calls.append(tc)
                known_names[tc["id"]] = tc["name"]
            continue

        if item_type in (
            "custom_tool_call",
            "mcp_call",
            "web_search_call",
            "file_search_call",
            "code_interpreter_call",
            "computer_call",
            "image_generation_call",
            "local_shell_call",
        ):
            call_id_candidate = (
                normalize_tool_call_id(record.get("call_id"))
                or normalize_tool_call_id(record.get("callId"))
                or normalize_tool_call_id(record.get("id"))
            )
            tool_name_candidate = _first_single_line(
                record.get("name"),
                record.get("tool_name"),
                item_type,
            )
            raw_tool_args = (
                record.get("arguments")
                if record.get("arguments") is not None
                else record.get("input")
                if record.get("input") is not None
                else record.get("action")
                if record.get("action") is not None
                else record.get("queries")
            )
            tc = normalize_tool_call(
                {
                    "id": call_id_candidate,
                    "name": tool_name_candidate,
                    "arguments": raw_tool_args,
                },
                fallback_index=len(pending_calls),
            )
            if tc is not None:
                has_pending_assistant = True
                pending_calls.append(tc)
                known_names[tc["id"]] = tc["name"]
            continue

        if item_type in (
            "custom_tool_call_output",
            "computer_call_output",
            "local_shell_call_output",
        ):
            flush_assistant()
            raw_call_id = None
            for key in OPENAI_TOOL_CALL_ID_KEYS:
                val = normalize_tool_call_id(record.get(key))
                if val is not None:
                    raw_call_id = val
                    break
            raw_output = (
                record.get("output")
                if "output" in record
                else record.get("content")
            )
            explicit_err = (
                record["is_error"]
                if isinstance(record.get("is_error"), bool)
                else record["isError"]
                if isinstance(record.get("isError"), bool)
                else None
            )
            result.append(
                _build_tool_result_message(
                    raw_call_id=raw_call_id,
                    raw_name=record.get("name"),
                    raw_content=raw_output,
                    explicit_is_error=explicit_err,
                    raw_status=record.get("status"),
                    raw_artifact=None,
                    known_names=known_names,
                    failed_ids=failed_ids,
                    fallback_index=idx,
                )
            )
            continue

        # Assistant message (Responses message item or Chat Completions assistant).
        if explicit_role_clean == "assistant" or item_type == "message":
            has_pending_assistant = True
            normalized_content = normalize_content_blocks(
                record.get("content"), collapse_text_only=False
            )
            _append_content_as_blocks(pending_blocks, normalized_content)
            raw_calls = _raw_tool_calls_from_message(record)
            if not raw_calls:
                raw_calls = _extract_embedded_tool_use_parts(record.get("content"))
            for raw_call in raw_calls:
                tc = normalize_tool_call(raw_call, fallback_index=len(pending_calls))
                if tc is not None:
                    pending_calls.append(tc)
                    known_names[tc["id"]] = tc["name"]
            continue

        # Skip non-message Responses protocol items (e.g., item_reference, mcp_list_tools)
        # that carry neither a message role nor content.
        if (
            isinstance(item_type, str)
            and explicit_role_clean is None
            and "content" not in record
        ):
            continue

        # Fallback: normalize via standard chat message path.
        flush_assistant()
        result.extend(
            _normalize_single_chat_message(
                record,
                known_names=known_names,
                failed_ids=failed_ids,
                collapse_text_only=True,
                index=idx,
            )
        )

    flush_assistant()
    return result
