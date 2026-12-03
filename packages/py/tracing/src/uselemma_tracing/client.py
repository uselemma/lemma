from __future__ import annotations

import asyncio
import copy
import gzip as gzip_lib
import heapq
import inspect
import logging
import math
import os
import urllib.error
import urllib.request
import uuid
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from importlib.metadata import PackageNotFoundError, version as package_version
from typing import TYPE_CHECKING, Any, Callable, Literal, TypeVar

from .canonical import (
    SCHEMA_VERSION,
    SPAN_TYPES,
    FinishReason,
    SpanType,
    normalize_canonical_messages,
    normalize_documents,
    normalize_environment,
    normalize_finish_reason,
    normalize_json_object,
    normalize_single_line_string,
    normalize_tags,
    normalize_tool_definitions,
)
from .payload import (
    BeforeSend,
    apply_before_send,
    apply_payload_cap,
    apply_span_content_dedup,
    encode_payload,
    id_string,
)
from .debug_delivery import (
    EXPECTED_INGEST_SUCCESS_STATUS,
    INGEST_PATH,
    PRODUCTION_BASE_URL,
    api_key_suffix,
    build_config_warnings,
    pick_response_headers,
    smoke_test_confirm_hint,
)
from .debug_mode import (
    _lemma_debug,
    _note_debug_verify_removed_once,
    is_debug_mode_enabled,
    is_debug_verify_enabled,
)
from .delivery import (
    INGEST_MAX_ATTEMPTS,
    INGEST_REQUEST_TIMEOUT_SECONDS,
    INGEST_STRICT_ATTEMPTS,
    Delivered,
    DeliveryFailure,
    deliver,
    failed_before_sending,
    ingest_failure_hints,
)
from . import off_loop
from .dropped_traces import report_dropped_trace
from .error_message import describe_error as _describe_error
from .error_message import failure_message as _failure_message
from .release import normalize_release
from .tool_call_id import normalize_tool_call_id
from .usage import normalize_token_usage

if TYPE_CHECKING:
    from .turn import AttachedTurn, TurnHandle

T = TypeVar("T")
Status = Literal["OK", "ERROR"]

_SDK_LANGUAGE = "python"
_SDK_LANGUAGE_ATTR = "lemma.sdk.language"
_SDK_INTEGRATION_ATTR = "lemma.sdk.integration"

try:
    _SDK_VERSION = package_version("uselemma-tracing")
except PackageNotFoundError:
    _SDK_VERSION = "unknown"

_SDK_USER_AGENT = f"uselemma-tracing/{_SDK_VERSION}"

logger = logging.getLogger(__name__)


def _merge_sdk_user_agent(headers: dict[str, str]) -> dict[str, str]:
    return {"User-Agent": _SDK_USER_AGENT, **headers}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_datetime(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _iso(value: datetime | str | None) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        trimmed = value.strip()
        parsed = _parse_datetime(trimmed)
        if parsed is None:
            return None
        # Preserve original RFC 3339 string when it already carries an offset;
        # otherwise emit normalized UTC with trailing Z.
        raw_dt = _parse_raw_datetime(trimmed)
        if raw_dt is not None and raw_dt.tzinfo is not None:
            return trimmed
        return parsed.isoformat().replace("+00:00", "Z")
    return _utc_datetime(value).isoformat().replace("+00:00", "Z")


def _compact(payload: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in payload.items() if value is not None}


def _duration_ms(
    start: datetime | str | None, end: datetime | str | None
) -> int | None:
    if isinstance(start, str):
        start = _parse_datetime(start)
    elif isinstance(start, datetime):
        start = _utc_datetime(start)
    if isinstance(end, str):
        end = _parse_datetime(end)
    elif isinstance(end, datetime):
        end = _utc_datetime(end)
    if not isinstance(start, datetime) or not isinstance(end, datetime):
        return None
    return max(0, int((end - start).total_seconds() * 1000))


def _datetime_or_now(value: datetime | str | None) -> datetime:
    if isinstance(value, datetime):
        return _utc_datetime(value)
    if isinstance(value, str):
        parsed = _parse_datetime(value)
        if parsed is not None:
            return parsed
    return _now()


def _parse_raw_datetime(value: str) -> datetime | None:
    trimmed = value.strip()
    if not trimmed or ("T" not in trimmed and "t" not in trimmed and " " not in trimmed):
        return None
    try:
        return datetime.fromisoformat(trimmed.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None


def _parse_datetime(value: str) -> datetime | None:
    parsed = _parse_raw_datetime(value)
    if parsed is None:
        return None
    return _utc_datetime(parsed)


def _first_single_line(*values: Any) -> str | None:
    for value in values:
        normalized = normalize_single_line_string(value)
        if normalized is not None:
            return normalized
    return None


def _sanitize_name(value: Any, fallback: str) -> str:
    if isinstance(value, str):
        collapsed = value.replace("\r", " ").replace("\n", " ").strip()
        if collapsed:
            return collapsed
    return fallback


def _non_negative_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
        return value
    return None


def _non_empty_str(value: Any) -> str | None:
    if isinstance(value, str) and value:
        return value
    return None


def _normalize_span_type(value: Any) -> SpanType:
    if isinstance(value, str) and value in SPAN_TYPES:
        return value  # type: ignore[return-value]
    return "span"


def _debug_span_summary(
    span: dict[str, Any], index: int | None = None
) -> dict[str, Any]:
    return _compact(
        {
            "index": index,
            "id": span.get("id"),
            "parent_id": span.get("parent_id"),
            "name": span.get("name"),
            "type": span.get("type"),
            "status": span.get("status"),
            "duration_ms": span.get("duration_ms"),
            "model": span.get("model"),
            "has_input": "input" in span or "llm_input_messages" in span,
            "has_output": "output" in span or "llm_output_messages" in span,
            "has_error": bool(span.get("error")),
        }
    )


def _span_attributes(
    attributes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Keep caller custom attributes plus SDK language/integration metadata.

    Canonical v1 spans emit typed top-level fields instead of pre-flattening
    native LLM, tool, embedding, or reranker fields into ``attributes``.
    """
    caller = dict(attributes) if isinstance(attributes, dict) else {}
    integration = caller.get(_SDK_INTEGRATION_ATTR)
    if not isinstance(integration, str) or not integration.strip():
        integration = "manual"
    else:
        integration = integration.strip()

    attrs = dict(caller)
    attrs[_SDK_LANGUAGE_ATTR] = _SDK_LANGUAGE
    attrs[_SDK_INTEGRATION_ATTR] = integration
    return attrs


def _resolve_usage(usage: Any = None) -> dict[str, int] | None:
    return normalize_token_usage(usage)


def _inline_usage_dict(
    *,
    input_tokens: int | float | None = None,
    output_tokens: int | float | None = None,
    cache_read_input_tokens: int | float | None = None,
    cache_creation_input_tokens: int | float | None = None,
    reasoning_output_tokens: int | float | None = None,
    audio_input_tokens: int | float | None = None,
    audio_output_tokens: int | float | None = None,
) -> dict[str, Any] | None:
    return (
        _compact(
            {
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "cache_read_input_tokens": cache_read_input_tokens,
                "cache_creation_input_tokens": cache_creation_input_tokens,
                "reasoning_output_tokens": reasoning_output_tokens,
                "audio_input_tokens": audio_input_tokens,
                "audio_output_tokens": audio_output_tokens,
            }
        )
        or None
    )


def _span_build_kwargs(trace: "TraceContext", payload: dict[str, Any]) -> dict[str, Any]:
    params = inspect.signature(trace._build_span).parameters
    return {key: value for key, value in payload.items() if key in params}


@dataclass
class SpanHandle:
    trace: "TraceContext"
    name: str
    input: Any = None
    metadata: dict[str, Any] | None = None
    attributes: dict[str, Any] | None = None
    type: SpanType = "span"
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    parent_id: str | None = None
    started_at: datetime = field(default_factory=_now)
    model: str | None = None
    tool_name: str | None = None
    llm_provider: str | None = None
    llm_invocation_parameters: Any = None
    llm_input_messages: list[Any] | None = None
    llm_tools: Any = None
    usage: dict[str, int | float] | None = None
    payload: dict[str, Any] | None = None
    ended: bool = False
    user_facing_message: str | None = None
    open_kwargs: dict[str, Any] = field(default_factory=dict, repr=False)
    tool_call_id: str | None = None
    provider: str | None = None
    invocation_parameters: Any = None
    tools: Any = None
    finish_reason: str | None = None
    time_to_first_token_ms: int | float | None = None
    retrieval_documents: list[Any] | None = None
    reranker_input_documents: list[Any] | None = None
    reranker_output_documents: list[Any] | None = None
    guardrail_triggered: bool | None = None

    def end(self, **kwargs: Any) -> None:
        if self.ended:
            return
        self.ended = True
        usage = kwargs.get("usage")
        resolved_usage = _resolve_usage(
            usage
            if usage is not None
            else _inline_usage_dict(
                input_tokens=kwargs.get("input_tokens"),
                output_tokens=kwargs.get("output_tokens"),
                cache_read_input_tokens=kwargs.get("cache_read_input_tokens"),
                cache_creation_input_tokens=kwargs.get("cache_creation_input_tokens"),
                reasoning_output_tokens=kwargs.get("reasoning_output_tokens"),
                audio_input_tokens=kwargs.get("audio_input_tokens"),
                audio_output_tokens=kwargs.get("audio_output_tokens"),
            )
            or self.usage
        )
        merged = {
            "name": self.name,
            "input": self.input,
            "metadata": self.metadata,
            "attributes": self.attributes,
            "model": self.model,
            "tool_name": self.tool_name,
            "tool_call_id": self.tool_call_id,
            "user_facing_message": self.user_facing_message,
            "provider": self.provider,
            "llm_provider": self.llm_provider,
            "invocation_parameters": self.invocation_parameters,
            "llm_invocation_parameters": self.llm_invocation_parameters,
            "llm_input_messages": self.llm_input_messages,
            "tools": self.tools,
            "llm_tools": self.llm_tools,
            "finish_reason": self.finish_reason,
            "time_to_first_token_ms": self.time_to_first_token_ms,
            "retrieval_documents": self.retrieval_documents,
            "reranker_input_documents": self.reranker_input_documents,
            "reranker_output_documents": self.reranker_output_documents,
            "guardrail_triggered": self.guardrail_triggered,
            "id": self.id,
            "parent_id": self.parent_id,
            "type": self.type,
            "started_at": self.started_at,
            **self.open_kwargs,
            **kwargs,
            "usage": resolved_usage,
            "ended_at": kwargs.get("ended_at") or _now(),
            "open_span": False,
        }
        if merged.get("metadata") is None:
            merged["metadata"] = self.metadata
        if merged.get("attributes") is None:
            merged["attributes"] = self.attributes
        if not merged.get("model"):
            merged["model"] = self.model
        if not merged.get("tool_name"):
            merged["tool_name"] = self.tool_name
        if not normalize_tool_call_id(merged.get("tool_call_id")):
            merged["tool_call_id"] = self.tool_call_id
        if merged.get("user_facing_message") is None:
            merged["user_facing_message"] = self.user_facing_message
        if merged.get("provider") is None:
            merged["provider"] = self.provider
        if merged.get("llm_provider") is None:
            merged["llm_provider"] = self.llm_provider
        if merged.get("invocation_parameters") is None:
            merged["invocation_parameters"] = self.invocation_parameters
        if merged.get("llm_invocation_parameters") is None:
            merged["llm_invocation_parameters"] = self.llm_invocation_parameters
        if merged.get("tools") is None:
            merged["tools"] = self.tools
        if merged.get("llm_tools") is None:
            merged["llm_tools"] = self.llm_tools
        if merged.get("finish_reason") is None:
            merged["finish_reason"] = self.finish_reason
        if merged.get("time_to_first_token_ms") is None:
            merged["time_to_first_token_ms"] = self.time_to_first_token_ms
        if merged.get("retrieval_documents") is None:
            merged["retrieval_documents"] = self.retrieval_documents
        if merged.get("reranker_input_documents") is None:
            merged["reranker_input_documents"] = self.reranker_input_documents
        if merged.get("reranker_output_documents") is None:
            merged["reranker_output_documents"] = self.reranker_output_documents
        if merged.get("guardrail_triggered") is None:
            merged["guardrail_triggered"] = self.guardrail_triggered
        span = self.trace._build_span(**_span_build_kwargs(self.trace, merged))
        if self.payload is None:
            self.trace.spans.append(span)
            self.payload = span
        else:
            self.payload.clear()
            self.payload.update(span)
        self.trace._debug_span("span ended", self.payload)

    def fail_unfinished(self, error: str, ended_at: datetime) -> None:
        """Close this span as failed if it is still open.

        A no-op once ended, so a completed span is never rewritten. The end is
        never before the start.
        """
        if self.ended:
            return
        start_utc = _utc_datetime(self.started_at)
        closed_at = max(_utc_datetime(ended_at), start_utc)
        self.end(
            status="ERROR",
            error=error,
            ended_at=closed_at,
            duration_ms=_duration_ms(start_utc, closed_at),
        )

    def fill_container_io(self, input_value: Any, output: Any, own_output: bool) -> None:
        """Fill input or output after end() when a child model call finishes later.

        Input is written only while this span still has none. Output is replaced
        when the span did not carry its own output and is not in ERROR status.
        """
        if not self.ended or self.payload is None:
            return
        if self.payload.get("input") is None and input_value is not None:
            self.payload["input"] = input_value
        if (
            not own_output
            and output is not None
            and self.payload.get("status") != "ERROR"
            and self.payload.get("error") is None
        ):
            self.payload["output"] = output

    def ensure_ended_at(self, ended_at: datetime | str) -> None:
        """Extend this span's end when a child finished later.

        Only applies after end() — open parents are left alone so a later end()
        cannot overwrite a premature extension with a shorter duration.
        """
        if not self.ended or self.payload is None:
            return
        next_end = _datetime_or_now(ended_at)
        started = self.payload.get("started_at")
        started_dt = (
            _utc_datetime(started)
            if isinstance(started, datetime)
            else _parse_datetime(started)
            if isinstance(started, str)
            else None
        )
        if started_dt is None:
            return
        current_end = self.payload.get("ended_at")
        current_dt = (
            _utc_datetime(current_end)
            if isinstance(current_end, datetime)
            else _parse_datetime(current_end)
            if isinstance(current_end, str)
            else started_dt
        )
        if current_dt is not None and next_end <= current_dt:
            return
        self.payload["ended_at"] = _iso(next_end)
        self.payload["duration_ms"] = max(
            0, int((next_end - started_dt).total_seconds() * 1000)
        )


@dataclass
class TraceContext:
    name: str
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    input: Any = None
    metadata: dict[str, Any] | None = None
    thread_id: str | None = None
    user_id: str | None = None
    duration_ms: int | None = None
    output_value: Any = None
    error: str | None = None
    spans: list[dict[str, Any]] = field(default_factory=list)
    _handles: dict[str, SpanHandle] = field(default_factory=dict, repr=False, compare=False)
    environment: str | None = None
    tags: list[str] | None = None

    def output(self, value: Any) -> None:
        self.output_value = value

    def fail(self, error: Any) -> None:
        self.error = _failure_message(error)

    def has_span(self, span_id: str) -> bool:
        return any(span.get("id") == span_id for span in self.spans)

    def span_handle(self, span_id: str) -> SpanHandle | None:
        return self._handles.get(span_id)

    def _debug_span(self, event: str, span: dict[str, Any]) -> None:
        _lemma_debug(
            "client",
            event,
            trace_name=self.name,
            span=_debug_span_summary(span),
        )

    def span(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        model: str | None = None,
        provider: str | None = None,
        invocation_parameters: Any = None,
        tools: Any = None,
        finish_reason: FinishReason | str | None = None,
        time_to_first_token_ms: int | float | None = None,
        prompt_template: str | None = None,
        prompt_template_variables: Any = None,
        prompt_template_version: str | None = None,
        tool_name: str | None = None,
        tool_call_id: str | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        llm_provider: str | None = None,
        llm_model_name: str | None = None,
        llm_system: str | None = None,
        llm_invocation_parameters: Any = None,
        llm_input_messages: list[Any] | None = None,
        llm_output_messages: list[Any] | None = None,
        llm_tools: Any = None,
        llm_prompt_template: str | None = None,
        llm_prompt_template_variables: Any = None,
        llm_prompt_template_version: str | None = None,
        user_facing_message: str | None = None,
        tool_description: str | None = None,
        tool_parameters: Any = None,
        retrieval_documents: list[Any] | None = None,
        embedding_model_name: str | None = None,
        embedding_invocation_parameters: Any = None,
        embedding_embeddings: Any = None,
        reranker_model_name: str | None = None,
        reranker_input_documents: list[Any] | None = None,
        reranker_output_documents: list[Any] | None = None,
        guardrail_triggered: bool | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        type: SpanType = "span",
        usage: dict[str, int | float] | None = None,
        input_tokens: int | float | None = None,
        output_tokens: int | float | None = None,
        cache_read_input_tokens: int | float | None = None,
        cache_creation_input_tokens: int | float | None = None,
        reasoning_output_tokens: int | float | None = None,
        audio_input_tokens: int | float | None = None,
        audio_output_tokens: int | float | None = None,
        _debug_event: str = "span recorded",
    ) -> None:
        resolved_usage = _resolve_usage(
            usage
            if usage is not None
            else _inline_usage_dict(
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_input_tokens=cache_read_input_tokens,
                cache_creation_input_tokens=cache_creation_input_tokens,
                reasoning_output_tokens=reasoning_output_tokens,
                audio_input_tokens=audio_input_tokens,
                audio_output_tokens=audio_output_tokens,
            )
        )
        span = self._build_span(
            name=name,
            input=input,
            output=output,
            metadata=metadata,
            attributes=attributes,
            model=model,
            provider=provider,
            invocation_parameters=invocation_parameters,
            tools=tools,
            finish_reason=finish_reason,
            time_to_first_token_ms=time_to_first_token_ms,
            prompt_template=prompt_template,
            prompt_template_variables=prompt_template_variables,
            prompt_template_version=prompt_template_version,
            tool_name=tool_name,
            tool_call_id=tool_call_id,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            llm_provider=llm_provider,
            llm_model_name=llm_model_name,
            llm_system=llm_system,
            llm_invocation_parameters=llm_invocation_parameters,
            llm_input_messages=llm_input_messages,
            llm_output_messages=llm_output_messages,
            llm_tools=llm_tools,
            llm_prompt_template=llm_prompt_template,
            llm_prompt_template_variables=llm_prompt_template_variables,
            llm_prompt_template_version=llm_prompt_template_version,
            user_facing_message=user_facing_message,
            tool_description=tool_description,
            tool_parameters=tool_parameters,
            retrieval_documents=retrieval_documents,
            embedding_model_name=embedding_model_name,
            embedding_invocation_parameters=embedding_invocation_parameters,
            embedding_embeddings=embedding_embeddings,
            reranker_model_name=reranker_model_name,
            reranker_input_documents=reranker_input_documents,
            reranker_output_documents=reranker_output_documents,
            guardrail_triggered=guardrail_triggered,
            usage=resolved_usage,
            started_at=started_at,
            ended_at=ended_at,
            duration_ms=duration_ms,
            status=status,
            error=error,
            id=id,
            parent_id=parent_id,
            type=type,
        )
        self.spans.append(span)
        self._debug_span(_debug_event, span)

    def _build_span(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        model: str | None = None,
        provider: str | None = None,
        invocation_parameters: Any = None,
        tools: Any = None,
        finish_reason: FinishReason | str | None = None,
        time_to_first_token_ms: int | float | None = None,
        prompt_template: str | None = None,
        prompt_template_variables: Any = None,
        prompt_template_version: str | None = None,
        tool_name: str | None = None,
        tool_call_id: str | None = None,
        user_facing_message: str | None = None,
        tool_description: str | None = None,
        tool_parameters: Any = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        llm_provider: str | None = None,
        llm_model_name: str | None = None,
        llm_system: str | None = None,
        llm_invocation_parameters: Any = None,
        llm_input_messages: list[Any] | None = None,
        llm_output_messages: list[Any] | None = None,
        llm_tools: Any = None,
        llm_prompt_template: str | None = None,
        llm_prompt_template_variables: Any = None,
        llm_prompt_template_version: str | None = None,
        retrieval_documents: list[Any] | None = None,
        embedding_model_name: str | None = None,
        embedding_invocation_parameters: Any = None,
        embedding_embeddings: Any = None,
        reranker_model_name: str | None = None,
        reranker_input_documents: list[Any] | None = None,
        reranker_output_documents: list[Any] | None = None,
        guardrail_triggered: bool | None = None,
        usage: Mapping[str, int | float] | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        type: SpanType = "span",
        open_span: bool = False,
    ) -> dict[str, Any]:
        del embedding_embeddings  # Dropped in canonical v1 schema.
        span_type = _normalize_span_type(type)
        started = started_at or _now()
        resolved_ended = None if open_span else (ended_at or _now())
        ended_iso = None if resolved_ended is None else _iso(resolved_ended)
        resolved_usage = _resolve_usage(usage)
        resolved_finish_reason = (
            normalize_finish_reason(finish_reason)
            if span_type == "generation"
            else None
        )
        raw_error = _failure_message(error)
        is_error = (
            raw_error is not None
            or status == "ERROR"
            or resolved_finish_reason == "error"
        )
        if is_error:
            resolved_status: Status | None = "ERROR"
            resolved_error: str | None = raw_error or "Unknown error"
            resolved_output: Any = None
        else:
            resolved_status = status if status in ("OK", "ERROR") else None
            resolved_error = None
            resolved_output = output

        resolved_input = input
        resolved_duration = _non_negative_number(duration_ms)
        effective_duration = (
            resolved_duration
            if resolved_duration is not None
            else _duration_ms(started, resolved_ended)
            if (started_at is not None and ended_at is not None and resolved_ended is not None)
            else None
        )
        span: dict[str, Any] = {
            "id": normalize_single_line_string(id),
            "parent_id": normalize_single_line_string(parent_id),
            "name": _sanitize_name(name, span_type),
            "type": span_type,
            "started_at": _iso(started),
            "ended_at": ended_iso,
            "duration_ms": resolved_duration,
            "status": resolved_status,
            "error": resolved_error,
            "input_mime_type": normalize_single_line_string(input_mime_type),
            "output_mime_type": normalize_single_line_string(output_mime_type),
            "metadata": metadata if isinstance(metadata, dict) else None,
            "attributes": _span_attributes(attributes),
        }

        resolved_provider = _first_single_line(provider, llm_provider, llm_system)

        if span_type == "generation":
            norm_input_msgs = normalize_canonical_messages(llm_input_messages)
            norm_output_msgs = (
                None
                if is_error
                else normalize_canonical_messages(llm_output_messages)
            )
            if norm_input_msgs:
                resolved_input = None
            else:
                norm_input_msgs = None
            if norm_output_msgs:
                resolved_output = None
            else:
                norm_output_msgs = None
            resolved_ttft = _non_negative_number(time_to_first_token_ms)
            if (
                resolved_ttft is not None
                and effective_duration is not None
                and resolved_ttft > effective_duration
            ):
                resolved_ttft = effective_duration
            span.update(
                {
                    "model": _first_single_line(llm_model_name, model),
                    "provider": resolved_provider,
                    "invocation_parameters": normalize_json_object(
                        invocation_parameters
                        if invocation_parameters is not None
                        else llm_invocation_parameters
                    ),
                    "tools": normalize_tool_definitions(
                        tools if tools is not None else llm_tools
                    ),
                    "llm_input_messages": norm_input_msgs,
                    "llm_output_messages": norm_output_msgs,
                    "usage": resolved_usage,
                    "finish_reason": resolved_finish_reason,
                    "time_to_first_token_ms": resolved_ttft,
                    "prompt_template": _non_empty_str(
                        prompt_template
                        if prompt_template is not None
                        else llm_prompt_template
                    ),
                    "prompt_template_variables": normalize_json_object(
                        prompt_template_variables
                        if prompt_template_variables is not None
                        else llm_prompt_template_variables
                    ),
                    "prompt_template_version": normalize_single_line_string(
                        prompt_template_version
                        if prompt_template_version is not None
                        else llm_prompt_template_version
                    ),
                }
            )
        elif span_type == "tool":
            span.update(
                {
                    "tool_name": normalize_single_line_string(tool_name),
                    "tool_call_id": normalize_tool_call_id(tool_call_id),
                    "tool_description": _non_empty_str(tool_description),
                    "tool_parameters": normalize_json_object(tool_parameters),
                    "user_facing_message": (
                        user_facing_message
                        if isinstance(user_facing_message, str)
                        else None
                    ),
                }
            )
        elif span_type == "retrieval":
            span["retrieval_documents"] = normalize_documents(retrieval_documents)
        elif span_type == "embedding":
            span.update(
                {
                    "model": _first_single_line(embedding_model_name, model),
                    "provider": resolved_provider,
                    "invocation_parameters": normalize_json_object(
                        invocation_parameters
                        if invocation_parameters is not None
                        else embedding_invocation_parameters
                    ),
                    "usage": resolved_usage,
                }
            )
        elif span_type == "reranker":
            span.update(
                {
                    "model": _first_single_line(reranker_model_name, model),
                    "provider": resolved_provider,
                    "reranker_input_documents": normalize_documents(
                        reranker_input_documents
                    ),
                    "reranker_output_documents": normalize_documents(
                        reranker_output_documents
                    ),
                }
            )
        elif span_type == "guardrail":
            if isinstance(guardrail_triggered, bool):
                span["guardrail_triggered"] = guardrail_triggered

        span["input"] = resolved_input
        span["output"] = resolved_output
        return _compact(span)

    record_span = span

    def generation(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        model: str | None = None,
        provider: str | None = None,
        invocation_parameters: Any = None,
        tools: Any = None,
        finish_reason: FinishReason | str | None = None,
        time_to_first_token_ms: int | float | None = None,
        prompt_template: str | None = None,
        prompt_template_variables: Any = None,
        prompt_template_version: str | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        llm_model_name: str | None = None,
        llm_provider: str | None = None,
        llm_system: str | None = None,
        llm_invocation_parameters: Any = None,
        llm_input_messages: list[Any] | None = None,
        llm_output_messages: list[Any] | None = None,
        llm_tools: Any = None,
        llm_prompt_template: str | None = None,
        llm_prompt_template_variables: Any = None,
        llm_prompt_template_version: str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        usage: dict[str, int | float] | None = None,
        input_tokens: int | float | None = None,
        output_tokens: int | float | None = None,
        cache_read_input_tokens: int | float | None = None,
        cache_creation_input_tokens: int | float | None = None,
        reasoning_output_tokens: int | float | None = None,
        audio_input_tokens: int | float | None = None,
        audio_output_tokens: int | float | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
    ) -> None:
        self.span(
            name=name,
            type="generation",
            input=input,
            output=output,
            model=model,
            provider=provider,
            invocation_parameters=invocation_parameters,
            tools=tools,
            finish_reason=finish_reason,
            time_to_first_token_ms=time_to_first_token_ms,
            prompt_template=prompt_template,
            prompt_template_variables=prompt_template_variables,
            prompt_template_version=prompt_template_version,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            llm_model_name=llm_model_name,
            llm_provider=llm_provider,
            llm_system=llm_system,
            llm_invocation_parameters=llm_invocation_parameters,
            llm_input_messages=llm_input_messages,
            llm_output_messages=llm_output_messages,
            llm_tools=llm_tools,
            llm_prompt_template=llm_prompt_template,
            llm_prompt_template_variables=llm_prompt_template_variables,
            llm_prompt_template_version=llm_prompt_template_version,
            duration_ms=duration_ms,
            status=status,
            error=error,
            usage=usage,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_input_tokens=cache_read_input_tokens,
            cache_creation_input_tokens=cache_creation_input_tokens,
            reasoning_output_tokens=reasoning_output_tokens,
            audio_input_tokens=audio_input_tokens,
            audio_output_tokens=audio_output_tokens,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            ended_at=ended_at,
        )

    record_generation = generation

    def tool(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        tool_description: str | None = None,
        tool_parameters: Any = None,
        user_facing_message: str | None = None,
        tool_name: str | None = None,
        tool_call_id: str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
    ) -> None:
        self.span(
            name=name,
            type="tool",
            input=input,
            output=output,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            tool_description=tool_description,
            tool_parameters=tool_parameters,
            user_facing_message=user_facing_message,
            tool_name=tool_name,
            tool_call_id=tool_call_id,
            duration_ms=duration_ms,
            status=status,
            error=error,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            ended_at=ended_at,
        )

    record_tool = tool

    def retrieval(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        retrieval_documents: list[Any] | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
    ) -> None:
        self.span(
            name=name,
            type="retrieval",
            input=input,
            output=output,
            retrieval_documents=retrieval_documents,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            duration_ms=duration_ms,
            status=status,
            error=error,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            ended_at=ended_at,
        )

    record_retrieval = retrieval

    def embedding(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        model: str | None = None,
        provider: str | None = None,
        invocation_parameters: Any = None,
        embedding_model_name: str | None = None,
        embedding_invocation_parameters: Any = None,
        usage: dict[str, int | float] | None = None,
        input_tokens: int | float | None = None,
        output_tokens: int | float | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
    ) -> None:
        self.span(
            name=name,
            type="embedding",
            input=input,
            output=output,
            model=model,
            provider=provider,
            invocation_parameters=invocation_parameters,
            embedding_model_name=embedding_model_name,
            embedding_invocation_parameters=embedding_invocation_parameters,
            usage=usage,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            duration_ms=duration_ms,
            status=status,
            error=error,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            ended_at=ended_at,
        )

    record_embedding = embedding

    def reranker(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        model: str | None = None,
        provider: str | None = None,
        reranker_model_name: str | None = None,
        reranker_input_documents: list[Any] | None = None,
        reranker_output_documents: list[Any] | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
    ) -> None:
        self.span(
            name=name,
            type="reranker",
            input=input,
            output=output,
            model=model,
            provider=provider,
            reranker_model_name=reranker_model_name,
            reranker_input_documents=reranker_input_documents,
            reranker_output_documents=reranker_output_documents,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            duration_ms=duration_ms,
            status=status,
            error=error,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            ended_at=ended_at,
        )

    record_reranker = reranker

    def guardrail(
        self,
        *,
        name: str,
        input: Any = None,
        output: Any = None,
        guardrail_triggered: bool | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        duration_ms: int | None = None,
        status: Status | None = None,
        error: Any = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        ended_at: datetime | str | None = None,
    ) -> None:
        self.span(
            name=name,
            type="guardrail",
            input=input,
            output=output,
            guardrail_triggered=guardrail_triggered,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            duration_ms=duration_ms,
            status=status,
            error=error,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            ended_at=ended_at,
        )

    record_guardrail = guardrail

    def _open_span(self, **kwargs: Any) -> SpanHandle:
        """Start an open span from canonical span() kwargs (journal replay)."""
        payload = dict(kwargs)
        span_type = _normalize_span_type(payload.pop("type", None) or "span")
        name = payload.get("name") or span_type
        span_id = payload.get("id") or str(uuid.uuid4())
        parent_id = payload.get("parent_id")
        started_at = _datetime_or_now(payload.get("started_at"))
        open_kwargs = {
            **payload,
            "name": name,
            "id": span_id,
            "parent_id": parent_id,
            "type": span_type,
            "started_at": started_at,
            "open_span": True,
        }
        open_kwargs.pop("output", None)
        open_kwargs.pop("duration_ms", None)
        open_kwargs.pop("status", None)
        open_kwargs.pop("error", None)
        open_kwargs.pop("ended_at", None)
        span = self._build_span(**_span_build_kwargs(self, open_kwargs))
        handle = SpanHandle(
            trace=self,
            name=name,
            input=payload.get("input"),
            metadata=payload.get("metadata"),
            attributes=payload.get("attributes"),
            type=span_type,
            id=span_id,
            parent_id=parent_id,
            started_at=started_at,
            model=payload.get("model"),
            tool_name=payload.get("tool_name"),
            llm_provider=payload.get("llm_provider"),
            llm_invocation_parameters=payload.get("llm_invocation_parameters"),
            llm_input_messages=payload.get("llm_input_messages"),
            llm_tools=payload.get("llm_tools"),
            usage=payload.get("usage"),
            user_facing_message=payload.get("user_facing_message"),
            payload=span,
            open_kwargs=open_kwargs,
            tool_call_id=payload.get("tool_call_id"),
            provider=payload.get("provider"),
            invocation_parameters=payload.get("invocation_parameters"),
            tools=payload.get("tools"),
            finish_reason=payload.get("finish_reason"),
            time_to_first_token_ms=payload.get("time_to_first_token_ms"),
            retrieval_documents=payload.get("retrieval_documents"),
            reranker_input_documents=payload.get("reranker_input_documents"),
            reranker_output_documents=payload.get("reranker_output_documents"),
            guardrail_triggered=payload.get("guardrail_triggered"),
        )
        self.spans.append(span)
        self._handles[handle.id] = handle
        self._debug_span("span started", span)
        return handle

    def start_span(
        self,
        *,
        name: str,
        input: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        input_mime_type: str | None = None,
        output_mime_type: str | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="span",
            input=input,
            metadata=metadata,
            attributes=attributes,
            input_mime_type=input_mime_type,
            output_mime_type=output_mime_type,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
        )

    def start_generation(
        self,
        *,
        name: str,
        input: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        model: str | None = None,
        provider: str | None = None,
        invocation_parameters: Any = None,
        tools: Any = None,
        llm_provider: str | None = None,
        llm_system: str | None = None,
        llm_invocation_parameters: Any = None,
        llm_input_messages: list[Any] | None = None,
        llm_tools: Any = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="generation",
            input=input,
            metadata=metadata,
            attributes=attributes,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            model=model,
            provider=provider,
            invocation_parameters=invocation_parameters,
            tools=tools,
            llm_provider=llm_provider,
            llm_system=llm_system,
            llm_invocation_parameters=llm_invocation_parameters,
            llm_input_messages=llm_input_messages,
            llm_tools=llm_tools,
        )

    def start_tool(
        self,
        *,
        name: str,
        input: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
        tool_name: str | None = None,
        tool_call_id: str | None = None,
        tool_description: str | None = None,
        tool_parameters: Any = None,
        user_facing_message: str | None = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="tool",
            input=input,
            metadata=metadata,
            attributes=attributes,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
            tool_name=tool_name,
            tool_call_id=tool_call_id,
            tool_description=tool_description,
            tool_parameters=tool_parameters,
            user_facing_message=user_facing_message,
        )

    def start_retrieval(
        self,
        *,
        name: str,
        input: Any = None,
        retrieval_documents: list[Any] | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="retrieval",
            input=input,
            retrieval_documents=retrieval_documents,
            metadata=metadata,
            attributes=attributes,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
        )

    def start_embedding(
        self,
        *,
        name: str,
        input: Any = None,
        model: str | None = None,
        provider: str | None = None,
        invocation_parameters: Any = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="embedding",
            input=input,
            model=model,
            provider=provider,
            invocation_parameters=invocation_parameters,
            metadata=metadata,
            attributes=attributes,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
        )

    def start_reranker(
        self,
        *,
        name: str,
        input: Any = None,
        model: str | None = None,
        provider: str | None = None,
        reranker_input_documents: list[Any] | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="reranker",
            input=input,
            model=model,
            provider=provider,
            reranker_input_documents=reranker_input_documents,
            metadata=metadata,
            attributes=attributes,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
        )

    def start_guardrail(
        self,
        *,
        name: str,
        input: Any = None,
        guardrail_triggered: bool | None = None,
        metadata: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        id: str | None = None,
        parent_id: str | None = None,
        started_at: datetime | str | None = None,
    ) -> SpanHandle:
        return self._open_span(
            name=name,
            type="guardrail",
            input=input,
            guardrail_triggered=guardrail_triggered,
            metadata=metadata,
            attributes=attributes,
            id=id,
            parent_id=parent_id,
            started_at=started_at,
        )

    def payload(
        self,
        project_id: str,
        started_at: datetime,
        ended_at: datetime,
    ) -> dict[str, Any]:
        resolved_error = _failure_message(self.error)
        trace_id = normalize_single_line_string(self.id) or str(uuid.uuid4())
        trace_payload = _compact(
            {
                "id": trace_id,
                "name": _sanitize_name(self.name, "trace"),
                "input": self.input,
                "output": None if resolved_error is not None else self.output_value,
                "metadata": self.metadata if isinstance(self.metadata, dict) else None,
                "thread_id": id_string(self.thread_id),
                "user_id": id_string(self.user_id),
                "environment": normalize_environment(self.environment),
                "tags": normalize_tags(self.tags),
                "started_at": _iso(started_at),
                "ended_at": _iso(ended_at),
                "duration_ms": (
                    _non_negative_number(self.duration_ms)
                    if self.duration_ms is not None
                    else _duration_ms(started_at, ended_at)
                ),
                "status": "ERROR" if resolved_error is not None else None,
                "error": resolved_error,
                "spans": _normalize_span_tree(self.spans),
            }
        )
        return {
            "schema_version": SCHEMA_VERSION,
            "project_id": project_id,
            "trace": trace_payload,
        }


def _normalize_span_tree(spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Strip dangling/self-referential/cyclic parent_id references and order
    spans parent-before-child while preserving original order when already valid.
    Does not mutate the input span dictionaries.
    """
    if not spans:
        return spans

    index_by_id: dict[str, int] = {}
    for idx, span in enumerate(spans):
        span_id = span.get("id")
        if isinstance(span_id, str) and span_id and span_id not in index_by_id:
            index_by_id[span_id] = idx

    needs_normalization = False
    for idx, span in enumerate(spans):
        parent_id = span.get("parent_id")
        if not isinstance(parent_id, str):
            continue
        parent_idx = index_by_id.get(parent_id)
        if parent_id == span.get("id") or parent_idx is None or parent_idx >= idx:
            needs_normalization = True
            break

    if not needs_normalization:
        return spans

    copies = [dict(span) for span in spans]
    parent_of = [-1] * len(copies)
    children_by_parent: dict[int, list[int]] = {}
    in_degree = [0] * len(copies)

    for idx, span in enumerate(copies):
        parent_id = span.get("parent_id")
        if not isinstance(parent_id, str):
            continue
        parent_idx = index_by_id.get(parent_id)
        if parent_id == span.get("id") or parent_idx is None:
            span.pop("parent_id", None)
            continue
        parent_of[idx] = parent_idx
        in_degree[idx] = 1
        children_by_parent.setdefault(parent_idx, []).append(idx)

    ready = [idx for idx, deg in enumerate(in_degree) if deg == 0]
    heapq.heapify(ready)

    emitted = [False] * len(copies)
    ordered: list[dict[str, Any]] = []
    scan_cursor = 0

    while len(ordered) < len(copies):
        if not ready:
            while scan_cursor < len(copies) and emitted[scan_cursor]:
                scan_cursor += 1
            visited: dict[int, int] = {}
            path: list[int] = []
            cur = scan_cursor
            while cur != -1 and not emitted[cur] and cur not in visited:
                visited[cur] = len(path)
                path.append(cur)
                cur = parent_of[cur]
            cycle_start = visited.get(cur, 0)
            break_idx = min(path[cycle_start:])
            copies[break_idx].pop("parent_id", None)
            parent_of[break_idx] = -1
            in_degree[break_idx] = 0
            heapq.heappush(ready, break_idx)

        idx = heapq.heappop(ready)
        if emitted[idx]:
            continue
        emitted[idx] = True
        ordered.append(copies[idx])
        for child_idx in children_by_parent.get(idx, ()):
            in_degree[child_idx] -= 1
            if in_degree[child_idx] == 0:
                heapq.heappush(ready, child_idx)

    return ordered


class TraceHandle(TraceContext):
    """Host-side handle: span APIs inherited from TraceContext; end() ingests strictly."""

    def __init__(
        self,
        lemma: Lemma,
        *,
        name: str = "trace",
        id: str | None = None,
        input: Any = None,
        thread_id: str | None = None,
        user_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        environment: str | None = None,
        tags: list[str] | None = None,
        duration_ms: int | None = None,
        started_at: datetime | str | None = None,
    ) -> None:
        super().__init__(
            name=name,
            id=id or str(uuid.uuid4()),
            input=input,
            metadata=metadata,
            thread_id=thread_id,
            user_id=user_id,
            duration_ms=duration_ms,
            environment=environment,
            tags=tags,
        )
        self._lemma = lemma
        self.started_at = _datetime_or_now(started_at)
        self._ended_at: datetime | None = None
        self._sent = False

    def end(
        self,
        output: Any = None,
        *,
        ended_at: datetime | str | None = None,
        duration_ms: int | None = None,
    ) -> None:
        """Send the trace through ``ingest()``.

        A failed send raises and leaves the handle open, so calling ``end()``
        again resends it; once a send succeeds, later calls do nothing.
        """
        if self._sent:
            return
        if output is not None:
            self.output(output)
        if duration_ms is not None:
            self.duration_ms = duration_ms
        # A retry without ``ended_at`` keeps the failed attempt's end time, so
        # it resends the same payload.
        self._ended_at = _datetime_or_now(ended_at or self._ended_at)
        self._lemma.ingest(self, started_at=self.started_at, ended_at=self._ended_at)
        self._sent = True


class Lemma:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        project_id: str | None = None,
        release: str | None = None,
        environment: str | None = None,
        tags: Iterable[str] | None = None,
        base_url: str | None = None,
        transport: (
            Callable[
                [str, dict[str, str], bytes],
                tuple[int, str] | tuple[int, str, dict[str, str]],
            ]
            | None
        ) = None,
        before_send: BeforeSend | None = None,
        max_payload_bytes: int | None = None,
        deduplicate_span_content: bool = False,
        deduplicate_span_inputs: bool = False,
        gzip: bool = False,
    ) -> None:
        self.api_key = api_key or os.environ.get("LEMMA_API_KEY")
        self.project_id = project_id or os.environ.get("LEMMA_PROJECT_ID")
        if not self.api_key:
            raise ValueError("uselemma-tracing: Missing LEMMA_API_KEY")
        if not self.project_id:
            raise ValueError("uselemma-tracing: Missing LEMMA_PROJECT_ID")
        if max_payload_bytes is not None and max_payload_bytes <= 0:
            raise ValueError("uselemma-tracing: max_payload_bytes must be > 0")
        self.release = normalize_release(
            release if release is not None else os.environ.get("LEMMA_RELEASE")
        )
        self.environment = normalize_environment(
            environment
            if environment is not None
            else os.environ.get("LEMMA_ENVIRONMENT")
        )
        self.tags = normalize_tags(tags)
        if base_url is None:
            base_url = (
                os.environ.get("LEMMA_BASE_URL", "").strip() or PRODUCTION_BASE_URL
            )
        self.base_url = base_url.rstrip("/")
        self.before_send = before_send
        self.max_payload_bytes = max_payload_bytes
        self.deduplicate_span_content = bool(
            deduplicate_span_content or deduplicate_span_inputs
        )
        self.deduplicate_span_inputs = self.deduplicate_span_content
        self.gzip = bool(gzip)
        self._config_logged = False
        self.transport = self._wrap_transport(transport or self._urllib_transport)
        self._log_init_config_once()

    def debug_smoke_test(self) -> dict[str, Any]:
        """Run a one-call delivery diagnostic: config check and a minimal ingest.

        ``ok`` means ingest returned 201 for the smoke trace; confirm it
        arrived on the project's Traces page in the Lemma dashboard.

        The ``ingestStatus`` key is deprecated and always ``None``: the smoke
        test no longer polls for arrival after ingest. It stays in the result
        so callers that index it keep working.
        """
        config_warnings = build_config_warnings(self.base_url, self.project_id or "")
        hints = list(config_warnings)
        config = {
            "baseUrl": self.base_url,
            "projectId": self.project_id,
            "apiKeySuffix": api_key_suffix(self.api_key or ""),
            "ingestPath": INGEST_PATH,
            "expectedSuccessStatus": EXPECTED_INGEST_SUCCESS_STATUS,
            "warnings": config_warnings,
        }

        trace_id = str(uuid.uuid4())
        ctx = TraceContext(
            id=trace_id,
            name="lemma-debug-smoke-test",
            input="smoke-test",
        )
        ctx.output("ok")
        started_at = _now()
        payload = self._stamp_defaults(
            ctx.payload(self.project_id or "", started_at, _now())
        )
        body = encode_payload(payload)
        url = f"{self.base_url}{INGEST_PATH}"

        try:
            status, text, headers = self._post_ingest(body)
        except OSError as exc:
            hints.append(
                f"ingest request failed (network error): {_describe_error(exc)}"
            )
            return {
                "ok": False,
                "config": config,
                "hints": hints,
            }

        response_headers = pick_response_headers(headers)
        ingest_warnings: list[str] = []
        if status != EXPECTED_INGEST_SUCCESS_STATUS:
            ingest_warnings.append(
                f"expected status {EXPECTED_INGEST_SUCCESS_STATUS}, got {status}"
            )
            hints.extend(ingest_failure_hints(status, text))
        if "cf-ray" not in response_headers:
            hints.append(
                "missing cf-ray response header (may not be Lemma production)"
            )

        ingest = {
            "status": status,
            "traceId": trace_id,
            "projectId": self.project_id,
            "url": url,
            "responseHeaders": response_headers,
            "warnings": ingest_warnings,
        }

        if status < 200 or status >= 300:
            hints.append(f"ingest failed with status {status}")
            return {
                "ok": False,
                "config": config,
                "ingest": ingest,
                "hints": hints,
            }

        ok = status == EXPECTED_INGEST_SUCCESS_STATUS
        if ok:
            hints.append(smoke_test_confirm_hint(trace_id))

        return {
            "ok": ok,
            "config": config,
            "ingest": ingest,
            # Deprecated: always None now that the arrival poll is gone.
            "ingestStatus": None,
            "hints": hints,
        }

    def trace(
        self,
        name: str,
        fn: Callable[[TraceContext], T],
        *,
        input: Any = None,
        thread_id: str | None = None,
        user_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        environment: str | None = None,
        tags: list[str] | None = None,
        duration_ms: int | None = None,
    ) -> T:
        ctx = TraceContext(
            name=name,
            input=input,
            metadata=metadata,
            thread_id=thread_id,
            user_id=user_id,
            environment=environment,
            tags=tags,
            duration_ms=duration_ms,
        )
        started_at = _now()
        _lemma_debug("client", "trace started", name=ctx.name)
        try:
            result = fn(ctx)
        except BaseException as exc:
            # Only the agent's own failure belongs here. Delivery is attempted
            # but never allowed to escape: an ingest error raised from this
            # block would replace ``exc``, and the caller would lose the
            # failure they are handling.
            ctx.fail(exc)
            self._deliver_automatic(ctx, started_at, _now())
            raise

        if inspect.isawaitable(result):
            # The awaited work runs after trace() returns, so sending now would
            # deliver an empty trace and drop every span recorded later.
            # Closing the coroutine suppresses the "coroutine was never
            # awaited" RuntimeWarning that would follow this error.
            if inspect.iscoroutine(result):
                result.close()
            raise TypeError(
                "uselemma-tracing: trace() got an async callback; "
                "use await lemma.async_trace(...) instead"
            )
        if ctx.output_value is None:
            ctx.output(result)
        # Automatic delivery is outside the agent's ``try``: a transport
        # failure must not be recorded as an agent failure. Fail-open so
        # Lemma being down cannot fail the caller's app; ingest() stays
        # strict for retries.
        self._deliver_automatic(ctx, started_at, _now())
        return result

    async def async_trace(
        self,
        name: str,
        fn: Callable[[TraceContext], T],
        *,
        input: Any = None,
        thread_id: str | None = None,
        user_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        environment: str | None = None,
        tags: list[str] | None = None,
        duration_ms: int | None = None,
    ) -> T:
        ctx = TraceContext(
            name=name,
            input=input,
            metadata=metadata,
            thread_id=thread_id,
            user_id=user_id,
            environment=environment,
            tags=tags,
            duration_ms=duration_ms,
        )
        started_at = _now()
        _lemma_debug("client", "trace started", name=ctx.name)
        try:
            maybe_result = fn(ctx)
            result = (
                await maybe_result
                if inspect.isawaitable(maybe_result)
                else maybe_result
            )
        except asyncio.CancelledError as exc:
            ctx.fail(exc)
            # Awaiting delivery here would hold the caller's timeout or
            # disconnect for up to the retry budget while Lemma is unreachable.
            self._deliver_automatic_without_blocking_loop(ctx, started_at, _now())
            raise
        except BaseException as exc:
            ctx.fail(exc)
            await self._deliver_automatic_awaited(ctx, started_at, _now())
            raise

        if ctx.output_value is None:
            ctx.output(result)
        await self._deliver_automatic_awaited(ctx, started_at, _now())
        return result

    def ingest(
        self,
        context: TraceContext,
        *,
        started_at: datetime,
        ended_at: datetime | None = None,
    ) -> None:
        """Deliver a trace you assembled yourself, in a single request.

        This is the manual counterpart to ``trace``: instead of the client
        owning the lifecycle, you build a ``TraceContext``, record spans,
        output, and status on it, then hand it back to be sent. Use it for
        producers that live outside a single process (cross-process buffers,
        queues, batch backfills) where a long-lived handle can't be held.

        Deliver **one complete trace** when the execution (agent turn)
        finishes: root input/output, thread/user, and all child spans in a
        single call. This is required — patching a trace over time is not
        supported. Omitted root fields do not preserve prior values, and after
        Lemma processes the trace once, a later re-delivery does not re-run
        issue extraction (late new span IDs may still append for display).
        Retries of the same complete payload are safe: already-stored span IDs
        are skipped. Raises on a non-2xx response and never mutates the trace's
        status, so a failed send can be retried as-is.
        """
        failure = self._send_trace(
            context,
            started_at,
            ended_at or _now(),
            max_attempts=INGEST_STRICT_ATTEMPTS,
        )
        if failure is not None:
            raise failure.error

    def start_turn(
        self,
        name: str = "trace",
        *,
        id: str | None = None,
        input: Any = None,
        thread_id: str | None = None,
        user_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        environment: str | None = None,
        tags: list[str] | None = None,
        duration_ms: int | None = None,
        started_at: datetime | str | None = None,
    ) -> TurnHandle:
        from .turn import start_turn as _start_turn

        return _start_turn(
            self,
            name=name,
            id=id,
            input=input,
            thread_id=thread_id,
            user_id=user_id,
            metadata=metadata,
            environment=environment,
            tags=tags,
            duration_ms=duration_ms,
            started_at=started_at,
        )

    @staticmethod
    def attach(token: str | dict[str, Any]) -> AttachedTurn:
        from .turn import attach_turn

        return attach_turn(token)

    def _stamp_defaults(self, payload: dict[str, Any]) -> dict[str, Any]:
        trace = payload["trace"]
        if self.release and "release" not in trace:
            trace["release"] = self.release
        if self.environment and "environment" not in trace:
            trace["environment"] = self.environment
        if self.tags:
            merged = normalize_tags(
                [*(self.tags or []), *(trace.get("tags") or [])]
            )
            if merged:
                trace["tags"] = merged
        return payload

    _stamp_release = _stamp_defaults

    async def _deliver_automatic_awaited(
        self,
        ctx: TraceContext,
        started_at: datetime,
        ended_at: datetime,
    ) -> None:
        # The transport and retry backoff block, so delivery runs on the SDK's
        # awaited pool rather than the loop or the host's default executor.
        await off_loop.run_awaited(
            lambda: self._deliver_automatic(ctx, started_at, ended_at), ctx.id
        )

    def _deliver_automatic_until_deadline(
        self,
        ctx: TraceContext,
        started_at: datetime,
        ended_at: datetime,
        timeout: float,
    ) -> None:
        """Automatic delivery for a sync caller on a loop thread that must not
        return before its trace is sent: blocks up to ``timeout`` seconds, as
        ``off_loop.run_until_deadline`` does."""
        off_loop.run_until_deadline(
            lambda: self._deliver_automatic(ctx, started_at, ended_at),
            ctx.id,
            timeout,
        )

    def _deliver_automatic_without_blocking_loop(
        self,
        ctx: TraceContext,
        started_at: datetime,
        ended_at: datetime,
    ) -> None:
        """Automatic delivery that never blocks a running event loop, for a sync
        hook that an async framework may call on its loop thread and for a
        cancelled ``async_trace``.

        Handed to the off-loop pool when the thread runs a loop, because the
        transport and retry backoff block; inline when it runs none.
        """
        off_loop.hand_off(
            lambda: self._deliver_automatic(ctx, started_at, ended_at), ctx.id
        )

    def _deliver_automatic(
        self,
        ctx: TraceContext,
        started_at: datetime,
        ended_at: datetime,
    ) -> None:
        """Automatic SDK delivery. Retries transient failures, then fails open
        with a rate-limited warning so Lemma being down cannot fail the caller's app.
        ``ingest()`` sends once and raises, because queue/plugin producers keep
        their own retry backlog.

        The fail-open guarantee lives in two places: ``_send_trace`` turns a
        build failure and a failed post-send check into results, and
        ``delivery._send_once`` turns anything the transport returns or raises
        into a failed attempt. Only :class:`Exception` is caught there; a
        ``BaseException`` from the transport -- ``KeyboardInterrupt``,
        ``SystemExit``, ``CancelledError`` -- is left to propagate.
        """
        failure = self._send_trace(
            ctx, started_at, ended_at, max_attempts=INGEST_MAX_ATTEMPTS
        )
        if failure is not None:
            report_dropped_trace(ctx.id, failure.cause)

    def _shape_payload(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        """Copy, deduplicate, let ``before_send`` redact/drop, then enforce cap.

        Order matches TypeScript and Go SDKs:
        ``deduplicate_span_inputs -> before_send -> max_payload_bytes``.
        """
        needs_copy = (
            self.deduplicate_span_content
            or self.max_payload_bytes is not None
            or self.before_send is not None
        )
        if needs_copy:
            payload = copy.deepcopy(payload)
        if self.deduplicate_span_content:
            payload = apply_span_content_dedup(payload)
        if self.before_send is not None:
            shaped = apply_before_send(payload, self.before_send)
            if shaped is None:
                return None
            payload = shaped
        if self.max_payload_bytes is not None:
            payload = apply_payload_cap(payload, self.max_payload_bytes)
        return payload

    def _send_trace(
        self,
        ctx: TraceContext,
        started_at: datetime,
        ended_at: datetime,
        *,
        max_attempts: int,
    ) -> DeliveryFailure | None:
        """Build, send, and check one trace; None when it was delivered or
        ``before_send`` dropped it.

        A payload that cannot be built or shaped comes back as a
        ``DeliveryFailure``, so strict and automatic delivery handle it once.
        """
        try:
            built = self._build_ingest_body(ctx, started_at, ended_at)
        except Exception as exc:
            _lemma_debug(
                "client",
                "trace ingest failed",
                trace_id=ctx.id,
                project_id=self.project_id,
                error=_failure_message(exc),
            )
            return failed_before_sending(exc)
        if built is None:
            return None
        payload, body = built
        raw_trace = payload.get("trace")
        trace_meta: dict[str, Any] = raw_trace if isinstance(raw_trace, dict) else {}
        trace_id = trace_meta.get("id") or ctx.id
        result = deliver(
            lambda: self._post_ingest(body),
            {"trace_id": trace_id, "project_id": payload.get("project_id", self.project_id)},
            max_attempts=max_attempts,
        )
        if isinstance(result, DeliveryFailure):
            return result
        # Debug-only checks; the trace is already stored, so a failure here
        # must neither fail the caller nor count as a dropped trace.
        try:
            self._after_trace_sent(payload, result)
        except Exception as exc:
            logger.warning(
                "uselemma-tracing: trace %s was delivered, but its post-send "
                "check failed: %s",
                ctx.id,
                _describe_error(exc),
            )
        return None

    def _build_ingest_body(
        self,
        ctx: TraceContext,
        started_at: datetime,
        ended_at: datetime,
    ) -> tuple[dict[str, Any], bytes] | None:
        """Shape and serialize the payload; None when ``before_send`` dropped it,
        and raises when shaping or serializing fails.

        Serialized once, so every attempt resends the same span IDs and ingest
        dedupes an earlier attempt that landed unseen.
        """
        payload = self._shape_payload(
            self._stamp_defaults(
                ctx.payload(self.project_id or "", started_at, ended_at)
            )
        )
        if payload is None:
            _lemma_debug(
                "client",
                "trace dropped by before_send",
                trace_id=ctx.id,
                project_id=self.project_id,
            )
            return None
        body = encode_payload(payload)
        raw_trace = payload.get("trace")
        trace_meta: dict[str, Any] = raw_trace if isinstance(raw_trace, dict) else {}
        _lemma_debug(
            "client",
            "sending trace",
            trace_id=trace_meta.get("id") or ctx.id,
            name=trace_meta.get("name") or ctx.name,
            span_count=len(trace_meta.get("spans") or []),
            project_id=payload.get("project_id", self.project_id),
            body_bytes=len(body),
            requested_at=_iso(_now()),
            url=f"{self.base_url}{INGEST_PATH}",
        )
        return payload, body

    def _post_ingest(self, body: bytes) -> tuple[int, str, dict[str, str]]:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        wire_body = body
        if self.gzip:
            wire_body = gzip_lib.compress(body)
            headers["Content-Encoding"] = "gzip"
        return self.transport(
            f"{self.base_url}{INGEST_PATH}",
            headers,
            wire_body,
        )

    def _after_trace_sent(self, payload: dict[str, Any], sent: Delivered) -> None:
        sent_warnings: list[str] = []
        if sent.status != EXPECTED_INGEST_SUCCESS_STATUS:
            sent_warnings.append(
                f"expected status {EXPECTED_INGEST_SUCCESS_STATUS}, got {sent.status} (wrong endpoint?)"
            )
        raw_trace = payload.get("trace")
        trace_meta: dict[str, Any] = raw_trace if isinstance(raw_trace, dict) else {}
        _lemma_debug(
            "client",
            "trace sent",
            trace_id=trace_meta.get("id"),
            project_id=payload.get("project_id"),
            status=sent.status,
            **pick_response_headers(sent.headers),
            **({"warnings": sent_warnings} if sent_warnings else {}),
        )
        if is_debug_mode_enabled() and is_debug_verify_enabled():
            _note_debug_verify_removed_once()

    def _log_init_config_once(self) -> None:
        if not is_debug_mode_enabled() or self._config_logged:
            return
        self._config_logged = True
        warnings = build_config_warnings(self.base_url, self.project_id or "")
        _lemma_debug(
            "client",
            "initialized",
            baseUrl=self.base_url,
            projectId=self.project_id,
            apiKey=api_key_suffix(self.api_key or ""),
            ingestPath=INGEST_PATH,
            expectedSuccessStatus=EXPECTED_INGEST_SUCCESS_STATUS,
            **({"warnings": warnings} if warnings else {}),
        )

    def _wrap_transport(
        self,
        transport: Callable[
            [str, dict[str, str], bytes],
            tuple[int, str] | tuple[int, str, dict[str, str]],
        ],
    ) -> Callable[[str, dict[str, str], bytes], tuple[int, str, dict[str, str]]]:
        def wrapped(
            url: str, headers: dict[str, str], body: bytes
        ) -> tuple[int, str, dict[str, str]]:
            result = transport(url, _merge_sdk_user_agent(headers), body)
            # Lowercased once here, so every reader indexes by lowercase name.
            response_headers = (
                {key.lower(): value for key, value in result[2].items()}
                if len(result) >= 3
                else {}
            )
            return result[0], result[1], response_headers

        return wrapped

    @staticmethod
    def _urllib_transport(
        url: str, headers: dict[str, str], body: bytes
    ) -> tuple[int, str, dict[str, str]]:
        request = urllib.request.Request(
            url,
            data=body,
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(
                request, timeout=INGEST_REQUEST_TIMEOUT_SECONDS
            ) as response:
                return (
                    response.status,
                    response.read().decode(),
                    dict(response.headers),
                )
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode(), dict(error.headers)
