from __future__ import annotations

import sys

import pytest

from uselemma_tracing import off_loop
from uselemma_tracing.dropped_traces import reset_dropped_trace_warnings

# LangChain's create_agent (langchain 1.x) and openai-agents need Python 3.10+,
# so these modules can't import on the 3.9 floor.
collect_ignore = (
    ["test_langchain_framework.py", "test_openai_agents_framework.py"]
    if sys.version_info < (3, 10)
    else []
)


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


@pytest.fixture(autouse=True)
def _drain_off_loop_deliveries():
    """No test leaves a handed-off delivery running into the next one."""
    yield
    off_loop.wait_pending()
