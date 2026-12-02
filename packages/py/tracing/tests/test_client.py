from __future__ import annotations

import inspect
import json
import os
from datetime import datetime, timezone
from decimal import Decimal

import pytest

from helpers import make_transport
from uselemma_tracing.client import Lemma, SpanHandle, TraceContext
from uselemma_tracing.delivery import (
    INGEST_MAX_ATTEMPTS,
    INGEST_REQUEST_TIMEOUT_SECONDS,
)
from uselemma_tracing.debug_mode import (
    DEBUG_VERIFY_REMOVED_MESSAGE,
    _reset_debug_verify_notice,
    disable_debug_mode,
    enable_debug_mode,
)
from uselemma_tracing.serialize import TRACE_STRING_MAX_LENGTH

PROJECT_ID = "10000000-0000-0000-0000-000000000001"


def test_default_urllib_transport_identifies_the_sdk(monkeypatch):
    requests = []
    timeouts = []

    class Response:
        status = 201
        headers = {}

        def read(self):
            return b"{}"

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    def urlopen(request, timeout=None):
        requests.append(request)
        timeouts.append(timeout)
        return Response()

    monkeypatch.setattr("uselemma_tracing.client.urllib.request.urlopen", urlopen)

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
    )
    lemma.trace("support-agent", lambda _trace: "ok")

    assert len(requests) == 1
    assert requests[0].get_header("User-agent").startswith("uselemma-tracing/")
    assert timeouts == [INGEST_REQUEST_TIMEOUT_SECONDS]


def test_custom_transport_receives_sdk_user_agent():
    seen = {}

    def transport(_url, headers, _body):
        seen.update(headers)
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    lemma.trace("support-agent", lambda _trace: "ok")

    assert seen["User-Agent"].startswith("uselemma-tracing/")
    assert seen["Authorization"] == "Bearer key"
    assert seen["Content-Type"] == "application/json"


def test_custom_transport_lets_caller_user_agent_win():
    seen = {}

    def transport(_url, headers, _body):
        seen.update(headers)
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    lemma.transport(
        "https://api.example.test/traces/ingest",
        {
            "Authorization": "Bearer key",
            "Content-Type": "application/json",
            "User-Agent": "my-app/1.0",
        },
        b"{}",
    )

    assert seen["User-Agent"] == "my-app/1.0"
    assert seen["Authorization"] == "Bearer key"


def test_lemma_trace_posts_completed_trace():
    calls = []

    def transport(url, headers, body):
        calls.append((url, headers, json.loads(body.decode())))
        return 201, "{}"

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        transport=transport,
    )

    result = lemma.trace(
        "support-agent",
        lambda trace: (
            trace.record_tool(
                name="search_docs",
                input={"query": "order"},
                output={"status": "shipped"},
                duration_ms=25,
                tool_parameters={"query": "string"},
            ),
            trace.record_generation(
                name="draft-reply",
                input="prompt",
                output="answer",
                model="gpt-4o",
                duration_ms=40,
                llm_invocation_parameters={"temperature": 0.2},
                llm_input_messages=[{"role": "user", "content": "where is my order?"}],
            ),
            "it arrives Friday",
        )[-1],
        input="where is my order?",
        thread_id="thread-1",
        user_id="user-1",
        duration_ms=1234,
    )

    assert result == "it arrives Friday"
    assert len(calls) == 1
    url, headers, body = calls[0]
    assert url == "https://api.example.test/traces/ingest"
    assert headers["Authorization"] == "Bearer key"
    assert body["project_id"] == PROJECT_ID
    assert body["trace"]["name"] == "support-agent"
    assert body["trace"]["input"] == "where is my order?"
    assert body["trace"]["output"] == "it arrives Friday"
    assert body["trace"]["thread_id"] == "thread-1"
    assert body["trace"]["user_id"] == "user-1"
    assert body["trace"]["duration_ms"] == 1234
    assert body["trace"]["spans"][0]["type"] == "tool"
    assert body["trace"]["spans"][0]["duration_ms"] == 25
    assert body["trace"]["spans"][0]["attributes"] == {
        "tool.parameters": '{"query":"string"}',
        "lemma.sdk.language": "python",
        "lemma.sdk.integration": "manual",
    }
    assert body["trace"]["spans"][1]["type"] == "generation"
    assert body["trace"]["spans"][1]["duration_ms"] == 40
    assert body["trace"]["spans"][1]["attributes"] == {
        "llm.invocation_parameters": '{"temperature":0.2}',
        "llm.input_messages.0.message.role": "user",
        "llm.input_messages.0.message.content": "where is my order?",
        "llm.model_name": "gpt-4o",
        "gen_ai.request.model": "gpt-4o",
        "ai.model.id": "gpt-4o",
        "lemma.sdk.language": "python",
        "lemma.sdk.integration": "manual",
    }


def test_record_generation_emits_usage_wire_format_and_attributes():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        trace.record_generation(
            name="draft-reply",
            model="gpt-4o",
            llm_provider="openai",
            output="answer",
            input_tokens=100,
            output_tokens=20,
            cache_read_input_tokens=40,
            reasoning_output_tokens=5,
        )
        trace.record_generation(
            name="no-usage",
            model="gpt-4o",
            llm_provider="openai",
            output="b",
        )
        trace.record_generation(
            name="zero-usage",
            model="gpt-4o",
            llm_provider="openai",
            output="c",
            usage={"input_tokens": 0, "output_tokens": 0},
        )
        return "ok"

    lemma.trace("support-agent", run)

    spans = calls[0]["trace"]["spans"]
    assert spans[0]["usage"] == {
        "input_tokens": 100,
        "output_tokens": 20,
        "cache_read_input_tokens": 40,
        "reasoning_output_tokens": 5,
    }
    assert spans[0]["attributes"]["gen_ai.usage.input_tokens"] == 100
    assert spans[0]["attributes"]["gen_ai.system"] == "openai"
    assert spans[0]["attributes"]["llm.provider"] == "openai"
    assert "usage" not in spans[1]
    assert "gen_ai.usage.input_tokens" not in spans[1]["attributes"]
    assert spans[2]["usage"] == {"input_tokens": 0, "output_tokens": 0}
    assert spans[2]["attributes"]["gen_ai.usage.input_tokens"] == 0


def test_lemma_trace_omits_unspecified_child_duration():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    lemma.trace(
        "support-agent",
        lambda trace: trace.record_tool(name="lookup", input={"id": "order-1"}),
        duration_ms=1000,
    )

    body = calls[0]
    assert "duration_ms" not in body["trace"]["spans"][0]


def test_record_generation_and_tool_honor_id_parent_and_timestamps():
    context = TraceContext(id="trace-1", name="agent-turn")
    context.record_generation(
        name="answer",
        model="gpt-4o",
        id="gen-1",
        parent_id="sandbox-1",
        started_at="2026-09-03T00:00:02.000Z",
        ended_at="2026-09-03T00:00:03.000Z",
        output="patched",
    )
    context.record_tool(
        name="search",
        id="tool-1",
        parent_id="sandbox-1",
        started_at="2026-09-03T00:00:01.000Z",
        ended_at="2026-09-03T00:00:02.000Z",
        output={"hits": 1},
    )
    by_id = {span["id"]: span for span in context.spans}
    assert by_id["gen-1"]["type"] == "generation"
    assert by_id["gen-1"]["parent_id"] == "sandbox-1"
    assert by_id["gen-1"]["started_at"] == "2026-09-03T00:00:02.000Z"
    assert by_id["gen-1"]["ended_at"] == "2026-09-03T00:00:03.000Z"
    assert by_id["tool-1"]["type"] == "tool"
    assert by_id["tool-1"]["parent_id"] == "sandbox-1"
    assert by_id["tool-1"]["started_at"] == "2026-09-03T00:00:01.000Z"
    assert by_id["tool-1"]["ended_at"] == "2026-09-03T00:00:02.000Z"


def test_lemma_trace_supports_record_aliases_and_live_tool_generation_handles():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        trace.record_tool(name="lookup", output={"ok": True}, duration_ms=10)
        trace.record_generation(name="draft", output="hello", duration_ms=20)

        tool = trace.start_tool(name="search_docs", input={"query": "order"})
        tool.end(output=[{"title": "Shipping"}], duration_ms=30)

        generation = trace.start_generation(name="answer", input="prompt")
        generation.end(output="It arrives Friday.", duration_ms=40)

        return "ok"

    lemma.trace("support-agent", run)

    spans = calls[0]["trace"]["spans"]
    assert spans[0]["type"] == "tool"
    assert spans[0]["duration_ms"] == 10
    assert spans[1]["type"] == "generation"
    assert spans[1]["duration_ms"] == 20
    assert spans[2]["type"] == "tool"
    assert spans[2]["duration_ms"] == 30
    assert spans[3]["type"] == "generation"
    assert spans[3]["duration_ms"] == 40


def test_user_facing_tool_message_preserves_raw_input():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        tool_input = {
            "message": "Your order arrives Friday.",
            "sendAsVoiceNote": False,
        }
        trace.record_tool(
            name="send_whatsapp",
            input=tool_input,
            output={"delivered": True},
            user_facing_message=tool_input["message"],
        )
        trace.record_tool(name="write_audit_log", input={"orderId": "123"})

    lemma.trace("support-agent", run)

    spans = calls[0]["trace"]["spans"]
    assert spans[0]["input"] == {
        "message": "Your order arrives Friday.",
        "sendAsVoiceNote": False,
    }
    assert spans[0]["attributes"] == {
        "lemma.tool.kind": "user_message",
        "lemma.tool.message": "Your order arrives Friday.",
        "lemma.sdk.language": "python",
        "lemma.sdk.integration": "manual",
    }
    assert spans[1]["attributes"] == {
        "lemma.sdk.language": "python",
        "lemma.sdk.integration": "manual",
    }


def test_live_tool_preserves_user_facing_message():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        tool = trace.start_tool(
            name="send_message",
            input={"body": "I found it."},
            user_facing_message="I found it.",
        )
        tool.end(output={"delivered": True})

    lemma.trace("support-agent", run)

    assert calls[0]["trace"]["spans"][0]["attributes"] == {
        "lemma.tool.kind": "user_message",
        "lemma.tool.message": "I found it.",
        "lemma.sdk.language": "python",
        "lemma.sdk.integration": "manual",
    }


def test_span_handle_preserves_existing_positional_constructor_order():
    trace = TraceContext("support-agent")
    started_at = datetime.now(timezone.utc)
    handle = SpanHandle(
        trace,
        "draft",
        None,
        None,
        None,
        "generation",
        "span-1",
        None,
        started_at,
        "gpt-4o",
        None,
        "openai",
    )

    assert handle.llm_provider == "openai"
    assert handle.user_facing_message is None


def test_lemma_trace_flushes_errors_and_reraises():
    calls = []

    def transport(url, headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        trace.record_tool(name="lookup", error=ValueError("missing"))
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        lemma.trace("support-agent", run)

    body = calls[0]
    assert body["trace"]["status"] == "ERROR"
    assert body["trace"]["error"] == "RuntimeError: boom"
    assert body["trace"]["spans"][0]["status"] == "ERROR"
    assert body["trace"]["spans"][0]["error"] == "ValueError: missing"


def test_lemma_keeps_failures_that_carry_no_readable_message():
    calls = []

    def transport(url, headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    context = TraceContext(id="trace-1", name="support-agent")
    context.record_tool(name="lookup", error="   ")
    context.fail("   ")
    lemma.ingest(context, started_at=datetime(2026, 1, 1, tzinfo=timezone.utc))

    trace = calls[0]["trace"]
    assert trace["status"] == "ERROR"
    assert trace["error"] == "Error"
    assert trace["spans"][0]["status"] == "ERROR"
    assert trace["spans"][0]["error"] == "Error"


def test_lemma_trace_fails_open_on_ingest_failures():
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (503, "nope"),
    )

    assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"


def test_lemma_trace_fails_open_on_transport_error():
    def transport(_url, _headers, _body):
        raise TimeoutError("timed out")

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"


def test_lemma_trace_preserves_callback_error_when_ingest_fails():
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (503, "nope"),
    )

    def run(_trace):
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        lemma.trace("support-agent", run)


async def _async_agent(_trace):
    return "answer"


class _AsyncCallable:
    async def __call__(self, _trace):
        return "answer"


class _Awaitable:
    def __await__(self):
        yield


@pytest.mark.parametrize(
    "callback",
    [
        _async_agent,
        lambda trace: _async_agent(trace),
        _AsyncCallable(),
        lambda _trace: _Awaitable(),
    ],
    ids=[
        "coroutine-function",
        "returns-coroutine",
        "async-callable",
        "returns-awaitable",
    ],
)
def test_lemma_trace_rejects_an_async_callback_without_sending(callback):
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, body: calls.append(body) or (201, "{}"),
    )

    with pytest.raises(TypeError, match=r"await lemma\.async_trace"):
        lemma.trace("support-agent", callback)

    assert calls == []


def test_lemma_trace_closes_the_coroutine_it_rejects():
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (201, "{}"),
    )
    returned = []

    def callback(trace):
        returned.append(_async_agent(trace))
        return returned[0]

    with pytest.raises(TypeError):
        lemma.trace("support-agent", callback)

    assert inspect.getcoroutinestate(returned[0]) == inspect.CORO_CLOSED


async def test_lemma_async_trace_fails_open_on_ingest_failures():
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (503, "nope"),
    )

    async def run(_trace):
        return "ok"

    assert await lemma.async_trace("support-agent", run) == "ok"


def test_ingest_sends_a_self_built_trace_once_merging_by_default():
    calls = []

    def transport(url, headers, body):
        calls.append((url, headers, json.loads(body.decode())))
        return 201, "{}"

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        transport=transport,
    )

    started_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    context = TraceContext(
        id="trace-1",
        name="cursor-agent-turn",
        input="do the thing",
        thread_id="conv-1",
    )
    context.record_tool(name="search_docs", duration_ms=25)
    context.output("done")

    lemma.ingest(context, started_at=started_at)

    assert len(calls) == 1
    url, headers, body = calls[0]
    assert url == "https://api.example.test/traces/ingest"
    assert headers["Authorization"] == "Bearer key"
    assert body["project_id"] == PROJECT_ID
    assert body["trace"]["id"] == "trace-1"
    assert body["trace"]["name"] == "cursor-agent-turn"
    assert body["trace"]["input"] == "do the thing"
    assert body["trace"]["thread_id"] == "conv-1"
    assert body["trace"]["output"] == "done"
    assert body["trace"]["started_at"] == "2026-01-01T00:00:00Z"
    assert body["trace"]["spans"][0]["name"] == "search_docs"
    assert body["trace"]["spans"][0]["type"] == "tool"


def test_ingest_sends_each_call_as_its_own_complete_delivery():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    started_at = datetime(2026, 1, 1, tzinfo=timezone.utc)

    context = TraceContext(id="trace-1", name="turn")
    context.record_generation(name="draft", model="gpt-4o")
    context.record_tool(name="lookup")
    lemma.ingest(context, started_at=started_at)

    assert len(calls) == 1
    body = calls[0]
    assert body["trace"]["id"] == "trace-1"
    assert body["trace"]["started_at"] == "2026-01-01T00:00:00Z"
    assert body["trace"]["spans"][0]["name"] == "draft"
    assert body["trace"]["spans"][0]["type"] == "generation"
    assert body["trace"]["spans"][1]["name"] == "lookup"
    assert body["trace"]["spans"][1]["type"] == "tool"


def test_ingest_surfaces_failures_without_fabricating_status():
    calls = []

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 503, "nope"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    context = TraceContext(id="trace-1", name="t")
    context.record_tool(name="lookup")

    with pytest.raises(RuntimeError, match="failed to ingest trace"):
        lemma.ingest(context, started_at=_now_utc())

    # Producers keep their own retry backlog, so ingest() sends once.
    assert len(calls) == 1
    assert calls[0]["trace"]["status"] is None


def test_ingest_throws_on_transport_error_without_fabricating_status():
    def transport(_url, _headers, _body):
        raise TimeoutError("timed out")

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    context = TraceContext(id="trace-1", name="t")
    context.record_tool(name="lookup")

    with pytest.raises(TimeoutError, match="timed out"):
        lemma.ingest(context, started_at=_now_utc())

    assert context.error is None


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def test_debug_mode_logs_sanitized_span_summaries(capsys):
    def transport(_url, _headers, _body):
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        trace.record_tool(
            name="search_docs",
            input={"query": "secret query"},
            output={"status": "secret status"},
            duration_ms=25,
        )
        trace.record_generation(
            name="draft-reply",
            input="secret prompt",
            output="secret answer",
            model="gpt-test",
            duration_ms=40,
        )
        live_output = capsys.readouterr().out
        assert live_output.count("[LEMMA:client] span recorded") == 2
        assert "[LEMMA:client] sending trace" not in live_output
        assert "'name': 'search_docs'" in live_output
        assert "'type': 'tool'" in live_output
        assert "'duration_ms': 25" in live_output
        assert "'name': 'draft-reply'" in live_output
        assert "'type': 'generation'" in live_output
        assert "'model': 'gpt-test'" in live_output
        assert "secret query" not in live_output
        assert "secret prompt" not in live_output
        assert "secret answer" not in live_output
        return "secret result"

    enable_debug_mode()
    try:
        lemma.trace("support-agent", run, input="secret trace input")
    finally:
        disable_debug_mode()

    output = capsys.readouterr().out
    assert "[LEMMA:client] sending trace" in output
    assert "'span_count': 2" in output
    assert "secret result" not in output


def test_debug_mode_logs_live_span_handles(capsys):
    def transport(_url, _headers, _body):
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    def run(trace):
        span = trace.start_tool(name="search_docs", input={"query": "secret query"})
        started_output = capsys.readouterr().out
        assert "[LEMMA:client] span started" in started_output
        assert "'id':" in started_output
        assert "'name': 'search_docs'" in started_output
        assert "'type': 'tool'" in started_output
        assert "'has_input': True" in started_output
        assert "'has_output': False" in started_output
        assert "secret query" not in started_output

        span.end(output={"status": "secret status"}, duration_ms=25)
        ended_output = capsys.readouterr().out
        assert "[LEMMA:client] span ended" in ended_output
        assert "'name': 'search_docs'" in ended_output
        assert "'type': 'tool'" in ended_output
        assert "'duration_ms': 25" in ended_output
        assert "'has_input': True" in ended_output
        assert "'has_output': True" in ended_output
        assert "secret status" not in ended_output
        return "ok"

    enable_debug_mode()
    try:
        lemma.trace("support-agent", run)
    finally:
        disable_debug_mode()


async def test_lemma_async_trace_posts_completed_trace():
    calls = []

    def transport(url, headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)

    async def run(trace):
        trace.record_generation(name="answer", output="hello")
        return "hello"

    result = await lemma.async_trace("async-agent", run, input="hi")

    assert result == "hello"
    assert calls[0]["trace"]["name"] == "async-agent"
    assert calls[0]["trace"]["output"] == "hello"
    assert calls[0]["trace"]["spans"][0]["type"] == "generation"


def test_debug_mode_logs_init_config_once(capsys):
    enable_debug_mode()
    try:
        lemma = Lemma(
            api_key="sk_test_12345678",
            project_id=PROJECT_ID,
            base_url="http://localhost:8000",
            transport=lambda *_args: (201, "{}"),
        )
        # Different instance still logs (per-instance banner).
        Lemma(
            api_key="sk_test_12345678",
            project_id=PROJECT_ID,
            transport=lambda *_args: (201, "{}"),
        )
        # Same instance does not re-log.
        lemma._log_init_config_once()
        output = capsys.readouterr().out
        assert output.count("[LEMMA:client] initialized") == 2
        assert "http://localhost:8000" in output
        assert "...5678" in output
    finally:
        disable_debug_mode()


def test_debug_smoke_test_returns_structured_diagnostics():
    calls = {"ingest": 0}

    def transport(url, headers, body):
        calls["ingest"] += 1
        assert url.endswith("/traces/ingest")
        return 201, "{}", {"cf-ray": "ray-smoke", "server": "cloudflare"}

    lemma = Lemma(
        api_key="sk_test_12345678",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        transport=transport,
    )
    result = lemma.debug_smoke_test()

    assert result["ok"] is True
    assert result["config"]["apiKeySuffix"] == "...5678"
    assert result["ingest"]["status"] == 201
    assert result["ingest"]["responseHeaders"]["cf-ray"] == "ray-smoke"
    assert (
        "ingest returned 201; confirm it arrived on your "
        "project's Traces page in the Lemma dashboard "
        f"(trace lemma-debug-smoke-test, ID {result['ingest']['traceId']})"
    ) in result["hints"]
    assert calls["ingest"] == 1


def test_debug_smoke_test_is_ok_after_201_without_requesting_ingest_status(
    monkeypatch,
):
    urls = []
    opened = []

    def transport(url, headers, body):
        urls.append(url)
        return 201, "{}", {"cf-ray": "ray-smoke"}

    monkeypatch.setattr(
        "uselemma_tracing.client.urllib.request.urlopen",
        lambda request, timeout=None: opened.append(request.full_url),
    )

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        transport=transport,
    )
    result = lemma.debug_smoke_test()

    assert result["ok"] is True
    assert result["ingestStatus"] is None
    assert urls == ["https://api.example.test/traces/ingest"]
    assert opened == []


def test_debug_smoke_test_not_ok_on_2xx_other_than_201():
    def transport(url, headers, body):
        return 202, "{}", {"cf-ray": "ray-smoke"}

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        transport=transport,
    )
    result = lemma.debug_smoke_test()

    assert result["ok"] is False
    assert result["ingest"]["status"] == 202
    assert result["ingest"]["warnings"] == ["expected status 201, got 202"]
    assert not any(hint.startswith("ingest returned 201") for hint in result["hints"])


def test_debug_smoke_test_names_a_wrong_project_id_and_repeats_what_ingest_said():
    def transport(url, headers, body):
        return 404, '{"detail":"Project not found"}', {"cf-ray": "ray-smoke"}

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    result = lemma.debug_smoke_test()

    assert result["ok"] is False
    assert (
        "check LEMMA_PROJECT_ID, and that the API key can access that project"
        in result["hints"]
    )
    assert "ingest said: Project not found" in result["hints"]


def test_debug_smoke_test_names_a_network_errors_cause():
    def transport(url, headers, body):
        raise ConnectionRefusedError(61, "Connection refused")

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
    result = lemma.debug_smoke_test()

    assert result["ok"] is False
    assert "ingest" not in result
    assert (
        "ingest request failed (network error): "
        "ConnectionRefusedError: [Errno 61] Connection refused" in result["hints"]
    )


def test_debug_mode_logs_ingest_failure_without_raising(capsys):
    enable_debug_mode()
    try:
        lemma = Lemma(
            api_key="key",
            project_id=PROJECT_ID,
            transport=lambda _url, _headers, _body: (503, "nope"),
        )
        assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"
        output = capsys.readouterr().out
        assert "trace ingest failed" in output
        assert "503" in output
    finally:
        disable_debug_mode()


def test_debug_mode_logs_transport_error_without_raising(capsys):
    enable_debug_mode()
    try:

        def transport(_url, _headers, _body):
            raise TimeoutError("timed out")

        lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=transport)
        assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"
        output = capsys.readouterr().out
        assert "trace ingest failed" in output
        assert "timed out" in output
    finally:
        disable_debug_mode()


def test_debug_verify_sends_only_ingest_and_logs_one_time_note(capsys):
    enable_debug_mode()
    _reset_debug_verify_notice()
    os.environ["LEMMA_DEBUG_VERIFY"] = "true"
    urls = []

    def transport(url, headers, body):
        urls.append(url)
        return 201, "{}"

    try:
        lemma = Lemma(
            api_key="key",
            project_id=PROJECT_ID,
            base_url="https://api.example.test",
            transport=transport,
        )
        lemma.trace("verify-path", lambda _trace: "ok")
        assert urls == ["https://api.example.test/traces/ingest"]

        lemma.trace("verify-path", lambda _trace: "ok")
        assert len(urls) == 2
        output = capsys.readouterr().out
        assert output.count(f"[LEMMA:verify] {DEBUG_VERIFY_REMOVED_MESSAGE}") == 1
    finally:
        disable_debug_mode()
        _reset_debug_verify_notice()
        os.environ.pop("LEMMA_DEBUG_VERIFY", None)


def test_debug_verify_alone_logs_nothing_and_sends_one_request(capsys):
    _reset_debug_verify_notice()
    os.environ["LEMMA_DEBUG_VERIFY"] = "true"
    urls = []

    def transport(url, headers, body):
        urls.append(url)
        return 201, "{}"

    try:
        lemma = Lemma(
            api_key="key",
            project_id=PROJECT_ID,
            base_url="https://api.example.test",
            transport=transport,
        )
        lemma.trace("no-verify", lambda _trace: "ok")
        assert urls == ["https://api.example.test/traces/ingest"]
        assert capsys.readouterr().out == ""
    finally:
        _reset_debug_verify_notice()
        os.environ.pop("LEMMA_DEBUG_VERIFY", None)


def _release_transport(calls):
    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    return transport


def test_constructor_release_is_stamped_on_every_ingest_payload():
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="1.8.3",
        transport=_release_transport(calls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    lemma.trace("support-agent", lambda _trace: "again")

    assert len(calls) == 2
    assert calls[0]["trace"]["release"] == "1.8.3"
    assert calls[1]["trace"]["release"] == "1.8.3"


def test_lemma_release_env_used_when_constructor_omits_release(monkeypatch):
    monkeypatch.setenv("LEMMA_RELEASE", "env-1.0.0")
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_release_transport(calls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    assert calls[0]["trace"]["release"] == "env-1.0.0"


def test_constructor_release_wins_over_env(monkeypatch):
    monkeypatch.setenv("LEMMA_RELEASE", "env-1.0.0")
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="1.8.3",
        transport=_release_transport(calls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    assert calls[0]["trace"]["release"] == "1.8.3"


@pytest.mark.parametrize(
    "release",
    ["", "   ", "v1\n2", "v1\t2", "v1\r2", "a" * 201],
)
def test_empty_and_invalid_release_omits_the_field(release):
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release=release,
        transport=_release_transport(calls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    assert "release" not in calls[0]["trace"]


def test_explicit_empty_release_does_not_fall_back_to_env(monkeypatch):
    monkeypatch.setenv("LEMMA_RELEASE", "env-1.0.0")
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="",
        transport=_release_transport(calls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    assert "release" not in calls[0]["trace"]


def test_release_is_trimmed_from_constructor_and_env(monkeypatch):
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="  1.8.3  ",
        transport=_release_transport(calls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    assert calls[0]["trace"]["release"] == "1.8.3"

    monkeypatch.setenv("LEMMA_RELEASE", "  env-1.0.0  ")
    env_calls = []
    env_lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=_release_transport(env_calls),
    )
    env_lemma.trace("support-agent", lambda _trace: "ok")
    assert env_calls[0]["trace"]["release"] == "env-1.0.0"


def _ingest_urls(urls):
    def transport(url, _headers, _body):
        urls.append(url)
        return 201, "{}"

    return transport


def test_sends_to_production_without_base_url_or_env(monkeypatch):
    monkeypatch.delenv("LEMMA_BASE_URL", raising=False)
    urls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=_ingest_urls(urls))
    lemma.trace("support-agent", lambda _trace: "ok")
    assert urls == ["https://api.uselemma.ai/traces/ingest"]


def test_lemma_base_url_env_used_when_constructor_omits_base_url(monkeypatch):
    monkeypatch.setenv("LEMMA_BASE_URL", "https://dev.api.example.test/")
    urls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=_ingest_urls(urls))
    lemma.trace("support-agent", lambda _trace: "ok")
    assert urls == ["https://dev.api.example.test/traces/ingest"]


def test_constructor_base_url_wins_over_env(monkeypatch):
    monkeypatch.setenv("LEMMA_BASE_URL", "https://dev.api.example.test")
    urls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        transport=_ingest_urls(urls),
    )
    lemma.trace("support-agent", lambda _trace: "ok")
    assert urls == ["https://api.example.test/traces/ingest"]


@pytest.mark.parametrize("value", ["", "   "])
def test_empty_lemma_base_url_env_sends_to_production(monkeypatch, value):
    monkeypatch.setenv("LEMMA_BASE_URL", value)
    urls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=_ingest_urls(urls))
    lemma.trace("support-agent", lambda _trace: "ok")
    assert urls == ["https://api.uselemma.ai/traces/ingest"]


def test_ingest_stamps_client_release():
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        release="1.8.3",
        transport=_release_transport(calls),
    )
    context = TraceContext(id="trace-1", name="turn")
    lemma.ingest(context, started_at=datetime(2026, 1, 1, tzinfo=timezone.utc))
    assert calls[0]["trace"]["release"] == "1.8.3"


class _AgentError(Exception):
    pass


def _failing_transport(bodies):
    def transport(_url, _headers, body):
        bodies.append(json.loads(body.decode()))
        return 503, "nope"

    return transport


def test_trace_reraises_the_agent_error_when_delivery_fails():
    bodies = []
    lemma = Lemma(
        api_key="key", project_id=PROJECT_ID, transport=_failing_transport(bodies)
    )

    def agent(_trace):
        raise _AgentError("tool timed out")

    with pytest.raises(_AgentError, match="tool timed out"):
        lemma.trace("support-agent", agent)

    # The failed trace was still attempted, and recorded the agent's error.
    assert len(bodies) == INGEST_MAX_ATTEMPTS
    assert bodies[0]["trace"]["status"] == "ERROR"
    assert bodies[0]["trace"]["error"] == "_AgentError: tool timed out"


async def test_async_trace_reraises_the_agent_error_when_delivery_fails():
    bodies = []
    lemma = Lemma(
        api_key="key", project_id=PROJECT_ID, transport=_failing_transport(bodies)
    )

    async def agent(_trace):
        raise _AgentError("premature termination")

    with pytest.raises(_AgentError, match="premature termination"):
        await lemma.async_trace("support-agent", agent)

    assert len(bodies) == INGEST_MAX_ATTEMPTS
    assert bodies[0]["trace"]["error"] == "_AgentError: premature termination"


def test_trace_does_not_resend_a_successful_run_as_a_failed_one():
    # A transport failure must not fabricate an error status on the trace.
    bodies = []
    lemma = Lemma(
        api_key="key", project_id=PROJECT_ID, transport=_failing_transport(bodies)
    )

    assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"

    assert len(bodies) == INGEST_MAX_ATTEMPTS
    for body in bodies:
        assert body["trace"].get("status") is None
        assert body["trace"].get("error") is None
        assert body["trace"]["output"] == "ok"


def test_before_send_can_scrub_without_a_custom_transport():
    calls = []

    def before_send(payload):
        payload["trace"]["input"] = "[redacted]"
        payload["trace"]["spans"][0]["input"] = {"query": "[redacted]"}
        return payload

    def transport(_url, _headers, body):
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=transport,
        before_send=before_send,
    )
    lemma.trace(
        "support-agent",
        lambda trace: (
            trace.record_tool(name="search_docs", input={"query": "ssn 123-45-6789"}),
            "ok",
        )[-1],
        input="patient ssn 123-45-6789",
    )

    assert calls[0]["trace"]["input"] == "[redacted]"
    assert calls[0]["trace"]["spans"][0]["input"] == {"query": "[redacted]"}
    assert calls[0]["trace"]["output"] == "ok"


def test_before_send_none_drops_without_calling_transport():
    calls = []

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: calls.append(1) or (201, "{}"),
        before_send=lambda _payload: None,
    )

    assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"
    lemma.ingest(
        TraceContext(name="manual", input="x"),
        started_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
    )
    assert calls == []


def test_before_send_unchanged_uses_default_transport_user_agent(monkeypatch):
    requests = []
    timeouts = []

    class Response:
        status = 201
        headers = {}

        def read(self):
            return b"{}"

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    def urlopen(request, timeout=None):
        requests.append(request)
        timeouts.append(timeout)
        return Response()

    monkeypatch.setattr("uselemma_tracing.client.urllib.request.urlopen", urlopen)

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        base_url="https://api.example.test",
        before_send=lambda payload: payload,
    )
    lemma.trace("support-agent", lambda _trace: "ok")

    assert len(requests) == 1
    assert requests[0].get_header("User-agent").startswith("uselemma-tracing/")
    assert requests[0].get_header("Authorization") == "Bearer key"
    assert json.loads(requests[0].data.decode())["trace"]["output"] == "ok"


def test_before_send_exception_fails_open_on_automatic_delivery():
    def before_send(_payload):
        raise RuntimeError("cannot scrub")

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: (_ for _ in ()).throw(AssertionError("sent")),
        before_send=before_send,
    )
    assert lemma.trace("support-agent", lambda _trace: "ok") == "ok"


def test_before_send_exception_raises_on_ingest():
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda *_args: (201, "{}"),
        before_send=lambda _payload: (_ for _ in ()).throw(RuntimeError("cannot scrub")),
    )
    with pytest.raises(RuntimeError, match="cannot scrub"):
        lemma.ingest(
            TraceContext(name="manual"),
            started_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        )


def test_max_payload_bytes_truncates_before_transport():
    calls = []

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, body: calls.append(body) or (201, "{}"),
        max_payload_bytes=1_500,
    )
    lemma.trace(
        "support-agent",
        lambda trace: (
            trace.record_span(name="hook", input={"messages": ["x" * 4000]}),
            "ok",
        )[-1],
        input="x" * 4000,
    )

    body = calls[0]
    assert len(body) <= 1_500
    payload = json.loads(body.decode())
    assert payload["trace"]["input"]["__lemma_truncated__"] is True
    assert payload["trace"]["name"] == "support-agent"
    assert payload["trace"]["spans"][0]["name"] == "hook"


def test_ingest_body_cuts_every_long_string_field():
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    document = "d" * (TRACE_STRING_MAX_LENGTH + 5)
    cut = "d" * TRACE_STRING_MAX_LENGTH + "…[truncated 5 chars]"

    def run(trace):
        trace.record_tool(
            name="read_file",
            input={"path": "big.txt"},
            output=document,
            metadata={"preview": document},
        )
        trace.record_generation(
            name="summarize",
            model="gpt-4o",
            llm_input_messages=[{"role": "user", "content": document}],
        )
        return "summary"

    lemma.trace("reader", run, input=document)

    trace = calls[0]["body"]["trace"]
    tool, generation = trace["spans"]
    assert trace["input"] == cut
    assert trace["output"] == "summary"
    assert tool["output"] == cut
    assert tool["metadata"] == {"preview": cut}
    assert generation["attributes"]["llm.input_messages.0.message.content"] == cut


def test_deduplicate_span_content_stores_parent_reference():
    calls = []
    history = [{"role": "user", "content": "same"}]

    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, body: calls.append(json.loads(body.decode()))
        or (201, "{}"),
        deduplicate_span_content=True,
    )

    def run(trace):
        parent = trace.start_span(name="agent", input=history)
        child = trace.start_span(
            name="hook",
            parent_id=parent.id,
            input=[{"role": "user", "content": "same"}],
        )
        child.end(output={"rewritten": True})
        parent.end()
        return "ok"

    lemma.trace("support-agent", run)
    child = calls[0]["trace"]["spans"][1]
    assert child["input"] == {
        "__lemma_deduplicated__": True,
        "identical_to": "parent.input",
        "parent_id": calls[0]["trace"]["spans"][0]["id"],
    }
    assert child["output"] == {"rewritten": True}


def test_rejects_non_positive_max_payload_bytes():
    with pytest.raises(ValueError, match="max_payload_bytes"):
        Lemma(api_key="key", project_id=PROJECT_ID, max_payload_bytes=0)


def test_trace_with_non_finite_numbers_is_delivered_with_them_as_null():
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))

    def run(trace):
        trace.record_generation(
            name="score",
            model="gpt-4o",
            output={"confidence": float("inf")},
            llm_invocation_parameters={"temperature": float("nan")},
        )
        trace.record_tool(
            name="query_sheet",
            output=[{"revenue": float("nan")}, {"revenue": 12.5}],
            attributes={"rows.mean": float("-inf")},
        )
        return {"score": float("nan")}

    lemma.trace("analyst", run, metadata={"threshold": float("inf")})

    trace = calls[0]["body"]["trace"]
    generation, tool = trace["spans"]
    assert trace["output"] == {"score": None}
    assert trace["metadata"] == {"threshold": None}
    assert generation["output"] == {"confidence": None}
    assert json.loads(generation["attributes"]["llm.invocation_parameters"]) == {
        "temperature": None
    }
    assert tool["output"] == [{"revenue": None}, {"revenue": 12.5}]
    assert tool["attributes"]["rows.mean"] is None


def test_trace_with_an_unencodable_value_keeps_every_other_field():
    calls = []
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        deduplicate_span_content=True,
    )
    document: dict = {"id": "doc-1"}
    document["parent"] = document

    def run(trace):
        agent = trace.start_span(name="agent", input=document)
        trace.record_tool(
            name="load_document", parent_id=agent.id, input=document, output=document
        )
        trace.record_generation(
            name="answer", model="gpt-4o", llm_invocation_parameters=document
        )
        agent.end()
        return "done"

    lemma.trace("reader", run, input={("order", 1843): "lookup"})

    trace = calls[0]["body"]["trace"]
    agent, tool, generation = trace["spans"]
    assert trace["input"] == {"('order', 1843)": "lookup"}
    assert trace["output"] == "done"
    assert agent["input"] == {"id": "doc-1", "parent": "[unserializable: dict]"}
    assert tool["input"]["__lemma_deduplicated__"] is True
    assert tool["output"] == {"id": "doc-1", "parent": "[unserializable: dict]"}
    assert json.loads(generation["attributes"]["llm.invocation_parameters"]) == {
        "id": "doc-1",
        "parent": "[unserializable: dict]",
    }


def test_a_400_drop_warning_names_what_ingest_rejected(caplog):
    lemma = Lemma(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (
            400,
            '{"detail":"project_id must be a UUID"}',
        ),
    )

    with caplog.at_level("WARNING", logger="uselemma_tracing"):
        lemma.trace("support-agent", lambda _trace: "ok")

    assert "ingest returned 400 (project_id must be a UUID)" in caplog.text


def test_attribute_values_that_are_not_json_types_are_sent_json_encoded():
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))

    def run(trace):
        trace.record_generation(
            name="answer",
            model="gpt-4o",
            llm_invocation_parameters={"temperature": Decimal("0.2"), "seed": 7},
            llm_prompt_template_variables=Decimal("1.5"),
        )
        return "ok"

    lemma.trace("support-agent", run)

    attributes = calls[0]["body"]["trace"]["spans"][0]["attributes"]
    # JSON text, as the TypeScript SDK's JSON.stringify writes it.
    assert attributes["llm.invocation_parameters"] == '{"temperature":"0.2","seed":7}'
    assert attributes["llm.prompt_template.variables"] == '"1.5"'


def test_tool_call_id_on_tool_and_start_tool_and_omits_blank():
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))

    def run(trace):
        trace.record_tool(
            name="lookup",
            tool_name="lookup",
            tool_call_id="  call_recorded  ",
            input={"id": 1},
            output={"ok": True},
        )
        started = trace.start_tool(
            name="search",
            tool_name="search",
            tool_call_id="call_started",
        )
        started.end(output="done", tool_call_id="   ")

        late_filled = trace.start_tool(name="late", tool_name="late")
        late_filled.end(output="done", tool_call_id="call_late")

        trace.record_tool(name="blank", tool_name="blank", tool_call_id="   ")
        trace.record_tool(name="missing", tool_name="missing")
        return "done"

    lemma.trace("tool-agent", run)

    spans = calls[0]["body"]["trace"]["spans"]
    assert spans[0]["tool_call_id"] == "call_recorded"
    assert spans[1]["tool_call_id"] == "call_started"
    assert spans[2]["tool_call_id"] == "call_late"
    assert "tool_call_id" not in spans[3]
    assert "tool_call_id" not in spans[4]

