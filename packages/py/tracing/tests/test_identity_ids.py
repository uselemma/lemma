"""Ingest keeps ``thread_id`` and ``user_id`` only when they are strings."""

from __future__ import annotations

from helpers import PROJECT_ID, make_transport
from uselemma_tracing import langchain, openai_agents
from uselemma_tracing.client import Lemma


def _lemma(calls):
    return Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))


def test_trace_sends_integer_ids_as_strings():
    calls = []
    lemma = _lemma(calls)

    lemma.trace("support-agent", lambda _trace: "ok", thread_id=7, user_id=42)
    turn = lemma.start_turn("support-agent", thread_id=8, user_id=43)
    token = turn.export()
    turn.end(output="ok")

    assert (token["threadId"], token["userId"]) == ("8", "43")

    sent = [call["body"]["trace"] for call in calls]
    assert [(t["thread_id"], t["user_id"]) for t in sent] == [("7", "42"), ("8", "43")]


def test_trace_keeps_absent_and_string_ids_as_they_are():
    calls = []

    _lemma(calls).trace("support-agent", lambda _trace: "ok", user_id="user-1")

    trace = calls[0]["body"]["trace"]
    assert trace["thread_id"] is None
    assert trace["user_id"] == "user-1"


def test_langchain_reads_integer_ids_from_run_metadata():
    calls = []
    handler = langchain(lemma=_lemma(calls))

    handler.on_chain_start(
        {"name": "agent"},
        "hi",
        run_id="chain-1",
        metadata={"thread_id": True, "session_id": 123, "user_id": 42},
    )
    handler.on_chain_end("ok", run_id="chain-1")

    trace = calls[0]["body"]["trace"]
    assert (trace["thread_id"], trace["user_id"]) == ("123", "42")


def test_openai_agents_reads_integer_ids_from_trace_metadata():
    calls = []
    processor = openai_agents(_lemma(calls))

    class Trace:
        trace_id = "trace-1"
        name = "agent"
        group_id = None
        metadata = {"thread_id": True, "threadId": 123, "user_id": 42}

    processor.on_trace_start(Trace())
    processor.on_trace_end(Trace())

    trace = calls[0]["body"]["trace"]
    assert (trace["thread_id"], trace["user_id"]) == ("123", "42")
