from __future__ import annotations

import sys

import pytest
from network_guard import (
    OUTSIDE_A_TEST,
    TEST_LEMMA_BASE_URL,
    install_network_guard,
)

from uselemma_tracing import off_loop
from uselemma_tracing.dropped_traces import reset_dropped_trace_warnings

# LangChain's create_agent (langchain 1.x) and openai-agents need Python 3.10+,
# so these modules can't import on the 3.9 floor.
collect_ignore = (
    ["test_langchain_framework.py", "test_openai_agents_framework.py"]
    if sys.version_info < (3, 10)
    else []
)


_network_guard = install_network_guard()


@pytest.fixture(autouse=True)
def network_guard(request, monkeypatch):
    """Fail any test that reaches a host other than localhost.

    It covers urllib, httpx and anything else built on `socket`. SDK delivery
    swallows send errors, so a blocked attempt fails the test at teardown.
    Delivery handed off the event loop is drained first, so it can't leak into
    the next test.
    """
    earlier = _network_guard.take()
    if earlier:
        pytest.fail(
            "Blocked requests made after an earlier test ended:\n"
            + "\n".join(earlier),
            pytrace=False,
        )
    monkeypatch.setenv("LEMMA_BASE_URL", TEST_LEMMA_BASE_URL)
    _network_guard.test = request.node.nodeid
    yield _network_guard
    off_loop.wait_pending()
    _network_guard.test = OUTSIDE_A_TEST
    blocked = _network_guard.take()
    if blocked:
        pytest.fail("\n".join(blocked), pytrace=False)


@pytest.fixture(autouse=True)
def retry_sleeps(monkeypatch):
    """Record automatic-delivery retry backoff instead of waiting it out."""
    sleeps: list[float] = []
    monkeypatch.setattr("uselemma_tracing.delivery.sleep", sleeps.append)
    return sleeps


@pytest.fixture(autouse=True)
def _fresh_dropped_trace_warnings():
    """The dropped-trace warning budget is process-wide; each test starts fresh."""
    reset_dropped_trace_warnings()
    yield
    reset_dropped_trace_warnings()
