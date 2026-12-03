"""Shared ingest helpers for scripted and framework tracing tests."""

from __future__ import annotations

import json
from typing import Any

import pytest

from contract_validator import assert_calls_conform

PROJECT_ID = "10000000-0000-0000-0000-000000000001"


def parse_like_ingest(text: str):
    """``JSON.parse`` semantics: the ``NaN`` / ``Infinity`` tokens are invalid."""

    def reject(token):
        raise ValueError(f"invalid JSON token {token}")

    return json.loads(text, parse_constant=reject)


def make_transport(calls):
    def transport(url, headers, body):
        calls.append(
            {
                "url": url,
                "headers": headers,
                "body": parse_like_ingest(body.decode()),
            }
        )
        return 201, "{}"

    return transport


def use_v1_contract_tracking():
    """Return ``(autouse_fixture, tracked_make_transport, track_calls)`` for a test module.

    Bind the returned fixture at module scope so pytest validates every tracked
    ``calls`` list against the canonical v1 JSON Schema and behavioral
    invariants at test teardown.
    """
    tracked_calls: list[list[Any]] = []

    def track_calls(calls: list[Any]) -> list[Any]:
        tracked_calls.append(calls)
        return calls

    def tracked_make_transport(calls: list[Any]):
        track_calls(calls)
        return make_transport(calls)

    @pytest.fixture(autouse=True)
    def _validate_emitted_v1_traces():
        tracked_calls.clear()
        yield
        snapshot = list(tracked_calls)
        tracked_calls.clear()
        for calls in snapshot:
            assert_calls_conform(calls)

    return _validate_emitted_v1_traces, tracked_make_transport, track_calls
