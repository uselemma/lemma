from __future__ import annotations

import functools
import threading
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from .client import (
    Lemma,
    SpanHandle,
    TraceContext,
    _duration_ms,
    _normalize_tool_call_id,
    _now,
)
from . import off_loop
from .langchain_eviction import (
    DEFAULT_EVICTION_INTERVAL,
    DEFAULT_OPEN_TRACE_TTL,
    coerce_interval,
    coerce_ttl,
    maybe_evict_stale_traces,
)
from .langchain_span_filter import StoredRun, end_run_handle, store_run
from .langchain_tool_result import tool_end_error
from .payload import BeforeSend, lookup_id
from .error_message import describe_error, fail_open_generations
from .langsmith_parent import resolve_traceable_ghost
from .model import pick_generation_model_identity, pick_model_identity
from .reply_text import read_content_reply
from .tool_call_id import resolve_tool_call_id_from_sources
from .tool_result import tool_result_error
from .usage import normalize_token_usage

try:
    from langchain_core.callbacks.base import BaseCallbackHandler as _CallbackHandlerBase
except ImportError:  # pragma: no cover - langchain is an optional extra

    class _CallbackHandlerBase:
        """Stand-in so the SDK imports without LangChain installed.

        LangChain 1.x reads these as attributes (not getattr). Missing
        ``run_inline`` crashes ainvoke before any span is recorded.
        """

        raise_error = False
        run_inline = False
        ignore_llm = False
        ignore_retry = False
        ignore_chain = False
        ignore_agent = False
        ignore_retriever = False
        ignore_chat_model = False
        ignore_custom_event = False

KNOWN_PROVIDERS = (
    "openai",
    "anthropic",
    "azure",
    "azure_openai",
    "google",
    "google_genai",
    "google_vertexai",
    "vertexai",
    "bedrock",
    "amazon_bedrock",
    "cohere",
    "mistral",
    "mistralai",
    "groq",
    "fireworks",
    "together",
    "ollama",
    "huggingface",
    "huggingface_hub",
    "deepseek",
    "xai",
    "perplexity",
)

CLASS_PROVIDER_HINTS: list[tuple[str, str]] = [
    ("openai", "openai"),
    ("anthropic", "anthropic"),
    ("claude", "anthropic"),
    ("azure", "azure"),
    ("vertex", "google"),
    ("google", "google"),
    ("gemini", "google"),
    ("bedrock", "bedrock"),
    ("amazon", "bedrock"),
    ("cohere", "cohere"),
    ("mistral", "mistral"),
    ("groq", "groq"),
    ("fireworks", "fireworks"),
    ("together", "together"),
    ("ollama", "ollama"),
    ("huggingface", "huggingface"),
    ("deepseek", "deepseek"),
    ("xai", "xai"),
    ("grok", "xai"),
    ("perplexity", "perplexity"),
]


@dataclass
class _StoredTrace:
    context: TraceContext
    opened_at: datetime
    ended: bool = False
    root_input: Any = None
    root_output: Any = None
    root_error: str | None = None
    earliest_start: datetime | None = None
    latest_end: datetime | None = None
    has_root_input: bool = False


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _serialized_name(serialized: Any, fallback: str) -> str:
    name = _get(serialized, "name")
    if isinstance(name, str) and name:
        return name
    ids = _get(serialized, "id")
    if isinstance(ids, list) and ids:
        return str(ids[-1])
    return fallback


def _tag_value(tags: list[str] | None, keys: list[str]) -> str | None:
    if not tags:
        return None
    for key in keys:
        prefixes = (f"{key}:", f"{key}=")
        for tag in tags:
            if not isinstance(tag, str):
                continue
            for prefix in prefixes:
                if tag.startswith(prefix):
                    value = tag[len(prefix) :].strip()
                    if value:
                        return value
    return None


def _message_content(message: Any) -> Any:
    if not isinstance(message, dict) and not hasattr(message, "content"):
        return message
    content = _get(message, "content")
    if content is not None or (isinstance(message, dict) and "content" in message):
        return content
    return message


def _role_from_class_name(name: str) -> str | None:
    lower = name.lower()
    if "human" in lower or lower == "user":
        return "user"
    if "ai" in lower or "assistant" in lower:
        return "assistant"
    if "system" in lower:
        return "system"
    if "tool" in lower:
        return "tool"
    if "function" in lower:
        return "function"
    return None


def _message_role(message: Any) -> str | None:
    role = _get(message, "role")
    if isinstance(role, str) and role:
        return role

    type_value = _get(message, "type") or _get(message, "_type")
    get_type = getattr(message, "get_type", None) or getattr(message, "getType", None)
    if callable(get_type):
        try:
            type_value = type_value or get_type()
        except Exception:
            pass

    if isinstance(type_value, str):
        mapping = {
            "human": "user",
            "user": "user",
            "ai": "assistant",
            "assistant": "assistant",
            "system": "system",
            "tool": "tool",
            "function": "function",
            "developer": "developer",
        }
        if type_value in mapping:
            return mapping[type_value]
        return _role_from_class_name(type_value) or type_value

    ids = _get(message, "id")
    if isinstance(ids, list) and ids:
        return _role_from_class_name(str(ids[-1]))

    class_name = type(message).__name__ if not isinstance(message, dict) else None
    if class_name:
        return _role_from_class_name(class_name)
    return None


def _tool_calls_from_message(message: Any) -> list[Any] | None:
    for key in ("tool_calls", "toolCalls"):
        value = _get(message, key)
        if isinstance(value, list) and value:
            return value
    additional = _get(message, "additional_kwargs") or {}
    if isinstance(additional, dict):
        calls = additional.get("tool_calls")
        if isinstance(calls, list) and calls:
            return calls
    kwargs = _get(message, "kwargs") or {}
    if isinstance(kwargs, dict):
        calls = kwargs.get("tool_calls")
        if isinstance(calls, list) and calls:
            return calls
    return None


def normalize_message(message: Any) -> dict[str, Any]:
    """Normalize LangChain message classes / dicts to ``{role, content, ...}``."""
    if isinstance(message, str):
        return {"role": "user", "content": message}

    kwargs = _get(message, "kwargs") if not isinstance(message, str) else None
    kwargs = kwargs if isinstance(kwargs, dict) else None

    if isinstance(message, dict) and "content" in message:
        content = message["content"]
    elif kwargs and "content" in kwargs:
        content = kwargs["content"]
    else:
        content = _message_content(message)

    role = _message_role(message) or (kwargs and _message_role(kwargs)) or "user"
    normalized: dict[str, Any] = {"role": role, "content": content}

    tool_calls = _tool_calls_from_message(message)
    if tool_calls is None and kwargs is not None:
        tool_calls = _tool_calls_from_message(kwargs)
    if tool_calls is not None:
        normalized["tool_calls"] = tool_calls

    tool_call_id = (
        _get(message, "tool_call_id")
        or _get(message, "toolCallId")
        or (kwargs.get("tool_call_id") if kwargs else None)
    )
    if isinstance(tool_call_id, str) and tool_call_id:
        normalized["tool_call_id"] = tool_call_id

    name = _get(message, "name") or (kwargs.get("name") if kwargs else None)
    if isinstance(name, str) and name and role in {"tool", "function"}:
        normalized["name"] = name

    return normalized


def normalize_messages(messages: list[Any]) -> list[dict[str, Any]]:
    return [normalize_message(message) for message in messages]


def _as_message_list(input_value: Any) -> list[Any] | None:
    if isinstance(input_value, list):
        return input_value
    if isinstance(input_value, dict):
        messages = input_value.get("messages")
        if isinstance(messages, list):
            return messages
        nested = input_value.get("input")
        if isinstance(nested, list):
            return nested
    return None


def root_trace_input(input_value: Any) -> Any:
    """Prefer the current user turn for the Lemma root input."""
    if isinstance(input_value, str):
        return input_value

    messages = _as_message_list(input_value)
    if messages:
        for message in reversed(messages):
            normalized = normalize_message(message)
            if normalized["role"] == "user":
                return normalized["content"]
        return normalize_message(messages[-1])["content"]

    if isinstance(input_value, dict):
        for key in (
            "input",
            "question",
            "query",
            "prompt",
            "text",
            "user_input",
            "userInput",
        ):
            value = input_value.get(key)
            if isinstance(value, str) and value:
                return value

    return input_value


def _text_from_content_blocks(content: Any) -> str | None:
    """Join text and output_text blocks for root-trace display.

    Reasoning blocks are skipped. Returns ``None`` when there is no text
    block so callers keep the original value.
    """
    reply = read_content_reply(content)
    if reply is None or not reply[0]:
        return None
    return "\n".join(reply[0])


def _structured_assistant_output(message: dict[str, Any]) -> Any:
    if message.get("tool_calls") is not None:
        return {
            "role": "assistant",
            "content": message.get("content"),
            "tool_calls": message["tool_calls"],
        }
    return message.get("content")


def _flatten_root_display(value: Any) -> Any:
    display = _text_from_content_blocks(value)
    return display if display is not None else value


def root_trace_output(output: Any) -> Any:
    if output is None or isinstance(output, str):
        return output

    display = _text_from_content_blocks(output)
    if display is not None:
        return display

    if isinstance(output, dict):
        if output.get("role") == "assistant" and (
            output.get("tool_calls") is not None or output.get("toolCalls") is not None
        ):
            return output

    messages = _as_message_list(output)
    if messages:
        for message in reversed(messages):
            normalized = normalize_message(message)
            if normalized["role"] == "assistant":
                return _flatten_root_display(_structured_assistant_output(normalized))
        return _flatten_root_display(
            _structured_assistant_output(normalize_message(messages[-1]))
        )

    if isinstance(output, dict):
        for key in ("output", "answer", "result", "text", "content"):
            value = output.get(key)
            if isinstance(value, str) and value:
                return value
            display = _text_from_content_blocks(value)
            if display is not None:
                return display
            if isinstance(value, dict):
                nested = value.get("content")
                if isinstance(nested, str):
                    return nested
                nested_display = _text_from_content_blocks(nested)
                if nested_display is not None:
                    return nested_display

    return output


def _first_text(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        if isinstance(value.get("text"), str):
            return value["text"]
        if isinstance(value.get("content"), str):
            return value["content"]
        return _first_text(value.get("message"))
    text = getattr(value, "text", None)
    if isinstance(text, str):
        return text
    content = getattr(value, "content", None)
    if isinstance(content, str):
        return content
    message = getattr(value, "message", None)
    if message is not None:
        return _first_text(message)
    return None


def _generation_message(item: Any) -> Any | None:
    if item is None:
        return None
    message = _get(item, "message")
    if message is not None:
        return message
    role = _get(item, "role")
    type_value = _get(item, "type") or _get(item, "_type")
    if isinstance(role, str) or isinstance(type_value, str):
        return item
    if isinstance(item, dict) and "content" in item and not isinstance(item.get("text"), str):
        return item
    return None


def _has_tool_calls(output: Any) -> bool:
    if isinstance(output, list):
        return any(_has_tool_calls(item) for item in output)
    if not isinstance(output, dict):
        return False
    tool_calls = output.get("tool_calls")
    if isinstance(tool_calls, list) and tool_calls:
        return True
    tool_calls = output.get("toolCalls")
    return isinstance(tool_calls, list) and bool(tool_calls)


def llm_structured_output(response: Any) -> Any:
    generations = _get(response, "generations")
    if not isinstance(generations, list):
        return response

    messages: list[dict[str, Any]] = []
    for group in generations:
        if not isinstance(group, list):
            continue
        for item in group:
            message = _generation_message(item)
            if message is not None:
                messages.append(normalize_message(message))
                continue
            text = _first_text(item)
            if text is not None:
                messages.append({"role": "assistant", "content": text})

    if len(messages) == 1:
        return _structured_assistant_output(messages[0])
    if len(messages) > 1:
        return messages

    text = "".join(
        text
        for group in generations
        if isinstance(group, list)
        for item in group
        if (text := _first_text(item))
    )
    return text or generations


def llm_output_messages(response: Any) -> list[Any] | None:
    generations = _get(response, "generations")
    if not isinstance(generations, list):
        return None
    messages: list[Any] = []
    for group in generations:
        if not isinstance(group, list):
            continue
        for item in group:
            message = _generation_message(item)
            if message is not None:
                messages.append(normalize_message(message))
                continue
            text = _first_text(item)
            if text is not None:
                messages.append({"role": "assistant", "content": text})
    return messages or None


def _provider_from_class_name(name: str) -> str | None:
    lower = name.lower()
    for needle, provider in CLASS_PROVIDER_HINTS:
        if needle in lower:
            return provider
    return None


def _normalize_provider(provider: str) -> str:
    mapping = {
        "azure_openai": "azure",
        "google_genai": "google",
        "google_vertexai": "google",
        "amazon_bedrock": "bedrock",
        "mistralai": "mistral",
        "huggingface_hub": "huggingface",
    }
    return mapping.get(provider, provider)


def _provider_from_id(ids: Any) -> str | None:
    if not isinstance(ids, list):
        return None
    for part in ids:
        if not isinstance(part, str):
            continue
        lower = part.lower().replace("-", "_")
        for provider in KNOWN_PROVIDERS:
            if lower == provider or provider in lower:
                return _normalize_provider(provider)
        if lower.startswith("langchain_") or lower.startswith("langchain"):
            rest = lower.split("_", 1)[-1] if "_" in lower else ""
            if rest and rest not in {"core", "community"}:
                return _provider_from_class_name(rest) or rest
    return None


def llm_provider(
    serialized: Any,
    extra_params: dict[str, Any] | None = None,
    metadata: dict[str, Any] | None = None,
) -> str | None:
    kwargs = _get(serialized, "kwargs", {}) or {}
    for source in (
        kwargs,
        serialized if isinstance(serialized, dict) else None,
        extra_params,
        metadata,
    ):
        if not source:
            continue
        for key in ("provider", "ls_provider", "llm_provider", "llmProvider"):
            value = source.get(key) if isinstance(source, dict) else _get(source, key)
            if isinstance(value, str) and value and value != "langchain":
                return value

    from_id = _provider_from_id(_get(serialized, "id"))
    if from_id:
        return from_id

    class_name = _serialized_name(serialized, "")
    if class_name:
        from_class = _provider_from_class_name(class_name)
        if from_class:
            return from_class

    type_value = None
    if extra_params:
        type_value = extra_params.get("_type")
    if type_value is None and isinstance(kwargs, dict):
        type_value = kwargs.get("_type")
    if isinstance(type_value, str):
        return _provider_from_class_name(type_value)
    return None


def _resolve_generation_identity(
    serialized: Any,
    invocation_params: dict[str, Any] | None = None,
    metadata: dict[str, Any] | None = None,
) -> tuple[str | None, str | None]:
    """Resolve provider and model from serialized / invocation / run metadata."""
    provider = llm_provider(serialized, invocation_params, metadata)
    model = (
        pick_model_identity(_get(serialized, "kwargs"))
        or pick_model_identity(serialized)
        or pick_model_identity(invocation_params)
        or pick_model_identity(metadata)
    )
    return provider, model


def _langchain_attributes(
    run_id: str, parent_run_id: str | None, run_type: str
) -> dict[str, Any]:
    attrs: dict[str, Any] = {
        "lemma.sdk.integration": "langchain",
        "langchain.run_id": str(run_id),
        "langchain.run_type": run_type,
    }
    if parent_run_id is not None:
        attrs["langchain.parent_run_id"] = str(parent_run_id)
    return attrs


def llm_token_usage(response: Any) -> dict[str, int | float] | None:
    """Extract usage from LLMResult.llm_output and/or message usage_metadata."""
    llm_output = _get(response, "llm_output")
    if llm_output is None:
        llm_output = _get(response, "llmOutput")
    from_output = normalize_token_usage(llm_output)
    if from_output is not None:
        return from_output

    generations = _get(response, "generations")
    if not isinstance(generations, list):
        return None
    for group in generations:
        if not isinstance(group, list):
            continue
        for item in group:
            if not isinstance(item, dict) and not hasattr(item, "__dict__"):
                continue
            message = _get(item, "message")
            if message is not None:
                from_message = (
                    normalize_token_usage(_get(message, "usage_metadata"))
                    or normalize_token_usage(_get(message, "usageMetadata"))
                    or normalize_token_usage(_get(message, "response_metadata"))
                    or normalize_token_usage(message)
                )
                if from_message is not None:
                    return from_message
            from_item = (
                normalize_token_usage(_get(item, "usage_metadata"))
                or normalize_token_usage(_get(item, "generationInfo"))
                or normalize_token_usage(item if isinstance(item, dict) else None)
            )
            if from_item is not None:
                return from_item
    return None

def _resolve_tool_call_id(
    direct: Any,
    metadata: Mapping[str, Any] | None = None,
) -> str | None:
    return _normalize_tool_call_id(direct) or resolve_tool_call_id_from_sources(
        (metadata if isinstance(metadata, Mapping) else None,)
    )


def _tool_call_id_from_output(output: Any) -> str | None:
    if output is None:
        return None
    kwargs = (
        output.get("kwargs")
        if isinstance(output, Mapping)
        else getattr(output, "kwargs", None)
    )
    return resolve_tool_call_id_from_sources(
        (output, kwargs if isinstance(kwargs, Mapping) else None)
    )


def _locked(callback: Callable[..., None]) -> Callable[..., None]:
    """Run a handler callback under the handler's lock, then deliver the traces
    it finished once the lock is released, so a send never holds up another
    thread's callback. A callback re-entered on the same thread leaves its
    traces for the outermost call to deliver.
    """

    @functools.wraps(callback)
    def run(self: LemmaLangChainCallbackHandler, *args: Any, **kwargs: Any) -> None:
        finished: list[tuple[TraceContext, datetime, datetime]] = []
        try:
            with self._lock:
                self._depth += 1
                try:
                    callback(self, *args, **kwargs)
                finally:
                    # Swapped before the count drops, so a call that re-enters
                    # here appends to the list this call takes.
                    if self._depth == 1:
                        finished, self._finished = self._finished, []
                    self._depth -= 1
        finally:
            for context, started_at, ended_at in finished:
                self.lemma._deliver_automatic_without_blocking_loop(
                    context, started_at, ended_at
                )

    return run


class LemmaLangChainCallbackHandler(_CallbackHandlerBase):
    """LangChain callback handler that owns one Lemma trace per root run.

    Open traces that stay idle (no child start/end) past ``open_trace_ttl``
    (default 2 hours) are finalized and sent. The sweep runs from every
    ``on_*_start`` callback at most once per ``eviction_interval`` (default
    5 minutes). A long-running agent that still emits callbacks is not
    evicted. Stale owned traces are sent the same way ``flush()`` sends them
    — root input and any completed child spans — rather than silently
    dropped. A cancelled run is not marked as an error. ``flush()`` /
    ``shutdown()`` still finalize every remaining open trace immediately.
    A model call still open when its failed run's trace is sent is closed
    with the run's error.
    """

    name = "lemma"
    # Async runs call this handler on the event loop's thread instead of an
    # executor thread, so finalizing hands delivery to the SDK's pool and
    # ainvoke() does not wait for it. The callbacks only record spans in
    # memory; delivery is the one blocking step.
    run_inline = True

    def __init__(
        self,
        lemma: Lemma | None = None,
        *,
        api_key: str | None = None,
        project_id: str | None = None,
        release: str | None = None,
        base_url: str | None = None,
        transport: Any = None,
        before_send: BeforeSend | None = None,
        max_payload_bytes: int | None = None,
        deduplicate_span_content: bool = False,
        agent_name: str | None = None,
        metadata: dict[str, Any] | None = None,
        thread_id_key: str = "thread_id",
        user_id_key: str | None = None,
        exclude_span_names: Iterable[str] | None = None,
        include_span: Callable[[str], bool] | None = None,
        open_trace_ttl: float | int | timedelta | None = DEFAULT_OPEN_TRACE_TTL,
        eviction_interval: float | int | timedelta | None = DEFAULT_EVICTION_INTERVAL,
    ) -> None:
        self.lemma = lemma or Lemma(
            api_key=api_key,
            project_id=project_id,
            release=release,
            base_url=base_url,
            transport=transport,
            before_send=before_send,
            max_payload_bytes=max_payload_bytes,
            deduplicate_span_content=deduplicate_span_content,
        )
        self.agent_name = agent_name
        self.metadata = metadata or {}
        self.thread_id_key = thread_id_key
        self.user_id_key = user_id_key
        self.exclude_span_names = tuple(exclude_span_names or ())
        self.include_span = include_span
        self.open_trace_ttl = coerce_ttl(open_trace_ttl)
        self.eviction_interval = coerce_interval(eviction_interval)
        # LangChain calls one handler from many threads: requests that share
        # it, and the parallel branches of a sync run. Callbacks change this
        # state only under the lock. It is reentrant because the cycle
        # collector can close an abandoned stream generator on a thread that
        # holds it, and LangChain then calls on_chain_error on that thread in
        # the middle of the outer callback, so loops over the maps iterate a
        # snapshot.
        self._lock = threading.RLock()
        # ``_locked`` calls in progress on the thread that holds the lock.
        self._depth = 0
        self._last_eviction: datetime | None = None
        self._runs: dict[str, StoredRun] = {}
        self._traces: dict[str, _StoredTrace] = {}
        # Traces finalized under the lock, delivered by ``_locked`` after it.
        self._finished: list[tuple[TraceContext, datetime, datetime]] = []

    # Copies must share the run and trace maps and the lock, so a deep copy of
    # a model or config that holds this handler returns the handler itself.
    def __deepcopy__(self, memo: dict[int, Any]) -> LemmaLangChainCallbackHandler:
        return self

    def __copy__(self) -> LemmaLangChainCallbackHandler:
        return self

    def _store_run(
        self,
        run_id: str,
        *,
        name: str,
        kind: str,
        started_at: datetime,
        owning_trace_id: str,
        root_run_id: str,
        owns_trace: bool,
        parent_run_id: str | None,
        start_handle: Callable[[], SpanHandle],
    ) -> StoredRun:
        return store_run(
            self._runs,
            run_id,
            name=name,
            kind=kind,
            started_at=started_at,
            owning_trace_id=owning_trace_id,
            root_run_id=root_run_id,
            owns_trace=owns_trace,
            parent_run_id=parent_run_id,
            parent=self._parent_run(parent_run_id),
            start_handle=start_handle,
            exclude_span_names=self.exclude_span_names,
            include_span=self.include_span,
        )

    def _trace_name(self, serialized: Any, fallback: str) -> str:
        return self.agent_name or _serialized_name(serialized, fallback)

    def _resolve_thread_id(
        self,
        metadata: dict[str, Any] | None = None,
        tags: list[str] | None = None,
    ) -> str | None:
        keys = [
            self.thread_id_key,
            "thread_id",
            "threadId",
            "conversation_id",
            "session_id",
        ]
        return lookup_id([metadata, self.metadata], keys) or _tag_value(tags, keys)

    def _resolve_user_id(
        self,
        metadata: dict[str, Any] | None = None,
        tags: list[str] | None = None,
    ) -> str | None:
        if self.user_id_key:
            return lookup_id(
                [metadata, self.metadata], [self.user_id_key]
            ) or _tag_value(tags, [self.user_id_key])
        keys = ["user_id", "userId", "resourceId"]
        return lookup_id([metadata, self.metadata], keys) or _tag_value(tags, keys)

    def _apply_identity(
        self,
        stored: _StoredTrace,
        metadata: dict[str, Any] | None = None,
        tags: list[str] | None = None,
    ) -> None:
        thread_id = self._resolve_thread_id(metadata, tags)
        user_id = self._resolve_user_id(metadata, tags)
        if thread_id:
            stored.context.thread_id = thread_id
        if user_id:
            stored.context.user_id = user_id

    def _note_bounds(
        self,
        stored: _StoredTrace,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> None:
        if start is not None and (
            stored.earliest_start is None or start < stored.earliest_start
        ):
            stored.earliest_start = start
        if end is not None and (stored.latest_end is None or end > stored.latest_end):
            stored.latest_end = end

    def _note_root_input(self, stored: _StoredTrace, input_value: Any) -> None:
        if input_value is None or stored.has_root_input:
            return
        stored.root_input = root_trace_input(input_value)
        stored.has_root_input = True
        stored.context.input = stored.root_input

    def _note_root_output(self, stored: _StoredTrace, output: Any) -> None:
        if output is None or stored.root_error:
            return
        stored.root_output = root_trace_output(output)

    def _note_root_error(self, stored: _StoredTrace, error: str | None) -> None:
        if not error or stored.root_error:
            return
        stored.root_error = error

    def _create_owned_trace(
        self,
        run_id: str,
        name: str,
        input_value: Any,
        kind: str,
        metadata: dict[str, Any] | None = None,
        tags: list[str] | None = None,
    ) -> tuple[_StoredTrace, StoredRun]:
        started_at = _now()
        context = TraceContext(
            name=name,
            input=root_trace_input(input_value),
            metadata={
                **self.metadata,
                **(metadata or {}),
                "langchain_run_id": str(run_id),
            },
            thread_id=self._resolve_thread_id(metadata, tags),
            user_id=self._resolve_user_id(metadata, tags),
        )
        stored = _StoredTrace(
            context=context,
            opened_at=started_at,
            earliest_start=started_at,
            has_root_input=input_value is not None,
            root_input=root_trace_input(input_value),
        )
        self._traces[str(run_id)] = stored
        run = StoredRun(
            owning_trace_id=str(run_id),
            root_run_id=str(run_id),
            kind=kind,
            started_at=started_at,
            owns_trace=True,
        )
        self._runs[str(run_id)] = run
        return stored, run

    def _parent_run(self, parent_run_id: str | None) -> StoredRun | None:
        if parent_run_id is None:
            return None
        pid = str(parent_run_id)
        stored = self._runs.get(pid)
        if stored is not None:
            return stored
        ancestor_id = resolve_traceable_ghost(parent_run_id, self._runs)
        if ancestor_id is None:
            return None
        stored = self._runs[ancestor_id]
        # Alias the LangSmith-only ghost so later callbacks resolve in one hop.
        self._runs[pid] = stored
        return stored

    def _resolve_attachment(
        self,
        run_id: str,
        parent_run_id: str | None,
        create_root: Any,
    ) -> tuple[_StoredTrace, str | None, bool, str, str]:
        parent = self._parent_run(parent_run_id)
        if parent is None:
            stored, _run = create_root()
            return stored, None, True, str(run_id), str(run_id)

        stored = self._traces.get(parent.owning_trace_id)
        if stored is None or stored.ended:
            stored, _run = create_root()
            return stored, None, True, str(run_id), str(run_id)

        parent_id = parent.handle.id if parent.handle is not None else None
        return stored, parent_id, False, parent.owning_trace_id, parent.root_run_id

    def _forget_trace_runs(self, owning_trace_id: str) -> None:
        for run_id, run in list(self._runs.items()):
            if run.owning_trace_id == owning_trace_id:
                self._runs.pop(run_id, None)

    def _maybe_evict_stale_traces(self) -> None:
        self._last_eviction = maybe_evict_stale_traces(
            self._traces,
            ttl=self.open_trace_ttl,
            interval=self.eviction_interval,
            last_eviction=self._last_eviction,
            now=_now(),
            finalize=self._finalize,
            run_activity=self._run_activity,
        )

    def _run_activity(self) -> dict[str, list[datetime]]:
        activity: dict[str, list[datetime]] = {}
        for run in list(self._runs.values()):
            activity.setdefault(run.owning_trace_id, []).append(run.started_at)
        return activity

    def _finalize(self, owning_trace_id: str, stored: _StoredTrace) -> None:
        self._traces.pop(owning_trace_id, None)
        if stored.ended:
            self._forget_trace_runs(owning_trace_id)
            return
        stored.ended = True

        ended_at = stored.latest_end or _now()
        # LangChain reports a cancelled run on the chain but reports no end or
        # error for the model call in flight. A filtered run holds its parent's
        # handle, not its own.
        fail_open_generations(
            (
                run.handle
                for run in list(self._runs.values())
                if run.owning_trace_id == owning_trace_id
                and run.kind == "llm"
                and not run.skipped
                and run.handle is not None
            ),
            stored.root_error,
            ended_at,
        )
        self._forget_trace_runs(owning_trace_id)
        started_at = stored.earliest_start or stored.opened_at or ended_at
        duration = _duration_ms(started_at, ended_at)
        if duration is not None:
            stored.context.duration_ms = duration

        if stored.root_error:
            stored.context.fail(stored.root_error)
        elif stored.root_output is not None:
            stored.context.output(stored.root_output)
        self._finished.append((stored.context, started_at, ended_at))

    def _maybe_finalize_owner(self, run: StoredRun, ended_at: datetime) -> None:
        if not run.owns_trace:
            return
        stored = self._traces.get(run.owning_trace_id)
        if stored is None:
            return
        self._note_bounds(stored, run.started_at, ended_at)
        self._finalize(run.owning_trace_id, stored)

    def _deferred_owner_for(self, owning_trace_id: str) -> StoredRun | None:
        for run in list(self._runs.values()):
            if (
                run.owns_trace
                and run.defer_finalize
                and run.owning_trace_id == owning_trace_id
            ):
                return run
        return None

    @_locked
    def on_chain_start(
        self,
        serialized: Any,
        inputs: Any,
        *,
        run_id: str,
        parent_run_id: str | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        run_type: str | None = None,
        name: str | None = None,
        **_: Any,
    ) -> None:
        self._maybe_evict_stale_traces()
        started_at = _now()
        chain_name = name or _serialized_name(serialized, "langchain-chain")
        parent = self._parent_run(parent_run_id)

        if parent is None:
            trace_serialized = dict(serialized or {}) if isinstance(serialized, dict) else {}
            if name:
                trace_serialized["name"] = name
            self._create_owned_trace(
                str(run_id),
                self._trace_name(trace_serialized or serialized, "langchain-run"),
                inputs,
                "chain",
                metadata,
                tags,
            )
            return

        stored = self._traces.get(parent.owning_trace_id)
        if stored is None or stored.ended:
            trace_serialized = dict(serialized or {}) if isinstance(serialized, dict) else {}
            if name:
                trace_serialized["name"] = name
            self._create_owned_trace(
                str(run_id),
                self._trace_name(trace_serialized or serialized, "langchain-run"),
                inputs,
                "chain",
                metadata,
                tags,
            )
            return

        self._apply_identity(stored, metadata, tags)
        self._note_bounds(stored, started_at, None)
        self._store_run(
            str(run_id),
            name=chain_name,
            kind="chain",
            started_at=started_at,
            owning_trace_id=parent.owning_trace_id,
            root_run_id=parent.root_run_id,
            owns_trace=False,
            parent_run_id=parent_run_id,
            start_handle=lambda: stored.context.start_span(
                name=chain_name,
                parent_id=parent.handle.id if parent.handle is not None else None,
                input=inputs,
                metadata=self.metadata,
                attributes=_langchain_attributes(
                    str(run_id), parent_run_id, run_type or "chain"
                ),
                started_at=started_at,
            ),
        )

    @_locked
    def on_chain_end(self, outputs: Any, *, run_id: str, **_: Any) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        stored = self._traces.get(run.owning_trace_id)

        end_run_handle(
            run,
            output=outputs,
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
        )

        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                self._note_root_output(stored, outputs)
            if run.owns_trace:
                self._finalize(run.owning_trace_id, stored)

    @_locked
    def on_chain_error(self, error: BaseException, *, run_id: str, **_: Any) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        message = describe_error(error)
        stored = self._traces.get(run.owning_trace_id)

        end_run_handle(
            run,
            status="ERROR",
            error=message,
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
        )

        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                self._note_root_error(stored, message)
                self._finalize(run.owning_trace_id, stored)

    @_locked
    def on_llm_start(
        self,
        serialized: Any,
        prompts: list[str],
        *,
        run_id: str,
        parent_run_id: str | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        invocation_params: dict[str, Any] | None = None,
        **_: Any,
    ) -> None:
        self._maybe_evict_stale_traces()
        started_at = _now()
        stored, parent_id, owns_trace, owning_trace_id, root_run_id = (
            self._resolve_attachment(
                str(run_id),
                parent_run_id,
                lambda: self._create_owned_trace(
                    str(run_id),
                    self._trace_name(serialized, "langchain-llm"),
                    prompts,
                    "llm",
                    metadata,
                    tags,
                ),
            )
        )

        if owns_trace:
            self._note_root_input(stored, prompts)
        self._apply_identity(stored, metadata, tags)
        self._note_bounds(stored, started_at, None)

        provider, model = _resolve_generation_identity(
            serialized, invocation_params, metadata
        )
        generation_name = _serialized_name(serialized, "langchain-llm")
        self._store_run(
            str(run_id),
            name=generation_name,
            kind="llm",
            started_at=started_at,
            owning_trace_id=owning_trace_id,
            root_run_id=root_run_id,
            owns_trace=owns_trace,
            parent_run_id=parent_run_id,
            start_handle=lambda: stored.context.start_generation(
                name=generation_name,
                parent_id=parent_id,
                input=prompts,
                metadata=self.metadata,
                model=model,
                llm_provider=provider,
                llm_input_messages=[
                    {"role": "user", "content": prompt} for prompt in prompts
                ],
                llm_invocation_parameters=invocation_params,
                attributes=_langchain_attributes(str(run_id), parent_run_id, "llm"),
                started_at=started_at,
            ),
        )

    @_locked
    def on_chat_model_start(
        self,
        serialized: Any,
        messages: list[list[Any]],
        *,
        run_id: str,
        parent_run_id: str | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        invocation_params: dict[str, Any] | None = None,
        **_: Any,
    ) -> None:
        self._maybe_evict_stale_traces()
        started_at = _now()
        flat_messages = [message for group in messages for message in group]
        normalized = normalize_messages(flat_messages)

        stored, parent_id, owns_trace, owning_trace_id, root_run_id = (
            self._resolve_attachment(
                str(run_id),
                parent_run_id,
                lambda: self._create_owned_trace(
                    str(run_id),
                    self._trace_name(serialized, "langchain-chat-model"),
                    flat_messages,
                    "llm",
                    metadata,
                    tags,
                ),
            )
        )

        if owns_trace:
            self._note_root_input(stored, flat_messages)
        self._apply_identity(stored, metadata, tags)
        self._note_bounds(stored, started_at, None)

        provider, model = _resolve_generation_identity(
            serialized, invocation_params, metadata
        )
        chat_name = _serialized_name(serialized, "langchain-chat-model")
        self._store_run(
            str(run_id),
            name=chat_name,
            kind="llm",
            started_at=started_at,
            owning_trace_id=owning_trace_id,
            root_run_id=root_run_id,
            owns_trace=owns_trace,
            parent_run_id=parent_run_id,
            start_handle=lambda: stored.context.start_generation(
                name=chat_name,
                parent_id=parent_id,
                input=normalized,
                metadata=self.metadata,
                model=model,
                llm_provider=provider,
                llm_input_messages=normalized,
                llm_invocation_parameters=invocation_params,
                attributes=_langchain_attributes(str(run_id), parent_run_id, "llm"),
                started_at=started_at,
            ),
        )

    @_locked
    def on_llm_end(self, response: Any, *, run_id: str, **_: Any) -> None:
        run_key = str(run_id)
        run = self._runs.get(run_key)
        if run is None:
            return
        ended_at = _now()
        structured = llm_structured_output(response)
        output_messages = llm_output_messages(response)
        soft_error = tool_result_error(structured)
        awaiting_tools = soft_error is None and _has_tool_calls(structured)

        model = pick_generation_model_identity(response)
        end_run_handle(
            run,
            output=structured if soft_error is None else None,
            error=soft_error,
            status="ERROR" if soft_error else None,
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
            llm_output_messages=(output_messages if soft_error is None else None),
            usage=llm_token_usage(response),
            **({"model": model} if model else {}),
        )

        stored = self._traces.get(run.owning_trace_id)
        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                if soft_error:
                    self._note_root_error(stored, soft_error)
                else:
                    self._note_root_output(stored, structured)
            elif soft_error is None:
                self._note_root_output(stored, structured)

        if awaiting_tools:
            # Keep the run stub so tool/follow-up generation callbacks can nest
            # under this generation (whether or not this run owns the root).
            if run.owns_trace:
                run.defer_finalize = True
            return

        self._runs.pop(run_key, None)

        if run.owns_trace:
            self._maybe_finalize_owner(run, ended_at)
            return

        deferred = self._deferred_owner_for(run.owning_trace_id)
        if deferred is not None:
            self._runs.pop(deferred.root_run_id, None)
            self._maybe_finalize_owner(deferred, ended_at)

    def _finalize_deferred_owner(
        self,
        owning_trace_id: str,
        ended_at: datetime,
        root_error: str | None = None,
    ) -> None:
        deferred = self._deferred_owner_for(owning_trace_id)
        if deferred is None:
            return
        stored = self._traces.get(deferred.owning_trace_id)
        if stored is not None and root_error:
            self._note_root_error(stored, root_error)
        self._runs.pop(deferred.root_run_id, None)
        self._maybe_finalize_owner(deferred, ended_at)

    @_locked
    def on_llm_error(self, error: BaseException, *, run_id: str, **_: Any) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        message = describe_error(error)
        end_run_handle(
            run,
            status="ERROR",
            error=message,
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
        )
        stored = self._traces.get(run.owning_trace_id)
        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                self._note_root_error(stored, message)
        if run.owns_trace:
            self._maybe_finalize_owner(run, ended_at)
            return
        self._finalize_deferred_owner(run.owning_trace_id, ended_at, message)

    @_locked
    def on_tool_start(
        self,
        serialized: Any,
        input_str: Any,
        *,
        run_id: str,
        parent_run_id: str | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        tool_call_id: str | None = None,
        **_: Any,
    ) -> None:
        self._maybe_evict_stale_traces()
        started_at = _now()
        stored, parent_id, owns_trace, owning_trace_id, root_run_id = (
            self._resolve_attachment(
                str(run_id),
                parent_run_id,
                lambda: self._create_owned_trace(
                    str(run_id),
                    self._trace_name(serialized, "langchain-tool"),
                    input_str,
                    "tool",
                    metadata,
                    tags,
                ),
            )
        )

        if owns_trace:
            self._note_root_input(stored, input_str)
        self._apply_identity(stored, metadata, tags)
        self._note_bounds(stored, started_at, None)

        name = _serialized_name(serialized, "langchain-tool")
        resolved_tool_call_id = _resolve_tool_call_id(tool_call_id, metadata)
        self._store_run(
            str(run_id),
            name=name,
            kind="tool",
            started_at=started_at,
            owning_trace_id=owning_trace_id,
            root_run_id=root_run_id,
            owns_trace=owns_trace,
            parent_run_id=parent_run_id,
            start_handle=lambda: stored.context.start_tool(
                name=name,
                parent_id=parent_id,
                tool_name=name,
                tool_call_id=resolved_tool_call_id,
                input=input_str,
                metadata=self.metadata,
                attributes=_langchain_attributes(str(run_id), parent_run_id, "tool"),
                started_at=started_at,
            ),
        )

    @_locked
    def on_tool_end(
        self,
        output: Any,
        *,
        run_id: str,
        tool_call_id: str | None = None,
        **_: Any,
    ) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        soft_error = tool_end_error(output)
        fallback_tool_call_id = _normalize_tool_call_id(
            tool_call_id
        ) or _tool_call_id_from_output(output)
        if soft_error is not None:
            end_run_handle(
                run,
                status="ERROR",
                error=soft_error,
                tool_call_id=fallback_tool_call_id,
                ended_at=ended_at,
                duration_ms=_duration_ms(run.started_at, ended_at),
            )
        else:
            end_run_handle(
                run,
                output=output,
                tool_call_id=fallback_tool_call_id,
                ended_at=ended_at,
                duration_ms=_duration_ms(run.started_at, ended_at),
            )

        stored = self._traces.get(run.owning_trace_id)
        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                if soft_error is not None:
                    self._note_root_error(stored, soft_error)
                else:
                    self._note_root_output(stored, output)

        self._maybe_finalize_owner(run, ended_at)

    @_locked
    def on_tool_error(
        self,
        error: BaseException,
        *,
        run_id: str,
        tool_call_id: str | None = None,
        **_: Any,
    ) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        message = describe_error(error)
        end_run_handle(
            run,
            status="ERROR",
            error=message,
            tool_call_id=_normalize_tool_call_id(tool_call_id),
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
        )
        stored = self._traces.get(run.owning_trace_id)
        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                self._note_root_error(stored, message)
        if run.owns_trace:
            self._maybe_finalize_owner(run, ended_at)
            return
        self._finalize_deferred_owner(run.owning_trace_id, ended_at, message)

    @_locked
    def on_retriever_start(
        self,
        serialized: Any,
        query: str,
        *,
        run_id: str,
        parent_run_id: str | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        **_: Any,
    ) -> None:
        self._maybe_evict_stale_traces()
        started_at = _now()
        stored, parent_id, owns_trace, owning_trace_id, root_run_id = (
            self._resolve_attachment(
                str(run_id),
                parent_run_id,
                lambda: self._create_owned_trace(
                    str(run_id),
                    self._trace_name(serialized, "langchain-retriever"),
                    query,
                    "retriever",
                    metadata,
                    tags,
                ),
            )
        )

        if owns_trace:
            self._note_root_input(stored, query)
        self._apply_identity(stored, metadata, tags)
        self._note_bounds(stored, started_at, None)

        retriever_name = _serialized_name(serialized, "langchain-retriever")
        self._store_run(
            str(run_id),
            name=retriever_name,
            kind="retriever",
            started_at=started_at,
            owning_trace_id=owning_trace_id,
            root_run_id=root_run_id,
            owns_trace=owns_trace,
            parent_run_id=parent_run_id,
            start_handle=lambda: stored.context.start_span(
                name=retriever_name,
                parent_id=parent_id,
                input=query,
                metadata=self.metadata,
                attributes=_langchain_attributes(str(run_id), parent_run_id, "retriever"),
                started_at=started_at,
            ),
        )

    @_locked
    def on_retriever_end(self, documents: list[Any], *, run_id: str, **_: Any) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        end_run_handle(
            run,
            output=documents,
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
        )
        stored = self._traces.get(run.owning_trace_id)
        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                self._note_root_output(stored, documents)
        self._maybe_finalize_owner(run, ended_at)

    @_locked
    def on_retriever_error(
        self, error: BaseException, *, run_id: str, **_: Any
    ) -> None:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        ended_at = _now()
        message = describe_error(error)
        end_run_handle(
            run,
            status="ERROR",
            error=message,
            ended_at=ended_at,
            duration_ms=_duration_ms(run.started_at, ended_at),
        )
        stored = self._traces.get(run.owning_trace_id)
        if stored is not None:
            self._note_bounds(stored, run.started_at, ended_at)
            if run.owns_trace:
                self._note_root_error(stored, message)
        self._maybe_finalize_owner(run, ended_at)

    def flush(self) -> None:
        """Finalize all open owned traces (idempotent; does not resend), then wait
        for deliveries handed to the worker pool from a running event loop."""
        self._finalize_open_traces()
        # Process-wide: waits on every client's queued deliveries.
        off_loop.wait_pending()

    async def aflush(self) -> None:
        """``flush()`` for async code: waits for the same deliveries without
        blocking the event loop."""
        self._finalize_open_traces()
        await off_loop.await_pending()

    @_locked
    def _finalize_open_traces(self) -> None:
        for trace_id, stored in list(self._traces.items()):
            self._finalize(trace_id, stored)

    def shutdown(self) -> None:
        """Finalize open traces, as ``flush()`` does. Runs that other threads
        open meanwhile stay tracked, so they still end in a whole trace."""
        self.flush()


def langchain(**options: Any) -> LemmaLangChainCallbackHandler:
    return LemmaLangChainCallbackHandler(**options)


def langgraph(**options: Any) -> LemmaLangChainCallbackHandler:
    """LangGraph adapter: LangChain callbacks with a LangGraph default name."""
    return LemmaLangChainCallbackHandler(
        **{"agent_name": "langgraph-agent", **options}
    )
