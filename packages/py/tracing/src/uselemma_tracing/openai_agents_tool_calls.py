"""Recover OpenAI Agents tool call IDs from generation outputs."""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from .serialize import dumps_json
from .tool_call_id import OPENAI_TOOL_CALL_ID_KEYS, resolve_tool_call_id_from_sources

_OBJECT_KEYS = (
    "type",
    "name",
    "call_id",
    "callId",
    "id",
    "arguments",
    "args",
    "tool_calls",
    "function",
    "choices",
    "message",
    "output",
)


@dataclass
class PendingToolCall:
    call_id: str | None
    name: str
    arguments_key: str | None
    generation_span_id: str
    parent_id: str | None
    generation_seq: int


def _non_empty_name(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed or None


def _as_mapping(item: Any) -> Mapping[str, Any] | None:
    if isinstance(item, Mapping):
        return item
    if item is None or isinstance(item, (str, bytes, int, float, bool, list, tuple)):
        return None
    for method_name in ("model_dump", "dict"):
        dumper = getattr(item, method_name, None)
        if callable(dumper):
            try:
                dumped = dumper()
                if isinstance(dumped, Mapping):
                    return dumped
            except Exception:
                pass
    extracted: dict[str, Any] = {}
    for key in _OBJECT_KEYS:
        if hasattr(item, key):
            extracted[key] = getattr(item, key)
    return extracted or None


def canonical_tool_arguments(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        trimmed = value.strip()
        if not trimmed:
            return None
        try:
            parsed = json.loads(trimmed)
        except json.JSONDecodeError:
            return trimmed
        try:
            return dumps_json(parsed, separators=(",", ":"), sort_keys=True)
        except Exception:
            return trimmed
    try:
        return dumps_json(value, separators=(",", ":"), sort_keys=True)
    except Exception:
        try:
            return str(value)
        except Exception:
            return None


def direct_tool_call_id(data: Mapping[str, Any]) -> str | None:
    return resolve_tool_call_id_from_sources((data,), OPENAI_TOOL_CALL_ID_KEYS)


def _append_chat_tool_calls(
    tool_calls: list[Any],
    extracted: list[PendingToolCall],
    *,
    generation_span_id: str,
    parent_id: str | None,
    generation_seq: int,
) -> None:
    for tool_call in tool_calls:
        call_record = _as_mapping(tool_call)
        if not call_record:
            continue
        fn = _as_mapping(call_record.get("function"))
        name = _non_empty_name(
            (fn.get("name") if fn else None) or call_record.get("name")
        )
        if not name:
            continue
        raw_args = (
            fn.get("arguments")
            if fn and fn.get("arguments") is not None
            else call_record.get("arguments")
            if call_record.get("arguments") is not None
            else call_record.get("args")
        )
        extracted.append(
            PendingToolCall(
                call_id=resolve_tool_call_id_from_sources(
                    (call_record,), ("id", "call_id", "callId")
                ),
                name=name,
                arguments_key=canonical_tool_arguments(raw_args),
                generation_span_id=generation_span_id,
                parent_id=parent_id,
                generation_seq=generation_seq,
            )
        )


def _collect_pending_from_items(
    items: list[Any],
    extracted: list[PendingToolCall],
    *,
    generation_span_id: str,
    parent_id: str | None,
    generation_seq: int,
    depth: int,
) -> None:
    if depth > 3:
        return
    for item in items:
        record = _as_mapping(item)
        if not record:
            continue

        if record.get("type") == "function_call":
            name = _non_empty_name(record.get("name"))
            if name:
                extracted.append(
                    PendingToolCall(
                        call_id=resolve_tool_call_id_from_sources(
                            (record,), ("call_id", "callId")
                        ),
                        name=name,
                        arguments_key=canonical_tool_arguments(
                            record.get("arguments")
                        ),
                        generation_span_id=generation_span_id,
                        parent_id=parent_id,
                        generation_seq=generation_seq,
                    )
                )
            continue

        tool_calls = record.get("tool_calls")
        if isinstance(tool_calls, list):
            _append_chat_tool_calls(
                tool_calls,
                extracted,
                generation_span_id=generation_span_id,
                parent_id=parent_id,
                generation_seq=generation_seq,
            )

        # ChatCompletion objects carry choices[*].message.tool_calls.
        choices = record.get("choices")
        if isinstance(choices, list):
            for choice in choices:
                choice_record = _as_mapping(choice)
                if not choice_record:
                    continue
                message = _as_mapping(choice_record.get("message"))
                choice_tool_calls = (
                    message.get("tool_calls")
                    if message and isinstance(message.get("tool_calls"), list)
                    else choice_record.get("tool_calls")
                    if isinstance(choice_record.get("tool_calls"), list)
                    else None
                )
                if choice_tool_calls:
                    _append_chat_tool_calls(
                        choice_tool_calls,
                        extracted,
                        generation_span_id=generation_span_id,
                        parent_id=parent_id,
                        generation_seq=generation_seq,
                    )

        # Streamed OpenAIChatCompletionsModel stores [final_response.model_dump()]
        # where the nested "output" list holds function_call items.
        nested_output = record.get("output")
        if isinstance(nested_output, list):
            _collect_pending_from_items(
                nested_output,
                extracted,
                generation_span_id=generation_span_id,
                parent_id=parent_id,
                generation_seq=generation_seq,
                depth=depth + 1,
            )


def extract_pending_tool_calls(
    output_messages: Any,
    *,
    generation_span_id: str,
    parent_id: str | None,
    generation_seq: int,
) -> list[PendingToolCall]:
    """Extract tool call slots from a completed generation/response output list.

    Slots with missing or blank ``call_id`` are retained with ``call_id=None`` so
    they consume their own slot instead of shifting a later sibling's ``call_id``.
    """
    if not isinstance(output_messages, list) or not output_messages:
        return []
    extracted: list[PendingToolCall] = []
    _collect_pending_from_items(
        output_messages,
        extracted,
        generation_span_id=generation_span_id,
        parent_id=parent_id,
        generation_seq=generation_seq,
        depth=0,
    )
    return extracted


def consume_matching_tool_call_id(
    pending: list[PendingToolCall],
    *,
    tool_name: Any,
    raw_input: Any,
    parent_id: str | None,
    ancestor_ids: Iterable[str],
    direct_call_id: str | None,
) -> str | None:
    if direct_call_id:
        for index, entry in enumerate(pending):
            if entry.call_id == direct_call_id:
                pending.pop(index)
                break
        return direct_call_id

    name = _non_empty_name(tool_name)
    if not name or not pending:
        return None

    args_key = canonical_tool_arguments(raw_input)

    scopes = []
    if parent_id is not None:
        scopes.append(lambda entry, pid=parent_id: entry.generation_span_id == pid)
    scopes.append(lambda entry, pid=parent_id: entry.parent_id == pid)
    for ancestor_id in ancestor_ids:
        scopes.append(
            lambda entry, aid=ancestor_id: entry.generation_span_id == aid
            or entry.parent_id == aid
        )

    for in_scope in scopes:
        candidate_indices = [
            index
            for index, entry in enumerate(pending)
            if entry.name == name and in_scope(entry)
        ]
        if not candidate_indices:
            continue

        # Prefer the most recent generation within this scope, FIFO inside each generation.
        candidate_indices.sort(key=lambda idx: (-pending[idx].generation_seq, idx))

        if args_key is not None:
            for index in candidate_indices:
                if pending[index].arguments_key == args_key:
                    return pending.pop(index).call_id

        return pending.pop(candidate_indices[0]).call_id

    return None
