"""Streamed responses: the documented TraceHandle pattern, and why a callback
trace can't be used for one."""

from __future__ import annotations

import asyncio
import logging

import pytest

from uselemma_tracing import Lemma, TraceHandle

from helpers import PROJECT_ID, make_transport

CHUNKS = ["Hel", "lo"]
logger = logging.getLogger(__name__)


def lemma_with(calls) -> Lemma:
    return Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))


async def model_stream(*, fail: bool = False):
    for chunk in CHUNKS:
        await asyncio.sleep(0)
        yield chunk
    if fail:
        raise RuntimeError("provider failed")


async def stream_answer(lemma: Lemma, user_message: str, *, fail: bool = False):
    """The pattern the docs and the lemma-tracing skill show."""
    trace = TraceHandle(
        lemma,
        name="support-agent",
        input=user_message,
        thread_id="thread-1",
        user_id="user-1",
    )
    generation = trace.start_generation(name="answer", input=user_message)
    parts = []
    try:
        async for chunk in model_stream(fail=fail):
            parts.append(chunk)
            yield chunk
    except Exception as exc:
        trace.fail(exc)
        raise
    finally:
        answer = "".join(parts)
        generation.end(output=answer)
        trace.output(answer)
        try:
            await asyncio.to_thread(trace.end)
        except Exception:
            logger.warning("Lemma trace not sent", exc_info=True)


def sent(calls):
    return [call["body"]["trace"] for call in calls]


def generation_outputs(trace):
    return [span["output"] for span in trace["spans"] if span["type"] == "generation"]


async def test_trace_handle_sends_the_streamed_answer():
    calls = []
    lemma = lemma_with(calls)

    received = "".join([chunk async for chunk in stream_answer(lemma, "hi")])

    assert received == "Hello"
    [trace] = sent(calls)
    assert trace["output"] == "Hello"
    assert trace["thread_id"] == "thread-1"
    assert generation_outputs(trace) == ["Hello"]


async def test_trace_handle_sends_a_failed_stream_as_an_error():
    calls = []
    lemma = lemma_with(calls)

    with pytest.raises(RuntimeError, match="provider failed"):
        async for _ in stream_answer(lemma, "hi", fail=True):
            pass

    [trace] = sent(calls)
    assert trace["status"] == "ERROR"
    assert "provider failed" in trace["error"]
    assert trace["output"] == "Hello"
    assert generation_outputs(trace) == ["Hello"]


async def test_trace_handle_sends_a_stream_the_client_stopped_reading():
    calls = []
    lemma = lemma_with(calls)

    stream = stream_answer(lemma, "hi")
    first = await stream.__anext__()
    await stream.aclose()

    assert first == "Hel"
    [trace] = sent(calls)
    assert trace["output"] == "Hel"
    assert generation_outputs(trace) == ["Hel"]


async def test_a_failed_send_does_not_break_the_stream(caplog):
    attempts = []

    def unavailable(url, headers, body):
        attempts.append(url)
        return 503, '{"detail":"unavailable"}'

    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=unavailable)

    with caplog.at_level(logging.WARNING, logger=__name__):
        received = "".join([chunk async for chunk in stream_answer(lemma, "hi")])

    assert received == "Hello"
    assert len(attempts) == 1
    assert "Lemma trace not sent" in caplog.text


def test_trace_handle_in_a_sync_generator():
    calls = []
    lemma = lemma_with(calls)

    def stream():
        trace = TraceHandle(lemma, name="support-agent", input="hi")
        parts = []
        try:
            for chunk in CHUNKS:
                parts.append(chunk)
                yield chunk
        finally:
            trace.output("".join(parts))
            trace.end()

    assert "".join(stream()) == "Hello"
    [trace] = sent(calls)
    assert trace["output"] == "Hello"


async def test_async_trace_sends_before_a_returned_generator_is_read():
    calls = []
    lemma = lemma_with(calls)

    def run(trace):
        async def stream():
            generation = trace.start_generation(name="answer", input="hi")
            async for chunk in model_stream():
                yield chunk
            generation.end(output="Hello")

        return stream()

    result = await lemma.async_trace("support-agent", run, input="hi")
    received = "".join([chunk async for chunk in result])

    assert received == "Hello"
    [trace] = sent(calls)
    assert trace["output"].startswith("<async_generator object")
    assert trace["spans"] == []


def test_trace_sends_before_a_returned_generator_is_read():
    calls = []
    lemma = lemma_with(calls)

    def run(trace):
        def stream():
            generation = trace.start_generation(name="answer", input="hi")
            yield from CHUNKS
            generation.end(output="Hello")

        return stream()

    received = "".join(lemma.trace("support-agent", run, input="hi"))

    assert received == "Hello"
    [trace] = sent(calls)
    assert trace["output"].startswith("<generator object")
    assert trace["spans"] == []
