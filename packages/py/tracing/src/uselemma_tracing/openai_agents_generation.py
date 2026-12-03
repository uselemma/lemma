"""OpenAI Agents generation fields from one normalized response object."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from .canonical import (
    normalize_finish_reason,
    normalize_openai_responses_messages,
    normalize_tool_definitions,
)
from .usage import normalize_token_usage

_RESPONSE_SETTING_KEYS = (
    "temperature",
    "top_p",
    "max_output_tokens",
    "max_tool_calls",
    "tool_choice",
    "parallel_tool_calls",
    "truncation",
    "reasoning",
    "text",
    "service_tier",
)


def response_mapping(data: dict[str, Any]) -> dict[str, Any] | None:
    """The Responses object on span data, whether the SDK used response or _response."""
    response = data.get("response")
    if response is None:
        response = data.get("_response")
    if response is None:
        return None
    return as_response_dict(response)


def as_response_dict(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict):
        return dict(value)
    if value is None or isinstance(value, (str, int, float, bool, list, tuple)):
        return None
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        try:
            dumped = model_dump()
        except Exception:
            dumped = None
        if isinstance(dumped, dict):
            return dumped
    mapping: dict[str, Any] = {}
    for key in (
        "model",
        "instructions",
        "output",
        "output_text",
        "tools",
        "usage",
        "status",
        "error",
        "incomplete_details",
        "finish_reason",
        *_RESPONSE_SETTING_KEYS,
    ):
        if hasattr(value, key):
            mapping[key] = getattr(value, key)
    return mapping or None


# Message bodies a response or generation span already stores as canonical messages.
_RESPONSE_BODY_KEYS = ("output", "output_text", "instructions", "input")


def span_data_for_attribute(data: dict[str, Any]) -> dict[str, Any]:
    """Span data for the ``openai.agents.span_data`` attribute, without prompt bodies."""
    copy = dict(data)
    copy.pop("_input", None)
    if copy.get("type") in {"response", "generation"}:
        for key in _RESPONSE_BODY_KEYS:
            copy.pop(key, None)
    for key in ("response", "_response"):
        if key not in copy:
            continue
        response = as_response_dict(copy[key])
        if response is None:
            continue
        for body_key in _RESPONSE_BODY_KEYS:
            response.pop(body_key, None)
        copy[key] = response
    return copy


def _instructions_text(value: Any) -> str | None:
    if isinstance(value, str) and value:
        return value
    return None


def _is_same_system_message(message: Any, instructions: str) -> bool:
    return (
        isinstance(message, dict)
        and message.get("role") == "system"
        and message.get("content") == instructions
    )


def _input_messages(
    input_value: Any,
    response: dict[str, Any] | None,
    *,
    tool_call_names: Mapping[str, str] | None = None,
    failed_tool_call_ids: Iterable[str] | None = None,
) -> list[dict[str, Any]] | None:
    instructions = _instructions_text(
        None if response is None else response.get("instructions")
    )
    raw_items: list[Any] | None = None
    if isinstance(input_value, list):
        raw_items = list(input_value)
    elif isinstance(input_value, str) and input_value:
        raw_items = [{"role": "user", "content": input_value}]

    if instructions is not None:
        if raw_items is None:
            raw_items = [{"role": "system", "content": instructions}]
        elif not any(
            _is_same_system_message(message, instructions) for message in raw_items
        ):
            raw_items = [{"role": "system", "content": instructions}, *raw_items]

    if raw_items is None:
        return None
    normalized = normalize_openai_responses_messages(
        raw_items,
        tool_call_names=tool_call_names,
        failed_tool_call_ids=failed_tool_call_ids,
    )
    return normalized or None


def _tools(
    data: dict[str, Any], response: dict[str, Any] | None
) -> list[dict[str, Any]] | None:
    raw = None
    if response is not None and response.get("tools") is not None:
        raw = response.get("tools")
    elif data.get("tools") is not None:
        raw = data.get("tools")
    return normalize_tool_definitions(raw)


def _invocation_parameters(data: dict[str, Any], response: dict[str, Any] | None) -> Any:
    if data.get("model_config") is not None:
        return data.get("model_config")
    if response is None:
        return None
    settings = {
        key: response.get(key)
        for key in _RESPONSE_SETTING_KEYS
        if response.get(key) is not None
    }
    return settings or None


def _raw_output_messages(
    data: dict[str, Any], response: dict[str, Any] | None
) -> list[Any] | None:
    span_type = data.get("type")
    if span_type not in {"generation", "response"}:
        return None
    if span_type == "generation" and isinstance(data.get("output"), list):
        return data.get("output")
    if response is not None and isinstance(response.get("output"), list):
        return response.get("output")
    if isinstance(data.get("output"), list):
        return data.get("output")
    if response is not None and isinstance(response.get("output_text"), str):
        return [{"role": "assistant", "content": response["output_text"]}]
    return None


def _output_messages(
    raw_output: list[Any] | None,
    *,
    tool_call_names: Mapping[str, str] | None = None,
    failed_tool_call_ids: Iterable[str] | None = None,
) -> list[dict[str, Any]] | None:
    if raw_output is None:
        return None
    normalized = normalize_openai_responses_messages(
        raw_output,
        tool_call_names=tool_call_names,
        failed_tool_call_ids=failed_tool_call_ids,
    )
    return normalized or None


def _finish_reason(
    data: dict[str, Any],
    response: dict[str, Any] | None,
    output_messages: list[dict[str, Any]] | None,
) -> str | None:
    direct = normalize_finish_reason(data.get("finish_reason"))
    if direct is not None:
        return direct
    if response is not None:
        resp_direct = normalize_finish_reason(response.get("finish_reason"))
        if resp_direct is not None:
            return resp_direct
        status = response.get("status")
        if status == "incomplete":
            details = response.get("incomplete_details")
            reason = details.get("reason") if isinstance(details, Mapping) else None
            return normalize_finish_reason(reason) or "length"
        if status == "failed":
            return "error"
        if status == "cancelled" or status == "canceled":
            return "error"
    if output_messages and any(
        isinstance(msg, dict) and msg.get("tool_calls") for msg in output_messages
    ):
        return "tool_calls"
    if response is not None and response.get("status") == "completed":
        return "stop"
    return None


def _usage(
    data: dict[str, Any], response: dict[str, Any] | None
) -> dict[str, int] | None:
    direct = normalize_token_usage(data.get("usage"))
    if direct is not None:
        return direct
    if response is None:
        return None
    return normalize_token_usage(response.get("usage"))


def generation_snapshot(
    data: dict[str, Any],
    input_value: Any,
    *,
    tool_call_names: Mapping[str, str] | None = None,
    failed_tool_call_ids: Iterable[str] | None = None,
) -> dict[str, Any]:
    """One read of the response object for messages, tools, settings, and usage."""
    response = response_mapping(data)
    fields: dict[str, Any] = {}
    messages = _input_messages(
        input_value,
        response,
        tool_call_names=tool_call_names,
        failed_tool_call_ids=failed_tool_call_ids,
    )
    if messages is not None:
        fields["llm_input_messages"] = messages
    parameters = _invocation_parameters(data, response)
    if parameters is not None:
        fields["invocation_parameters"] = parameters
    tools = _tools(data, response)
    if tools is not None:
        fields["tools"] = tools
    raw_output_messages = _raw_output_messages(data, response)
    output_messages = _output_messages(
        raw_output_messages,
        tool_call_names=tool_call_names,
        failed_tool_call_ids=failed_tool_call_ids,
    )
    finish_reason = _finish_reason(data, response, output_messages)
    if finish_reason is not None:
        fields["finish_reason"] = finish_reason
    return {
        "response": response,
        "fields": fields,
        "raw_output_messages": raw_output_messages,
        "output_messages": output_messages,
        "usage": _usage(data, response),
    }


def reply_from_response(
    data: dict[str, Any],
    response: dict[str, Any] | None,
    flatten,
) -> Any:
    """Reply text from the normalized response.

    A value that is not a mapping stays the span output, which is how
    non-object SDK payloads were recorded.
    """
    if response is None:
        raw = data.get("response")
        if raw is None:
            raw = data.get("_response")
        if raw is None:
            return flatten(data.get("output"))
        if isinstance(raw, (str, int, float, bool)):
            return raw
        return str(raw)
    if isinstance(response.get("output_text"), str):
        return response["output_text"]
    if isinstance(response.get("output"), list):
        return flatten(response["output"])
    return response
