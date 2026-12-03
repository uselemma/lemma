from __future__ import annotations

import functools
import importlib
import inspect
import json
import sys
import threading
from dataclasses import dataclass, field
from datetime import datetime
from types import CodeType
from typing import Any

from .canonical import normalize_content_blocks, normalize_single_line
from .client import Lemma, SpanHandle, TraceContext, _datetime_or_now, _duration_ms, _now
from . import off_loop
from .debug_mode import _lemma_debug
from .error_message import describe_error
from .model import pick_model_identity
from .openai_agents_containers import (
    SpanRecord,
    is_container_type,
    propagate_generation_io,
)
from .openai_agents_generation import (
    as_response_dict,
    generation_snapshot,
    reply_from_response,
    span_data_for_attribute,
)
from .openai_agents_tool_calls import (
    PendingToolCall,
    consume_matching_tool_call_id,
    direct_tool_call_id,
    extract_pending_tool_calls,
)
from .payload import lookup_id
from .reply_text import generation_output
from .serialize import dumps_json
from .tool_result import tool_result_error

# How long ``Runner.run_sync`` waits for its trace's delivery: one delivery's
# worst case, the deadline a flush waits.
RUN_SYNC_DELIVERY_WAIT_SECONDS = off_loop.OFF_LOOP_DRAIN_DEADLINE_SECONDS

_LIVE_SPAN_DATA_KEYS = (
    "type",
    "name",
    "input",
    "output",
    "response",
    "model",
    "model_config",
    "from_agent",
    "to_agent",
    "_input",
    "_response",
    "usage",
    "call_id",
    "callId",
    "tool_call_id",
    "toolCallId",
    "triggered",
    "provider",
    "llm_provider",
    "llmProvider",
    "system",
)

_PROVIDER_ALIASES: dict[str, str] = {
    "azure_openai": "azure",
    "azure-openai": "azure",
    "google_genai": "google",
    "google-genai": "google",
    "google_vertexai": "google",
    "vertex_ai": "google",
    "vertexai": "google",
    "gemini": "google",
    "amazon_bedrock": "bedrock",
    "aws_bedrock": "bedrock",
    "mistralai": "mistral",
    "huggingface_hub": "huggingface",
    "x_ai": "xai",
    "x-ai": "xai",
}

_SLASH_PROVIDERS: frozenset[str] = frozenset(
    {
        "openai",
        "anthropic",
        "google",
        "gemini",
        "vertex_ai",
        "vertexai",
        "azure",
        "azure_openai",
        "bedrock",
        "amazon_bedrock",
        "mistral",
        "mistralai",
        "cohere",
        "groq",
        "deepseek",
        "xai",
        "x_ai",
        "together",
        "together_ai",
        "fireworks",
        "fireworks_ai",
        "perplexity",
        "ollama",
        "openrouter",
        "huggingface",
        "litellm",
    }
)


def _normalize_provider_name(raw: Any) -> str | None:
    text = normalize_single_line(raw)
    if not text:
        return None
    lower = text.lower().replace(" ", "_")
    normalized = _PROVIDER_ALIASES.get(lower, lower)
    return _PROVIDER_ALIASES.get(normalized.replace("-", "_"), normalized)


def _infer_provider(data: dict[str, Any], model: str | None) -> str:
    """Infer LLM provider from span/response metadata or model id, defaulting to ``openai``."""
    response_dict = as_response_dict(data.get("response") or data.get("_response"))
    model_config = data.get("model_config")
    sources = (
        data,
        model_config if isinstance(model_config, dict) else None,
        response_dict,
    )
    for source in sources:
        if not isinstance(source, dict):
            continue
        for key in ("provider", "llm_provider", "llmProvider", "system"):
            normalized = _normalize_provider_name(source.get(key))
            if normalized:
                return normalized

    if isinstance(model, str) and model.strip():
        lower = model.strip().lower()
        if lower.startswith("litellm/"):
            lower = lower.split("/", 1)[1]
        if "/" in lower:
            prefix = lower.split("/", 1)[0].replace("-", "_")
            if prefix in _SLASH_PROVIDERS:
                return _PROVIDER_ALIASES.get(prefix, prefix)
        if lower.startswith(("anthropic.", "amazon.", "meta.llama", "ai21.")):
            return "bedrock"
        if lower.startswith("claude") or "claude-" in lower:
            return "anthropic"
        if lower.startswith(("gemini", "palm", "imagen")):
            return "google"
        if lower.startswith(("mistral", "mixtral", "codestral", "pixtral", "ministral")):
            return "mistral"
        if lower.startswith(("command", "rerank-")):
            return "cohere"
        if lower.startswith("deepseek"):
            return "deepseek"
        if lower.startswith("grok"):
            return "xai"
    return "openai"


@dataclass
class _StoredTrace:
    context: TraceContext
    started_at: datetime
    ended: bool = False
    root_input: Any = field(default=None)
    root_output: Any = field(default=None)
    root_error: str | None = None
    earliest_start: datetime | None = None
    latest_end: datetime | None = None
    _has_root_input: bool = False
    pending_tool_calls: list[PendingToolCall] = field(default_factory=list)
    generation_seq: int = 0
    tool_call_names: dict[str, str] = field(default_factory=dict)
    failed_tool_call_ids: set[str] = field(default_factory=set)


def _get(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _span_data(span: Any) -> dict[str, Any]:
    """Prefer live attributes on span_data objects over ``export()``.

    OpenAI Agents ``export()`` often stringifies ``output`` / omits ``response``.
    Live attrs keep structured tool results and response objects intact.
    """
    data = _get(span, "span_data", {})
    if isinstance(data, dict):
        return dict(data)

    live: dict[str, Any] = {}
    for key in _LIVE_SPAN_DATA_KEYS:
        if hasattr(data, key):
            live[key] = getattr(data, key)

    exported: dict[str, Any] = {}
    export = getattr(data, "export", None)
    if callable(export):
        try:
            result = export()
            if isinstance(result, dict):
                exported = dict(result)
        except Exception:
            exported = {}

    if exported:
        merged = dict(exported)
        for key, value in live.items():
            if value is not None:
                merged[key] = value
        return merged

    if live:
        return {key: value for key, value in live.items() if value is not None}

    return {
        key: getattr(data, key)
        for key in dir(data)
        if not key.startswith("_") and not callable(getattr(data, key, None))
    }


def _parse_maybe_json(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except json.JSONDecodeError:
        return value


def _json(value: Any) -> str | None:
    return None if value is None else dumps_json(value, separators=(",", ":"))


def _message_content(message: Any) -> Any:
    if not isinstance(message, dict):
        return message
    if "content" in message:
        content = message["content"]
        if isinstance(content, list):
            return normalize_content_blocks(content, collapse_text_only=True)
        return content
    return message


def _root_trace_input(input_value: Any) -> Any:
    """Prefer the current user turn for the Lemma root input."""
    if isinstance(input_value, str):
        return input_value
    if not isinstance(input_value, list) or not input_value:
        return input_value

    for message in reversed(input_value):
        if isinstance(message, dict) and message.get("role") == "user":
            return _message_content(message)

    return _message_content(input_value[-1])


def _span_name(data: dict[str, Any]) -> str:
    if isinstance(data.get("name"), str) and data["name"]:
        return data["name"]
    span_type = data.get("type")
    if span_type == "generation":
        return "openai-agents-generation"
    if span_type == "response":
        return "openai-agents-response"
    if span_type == "agent":
        return "openai-agents-agent"
    if span_type == "guardrail":
        return "openai-agents-guardrail"
    if span_type == "handoff":
        from_agent = data.get("from_agent")
        to_agent = data.get("to_agent")
        if from_agent and to_agent:
            return f"{from_agent} to {to_agent}"
        return "openai-agents-handoff"
    if span_type in {"speech", "transcription"}:
        return f"openai-agents-{span_type}"
    if span_type == "mcp_tools":
        return "openai-agents-mcp-tools"
    return f"openai-agents-{span_type or 'span'}"


def _attributes(span: Any, data: dict[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in {
            "lemma.sdk.integration": "openai-agents",
            "openai.agents.trace_id": _get(span, "trace_id"),
            "openai.agents.span_id": _get(span, "span_id"),
            "openai.agents.parent_id": _get(span, "parent_id"),
            "openai.agents.span_type": data.get("type"),
            "openai.agents.trace_metadata": _json(_get(span, "trace_metadata")),
            "openai.agents.span_data": _json(span_data_for_attribute(data)),
        }.items()
        if value is not None
    }


def _is_generation_type(span_type: Any) -> bool:
    return span_type in {"generation", "response"}


def _is_terminal_failure_type(span_type: Any) -> bool:
    return span_type in {"agent", "task", "custom", "guardrail"}


def _error_payload(error: Any) -> Any:
    """Normalize the SDK's SpanError object into a mapping the helper reads."""
    if isinstance(error, dict):
        return error
    message = getattr(error, "message", None)
    data = getattr(error, "data", None)
    if message is None and data is None:
        return error
    payload: dict[str, Any] = {}
    if message is not None:
        payload["message"] = message if isinstance(message, str) else str(message)
    if data is not None:
        payload["data"] = data
    return payload


def _response_status_error(data: dict[str, Any]) -> str | None:
    response = as_response_dict(
        data.get("response") if data.get("response") is not None else data.get("_response")
    )
    if response is None:
        return None
    resp_error = response.get("error")
    if resp_error is not None:
        return describe_error(_error_payload(resp_error))
    status = response.get("status")
    if isinstance(status, str) and status.strip().lower() in {"failed", "cancelled", "canceled"}:
        return f"Response {status.strip().lower()}"
    return None


def _interrupted_generation_error(data: dict[str, Any], raw_output: Any) -> str | None:
    """Why a model call ended with no result, when the SDK reported no error.

    Last resort: call only after the span's own ``error`` came back empty. The
    Agents SDK ends a model call interrupted by cancellation, a timeout, or a
    closed stream with no result and no error, and passes no exception to the
    processor. It does call ``on_span_end`` from the span's ``__exit__``, so
    while that runs the exception unwinding the span is the active one.

    Returns ``None`` when the call recorded an output or usage (it returned),
    or when no exception is active (the span ended normally, or the SDK
    stopped ending spans from ``__exit__``); the span is then recorded exactly
    as the SDK reported it.
    """
    if raw_output is not None or data.get("usage") is not None:
        return None
    interrupted = sys.exc_info()[1]
    return None if interrupted is None else describe_error(interrupted)


def _span_input(data: dict[str, Any]) -> Any:
    return _parse_maybe_json(
        data.get("input") if data.get("input") is not None else data.get("_input")
    )


def _ancestor_ids_above(
    parent_id: Any,
    active_spans: dict[str, SpanRecord],
    ended_spans: dict[str, SpanRecord],
) -> list[str]:
    """Walk ancestors above ``parent_id`` within the same agent/function scope
    so a custom wrapper span around a tool call still finds its enclosing
    generation, without crossing agent or function boundaries."""
    ancestors: list[str] = []
    seen: set[str] = set()
    parent_record = (
        ended_spans.get(parent_id) or active_spans.get(parent_id)
        if isinstance(parent_id, str) and parent_id
        else None
    )
    if parent_record is None or parent_record.type in {"agent", "function"}:
        return ancestors
    if isinstance(parent_id, str) and parent_id:
        seen.add(parent_id)
    current = parent_record.parent_id
    while isinstance(current, str) and current and current not in seen:
        seen.add(current)
        ancestors.append(current)
        record = ended_spans.get(current) or active_spans.get(current)
        if record is None or record.type in {"agent", "function"}:
            break
        current = record.parent_id
    return ancestors


def _record_message_tool_names(
    messages: list[dict[str, Any]] | None,
    target: dict[str, str],
) -> None:
    if not messages:
        return
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        calls = msg.get("tool_calls")
        if not isinstance(calls, list):
            continue
        for call in calls:
            if not isinstance(call, dict):
                continue
            call_id = call.get("id")
            name = call.get("name")
            if isinstance(call_id, str) and call_id and isinstance(name, str) and name:
                target[call_id] = name


@functools.cache
def _run_sync_codes() -> frozenset[CodeType]:
    try:
        run = importlib.import_module("agents.run")
    except ImportError:
        return frozenset()
    # Each entry point is looked up on its own and skipped when the SDK
    # reshapes it, so a change falls back to the hand-off instead of raising
    # in on_trace_end and losing every trace.
    methods = (
        getattr(getattr(run, name, None), "run_sync", None)
        for name in ("Runner", "AgentRunner")
    )
    codes = (
        getattr(inspect.unwrap(method), "__code__", None)
        for method in methods
        if method is not None
    )
    return frozenset(code for code in codes if code is not None)


def _called_from_run_sync() -> bool:
    """Whether this thread is inside the Agents SDK's ``run_sync``.

    ``run_sync`` drives an event loop on the caller's thread, so trace hooks
    see a running loop there just as they do under ``await Runner.run``; only
    the call stack tells the two apart. Wrapping ``run_sync`` to set a flag
    instead would patch the SDK for every caller and add a frame that keeps
    the run's input alive in a redacted error's traceback, which ``run_sync``
    deliberately clears.
    """
    codes = _run_sync_codes()
    frame = inspect.currentframe()
    while frame is not None:
        if frame.f_code in codes:
            return True
        frame = frame.f_back
    return False


class LemmaOpenAIAgentsProcessor:
    def __init__(
        self,
        lemma: Lemma | None = None,
        *,
        api_key: str | None = None,
        project_id: str | None = None,
        release: str | None = None,
        environment: str | None = None,
        tags: list[str] | None = None,
        base_url: str | None = None,
        transport: Any = None,
        before_send: Any = None,
        max_payload_bytes: int | None = None,
        deduplicate_span_content: bool = False,
        deduplicate_span_inputs: bool = False,
        gzip: bool = False,
        metadata: dict[str, Any] | None = None,
        thread_id_key: str = "thread_id",
        user_id_key: str | None = None,
    ) -> None:
        self.lemma = lemma or Lemma(
            api_key=api_key,
            project_id=project_id,
            release=release,
            environment=environment,
            tags=tags,
            base_url=base_url,
            transport=transport,
            before_send=before_send,
            max_payload_bytes=max_payload_bytes,
            deduplicate_span_content=deduplicate_span_content,
            deduplicate_span_inputs=deduplicate_span_inputs,
            gzip=gzip,
        )
        self.metadata = metadata
        self.thread_id_key = thread_id_key
        self.user_id_key = user_id_key
        self._traces: dict[str, _StoredTrace] = {}
        self._spans: dict[str, SpanRecord] = {}
        self._span_trace_ids: dict[str, str] = {}
        self._ended_spans: dict[str, SpanRecord] = {}
        self._lock = threading.RLock()

    def on_trace_start(self, trace: Any) -> None:
        with self._lock:
            self._ensure_trace(trace)

    def on_trace_end(self, trace: Any) -> None:
        with self._lock:
            trace_id = _get(trace, "trace_id")
            stored = self._traces.get(trace_id)
            # Look up (don't ensure) so a trace already finalized by
            # force_flush/shutdown isn't recreated and sent a second time,
            # which would duplicate its spans in the append-only ingest store.
            if stored is None:
                return
            self._apply_identity(
                stored,
                _get(trace, "group_id"),
                _get(trace, "metadata"),
            )
            finalized = self._finalize(trace_id, stored)
        if finalized is None:
            return
        if _called_from_run_sync():
            # run_sync returns to sync code, such as a Lambda handler or an RQ
            # job, that can freeze or exit right after. The loop is run_sync's
            # own, so blocking it holds up only run_sync's return.
            self.lemma._deliver_automatic_until_deadline(
                *finalized, RUN_SYNC_DELIVERY_WAIT_SECONDS
            )
        else:
            self.lemma._deliver_automatic_without_blocking_loop(*finalized)

    def on_span_start(self, span: Any) -> None:
        with self._lock:
            # Only record spans when the owning trace is already known.
            if _get(span, "trace_id") not in self._traces:
                return
            handle = self._start_span(span)
            if handle is not None:
                self._track_span(span, handle)

    def on_span_end(self, span: Any) -> None:
        with self._lock:
            if _get(span, "trace_id") not in self._traces:
                return
            span_id = _get(span, "span_id")
            record = self._spans.pop(span_id, None)
            if record is None:
                handle = self._start_span(span)
                if handle is None:
                    return
                record = self._new_record(span, handle)
            self._end_span(record.handle, span, record)

    def shutdown(self) -> None:
        self.force_flush()

    def force_flush(self) -> None:
        self._finalize_open_traces()
        # Process-wide: waits on every client's queued deliveries.
        off_loop.wait_pending()

    async def aforce_flush(self) -> None:
        """``force_flush()`` for async code: waits for the same deliveries
        without blocking the event loop."""
        self._finalize_open_traces()
        await off_loop.await_pending()

    def _finalize_open_traces(self) -> None:
        # Finalize any still-open traces exactly once (a one-time terminal send
        # for traces that never received on_trace_end), then drop them so a
        # later on_trace_end or flush can't resend and duplicate spans.
        with self._lock:
            finalized = [
                self._finalize(trace_id, stored)
                for trace_id, stored in list(self._traces.items())
            ]
        for delivery in finalized:
            if delivery is not None:
                self.lemma._deliver_automatic_without_blocking_loop(*delivery)

    def _resolve_thread_id(
        self,
        group_id: Any = None,
        metadata: dict[str, Any] | None = None,
    ) -> str | None:
        if isinstance(group_id, str) and group_id:
            return group_id
        keys = [self.thread_id_key]
        if self.thread_id_key != "thread_id":
            keys.append("thread_id")
        if "threadId" not in keys:
            keys.append("threadId")
        return lookup_id([metadata, self.metadata], keys)

    def _resolve_user_id(self, metadata: dict[str, Any] | None = None) -> str | None:
        if self.user_id_key:
            return lookup_id([metadata, self.metadata], [self.user_id_key])
        return lookup_id(
            [metadata, self.metadata],
            ["userId", "user_id", "resourceId"],
        )

    def _apply_identity(
        self,
        stored: _StoredTrace,
        group_id: Any = None,
        metadata: Any = None,
    ) -> None:
        meta = dict(metadata or {}) if metadata else None
        thread_id = self._resolve_thread_id(group_id, meta)
        user_id = self._resolve_user_id(meta)
        if thread_id:
            stored.context.thread_id = thread_id
        if user_id:
            stored.context.user_id = user_id

    def _note_bounds(
        self,
        stored: _StoredTrace,
        start: datetime | None,
        end: datetime | None,
    ) -> None:
        if start is not None:
            if stored.earliest_start is None or start < stored.earliest_start:
                stored.earliest_start = start
        if end is not None:
            if stored.latest_end is None or end > stored.latest_end:
                stored.latest_end = end

    def _note_root_input(self, stored: _StoredTrace, input_value: Any) -> None:
        if input_value is None or stored._has_root_input:
            return
        stored.root_input = _root_trace_input(input_value)
        stored._has_root_input = True
        stored.context.input = stored.root_input

    def _note_root_output(self, stored: _StoredTrace, output: Any) -> None:
        if output is None or stored.root_error:
            return
        stored.root_output = output

    def _note_root_error(self, stored: _StoredTrace, error: str | None) -> None:
        if not error or stored.root_error:
            return
        stored.root_error = error

    def _forget_trace_spans(self, trace_id: str) -> None:
        for span_id, owner in list(self._span_trace_ids.items()):
            if owner != trace_id:
                continue
            self._span_trace_ids.pop(span_id, None)
            self._spans.pop(span_id, None)
            self._ended_spans.pop(span_id, None)

    def _finalize(
        self, trace_id: str, stored: _StoredTrace
    ) -> tuple[TraceContext, datetime, datetime] | None:
        """Close ``stored`` and return what to deliver, or None if it already ended.

        Callers deliver after releasing ``self._lock``, so no send or retry
        backoff holds up the other trace hooks.
        """
        self._traces.pop(trace_id, None)
        self._forget_trace_spans(trace_id)
        if stored.ended:
            return None
        stored.ended = True

        ended_at = stored.latest_end or _now()
        started_at = stored.earliest_start or stored.started_at or ended_at
        root_duration = _duration_ms(started_at, ended_at)
        if root_duration is not None:
            stored.context.duration_ms = root_duration

        if stored.root_error:
            stored.context.fail(stored.root_error)
        elif stored.root_output is not None:
            stored.context.output(stored.root_output)
        return stored.context, started_at, ended_at

    def _ensure_trace(self, trace: Any) -> _StoredTrace:
        trace_id = _get(trace, "trace_id")
        existing = self._traces.get(trace_id)
        if existing is not None:
            self._apply_identity(
                existing,
                _get(trace, "group_id"),
                _get(trace, "metadata"),
            )
            return existing

        trace_metadata = dict(_get(trace, "metadata", {}) or {})
        metadata = {
            **(self.metadata or {}),
            **trace_metadata,
            "openai_agents_trace_id": trace_id,
        }
        group_id = _get(trace, "group_id")
        if group_id is not None:
            metadata["openai_agents_group_id"] = group_id

        context = TraceContext(
            name=_get(trace, "name", "openai-agents-trace") or "openai-agents-trace",
            metadata=metadata,
            thread_id=self._resolve_thread_id(group_id, trace_metadata),
            user_id=self._resolve_user_id(trace_metadata),
        )
        _lemma_debug("client", "trace started", name=context.name)
        stored = _StoredTrace(context=context, started_at=_now())
        self._traces[trace_id] = stored
        return stored

    def _stored_for_span(self, span: Any) -> _StoredTrace | None:
        return self._traces.get(_get(span, "trace_id"))

    def _resolve_parent_id(self, span: Any) -> str | None:
        raw_parent_id = _get(span, "parent_id")
        if not isinstance(raw_parent_id, str) or not raw_parent_id:
            return None
        span_id = _get(span, "span_id")
        if raw_parent_id == span_id:
            return None
        parent = self._spans.get(raw_parent_id) or self._ended_spans.get(raw_parent_id)
        if parent is None:
            return None
        trace_id = _get(span, "trace_id")
        if trace_id is not None and parent.trace_id != trace_id:
            return None
        return raw_parent_id

    def _start_span(self, span: Any) -> SpanHandle | None:
        stored = self._stored_for_span(span)
        if stored is None:
            return None

        self._apply_identity(stored, None, _get(span, "trace_metadata"))
        data = _span_data(span)
        span_type = data.get("type")
        input_value = _span_input(data)
        if _is_generation_type(span_type):
            self._note_root_input(stored, input_value)

        span_started_at = _datetime_or_now(_get(span, "started_at"))
        self._note_bounds(stored, span_started_at, None)

        common = {
            "id": _get(span, "span_id"),
            "parent_id": self._resolve_parent_id(span),
            "name": _span_name(data),
            "input": input_value,
            "metadata": dict(self.metadata) if self.metadata else None,
            "attributes": _attributes(span, data),
            "started_at": span_started_at,
        }
        if _is_generation_type(span_type):
            model = pick_model_identity(data)
            return stored.context.start_generation(
                **common,
                model=model,
                provider=_infer_provider(data, model),
            )
        if span_type == "function":
            tool_name = normalize_single_line(data.get("name"))
            tool_call_id = direct_tool_call_id(data)
            if tool_call_id and tool_name:
                stored.tool_call_names[tool_call_id] = tool_name
            return stored.context.start_tool(
                **common,
                tool_name=tool_name,
                tool_call_id=tool_call_id,
            )
        if span_type == "guardrail":
            triggered = (
                data.get("triggered")
                if isinstance(data.get("triggered"), bool)
                else None
            )
            return stored.context.start_guardrail(
                **common,
                guardrail_triggered=triggered,
            )
        return stored.context.start_span(**common)

    def _new_record(self, span: Any, handle: SpanHandle) -> SpanRecord:
        data = _span_data(span)
        return SpanRecord(
            handle=handle,
            trace_id=_get(span, "trace_id"),
            type=data.get("type"),
            parent_id=handle.parent_id,
        )

    def _track_span(self, span: Any, handle: SpanHandle) -> SpanRecord:
        span_id = _get(span, "span_id")
        record = self._spans.get(span_id) or self._new_record(span, handle)
        if span_id is not None:
            self._spans[span_id] = record
            self._span_trace_ids[span_id] = _get(span, "trace_id")
        return record

    def _end_span(self, handle: SpanHandle, span: Any, meta: SpanRecord) -> None:
        stored = self._stored_for_span(span)
        if stored is None:
            return

        self._apply_identity(stored, None, _get(span, "trace_metadata"))
        data = _span_data(span)
        span_type = data.get("type")
        input_value = _span_input(data)
        if _is_generation_type(span_type):
            self._note_root_input(stored, input_value)

        snapshot = (
            generation_snapshot(
                data,
                input_value,
                tool_call_names=stored.tool_call_names,
                failed_tool_call_ids=stored.failed_tool_call_ids,
            )
            if _is_generation_type(span_type)
            else None
        )
        # Parse outputs for soft-error detection even when payloads are not recorded.
        if span_type == "generation":
            raw_output = generation_output(data.get("output"))
        elif span_type == "response":
            raw_output = reply_from_response(
                data,
                None if snapshot is None else snapshot["response"],
                generation_output,
            )
        else:
            raw_output = _parse_maybe_json(
                data.get("output")
                if data.get("output") is not None
                else data.get("_response")
            )

        # Keep the failure even when the SDK reports an error with no message.
        error = _get(span, "error")
        hard_error = describe_error(_error_payload(error)) if error is not None else None
        if hard_error is None and _is_generation_type(span_type):
            hard_error = _response_status_error(data)
        if hard_error is None and _is_generation_type(span_type):
            hard_error = _interrupted_generation_error(data, raw_output)

        soft_error = (
            tool_result_error(raw_output) if span_type == "function" else None
        )
        error_message = hard_error or soft_error or None

        output = None if error_message else raw_output
        raw_started_at = _get(span, "started_at")
        raw_ended_at = _get(span, "ended_at")
        span_started_at = _datetime_or_now(raw_started_at)
        span_ended_at = _datetime_or_now(raw_ended_at)
        self._note_bounds(stored, span_started_at, span_ended_at)

        # Root failure only from hard terminal/agent/task/guardrail errors —
        # not recovered child soft tool errors when a later generation succeeds.
        if hard_error and _is_terminal_failure_type(span_type):
            self._note_root_error(stored, hard_error)
        if not error_message and _is_generation_type(span_type) and output is not None:
            self._note_root_output(stored, output)

        ended_input = input_value
        ended_output = output
        if is_container_type(span_type):
            meta.own_output = data.get("output") is not None
            if ended_input is None:
                ended_input = meta.child_input
            if (
                not meta.own_output
                and not error_message
                and meta.child_output is not None
            ):
                ended_output = meta.child_output

        # Prefer the original string timestamp so payload ISO matches the SDK.
        ended_at_value = raw_ended_at if raw_ended_at is not None else span_ended_at
        # The Agents SDK fills span_data.input after on_span_start (tool
        # arguments, generation messages), so re-read it here. Skip an absent
        # input so it can't erase one captured at start.
        late_input: dict[str, Any] = {}
        if ended_input is not None:
            late_input["input"] = ended_input
        if snapshot is not None:
            late_input.update(snapshot["fields"])
            _record_message_tool_names(
                snapshot["fields"].get("llm_input_messages"), stored.tool_call_names
            )
            _record_message_tool_names(
                snapshot["output_messages"], stored.tool_call_names
            )
            if not error_message:
                stored.generation_seq += 1
                extracted = extract_pending_tool_calls(
                    snapshot["raw_output_messages"],
                    generation_span_id=str(_get(span, "span_id") or ""),
                    parent_id=meta.parent_id,
                    generation_seq=stored.generation_seq,
                )
                for call in extracted:
                    stored.pending_tool_calls.append(call)
                    if call.call_id:
                        stored.tool_call_names[call.call_id] = call.name
        messages = (
            None
            if error_message or snapshot is None
            else snapshot["output_messages"]
        )
        if messages is not None:
            late_input["llm_output_messages"] = messages

        if span_type == "function":
            tool_name = normalize_single_line(data.get("name"))
            raw_tool_input = (
                data.get("input")
                if data.get("input") is not None
                else data.get("_input")
            )
            parent_id_val = meta.parent_id
            resolved_tcid = consume_matching_tool_call_id(
                stored.pending_tool_calls,
                tool_name=tool_name,
                raw_input=raw_tool_input,
                parent_id=parent_id_val,
                ancestor_ids=_ancestor_ids_above(
                    parent_id_val, self._spans, self._ended_spans
                ),
                direct_call_id=direct_tool_call_id(data) or handle.tool_call_id,
            )
            if resolved_tcid is not None:
                late_input["tool_call_id"] = resolved_tcid
                if tool_name:
                    stored.tool_call_names.setdefault(resolved_tcid, tool_name)
                if error_message:
                    stored.failed_tool_call_ids.add(resolved_tcid)
        elif span_type == "guardrail":
            if isinstance(data.get("triggered"), bool):
                late_input["guardrail_triggered"] = data["triggered"]

        resolved_model = pick_model_identity(data)
        if _is_generation_type(span_type):
            late_input["provider"] = _infer_provider(data, resolved_model or handle.model)

        handle.end(
            **late_input,
            attributes=_attributes(span, data),
            # Failures must not invent an output — record error instead.
            output=ended_output,
            error=error_message,
            status="ERROR" if error_message else None,
            model=resolved_model,
            ended_at=ended_at_value,
            duration_ms=_duration_ms(raw_started_at, ended_at_value),
            usage=None if snapshot is None else snapshot["usage"],
        )
        span_id = _get(span, "span_id")
        if span_id is not None:
            self._ended_spans[span_id] = meta
            self._span_trace_ids[span_id] = _get(span, "trace_id")
        if _is_generation_type(span_type):
            propagate_generation_io(
                meta.parent_id,
                input_value,
                output,
                self._spans,
                self._ended_spans,
            )

        seen_parents: set[str] = set()
        parent_id = meta.parent_id
        while parent_id and parent_id not in seen_parents:
            seen_parents.add(parent_id)
            parent = self._spans.get(parent_id) or self._ended_spans.get(parent_id)
            if parent is None:
                break
            parent.handle.ensure_ended_at(ended_at_value)
            parent_id = parent.parent_id


def openai_agents(
    lemma: Lemma | None = None,
    *,
    api_key: str | None = None,
    project_id: str | None = None,
    release: str | None = None,
    environment: str | None = None,
    tags: list[str] | None = None,
    base_url: str | None = None,
    transport: Any = None,
    before_send: Any = None,
    max_payload_bytes: int | None = None,
    deduplicate_span_content: bool = False,
    deduplicate_span_inputs: bool = False,
    gzip: bool = False,
    metadata: dict[str, Any] | None = None,
    thread_id_key: str = "thread_id",
    user_id_key: str | None = None,
) -> LemmaOpenAIAgentsProcessor:
    return LemmaOpenAIAgentsProcessor(
        lemma,
        api_key=api_key,
        project_id=project_id,
        release=release,
        environment=environment,
        tags=tags,
        base_url=base_url,
        transport=transport,
        before_send=before_send,
        max_payload_bytes=max_payload_bytes,
        deduplicate_span_content=deduplicate_span_content,
        deduplicate_span_inputs=deduplicate_span_inputs,
        gzip=gzip,
        metadata=metadata,
        thread_id_key=thread_id_key,
        user_id_key=user_id_key,
    )


def instrument_openai_agents(
    processor: LemmaOpenAIAgentsProcessor | None = None,
    **options: Any,
) -> LemmaOpenAIAgentsProcessor:
    processor = processor or openai_agents(**options)
    try:
        from agents import add_trace_processor
    except ImportError as exc:
        raise ImportError(
            "uselemma-tracing: install openai-agents to use instrument_openai_agents()"
        ) from exc
    add_trace_processor(processor)
    return processor
