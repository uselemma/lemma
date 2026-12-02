"""Streamed responses: the documented TraceHandle pattern, and why a callback
trace can't be used for one."""

from __future__ import annotations

import asyncio
import importlib.util
import logging
from pathlib import Path

import pytest

from uselemma_tracing import Lemma, TraceHandle

from helpers import PROJECT_ID, make_transport

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "streaming_trace_handle.py"
_spec = importlib.util.spec_from_file_location("streaming_trace_handle", EXAMPLE)
example = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(example)

CHUNKS = ["Hel", "lo"]


def lemma_with(calls) -> Lemma:
    return Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))


async def model_stream(*, fail: bool = False):
    for chunk in CHUNKS:
        await asyncio.sleep(0)
        yield chunk
    if fail:
        raise RuntimeError("provider failed")


def stream_answer(lemma: Lemma, user_message: str, *, fail: bool = False):
    """The documented pattern, from examples/streaming_trace_handle.py."""
    return example.stream_answer(
        lemma, model_stream(fail=fail), user_message, "thread-1", "user-1"
    )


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

    with caplog.at_level(logging.WARNING, logger=example.logger.name):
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


def test_docs_show_the_tested_example_verbatim():
    docs = (
        Path(__file__).resolve().parents[4]
        / "docs"
        / "tracing"
        / "instrumentation"
        / "traces.mdx"
    ).read_text()
    section = docs[docs.index("### Streaming in Python") :]
    start = section.index("```python\n") + len("```python\n")
    shown = section[start : section.index("```\n", start)]

    source = EXAMPLE.read_text()
    code = source.split('"""\n\n', 1)[1]
    code = code.replace("from __future__ import annotations\n\n", "", 1)

    assert shown.strip() == code.strip()
