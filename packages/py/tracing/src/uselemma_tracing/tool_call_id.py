"""Shared tool call ID normalization and extraction helpers."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

TOOL_CALL_ID_KEYS: tuple[str, ...] = ("tool_call_id", "toolCallId")
OPENAI_TOOL_CALL_ID_KEYS: tuple[str, ...] = (
    "call_id",
    "callId",
    "tool_call_id",
    "toolCallId",
)

_CONTROL_CHARS = ("\r", "\n", "\t")


def normalize_tool_call_id(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or any(char in trimmed for char in _CONTROL_CHARS):
        return None
    return trimmed


def resolve_tool_call_id_from_sources(
    sources: Sequence[Any],
    keys: Sequence[str] = TOOL_CALL_ID_KEYS,
) -> str | None:
    """Resolve the first non-blank tool call id from candidate mappings or objects."""
    for source in sources:
        if source is None or isinstance(
            source, (str, bytes, int, float, bool, list, tuple)
        ):
            continue
        if isinstance(source, Mapping):
            for key in keys:
                normalized = normalize_tool_call_id(source.get(key))
                if normalized:
                    return normalized
            continue
        for key in keys:
            normalized = normalize_tool_call_id(getattr(source, key, None))
            if normalized:
                return normalized
    return None
